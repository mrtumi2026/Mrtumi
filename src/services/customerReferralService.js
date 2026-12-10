'use strict';

// Customer referral milestone (MySQL only).
//
// A person who opens a referral link and signs up as a NEW customer is linked to the referrer.
// When that person has finished `threshold` of successful shopping (delivered, return window
// over, no return or refund on the order), both of them get a wallet bonus. Cancelled, failed or
// returned orders never count. Own-code purchases are blocked by customer id, phone and IP.
// The admin switch `referral_customer_enabled` turns the whole thing off.

const mysql = require('../db/mysqlPool');

const DEFAULT_THRESHOLD_PAISA = 200000; // ৳2000
const DEFAULT_REWARD_PAISA = 5000; // ৳50 each
const DEFAULT_RETURN_WINDOW_DAYS = 7;
const BONUS_TX = 'referral_bonus';

const localPhone = (value) => String(value || '').replace(/\D/g, '').slice(-10);
const defaultClient = (client) => client || mysql.createQueryClient(mysql.getPool());

async function getSettings(client = null) {
  const c = defaultClient(client);
  const out = { enabled: true, thresholdPaisa: DEFAULT_THRESHOLD_PAISA, referrerRewardPaisa: DEFAULT_REWARD_PAISA, refereeRewardPaisa: DEFAULT_REWARD_PAISA };
  try {
    const rows = await c.queryAll("SELECT setting_key,setting_value FROM settings WHERE setting_key IN ('referral_customer_enabled','referral_customer_threshold_paisa','referral_customer_referrer_paisa','referral_customer_referee_paisa')");
    const map = Object.fromEntries(rows.map((r) => [r.setting_key, r.setting_value]));
    if (map.referral_customer_enabled === 'off') out.enabled = false;
    const num = (key, fallback) => { const v = String(map[key] ?? '').trim(); return /^\d+$/.test(v) ? Number(v) : fallback; };
    out.thresholdPaisa = num('referral_customer_threshold_paisa', out.thresholdPaisa);
    out.referrerRewardPaisa = num('referral_customer_referrer_paisa', out.referrerRewardPaisa);
    out.refereeRewardPaisa = num('referral_customer_referee_paisa', out.refereeRewardPaisa);
  } catch (_e) { /* defaults */ }
  return out;
}

async function getReturnWindowDays(client) {
  const row = await client.queryOne('SELECT return_window_days FROM reseller_commerce_settings WHERE id = 1 LIMIT 1').catch(() => null);
  return row && Number(row.return_window_days) >= 0 ? Number(row.return_window_days) : DEFAULT_RETURN_WINDOW_DAYS;
}

// Every phone number and IP this person is known by. Used to catch a person ordering for themselves.
async function knownIdentity(client, customerId) {
  const me = await client.queryOne('SELECT phone,last_ip FROM customers WHERE id=?', [customerId]);
  const phones = new Set(); const ips = new Set();
  if (me?.phone) phones.add(localPhone(me.phone));
  if (me?.last_ip) ips.add(String(me.last_ip));
  const orders = await client.queryAll("SELECT customer_phone,client_ip FROM orders WHERE customer_id=? ORDER BY id DESC LIMIT 200", [customerId]);
  for (const o of orders) {
    if (o.customer_phone) phones.add(localPhone(o.customer_phone));
    if (o.client_ip) ips.add(String(o.client_ip));
  }
  const accepted = await client.queryAll("SELECT evidence_json FROM customer_policy_acceptances WHERE customer_id=? ORDER BY id DESC LIMIT 5", [customerId]).catch(() => []);
  for (const a of accepted) {
    try { const ip = JSON.parse(a.evidence_json || '{}').ip; if (ip) ips.add(String(ip)); } catch (_e) { /* ignore */ }
  }
  phones.delete(''); ips.delete('');
  return { phones, ips };
}

// Called when a new customer account exists and a referral code was remembered for them.
// Safe to call twice: the referee can only ever be linked once.
async function attachReferral({ customerId, code, phone = '', ip = '', exceptOrderId = null, tx = null }) {
  const run = async (client) => {
    const idNum = Number(customerId);
    const rawCode = String(code || '').trim().toUpperCase();
    if (!Number.isSafeInteger(idNum) || idNum < 1 || rawCode.length < 4 || rawCode.length > 32) return { attached: false, reason: 'no_code' };
    const settings = await getSettings(client);
    if (!settings.enabled) return { attached: false, reason: 'disabled' };
    const ref = await client.queryOne("SELECT code,actor_type,actor_id FROM referral_codes WHERE code=? AND is_active=1 LIMIT 1", [rawCode]);
    if (!ref || ref.actor_type !== 'customer') return { attached: false, reason: 'not_customer_code' };
    const referrerId = Number(ref.actor_id);
    if (referrerId === idNum) return { attached: false, reason: 'self' };
    if (await client.queryOne('SELECT id FROM customer_referrals WHERE referee_customer_id=? LIMIT 1', [idNum])) return { attached: false, reason: 'already' };
    // Only a customer who has not shopped yet counts as new.
    const prior = await client.queryOne('SELECT COUNT(*) AS n FROM orders WHERE customer_id=? AND (? IS NULL OR id<>?)', [idNum, exceptOrderId, exceptOrderId]);
    if (Number(prior?.n || 0) > 0) return { attached: false, reason: 'not_new' };
    const referrer = await client.queryOne('SELECT id,status,is_blocked FROM customers WHERE id=?', [referrerId]);
    if (!referrer || Number(referrer.status) !== 1 || Number(referrer.is_blocked) === 1) return { attached: false, reason: 'referrer_unavailable' };
    const me = await client.queryOne('SELECT phone FROM customers WHERE id=?', [idNum]);
    const refereePhone = String(phone || me?.phone || '');
    const mine = await knownIdentity(client, referrerId);
    let voidReason = '';
    if (localPhone(refereePhone) && mine.phones.has(localPhone(refereePhone))) voidReason = 'same_phone';
    else if (ip && mine.ips.has(String(ip))) voidReason = 'same_ip';
    await client.execute(
      `INSERT IGNORE INTO customer_referrals(referral_code,referrer_customer_id,referee_customer_id,referee_phone,signup_ip,status,void_reason,threshold_paisa,referrer_reward_paisa,referee_reward_paisa)
       VALUES(?,?,?,?,?,?,?,?,?,?)`,
      [ref.code, referrerId, idNum, refereePhone.slice(0, 32), String(ip || '').slice(0, 64), voidReason ? 'void' : 'active', voidReason,
        settings.thresholdPaisa, settings.referrerRewardPaisa, settings.refereeRewardPaisa]);
    if (!voidReason) await client.execute('UPDATE referral_codes SET conversions_count=conversions_count+1 WHERE code=?', [ref.code]);
    return { attached: !voidReason, reason: voidReason || 'ok' };
  };
  if (tx) return run(tx);
  return mysql.withTransaction(run);
}

// Money counted toward the milestone: delivered orders whose return window is over and that have
// no return or refund. Orders that look like the referrer ordering for themselves are skipped.
async function qualifiedPaisa(client, referral, referrerIdentity) {
  const days = await getReturnWindowDays(client);
  const rows = await client.queryAll(
    `SELECT o.id,o.subtotal_paisa,o.discount_paisa,o.customer_phone,o.client_ip
       FROM orders o
      WHERE o.customer_id=? AND o.order_status='delivered'
        AND (SELECT MIN(h.created_at) FROM order_status_history h WHERE h.order_id=o.id AND h.to_status='delivered') <= DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? DAY)
        AND NOT EXISTS (SELECT 1 FROM customer_return_requests r WHERE r.order_id=o.id AND r.status NOT IN ('rejected','cancelled','closed','withdrawn'))
        AND NOT EXISTS (SELECT 1 FROM refunds f WHERE f.order_id=o.id AND f.status NOT IN ('rejected','failed','cancelled'))`,
    [referral.referee_customer_id, days]);
  let sum = 0;
  for (const o of rows) {
    if (localPhone(o.customer_phone) && referrerIdentity.phones.has(localPhone(o.customer_phone))) continue;
    if (o.client_ip && referrerIdentity.ips.has(String(o.client_ip))) continue;
    sum += Math.max(0, Number(o.subtotal_paisa || 0) - Number(o.discount_paisa || 0));
  }
  return sum;
}

async function creditWalletTx(tx, customerId, amountPaisa, reference, note) {
  await tx.execute('INSERT IGNORE INTO customer_wallets(customer_id) VALUES(?)', [customerId]);
  const wallet = await tx.queryOne('SELECT balance_paisa,points_balance FROM customer_wallets WHERE customer_id=? FOR UPDATE', [customerId]);
  const after = Number(wallet.balance_paisa) + amountPaisa;
  await tx.execute('UPDATE customer_wallets SET balance_paisa=?,lifetime_earned_paisa=lifetime_earned_paisa+? WHERE customer_id=?', [after, amountPaisa, customerId]);
  await tx.execute(
    `INSERT INTO customer_wallet_transactions(customer_id,tx_type,amount_paisa,points,balance_after_paisa,points_after,reference_id,note) VALUES(?,?,?,0,?,?,?,?)`,
    [customerId, BONUS_TX, amountPaisa, after, Number(wallet.points_balance || 0), reference, note]);
}

// Re-checks one referral and pays both wallets once the milestone is reached.
async function evaluateReferralTx(tx, referralId) {
  const referral = await tx.queryOne('SELECT * FROM customer_referrals WHERE id=? FOR UPDATE', [referralId]);
  if (!referral || referral.status !== 'active') return referral || null;
  const settings = await getSettings(tx);
  if (!settings.enabled) return referral;
  const referrer = await tx.queryOne('SELECT id,status,is_blocked FROM customers WHERE id=?', [referral.referrer_customer_id]);
  if (!referrer || Number(referrer.status) !== 1 || Number(referrer.is_blocked) === 1) {
    await tx.execute("UPDATE customer_referrals SET status='void',void_reason='referrer_unavailable' WHERE id=?", [referral.id]);
    return { ...referral, status: 'void', void_reason: 'referrer_unavailable' };
  }
  const identity = await knownIdentity(tx, referral.referrer_customer_id);
  const qualified = await qualifiedPaisa(tx, referral, identity);
  if (qualified !== Number(referral.qualified_paisa)) {
    await tx.execute('UPDATE customer_referrals SET qualified_paisa=? WHERE id=?', [qualified, referral.id]);
  }
  if (qualified < Number(referral.threshold_paisa)) return { ...referral, qualified_paisa: qualified };
  const note = 'Referral bonus';
  if (Number(referral.referee_reward_paisa) > 0) await creditWalletTx(tx, referral.referee_customer_id, Number(referral.referee_reward_paisa), `referral:${referral.id}:referee`, note);
  if (Number(referral.referrer_reward_paisa) > 0) await creditWalletTx(tx, referral.referrer_customer_id, Number(referral.referrer_reward_paisa), `referral:${referral.id}:referrer`, note);
  await tx.execute("UPDATE customer_referrals SET status='rewarded',qualified_paisa=?,rewarded_at=UTC_TIMESTAMP() WHERE id=? AND status='active'", [qualified, referral.id]);
  return { ...referral, status: 'rewarded', qualified_paisa: qualified };
}

// Evaluates every still-active referral where this customer is the referee or the referrer.
async function refreshForCustomer(customerId) {
  const idNum = Number(customerId);
  if (!Number.isSafeInteger(idNum) || idNum < 1) return;
  const pool = defaultClient();
  const ids = await pool.queryAll("SELECT id FROM customer_referrals WHERE status='active' AND (referee_customer_id=? OR referrer_customer_id=?) ORDER BY id LIMIT 100", [idNum, idNum]);
  for (const row of ids) await mysql.withTransaction((tx) => evaluateReferralTx(tx, row.id));
}

const maskPhone = (phone) => { const p = String(phone || ''); return p.length > 6 ? `${p.slice(0, 3)}****${p.slice(-3)}` : '****'; };

// What the new customer sees in their wallet: how much more shopping earns the bonus.
async function getRefereeProgress(customerId) {
  const client = defaultClient();
  await refreshForCustomer(customerId);
  const row = await client.queryOne('SELECT * FROM customer_referrals WHERE referee_customer_id=? LIMIT 1', [Number(customerId)]);
  const settings = await getSettings(client);
  if (!row || row.status === 'void' || !settings.enabled) return null;
  const threshold = Number(row.threshold_paisa);
  const qualified = Number(row.qualified_paisa);
  return {
    status: row.status, thresholdPaisa: threshold, qualifiedPaisa: qualified,
    remainingPaisa: Math.max(0, threshold - qualified), rewardPaisa: Number(row.referee_reward_paisa),
    percent: threshold > 0 ? Math.min(100, Math.floor((qualified * 100) / threshold)) : 100,
    returnWindowDays: await getReturnWindowDays(client),
  };
}

// What the referrer sees: each invited person, how far they are, and how much is still needed.
async function listReferrerProgress(customerId) {
  const client = defaultClient();
  await refreshForCustomer(customerId);
  const rows = await client.queryAll(
    `SELECT r.*,c.name AS referee_name FROM customer_referrals r JOIN customers c ON c.id=r.referee_customer_id
      WHERE r.referrer_customer_id=? AND r.status<>'void' ORDER BY r.id DESC LIMIT 100`, [Number(customerId)]);
  return rows.map((r) => ({
    id: Number(r.id), name: String(r.referee_name || '').split(' ')[0] || '—', phoneMasked: maskPhone(r.referee_phone), status: r.status,
    thresholdPaisa: Number(r.threshold_paisa), qualifiedPaisa: Number(r.qualified_paisa),
    remainingPaisa: Math.max(0, Number(r.threshold_paisa) - Number(r.qualified_paisa)),
    percent: Number(r.threshold_paisa) > 0 ? Math.min(100, Math.floor((Number(r.qualified_paisa) * 100) / Number(r.threshold_paisa))) : 100,
    rewardPaisa: Number(r.referrer_reward_paisa), createdAt: r.created_at, rewardedAt: r.rewarded_at,
  }));
}

async function adminList(limit = 100) {
  return defaultClient().queryAll(
    `SELECT r.id,r.referral_code,r.status,r.void_reason,r.qualified_paisa,r.threshold_paisa,r.referrer_reward_paisa,r.referee_reward_paisa,r.created_at,r.rewarded_at,
            a.name AS referrer_name,a.phone AS referrer_phone,b.name AS referee_name,b.phone AS referee_phone
       FROM customer_referrals r JOIN customers a ON a.id=r.referrer_customer_id JOIN customers b ON b.id=r.referee_customer_id
      ORDER BY r.id DESC LIMIT ?`, [Math.min(Number(limit) || 100, 500)]);
}

module.exports = { getSettings, attachReferral, evaluateReferralTx, refreshForCustomer, getRefereeProgress, listReferrerProgress, adminList, qualifiedPaisa, BONUS_TX };
