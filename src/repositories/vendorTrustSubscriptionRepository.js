'use strict';

/**
 * The "Trusted vendor" tag is sold as a time-limited subscription. A vendor pays by
 * bKash, Nagad or Rocket and sends the transaction ID; the tag starts only when an
 * admin approves the payment and ends by itself. vendors.trust_level mirrors it for
 * lists, but anything that gives a right checks the subscription period itself.
 */
const mysql = require('../db/mysqlPool');
const { normalizeBdPhone } = require('../utils/validator');
const { bdtToPaisa } = require('../utils/money');
const paymentMethodEligibility = require('../services/paymentMethodEligibility');
const { ValidationError, ConflictError, NotFoundError } = require('../utils/errors');

const METHODS = ['bkash', 'nagad', 'rocket'];
const SETTING_KEYS = { enabled: 'trust_subscription_enabled', price: 'trust_subscription_price_paisa', days: 'trust_subscription_days' };
const ACTIVE_SQL = "s.status='approved' AND s.starts_at<=UTC_TIMESTAMP() AND s.ends_at>UTC_TIMESTAMP()";

const db = () => mysql.createQueryClient(mysql.getPool());
const id = (value, label) => {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) throw new ValidationError(`Invalid ${label}.`);
  return number;
};

async function audit(tx, actor, action, vendorId, before, after) {
  await tx.execute('INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,before_json,after_json,ip_address,user_agent) VALUES(?,?,?,?,?,?,?,?,?)',
    [actor?.type || 'system', actor?.id || null, action, 'vendor', String(vendorId), before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null,
      String(actor?.ip || '').slice(0, 64), String(actor?.userAgent || '').slice(0, 255)]);
}

async function getPackage(client = db()) {
  const rows = await client.queryAll('SELECT setting_key,setting_value FROM settings WHERE setting_key IN (?,?,?)', Object.values(SETTING_KEYS));
  const map = new Map(rows.map((row) => [row.setting_key, String(row.setting_value || '')]));
  const pricePaisa = Number(map.get(SETTING_KEYS.price) || 0);
  const durationDays = Number(map.get(SETTING_KEYS.days) || 0);
  const ready = Number.isSafeInteger(pricePaisa) && pricePaisa > 0 && Number.isSafeInteger(durationDays) && durationDays > 0;
  return { enabled: map.get(SETTING_KEYS.enabled) === '1' && ready, pricePaisa: ready ? pricePaisa : 0, durationDays: ready ? durationDays : 0 };
}

async function savePackage(input, actor = {}) {
  const durationDays = Number(input.duration_days);
  if (!Number.isSafeInteger(durationDays) || durationDays < 1 || durationDays > 3660) throw new ValidationError('Duration must be a whole number of days from 1 to 3660.');
  const raw = String(input.price ?? '').trim();
  if (!/^\d{1,8}(\.\d{1,2})?$/.test(raw)) throw new ValidationError('Enter the price in taka.');
  const pricePaisa = Number(bdtToPaisa(raw));
  if (pricePaisa < 1) throw new ValidationError('Enter the price in taka.');
  const enabled = input.enabled === '1' || input.enabled === true;
  await mysql.withTransaction(async (tx) => {
    const before = await getPackage(tx);
    for (const [key, value] of [[SETTING_KEYS.price, pricePaisa], [SETTING_KEYS.days, durationDays], [SETTING_KEYS.enabled, enabled ? 1 : 0]]) {
      await tx.execute('INSERT INTO settings(setting_key,setting_value) VALUES(?,?) ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value)', [key, String(value)]);
    }
    await audit(tx, actor, 'vendor.trust_package.updated', 0, before, { enabled, pricePaisa, durationDays });
  });
  return { enabled, pricePaisa, durationDays };
}

/** True only inside a paid and approved period. */
async function isTrusted(vendorId, client = db()) {
  const row = await client.queryOne(
    `SELECT 1 AS n FROM vendors v WHERE v.id=? AND v.trust_level='trusted'
       AND EXISTS (SELECT 1 FROM vendor_trust_subscriptions s WHERE s.vendor_id=v.id AND ${ACTIVE_SQL}) LIMIT 1`,
    [Number(vendorId) || 0]);
  return Boolean(row);
}

/** Takes the tag away from vendors whose paid period has ended. */
async function syncExpired(client = db()) {
  const expired = await client.queryAll(
    `SELECT v.id FROM vendors v WHERE v.trust_level='trusted' AND NOT EXISTS
       (SELECT 1 FROM vendor_trust_subscriptions s WHERE s.vendor_id=v.id AND s.status='approved' AND s.ends_at>UTC_TIMESTAMP())`);
  for (const vendor of expired) {
    const changed = await client.execute(
      "UPDATE vendors SET trust_level=IF(identity_verified_at IS NULL,'new','verified'), trusted_auto_publish=0 WHERE id=? AND trust_level='trusted'", [vendor.id]);
    if (changed.affectedRows === 1) await audit(client, { type: 'system' }, 'vendor.trust_subscription.expired', vendor.id, { trust_level: 'trusted' }, null);
  }
  return expired.length;
}

async function activeUntil(client, vendorId) {
  const row = await client.queryOne(
    "SELECT MAX(ends_at) AS ends_at FROM vendor_trust_subscriptions WHERE vendor_id=? AND status='approved' AND ends_at>UTC_TIMESTAMP()", [vendorId]);
  return row?.ends_at || null;
}

async function getVendorView(vendorIdInput) {
  const vendorId = id(vendorIdInput, 'vendor');
  const client = db();
  await syncExpired(client);
  const [vendor, plan, until, history] = await Promise.all([
    client.queryOne('SELECT id,shop_name,lifecycle_status,identity_verified_at,trust_level FROM vendors WHERE id=?', [vendorId]),
    getPackage(client),
    activeUntil(client, vendorId),
    client.queryAll('SELECT id,price_paisa,duration_days,payment_method,sender_number,trx_id,status,decision_reason,starts_at,ends_at,created_at FROM vendor_trust_subscriptions WHERE vendor_id=? ORDER BY id DESC LIMIT 30', [vendorId])
  ]);
  if (!vendor) throw new NotFoundError('Vendor account not found.');
  return {
    vendor, plan, activeUntil: until, history,
    trusted: await isTrusted(vendorId, client),
    pending: history.find((row) => row.status === 'pending') || null,
    eligible: vendor.lifecycle_status === 'active' && Boolean(vendor.identity_verified_at)
  };
}

async function submitRequest(vendorIdInput, input, actor = {}) {
  const vendorId = id(vendorIdInput, 'vendor');
  const method = String(input.payment_method || '').trim().toLowerCase();
  if (!METHODS.includes(method)) throw new ValidationError('Choose bKash, Nagad, or Rocket.');
  const sender = (method === 'rocket' && paymentMethodEligibility.normalizeWalletNumber(input.sender_number, 'rocket'))
    || normalizeBdPhone(input.sender_number, 'sender mobile number');
  const trxId = String(input.trx_id || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{6,32}$/.test(trxId)) throw new ValidationError('Enter the Transaction ID exactly as in the payment SMS (letters and numbers).');
  const shownPrice = Number(input.price_paisa);
  try {
    return await mysql.withTransaction(async (tx) => {
      const vendor = await tx.queryOne('SELECT id,lifecycle_status,identity_verified_at,status FROM vendors WHERE id=? FOR UPDATE', [vendorId]);
      if (!vendor || Number(vendor.status) !== 1) throw new NotFoundError('Vendor account not found.');
      if (vendor.lifecycle_status !== 'active' || !vendor.identity_verified_at) throw new ConflictError('Only an active vendor with completed identity review can subscribe.');
      const plan = await getPackage(tx);
      if (!plan.enabled) throw new ConflictError('The Trusted vendor subscription is not open now.');
      // The vendor paid the price that was on screen; a changed price must be seen first.
      if (shownPrice !== plan.pricePaisa) throw new ConflictError('The subscription price has changed. Reload the page and check it.');
      if (await tx.queryOne("SELECT id FROM vendor_trust_subscriptions WHERE vendor_id=? AND status='pending' LIMIT 1", [vendorId])) {
        throw new ConflictError('You already have a payment waiting for approval.');
      }
      const result = await tx.execute(
        'INSERT INTO vendor_trust_subscriptions(vendor_id,price_paisa,duration_days,payment_method,sender_number,trx_id) VALUES(?,?,?,?,?,?)',
        [vendorId, plan.pricePaisa, plan.durationDays, method, sender, trxId]);
      await audit(tx, actor, 'vendor.trust_subscription.requested', vendorId, null, { subscriptionId: Number(result.insertId), method, trxId, pricePaisa: plan.pricePaisa, durationDays: plan.durationDays });
      return { id: Number(result.insertId) };
    });
  } catch (error) {
    if (error.code === 'DB_DUPLICATE_ENTRY') throw new ConflictError('This Transaction ID has already been used.');
    throw error;
  }
}

/** Locks the vendor first, then the subscription row. */
async function lockRequest(tx, subscriptionId) {
  const reference = await tx.queryOne('SELECT vendor_id FROM vendor_trust_subscriptions WHERE id=?', [subscriptionId]);
  if (!reference) throw new NotFoundError('Subscription request not found.');
  const vendor = await tx.queryOne('SELECT id,status,lifecycle_status,identity_verified_at,trust_level FROM vendors WHERE id=? FOR UPDATE', [reference.vendor_id]);
  const row = await tx.queryOne('SELECT * FROM vendor_trust_subscriptions WHERE id=? FOR UPDATE', [subscriptionId]);
  if (!vendor || !row) throw new NotFoundError('Subscription request not found.');
  return { vendor, row };
}

async function approve(subscriptionIdInput, actor = {}) {
  const subscriptionId = id(subscriptionIdInput, 'subscription');
  return mysql.withTransaction(async (tx) => {
    const { vendor, row } = await lockRequest(tx, subscriptionId);
    if (row.status !== 'pending') throw new ConflictError('This request has already been decided.');
    if (Number(vendor.status) !== 1 || vendor.lifecycle_status !== 'active' || !vendor.identity_verified_at) {
      throw new ConflictError('Only an active vendor with completed identity review can subscribe.');
    }
    // A renewal starts when the running period ends, so no paid day is lost.
    const running = await activeUntil(tx, vendor.id);
    await tx.execute(
      `UPDATE vendor_trust_subscriptions SET status='approved', starts_at=COALESCE(?,UTC_TIMESTAMP()),
         ends_at=DATE_ADD(COALESCE(?,UTC_TIMESTAMP()), INTERVAL ? DAY), decided_by_user_id=?, decided_at=UTC_TIMESTAMP() WHERE id=?`,
      [running, running, Number(row.duration_days), actor.id || null, subscriptionId]);
    await tx.execute("UPDATE vendors SET trust_level='trusted', trusted_auto_publish=1 WHERE id=?", [vendor.id]);
    await audit(tx, actor, 'vendor.trust_subscription.approved', vendor.id, { trust_level: vendor.trust_level }, { trust_level: 'trusted', subscriptionId });
    return { id: subscriptionId, vendorId: Number(vendor.id) };
  });
}

async function reject(subscriptionIdInput, reasonInput, actor = {}) {
  const subscriptionId = id(subscriptionIdInput, 'subscription');
  const reason = String(reasonInput || '').trim().slice(0, 500);
  if (reason.length < 5) throw new ValidationError('Write the reason (at least 5 characters). The vendor will see it.');
  return mysql.withTransaction(async (tx) => {
    const { vendor, row } = await lockRequest(tx, subscriptionId);
    if (row.status !== 'pending') throw new ConflictError('This request has already been decided.');
    await tx.execute("UPDATE vendor_trust_subscriptions SET status='rejected', decision_reason=?, decided_by_user_id=?, decided_at=UTC_TIMESTAMP() WHERE id=?", [reason, actor.id || null, subscriptionId]);
    await audit(tx, actor, 'vendor.trust_subscription.rejected', vendor.id, null, { subscriptionId, reason });
    return { id: subscriptionId, vendorId: Number(vendor.id) };
  });
}

/** Ends an approved subscription early (for example for breaking the rules). Money is not moved. */
async function revoke(subscriptionIdInput, reasonInput, actor = {}) {
  const subscriptionId = id(subscriptionIdInput, 'subscription');
  const reason = String(reasonInput || '').trim().slice(0, 500);
  if (reason.length < 5) throw new ValidationError('Write the reason (at least 5 characters). The vendor will see it.');
  return mysql.withTransaction(async (tx) => {
    const { vendor, row } = await lockRequest(tx, subscriptionId);
    if (row.status !== 'approved') throw new ConflictError('Only an approved subscription can be stopped.');
    await tx.execute("UPDATE vendor_trust_subscriptions SET status='revoked', decision_reason=?, decided_by_user_id=?, decided_at=UTC_TIMESTAMP() WHERE id=?", [reason, actor.id || null, subscriptionId]);
    await audit(tx, actor, 'vendor.trust_subscription.revoked', vendor.id, { trust_level: vendor.trust_level }, { subscriptionId, reason });
    await syncExpired(tx);
    return { id: subscriptionId, vendorId: Number(vendor.id) };
  });
}

async function listForAdmin() {
  const client = db();
  await syncExpired(client);
  const columns = `s.id,s.vendor_id,s.price_paisa,s.duration_days,s.payment_method,s.sender_number,s.trx_id,s.status,s.decision_reason,s.starts_at,s.ends_at,s.created_at,
    v.shop_name,v.phone,IF(s.status='approved' AND s.ends_at<=UTC_TIMESTAMP(),1,0) AS is_over`;
  const [plan, pending, recent] = await Promise.all([
    getPackage(client),
    client.queryAll(`SELECT ${columns} FROM vendor_trust_subscriptions s JOIN vendors v ON v.id=s.vendor_id WHERE s.status='pending' ORDER BY s.id ASC LIMIT 100`),
    client.queryAll(`SELECT ${columns} FROM vendor_trust_subscriptions s JOIN vendors v ON v.id=s.vendor_id WHERE s.status<>'pending' ORDER BY s.id DESC LIMIT 100`)
  ]);
  return { plan, pending, recent };
}

async function pendingCount() {
  const row = await db().queryOne("SELECT COUNT(*) AS n FROM vendor_trust_subscriptions WHERE status='pending'");
  return Number(row?.n || 0);
}

module.exports = { METHODS, getPackage, savePackage, isTrusted, syncExpired, getVendorView, submitRequest, approve, reject, revoke, listForAdmin, pendingCount };
