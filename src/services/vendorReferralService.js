'use strict';

// Seller referral (MySQL only). A new seller who registers through a seller's referral link is
// linked to that seller. When the new seller's FIRST sale is delivered within the window (default
// 30 days from registration) and its return window has passed with no return or refund, both
// sellers get the bonus (default ৳100) in their vendor wallet. No sale in time = expired.
// The admin switch `referral_system_enabled` turns it off.

const mysql = require('../db/mysqlPool');

const DEFAULT_BONUS_PAISA = 10000; // ৳100 each
const DEFAULT_WINDOW_DAYS = 30;
const DEFAULT_RETURN_WINDOW_DAYS = 7;
const defaultClient = (client) => client || mysql.createQueryClient(mysql.getPool());
const localPhone = (value) => String(value || '').replace(/\D/g, '').slice(-10);

async function getSettings(client = null) {
  const c = defaultClient(client);
  const out = { enabled: true, bonusPaisa: DEFAULT_BONUS_PAISA, windowDays: DEFAULT_WINDOW_DAYS };
  try {
    const rows = await c.queryAll("SELECT setting_key,setting_value FROM settings WHERE setting_key IN ('referral_system_enabled','referral_vendor_bonus_paisa','referral_vendor_window_days')");
    const map = Object.fromEntries(rows.map((r) => [r.setting_key, r.setting_value]));
    if (map.referral_system_enabled === 'off') out.enabled = false;
    const num = (key, fallback) => { const v = String(map[key] ?? '').trim(); return /^\d+$/.test(v) ? Number(v) : fallback; };
    out.bonusPaisa = num('referral_vendor_bonus_paisa', out.bonusPaisa);
    out.windowDays = Math.max(1, num('referral_vendor_window_days', out.windowDays));
  } catch (_e) { /* defaults */ }
  return out;
}

async function getReturnWindowDays(client) {
  const row = await client.queryOne('SELECT return_window_days FROM reseller_commerce_settings WHERE id = 1 LIMIT 1').catch(() => null);
  return row && Number(row.return_window_days) >= 0 ? Number(row.return_window_days) : DEFAULT_RETURN_WINDOW_DAYS;
}

async function knownIdentity(client, vendorId) {
  const v = await client.queryOne('SELECT phone FROM vendors WHERE id=?', [vendorId]);
  const phones = new Set(); const ips = new Set();
  if (v?.phone) phones.add(localPhone(v.phone));
  const logs = await client.queryAll("SELECT ip_address FROM audit_logs WHERE actor_type='vendor' AND actor_id=? AND ip_address<>'' ORDER BY id DESC LIMIT 20", [vendorId]).catch(() => []);
  for (const l of logs) ips.add(String(l.ip_address));
  const refs = await client.queryAll("SELECT signup_ip FROM vendor_referrals WHERE referee_vendor_id=? AND signup_ip<>''", [vendorId]).catch(() => []);
  for (const r of refs) ips.add(String(r.signup_ip));
  phones.delete(''); ips.delete('');
  return { phones, ips };
}

async function attachReferral({ vendorId, code, ip = '', tx = null }) {
  const run = async (client) => {
    const idNum = Number(vendorId);
    const rawCode = String(code || '').trim().toUpperCase();
    if (!Number.isSafeInteger(idNum) || idNum < 1 || rawCode.length < 4 || rawCode.length > 32) return { attached: false, reason: 'no_code' };
    const settings = await getSettings(client);
    if (!settings.enabled) return { attached: false, reason: 'disabled' };
    const ref = await client.queryOne('SELECT code,actor_type,actor_id FROM referral_codes WHERE code=? AND is_active=1 LIMIT 1', [rawCode]);
    if (!ref || ref.actor_type !== 'vendor') return { attached: false, reason: 'not_vendor_code' };
    const referrerId = Number(ref.actor_id);
    if (referrerId === idNum) return { attached: false, reason: 'self' };
    if (await client.queryOne('SELECT id FROM vendor_referrals WHERE referee_vendor_id=? LIMIT 1', [idNum])) return { attached: false, reason: 'already' };
    const referrer = await client.queryOne('SELECT id,status,lifecycle_status FROM vendors WHERE id=?', [referrerId]);
    if (!referrer || Number(referrer.status) !== 1) return { attached: false, reason: 'referrer_unavailable' };
    // Same phone or same registration IP as the referrer is treated as one person.
    const referee = await client.queryOne('SELECT phone FROM vendors WHERE id=?', [idNum]);
    const mine = await knownIdentity(client, referrerId);
    let voidReason = '';
    if (referee?.phone && mine.phones.has(localPhone(referee.phone))) voidReason = 'same_phone';
    else if (ip && mine.ips.has(String(ip))) voidReason = 'same_ip';
    await client.execute(
      `INSERT IGNORE INTO vendor_referrals(referral_code,referrer_vendor_id,referee_vendor_id,signup_ip,status,void_reason,reward_paisa,deadline_at)
       VALUES(?,?,?,?,?,?,?,DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? DAY))`,
      [ref.code, referrerId, idNum, String(ip || '').slice(0, 64), voidReason ? 'void' : 'active', voidReason, settings.bonusPaisa, settings.windowDays]);
    if (!voidReason) await client.execute('UPDATE referral_codes SET conversions_count=conversions_count+1 WHERE code=?', [ref.code]);
    return { attached: !voidReason, reason: voidReason || 'ok' };
  };
  if (tx) return run(tx);
  return mysql.withTransaction(run);
}

async function creditVendorTx(tx, vendorId, amountPaisa, key, referralId) {
  await tx.execute('UPDATE vendors SET balance_paisa = balance_paisa + ? WHERE id = ?', [amountPaisa, vendorId]);
  await tx.execute('INSERT IGNORE INTO vendor_wallets (vendor_id) VALUES (?)', [vendorId]);
  await tx.execute('UPDATE vendor_wallets SET available_balance = available_balance + ? WHERE vendor_id = ?', [amountPaisa, vendorId]);
  await tx.execute(
    `INSERT INTO vendor_transactions (vendor_id, sub_order_id, idempotency_key, transaction_type, amount_paisa, balance_bucket, metadata_json)
     VALUES (?, NULL, ?, 'referral_reward', ?, 'available', ?)`,
    [vendorId, key, amountPaisa, JSON.stringify({ vendorReferralId: referralId })]);
}

// Sales of the new seller that count: delivered inside the window, no return or refund on the
// order, and not bought by the sellers themselves (phone or IP). `matured` = return window over.
async function firstSaleState(client, referral) {
  const days = await getReturnWindowDays(client);
  const rows = await client.queryAll(
    `SELECT so.id,so.delivered_at,o.customer_phone,o.client_ip,(so.delivered_at <= DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? DAY)) AS matured
       FROM vendor_sub_orders so JOIN orders o ON o.id=so.order_id
      WHERE so.vendor_id=? AND so.status='delivered' AND so.delivered_at IS NOT NULL AND so.delivered_at <= ?
        AND NOT EXISTS (SELECT 1 FROM customer_return_requests r WHERE r.order_id=o.id AND r.status NOT IN ('rejected','cancelled','closed','withdrawn'))
        AND NOT EXISTS (SELECT 1 FROM refunds f WHERE f.order_id=o.id AND f.status NOT IN ('rejected','failed','cancelled'))
      ORDER BY so.delivered_at,so.id LIMIT 50`, [days, referral.referee_vendor_id, referral.deadline_at]);
  const a = await knownIdentity(client, referral.referrer_vendor_id);
  const b = await knownIdentity(client, referral.referee_vendor_id);
  let pending = false;
  for (const r of rows) {
    const ph = localPhone(r.customer_phone);
    if (ph && (a.phones.has(ph) || b.phones.has(ph))) continue;
    if (r.client_ip && (a.ips.has(String(r.client_ip)) || b.ips.has(String(r.client_ip)))) continue;
    if (Number(r.matured)) return { qualified: true, pending: false };
    pending = true;
  }
  return { qualified: false, pending };
}

async function evaluateReferralTx(tx, referralId) {
  const referral = await tx.queryOne('SELECT * FROM vendor_referrals WHERE id=? FOR UPDATE', [referralId]);
  if (!referral || referral.status !== 'active') return referral || null;
  const settings = await getSettings(tx);
  if (!settings.enabled) return referral;
  const [referrer, referee] = await Promise.all([
    tx.queryOne('SELECT status FROM vendors WHERE id=?', [referral.referrer_vendor_id]),
    tx.queryOne('SELECT status FROM vendors WHERE id=?', [referral.referee_vendor_id]),
  ]);
  if (!referrer || !referee || Number(referrer.status) !== 1 || Number(referee.status) !== 1) {
    await tx.execute("UPDATE vendor_referrals SET status='void',void_reason='account_unavailable' WHERE id=?", [referral.id]);
    return { ...referral, status: 'void' };
  }
  const state = await firstSaleState(tx, referral);
  if (state.qualified) {
    const amount = Number(referral.reward_paisa);
    if (amount > 0) {
      await creditVendorTx(tx, referral.referee_vendor_id, amount, `vendor-referral:${referral.id}:referee`, referral.id);
      await creditVendorTx(tx, referral.referrer_vendor_id, amount, `vendor-referral:${referral.id}:referrer`, referral.id);
    }
    await tx.execute("UPDATE vendor_referrals SET status='rewarded',rewarded_at=UTC_TIMESTAMP() WHERE id=? AND status='active'", [referral.id]);
    return { ...referral, status: 'rewarded' };
  }
  const past = await tx.queryOne('SELECT (? < UTC_TIMESTAMP()) AS past', [referral.deadline_at]);
  if (Number(past.past) && !state.pending) {
    await tx.execute("UPDATE vendor_referrals SET status='expired',void_reason='no_sale_in_time' WHERE id=? AND status='active'", [referral.id]);
    return { ...referral, status: 'expired' };
  }
  return referral;
}

async function refreshForVendor(vendorId) {
  const ids = await defaultClient().queryAll("SELECT id FROM vendor_referrals WHERE status='active' AND (referee_vendor_id=? OR referrer_vendor_id=?) ORDER BY id LIMIT 100", [Number(vendorId), Number(vendorId)]);
  for (const row of ids) await mysql.withTransaction((tx) => evaluateReferralTx(tx, row.id));
}

async function sweep(limit = 200) {
  const ids = await defaultClient().queryAll("SELECT id FROM vendor_referrals WHERE status='active' ORDER BY updated_at,id LIMIT ?", [limit]);
  for (const row of ids) await mysql.withTransaction((tx) => evaluateReferralTx(tx, row.id));
  return ids.length;
}

async function listForVendor(vendorId) {
  const client = defaultClient();
  await refreshForVendor(vendorId);
  const id = Number(vendorId);
  const rows = await client.queryAll(
    `SELECT r.*,v.shop_name AS referee_shop,(r.deadline_at < UTC_TIMESTAMP()) AS past,GREATEST(0,DATEDIFF(r.deadline_at,UTC_TIMESTAMP())) AS days_left
       FROM vendor_referrals r JOIN vendors v ON v.id=r.referee_vendor_id
      WHERE r.referrer_vendor_id=? AND r.status<>'void' ORDER BY r.id DESC LIMIT 100`, [id]);
  const mine = await client.queryOne("SELECT r.*,(r.deadline_at < UTC_TIMESTAMP()) AS past,GREATEST(0,DATEDIFF(r.deadline_at,UTC_TIMESTAMP())) AS days_left FROM vendor_referrals r WHERE r.referee_vendor_id=? AND r.status<>'void' LIMIT 1", [id]);
  const shape = (r) => ({ id: Number(r.id), shop: r.referee_shop || '', status: r.status, rewardPaisa: Number(r.reward_paisa), daysLeft: Number(r.days_left || 0), deadlineAt: r.deadline_at, rewardedAt: r.rewarded_at, createdAt: r.created_at });
  return { invitees: rows.map(shape), own: mine ? shape(mine) : null };
}

async function adminList(limit = 100) {
  return defaultClient().queryAll(
    `SELECT r.id,r.status,r.void_reason,r.reward_paisa,r.deadline_at,r.rewarded_at,r.created_at,a.shop_name AS referrer_shop,a.phone AS referrer_phone,b.shop_name AS referee_shop,b.phone AS referee_phone
       FROM vendor_referrals r JOIN vendors a ON a.id=r.referrer_vendor_id JOIN vendors b ON b.id=r.referee_vendor_id ORDER BY r.id DESC LIMIT ?`, [Math.min(Number(limit) || 100, 500)]);
}

module.exports = { getSettings, attachReferral, evaluateReferralTx, refreshForVendor, sweep, listForVendor, adminList };
