'use strict';

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { env } = require('../config/env');
const { TEAM_ENABLED_KEY, TEAM_RATE_KEY, shareOf, retailPaisa } = require('./commissionRules');
const { normalizeBdPhone } = require('../utils/validator');
const { ValidationError, ConflictError } = require('../utils/errors');
const { logger } = require('../utils/logger');
const sqliteDb = require('../db/database');
const { getPool, createQueryClient } = require('../db/mysqlPool');

const DEFAULT_TEAM_RATE_BPS = 100;

function isMysql() {
  return env.db.client === 'mysql';
}

let sqliteTablesEnsured = false;
function ensureSqliteTables() {
  if (isMysql() || sqliteTablesEnsured) return;
  try {
    sqliteDb.exec(`
      CREATE TABLE IF NOT EXISTS affiliates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        affiliate_code TEXT UNIQUE NOT NULL,
        parent_affiliate_id INTEGER DEFAULT NULL,
        name TEXT NOT NULL,
        phone TEXT UNIQUE NOT NULL,
        email TEXT DEFAULT NULL,
        password_hash TEXT NOT NULL,
        commission_rate_bps INTEGER NOT NULL DEFAULT 500,
        tier2_commission_rate_bps INTEGER NOT NULL DEFAULT 100,
        balance_paisa INTEGER NOT NULL DEFAULT 0,
        pending_balance_paisa INTEGER NOT NULL DEFAULT 0,
        lifetime_earnings_paisa INTEGER NOT NULL DEFAULT 0,
        payout_method TEXT NOT NULL DEFAULT 'bKash',
        payout_account TEXT NOT NULL DEFAULT '',
        status INTEGER NOT NULL DEFAULT 1,
        created_at TEXT DEFAULT (datetime('now', 'localtime')),
        updated_at TEXT DEFAULT (datetime('now', 'localtime'))
      );
      CREATE TABLE IF NOT EXISTS affiliate_links (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        affiliate_id INTEGER NOT NULL,
        target_type TEXT NOT NULL DEFAULT 'storefront',
        target_id TEXT DEFAULT NULL,
        target_url TEXT NOT NULL,
        clicks_count INTEGER NOT NULL DEFAULT 0,
        conversions_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now', 'localtime'))
      );
      CREATE TABLE IF NOT EXISTS affiliate_commissions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        affiliate_id INTEGER NOT NULL,
        order_id INTEGER NOT NULL,
        tier INTEGER NOT NULL DEFAULT 1,
        sale_amount_paisa INTEGER NOT NULL DEFAULT 0,
        rate_bps INTEGER NOT NULL DEFAULT 500,
        commission_paisa INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending',
        approved_at TEXT DEFAULT NULL,
        created_at TEXT DEFAULT (datetime('now', 'localtime'))
      );
      CREATE TABLE IF NOT EXISTS affiliate_withdrawals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        affiliate_id INTEGER NOT NULL,
        amount_paisa INTEGER NOT NULL,
        payout_method TEXT NOT NULL,
        payout_account TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        admin_note TEXT NOT NULL DEFAULT '',
        processed_at TEXT DEFAULT NULL,
        created_at TEXT DEFAULT (datetime('now', 'localtime'))
      );
    `);
    sqliteTablesEnsured = true;
  } catch (_e) {}
}

function getClient(tx = null) {
  if (tx) return tx;
  if (isMysql()) return createQueryClient(getPool());
  ensureSqliteTables();
  return sqliteDb;
}

function generateCode() {
  const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `AFF-${rand}`;
}

// affiliates.status: 1 active, 0 disabled by the admin, 2 waiting for the admin to approve it.
// Every earning, sign-in and withdrawal check asks for status = 1, so a waiting account can do none of them.
const AFFILIATE_PENDING = 2;

async function registerAffiliate({
  name,
  phone,
  email = '',
  password,
  payout_method = 'bKash',
  payout_account = '',
  parent_code = '',
  ip = '',
}) {
  const client = getClient();
  const cleanPhone = normalizeBdPhone(phone);
  if (!cleanPhone) throw new ValidationError('সঠিক ১১ ডিজিটের মোবাইল নম্বর দিন।');
  if (!name || name.trim().length < 2) throw new ValidationError('আপনার পূর্ণ নাম লিখুন।');
  if (!password || password.length < 10 || Buffer.byteLength(password, 'utf8') > 72) throw new ValidationError('পাসওয়ার্ড ১০ থেকে ৭২ অক্ষরের হতে হবে।');

  // Check unique phone
  let existing = null;
  if (isMysql()) {
    existing = await client.queryOne('SELECT id FROM affiliates WHERE phone = ? LIMIT 1', [cleanPhone]);
  } else {
    existing = client.get('SELECT id FROM affiliates WHERE phone = ? LIMIT 1', cleanPhone);
  }
  if (existing) throw new ConflictError('এই মোবাইল নম্বর দিয়ে ইতিমধ্যে একটি এফিলিয়েট অ্যাকাউন্ট তৈরি করা আছে।');

  // Check parent affiliate for multi-tier
  let parentAffiliateId = null;
  if (parent_code && typeof parent_code === 'string') {
    const parentCodeClean = parent_code.trim().toUpperCase();
    let parentRow = null;
    if (isMysql()) {
      parentRow = await client.queryOne('SELECT id FROM affiliates WHERE affiliate_code = ? LIMIT 1', [parentCodeClean]);
    } else {
      parentRow = client.get('SELECT id FROM affiliates WHERE affiliate_code = ? LIMIT 1', parentCodeClean);
    }
    if (parentRow) parentAffiliateId = Number(parentRow.id);
  }

  const hash = bcrypt.hashSync(password, 12);
  let code = generateCode();

  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      if (isMysql()) {
        const res = await client.execute(
          `INSERT INTO affiliates 
           (affiliate_code, parent_affiliate_id, name, phone, email, password_hash, commission_rate_bps, tier2_commission_rate_bps, balance_paisa, pending_balance_paisa, lifetime_earnings_paisa, payout_method, payout_account, signup_ip, status)
           VALUES (?, ?, ?, ?, ?, ?, 500, 100, 0, 0, 0, ?, ?, ?, ${AFFILIATE_PENDING})`,
          [code, parentAffiliateId, name.trim(), cleanPhone, email.trim(), hash, payout_method, payout_account || cleanPhone, String(ip || '').slice(0, 64)]
        );
        return { id: Number(res.insertId), affiliate_code: code, name: name.trim(), phone: cleanPhone };
      } else {
        const res = client.run(
          `INSERT INTO affiliates 
           (affiliate_code, parent_affiliate_id, name, phone, email, password_hash, commission_rate_bps, tier2_commission_rate_bps, balance_paisa, pending_balance_paisa, lifetime_earnings_paisa, payout_method, payout_account, status)
           VALUES (?, ?, ?, ?, ?, ?, 500, 100, 0, 0, 0, ?, ?, ${AFFILIATE_PENDING})`,
          code, parentAffiliateId, name.trim(), cleanPhone, email.trim(), hash, payout_method, payout_account || cleanPhone
        );
        return { id: Number(res.lastInsertRowid), affiliate_code: code, name: name.trim(), phone: cleanPhone };
      }
    } catch (err) {
      if (err.message && err.message.includes('affiliate_code')) {
        code = `${generateCode()}${crypto.randomInt(10, 99)}`;
      } else {
        throw err;
      }
    }
  }
}

async function authenticateAffiliate(identifier, password, ip = '') {
  if (!identifier || !password) return null;
  const client = getClient();
  const idStr = String(identifier).trim();
  const phoneClean = normalizeBdPhone(idStr);

  let aff = null;
  if (isMysql()) {
    aff = await client.queryOne(
      'SELECT * FROM affiliates WHERE (phone = ? OR email = ? OR affiliate_code = ?) AND status IN (1, 2) ORDER BY status LIMIT 1',
      [phoneClean || idStr, idStr, idStr.toUpperCase()]
    );
  } else {
    aff = client.get(
      'SELECT * FROM affiliates WHERE (phone = ? OR email = ? OR affiliate_code = ?) AND status IN (1, 2) ORDER BY status LIMIT 1',
      phoneClean || idStr, idStr, idStr.toUpperCase()
    );
  }

  if (!aff || !aff.password_hash) return null;
  const ok = await bcrypt.compare(password, aff.password_hash);
  if (!ok) return null;
  // Told only to someone who has just proved the password. No account details are returned.
  if (Number(aff.status) === AFFILIATE_PENDING) return { pendingApproval: true };
  if (isMysql() && ip) await client.execute('UPDATE affiliates SET last_login_ip = ? WHERE id = ?', [String(ip).slice(0, 64), Number(aff.id)]);

  return {
    id: Number(aff.id),
    affiliate_code: aff.affiliate_code,
    name: aff.name,
    phone: aff.phone,
    email: aff.email,
    commission_rate_bps: Number(aff.commission_rate_bps || 500),
    tier2_commission_rate_bps: Number(aff.tier2_commission_rate_bps || 100),
    balance_paisa: Number(aff.balance_paisa || 0),
    pending_balance_paisa: Number(aff.pending_balance_paisa || 0),
    lifetime_earnings_paisa: Number(aff.lifetime_earnings_paisa || 0),
    payout_method: aff.payout_method,
    payout_account: aff.payout_account,
  };
}

async function getAffiliateById(id) {
  const client = getClient();
  const idNum = Number(id);
  if (!Number.isSafeInteger(idNum) || idNum < 1) return null;

  if (isMysql()) {
    return client.queryOne('SELECT * FROM affiliates WHERE id = ? LIMIT 1', [idNum]);
  }
  return client.get('SELECT * FROM affiliates WHERE id = ? LIMIT 1', idNum);
}

async function createAffiliateLink(affiliateId, { targetUrl, targetType = 'storefront', targetId = null }, baseUrl = 'https://mrtumi.com') {
  const client = getClient();
  const aff = await getAffiliateById(affiliateId);
  if (!aff) throw new ValidationError('Affiliate not found');

  const origin = baseUrl ? baseUrl.replace(/\/+$/, '') : 'https://mrtumi.com';
  let cleanUrl = targetUrl ? targetUrl.trim() : origin;
  if (!cleanUrl.startsWith('http://') && !cleanUrl.startsWith('https://')) {
    cleanUrl = `${origin}${cleanUrl.startsWith('/') ? '' : '/'}${cleanUrl}`;
  }

  const urlObj = new URL(cleanUrl);
  urlObj.searchParams.set('aff', aff.affiliate_code);
  const finalAffUrl = urlObj.toString();

  if (isMysql()) {
    const res = await client.execute(
      'INSERT INTO affiliate_links (affiliate_id, target_type, target_id, target_url, clicks_count, conversions_count) VALUES (?, ?, ?, ?, 0, 0)',
      [Number(affiliateId), targetType, targetId, finalAffUrl]
    );
    return { id: Number(res.insertId), affiliate_code: aff.affiliate_code, target_url: finalAffUrl, clicks_count: 0, conversions_count: 0 };
  } else {
    const res = client.run(
      'INSERT INTO affiliate_links (affiliate_id, target_type, target_id, target_url, clicks_count, conversions_count) VALUES (?, ?, ?, ?, 0, 0)',
      Number(affiliateId), targetType, targetId, finalAffUrl
    );
    return { id: Number(res.lastInsertRowid), affiliate_code: aff.affiliate_code, target_url: finalAffUrl, clicks_count: 0, conversions_count: 0 };
  }
}

function trackClick(rawAffCode) {
  if (!rawAffCode || typeof rawAffCode !== 'string') return;
  const affCode = rawAffCode.trim().toUpperCase();

  setImmediate(async () => {
    try {
      const client = getClient();
      if (isMysql()) {
        await client.execute(
          'UPDATE affiliate_links SET clicks_count = clicks_count + 1 WHERE target_url LIKE ?',
          [`%aff=${affCode}%`]
        );
      } else {
        client.run(
          'UPDATE affiliate_links SET clicks_count = clicks_count + 1 WHERE target_url LIKE ?',
          `%aff=${affCode}%`
        );
      }
    } catch (_e) {}
  });
}

// The 1% style team bonus is off unless the administrator switches it on; its rate is a setting
// and the shop pays it.
async function getTeamSettings(tx = null) {
  const client = getClient(tx);
  // The local SQLite schema names the settings columns differently.
  const rows = isMysql()
    ? await client.queryAll('SELECT setting_key,setting_value FROM settings WHERE setting_key IN (?,?)', [TEAM_ENABLED_KEY, TEAM_RATE_KEY])
    : client.all('SELECT key AS setting_key,value AS setting_value FROM settings WHERE key IN (?,?)', TEAM_ENABLED_KEY, TEAM_RATE_KEY);
  const values = Object.fromEntries(rows.map((row) => [row.setting_key, row.setting_value]));
  const rate = Number(values[TEAM_RATE_KEY] ?? DEFAULT_TEAM_RATE_BPS);
  return {
    enabled: values[TEAM_ENABLED_KEY] === 'on',
    rateBps: Number.isSafeInteger(rate) && rate >= 0 && rate <= 10000 ? rate : DEFAULT_TEAM_RATE_BPS,
  };
}

// Looked up before the order lines are saved, because the vendor's share of each line depends on
// whether an affiliate sent this order. Buying through your own link earns nothing.
async function findAffiliateForOrder(affiliateCode, { buyerPhone = '', buyerIp = '', tx = null } = {}) {
  const code = String(affiliateCode || '').trim().toUpperCase();
  if (!code || code.length > 64) return null;
  const client = getClient(tx);
  const sql = isMysql()
    ? 'SELECT id,affiliate_code,phone,parent_affiliate_id,signup_ip,last_login_ip FROM affiliates WHERE affiliate_code = ? AND status = 1 LIMIT 1'
    : 'SELECT id,affiliate_code,phone,parent_affiliate_id FROM affiliates WHERE affiliate_code = ? AND status = 1 LIMIT 1';
  const row = isMysql() ? await client.queryOne(sql, [code]) : client.get(sql, code);
  if (!row) return null;
  if (buyerPhone && normalizeBdPhone(row.phone) === buyerPhone) return null;
  // Buying from the same connection the affiliate signed up or signed in from counts as buying through your own link.
  const ip = String(buyerIp || '').trim();
  if (ip && (ip === row.signup_ip || ip === row.last_login_ip)) return null;
  return row;
}

/**
 * Record the pending commission of an order. `basePaisa` is the product value (after coupon) of the
 * lines that offer a commission and `commissionPaisa` is the exact sum of the lines' commissions.
 */
async function recordOrderAffiliatePending({ orderId, affiliate, basePaisa = 0, commissionPaisa = 0, tx = null }) {
  if (!affiliate || !orderId) return null;
  const client = getClient(tx);
  const base = Number(basePaisa || 0);
  const amount = Number(commissionPaisa || 0);
  const run = async (sql, params) => (isMysql() ? client.execute(sql, params) : client.run(sql, ...params));

  await run('UPDATE orders SET affiliate_code = ? WHERE id = ?', [affiliate.affiliate_code, Number(orderId)]);
  if (base <= 0 || amount <= 0) return { success: true, tier1CommissionPaisa: 0, tier2CommissionPaisa: 0 };

  const addPending = async (affiliateId, tier, rateBps, commission) => {
    await run(
      `INSERT INTO affiliate_commissions (affiliate_id, order_id, tier, sale_amount_paisa, rate_bps, commission_paisa, status)
       VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
      [affiliateId, Number(orderId), tier, base, rateBps, commission]
    );
    await run('UPDATE affiliates SET pending_balance_paisa = pending_balance_paisa + ? WHERE id = ?', [commission, affiliateId]);
  };

  // Products can carry different rates, so the stored rate is the average for this order.
  await addPending(Number(affiliate.id), 1, Math.round((amount * 10000) / base), amount);
  await run('UPDATE affiliate_links SET conversions_count = conversions_count + 1 WHERE affiliate_id = ?' + (isMysql() ? ' LIMIT 1' : ''), [Number(affiliate.id)]);

  let teamCommission = 0;
  const team = await getTeamSettings(tx);
  if (team.enabled && affiliate.parent_affiliate_id) {
    const sql = 'SELECT id FROM affiliates WHERE id = ? AND status = 1 LIMIT 1';
    const parent = isMysql()
      ? await client.queryOne(sql, [affiliate.parent_affiliate_id])
      : client.get(sql, affiliate.parent_affiliate_id);
    teamCommission = parent ? shareOf(base, team.rateBps) : 0;
    if (teamCommission > 0) await addPending(Number(parent.id), 2, team.rateBps, teamCommission);
  }

  return { success: true, tier1CommissionPaisa: amount, tier2CommissionPaisa: teamCommission };
}

/**
 * Approve & credit commissions when order is delivered
 */
// Development-only SQLite path: pays the commission at delivery.
async function creditCommissionsNow(orderId, tx = null) {
  const client = getClient(tx);
  const idNum = Number(orderId);
  if (!idNum) return;

  let commissions = [];
  if (isMysql()) {
    commissions = await client.queryAll(
      "SELECT * FROM affiliate_commissions WHERE order_id = ? AND status = 'pending' FOR UPDATE",
      [idNum]
    );
  } else {
    commissions = client.all(
      "SELECT * FROM affiliate_commissions WHERE order_id = ? AND status = 'pending'",
      idNum
    );
  }

  for (const c of commissions) {
    const amt = Number(c.commission_paisa || 0);
    const affId = Number(c.affiliate_id);

    if (isMysql()) {
      await client.execute(
        `UPDATE affiliates SET 
           balance_paisa = balance_paisa + ?,
           pending_balance_paisa = GREATEST(0, pending_balance_paisa - ?),
           lifetime_earnings_paisa = lifetime_earnings_paisa + ?
         WHERE id = ?`,
        [amt, amt, amt, affId]
      );
      await client.execute(
        "UPDATE affiliate_commissions SET status = 'approved', approved_at = UTC_TIMESTAMP() WHERE id = ?",
        [c.id]
      );
    } else {
      client.run(
        `UPDATE affiliates SET 
           balance_paisa = balance_paisa + ?,
           pending_balance_paisa = MAX(0, pending_balance_paisa - ?),
           lifetime_earnings_paisa = lifetime_earnings_paisa + ?
         WHERE id = ?`,
        amt, amt, amt, affId
      );
      client.run(
        "UPDATE affiliate_commissions SET status = 'approved', approved_at = datetime('now', 'localtime') WHERE id = ?",
        c.id
      );
    }
  }

  logger.info('Affiliate commissions credited', { orderId: idNum, count: commissions.length });
}

/**
 * Reject commissions when order is cancelled or returned
 */
async function creditOrderAffiliateCommission(orderId, tx = null) {
  // Delivery does not pay the commission yet: it waits out the return window (see releaseMaturedCommissions).
  const client = getClient(tx);
  const idNum = Number(orderId);
  if (!idNum) return;
  // The local SQLite copy used for development keeps the old behavior: it pays at delivery.
  if (!isMysql()) return creditCommissionsNow(orderId, tx);
  if (isMysql()) {
    await client.execute("UPDATE affiliate_commissions SET status = 'delivered', delivered_at = UTC_TIMESTAMP() WHERE order_id = ? AND status = 'pending'", [idNum]);
  } else {
    client.run("UPDATE affiliate_commissions SET status = 'delivered', delivered_at = datetime('now','localtime') WHERE order_id = ? AND status = 'pending'", idNum);
  }
  logger.info('Affiliate commissions on hold after delivery', { orderId: idNum });
}

const DEFAULT_RETURN_WINDOW_DAYS = 7;

async function getReturnWindowDays(client) {
  const row = await client.queryOne('SELECT return_window_days FROM reseller_commerce_settings WHERE id = 1 LIMIT 1').catch(() => null);
  return row ? Number(row.return_window_days) : DEFAULT_RETURN_WINDOW_DAYS;
}

// Moves delivered commissions whose return window has passed into the withdrawable balance.
// An open return or refund keeps the money waiting; a finished return has already reduced the commission.
async function releaseMaturedCommissions({ affiliateId = null, tx = null } = {}) {
  if (!isMysql()) return { released: 0, cancelled: 0 };
  const run = async (client) => {
    const windowDays = await getReturnWindowDays(client);
    const params = [windowDays];
    let scope = '';
    if (affiliateId) { scope = ' AND c.affiliate_id = ?'; params.push(Number(affiliateId)); }
    const due = await client.queryAll(
      `SELECT c.id,c.affiliate_id,c.commission_paisa,c.order_id FROM affiliate_commissions c
        WHERE c.status = 'delivered'
          AND c.delivered_at <= DATE_SUB(UTC_TIMESTAMP(), INTERVAL (CASE WHEN EXISTS (SELECT 1 FROM orders dgo WHERE dgo.id=c.order_id AND dgo.fulfilment_type='digital') THEN 3 ELSE ? END) DAY)${scope}
        ORDER BY c.id LIMIT 200 FOR UPDATE`, params);
    let released = 0; let cancelled = 0;
    for (const c of due) {
      const open = await client.queryOne("SELECT id FROM customer_return_requests WHERE order_id = ? AND status IN ('requested','approved','escalated') LIMIT 1", [c.order_id]);
      if (open) continue;
      // An unanswered replacement request on a digital order keeps the commission waiting too.
      const replacementOpen = await client.queryOne("SELECT id FROM digital_replacements WHERE order_id = ? AND status IN ('requested','overdue') LIMIT 1", [c.order_id]);
      if (replacementOpen) continue;
      // A return or refund that already finished has reduced this commission (see returnReversalService); a refund still being decided keeps it waiting.
      const refundOpen = await client.queryOne("SELECT id FROM refunds WHERE order_id = ? AND status IN ('requested','pending','processing') LIMIT 1", [c.order_id]);
      if (refundOpen) continue;
      const amt = Number(c.commission_paisa || 0);
      if (amt <= 0) {
        await client.execute("UPDATE affiliate_commissions SET status = 'rejected' WHERE id = ? AND status = 'delivered'", [c.id]);
        cancelled += 1;
        continue;
      }
      await client.execute(
        `UPDATE affiliates SET balance_paisa = balance_paisa + ?, pending_balance_paisa = GREATEST(0, pending_balance_paisa - ?),
           lifetime_earnings_paisa = lifetime_earnings_paisa + ? WHERE id = ?`, [amt, amt, amt, c.affiliate_id]);
      await client.execute("UPDATE affiliate_commissions SET status = 'approved', approved_at = UTC_TIMESTAMP() WHERE id = ? AND status = 'delivered'", [c.id]);
      released += 1;
    }
    return { released, cancelled };
  };
  if (tx) return run(tx);
  return require('../db/mysqlPool').withTransaction(run);
}

async function cancelOrderAffiliateCommission(orderId, tx = null) {
  const client = getClient(tx);
  const idNum = Number(orderId);
  if (!idNum) return;

  let commissions = [];
  if (isMysql()) {
    commissions = await client.queryAll(
      "SELECT * FROM affiliate_commissions WHERE order_id = ? AND status IN ('pending','delivered')",
      [idNum]
    );
  } else {
    commissions = client.all(
      "SELECT * FROM affiliate_commissions WHERE order_id = ? AND status IN ('pending','delivered')",
      idNum
    );
  }

  for (const c of commissions) {
    const amt = Number(c.commission_paisa || 0);
    const affId = Number(c.affiliate_id);

    if (isMysql()) {
      await client.execute(
        'UPDATE affiliates SET pending_balance_paisa = GREATEST(0, pending_balance_paisa - ?) WHERE id = ?',
        [amt, affId]
      );
      await client.execute("UPDATE affiliate_commissions SET status = 'rejected' WHERE id = ?", [c.id]);
    } else {
      client.run(
        'UPDATE affiliates SET pending_balance_paisa = MAX(0, pending_balance_paisa - ?) WHERE id = ?',
        amt, affId
      );
      client.run("UPDATE affiliate_commissions SET status = 'rejected' WHERE id = ?", c.id);
    }
  }
}

/**
 * Submit withdrawal request
 */
async function requestWithdrawal(affiliateId, { amountPaisa, payoutMethod, payoutAccount }) {
  const client = getClient();
  const idNum = Number(affiliateId);
  const amt = Number(amountPaisa);

  if (!Number.isSafeInteger(amt) || amt < 50000) {
    throw new ValidationError('উত্তোলনের সর্বনিম্ন পরিমাণ ৫০০ টাকা।');
  }

  await releaseMaturedCommissions({ affiliateId: idNum });
  const aff = await getAffiliateById(idNum);
  if (!aff || Number(aff.balance_paisa) < amt) {
    throw new ValidationError('আপনার ওয়ালেটে পর্যাপ্ত পরিমাণ ব্যালেন্স নেই।');
  }

  const method = payoutMethod || aff.payout_method || 'bKash';
  const account = payoutAccount || aff.payout_account || aff.phone;

  if (isMysql()) {
    // Deduct and record together; the balance condition stops two parallel requests overdrawing.
    const res = await require('../db/mysqlPool').withTransaction(async (tx) => {
      const debit = await tx.execute(
        'UPDATE affiliates SET balance_paisa = balance_paisa - ? WHERE id = ? AND status = 1 AND balance_paisa >= ?',
        [amt, idNum, amt]
      );
      if (debit.affectedRows !== 1) throw new ValidationError('আপনার ওয়ালেটে পর্যাপ্ত পরিমাণ ব্যালেন্স নেই।');
      return tx.execute(
        "INSERT INTO affiliate_withdrawals (affiliate_id, amount_paisa, payout_method, payout_account, status) VALUES (?, ?, ?, ?, 'pending')",
        [idNum, amt, method, account]
      );
    });
    return { id: Number(res.insertId), amountPaisa: amt, status: 'pending' };
  } else {
    client.run(
      'UPDATE affiliates SET balance_paisa = balance_paisa - ? WHERE id = ?',
      amt, idNum
    );
    const res = client.run(
      'INSERT INTO affiliate_withdrawals (affiliate_id, amount_paisa, payout_method, payout_account, status) VALUES (?, ?, ?, ?, "pending")',
      idNum, amt, method, account
    );
    return { id: Number(res.lastInsertRowid), amountPaisa: amt, status: 'pending' };
  }
}

/**
 * Complete affiliate dashboard analytics
 */
// The products that currently pay an affiliate commission, each with this affiliate's own link.
async function listCommissionProducts(origin, code) {
  if (!isMysql()) return [];
  const rows = await getClient().queryAll(`SELECT id,slug,name_bn,name_en,sale_price_paisa,regular_price_paisa,affiliate_rate_bps FROM products
    WHERE status=1 AND is_archived=0 AND approval_status='approved' AND affiliate_rate_bps>0
    ORDER BY affiliate_rate_bps DESC,id DESC LIMIT 100`);
  return rows.map((row) => {
    const pricePaisa = retailPaisa(row);
    const rateBps = Number(row.affiliate_rate_bps);
    return {
      id: Number(row.id), nameBn: row.name_bn, nameEn: row.name_en, pricePaisa, rateBps, earningPaisa: shareOf(pricePaisa, rateBps),
      link: `${origin}/product/${encodeURIComponent(row.slug)}?aff=${encodeURIComponent(code)}`,
    };
  });
}

async function getAffiliateDashboardData(affiliateId, baseUrl = '') {
  const client = getClient();
  const idNum = Number(affiliateId);
  const origin = baseUrl ? baseUrl.replace(/\/+$/, '') : 'https://mrtumi.com';

  await releaseMaturedCommissions({ affiliateId: idNum });
  const aff = await getAffiliateById(idNum);
  if (!aff) return null;

  let links = [];
  let commissions = [];
  let withdrawals = [];
  let subAffiliatesCount = 0;

  if (isMysql()) {
    links = await client.queryAll('SELECT * FROM affiliate_links WHERE affiliate_id = ? ORDER BY id DESC LIMIT 10', [idNum]);
    commissions = await client.queryAll('SELECT * FROM affiliate_commissions WHERE affiliate_id = ? ORDER BY id DESC LIMIT 15', [idNum]);
    withdrawals = await client.queryAll('SELECT * FROM affiliate_withdrawals WHERE affiliate_id = ? ORDER BY id DESC LIMIT 10', [idNum]);
    const subRow = await client.queryOne('SELECT COUNT(*) AS c FROM affiliates WHERE parent_affiliate_id = ?', [idNum]);
    subAffiliatesCount = Number(subRow?.c || 0);
  } else {
    links = client.all('SELECT * FROM affiliate_links WHERE affiliate_id = ? ORDER BY id DESC LIMIT 10', idNum);
    commissions = client.all('SELECT * FROM affiliate_commissions WHERE affiliate_id = ? ORDER BY id DESC LIMIT 15', idNum);
    withdrawals = client.all('SELECT * FROM affiliate_withdrawals WHERE affiliate_id = ? ORDER BY id DESC LIMIT 10', idNum);
    const subRow = client.get('SELECT COUNT(*) AS c FROM affiliates WHERE parent_affiliate_id = ?', idNum);
    subAffiliatesCount = Number(subRow?.c || 0);
  }

  // Ensure default link exists
  if (links.length === 0) {
    const defaultLink = await createAffiliateLink(idNum, { targetUrl: origin, targetType: 'storefront' }, origin);
    links = [defaultLink];
  }

  const totalClicks = links.reduce((s, l) => s + Number(l.clicks_count || 0), 0);
  let stats = { orders: 0, placedPaisa: 0, holdPaisa: 0 };
  if (isMysql()) {
    const s = await client.queryOne(
      `SELECT COUNT(DISTINCT CASE WHEN status IN ('pending','delivered','approved') THEN order_id END) AS orders,
              COALESCE(SUM(CASE WHEN status = 'pending' THEN commission_paisa END),0) AS placed,
              COALESCE(SUM(CASE WHEN status = 'delivered' THEN commission_paisa END),0) AS hold
         FROM affiliate_commissions WHERE affiliate_id = ? AND tier = 1`, [idNum]);
    stats = { orders: Number(s?.orders || 0), placedPaisa: Number(s?.placed || 0), holdPaisa: Number(s?.hold || 0) };
  }
  const totalConversions = stats.orders || commissions.filter((c) => c.status !== 'reversed').length;
  const returnWindowDays = isMysql() ? await getReturnWindowDays(client) : DEFAULT_RETURN_WINDOW_DAYS;
  // Shown to the paisa: commission rates give amounts such as ৳42.50.
  const balanceBdt = Number(aff.balance_paisa || 0) / 100;
  const pendingBdt = Number(aff.pending_balance_paisa || 0) / 100;
  const lifetimeBdt = Number(aff.lifetime_earnings_paisa || 0) / 100;

  const subInviteLink = `${origin}/affiliate/register?sub_of=${encodeURIComponent(aff.affiliate_code)}`;

  return {
    affiliate: aff,
    affiliateCode: aff.affiliate_code,
    balanceBdt,
    pendingBdt,
    lifetimeBdt,
    team: await getTeamSettings(),
    productRates: await listCommissionProducts(origin, aff.affiliate_code),
    totalClicks,
    totalConversions,
    placedBdt: stats.placedPaisa / 100,
    holdBdt: stats.holdPaisa / 100,
    returnWindowDays,
    subAffiliatesCount,
    subInviteLink,
    links,
    commissions,
    withdrawals,
  };
}

module.exports = {
  AFFILIATE_PENDING,
  registerAffiliate,
  authenticateAffiliate,
  getAffiliateById,
  createAffiliateLink,
  trackClick,
  recordOrderAffiliatePending,
  findAffiliateForOrder,
  getTeamSettings,
  creditOrderAffiliateCommission,
  releaseMaturedCommissions,
  cancelOrderAffiliateCommission,
  requestWithdrawal,
  getAffiliateDashboardData,
};
