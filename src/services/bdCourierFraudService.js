'use strict';

const { env } = require('../config/env');
const settingsRepository = require('../repositories/settingsRepository');
const sqliteDb = require('../db/database');
const savedResults = require('../repositories/fraudResultRepository');
const { getPool, createQueryClient } = require('../db/mysqlPool');
const { logger } = require('../utils/logger');

// As documented at https://bdcourier.com/api-docs
const BDCOURIER_CHECK_ENDPOINT = 'https://api.bdcourier.com/courier-check';
const TIMEOUT_MS = 8000;

function isMysql() {
  return env.db.client === 'mysql';
}

function cleanPhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('01')) return digits;
  if (digits.length === 13 && digits.startsWith('8801')) return digits.slice(2);
  return digits;
}

async function getSettings() {
  try {
    if (isMysql()) return await settingsRepository.getAllSettings();
    return sqliteDb.getSettings();
  } catch (_) {
    return sqliteDb.getSettings();
  }
}

const DELIVERED = ['completed', 'delivered'];
const NOT_DELIVERED = ['cancelled', 'returned'];

const percent = (part, whole) => (whole > 0 ? Math.round((part / whole) * 100) : null);

/**
 * This store's own record for a phone: counts by order status, the latest orders and the block list.
 * Orders still on their way count neither for nor against the buyer.
 */
async function getInternalPhoneData(phone) {
  const normalized = cleanPhone(phone);
  const variants = [normalized, `88${normalized}`, `+88${normalized}`];
  let statusCounts = [];
  let storeOrders = [];
  let isBlocked = false;
  let readFailed = false;

  try {
    if (isMysql()) {
      const client = createQueryClient(getPool());
      statusCounts = await client.queryAll(
        'SELECT `order_status` AS `status`, COUNT(*) AS `n` FROM `orders` WHERE `customer_phone` IN (?,?,?) GROUP BY `order_status`',
        variants
      );
      const rows = await client.queryAll(
        'SELECT `id`, `invoice_no` AS `invoice_id`, `customer_name`, `total_paisa`, `order_status` AS `status`, `created_at` FROM `orders` WHERE `customer_phone` IN (?,?,?) ORDER BY `id` DESC LIMIT 15',
        variants
      );
      storeOrders = rows.map(r => ({
        id: r.id,
        invoice_id: r.invoice_id,
        customer_name: r.customer_name,
        amount: (Number(r.total_paisa || 0) / 100).toFixed(0),
        status: r.status,
        created_at: r.created_at ? new Date(r.created_at).toISOString().split('T')[0] : '—'
      }));

      // Check blocked status
      const blockRow = await client.queryOne(
        'SELECT `id` FROM `ip_blocks` WHERE `ip_or_phone` = ? LIMIT 1',
        [normalized]
      );
      isBlocked = Boolean(blockRow);
    } else {
      statusCounts = sqliteDb.all('SELECT status, COUNT(*) AS n FROM orders WHERE phone = ? GROUP BY status', normalized) || [];
      const rows = sqliteDb.all(
        'SELECT id, invoice_id, customer_name, amount, status, created_at FROM orders WHERE phone = ? ORDER BY id DESC LIMIT 15',
        normalized
      );
      storeOrders = (rows || []).map(r => ({
        id: r.id,
        invoice_id: r.invoice_id,
        customer_name: r.customer_name,
        amount: r.amount || '0',
        status: r.status,
        created_at: r.created_at || '—'
      }));

      const blockRow = sqliteDb.get(
        'SELECT id FROM ip_blocks WHERE ip_or_phone = ?',
        normalized
      );
      isBlocked = Boolean(blockRow);
    }
  } catch (err) {
    readFailed = true;
    logger.warn('Failed to fetch internal phone data: ' + err.message);
  }

  const countOf = (wanted) => statusCounts.reduce((sum, row) => sum + (wanted(String(row.status).toLowerCase()) ? Number(row.n) : 0), 0);
  const store = {
    total: countOf(() => true),
    delivered: countOf((status) => DELIVERED.includes(status)),
    returned: countOf((status) => NOT_DELIVERED.includes(status))
  };
  store.finished = store.delivered + store.returned;
  store.open = store.total - store.finished;

  return { store, storeOrders, isBlocked, readFailed };
}

/** 'none' means there is nothing to judge by, so no score is shown. */
function ratingFor(successRate) {
  if (successRate === null) return 'none';
  if (successRate >= 80) return 'good';
  return successRate >= 60 ? 'medium' : 'high';
}

/**
 * Turn a BD Courier reply into counts. Anything that is not the documented shape is an error,
 * so a changed or failed reply is never shown as a buyer without history.
 */
function readBdCourierReply(body) {
  const summary = body?.data?.summary;
  const count = (value) => {
    const number = Number(value);
    if (value === null || value === '' || !Number.isFinite(number) || number < 0) throw new Error('unexpected reply from BD Courier');
    return number;
  };
  if (body?.status !== 'success' || !summary) throw new Error('unexpected reply from BD Courier');
  const row = (name, entry) => ({
    name,
    total: count(entry.total_parcel),
    delivered: count(entry.success_parcel),
    returned: count(entry.cancelled_parcel)
  });
  const couriers = Object.entries(body.data)
    .filter(([key, entry]) => key !== 'summary' && entry && typeof entry === 'object')
    .map(([key, entry]) => row(String(entry.name || key), entry));
  const total = row('summary', summary);
  return { couriers, totalParcels: total.total, totalDelivered: total.delivered, totalReturned: total.returned };
}

async function queryBdCourier(phone, apiKey) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await (globalThis.fetch || require('node-fetch'))(BDCOURIER_CHECK_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ phone }),
      signal: controller.signal
    });
    if (!res || !res.ok) throw new Error(`HTTP ${res ? res.status : 'error'}`);
    return readBdCourierReply(await res.json());
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Check a phone number. BD Courier is asked first; when it cannot answer, this store's own
 * record is used. For vendors (forVendor) the administrator can switch BD Courier off.
 *
 * kind: 'history' (there is a record to judge), 'new' (no record), 'open' (only unfinished orders),
 * 'unknown' (the store record could not be read).
 */
function liveResult(base, live, extra) {
  const successRate = percent(live.totalDelivered, live.totalParcels);
  return {
    ...base,
    ...live,
    successRate,
    rating: ratingFor(successRate),
    kind: live.totalParcels > 0 ? 'history' : 'new',
    isLiveApi: true,
    provider: 'bdcourier_live',
    ...extra
  };
}

// Saving is a convenience: if it fails, the check itself still works.
async function readSaved(phone) {
  if (!isMysql()) return null;
  try { return await savedResults.find(phone); } catch (err) { logger.warn(`Saved fraud result could not be read: ${err.message}`); return null; }
}

async function keepResult(phone, live) {
  if (!isMysql()) return;
  try { await savedResults.save(phone, live); } catch (err) { logger.warn(`Fraud result could not be saved: ${err.message}`); }
}

/**
 * `credits` limits a vendor: hasCredit() says whether any check is left, reserve() takes one and
 * returns { allowed, release }. A check stays used only when BD Courier answers.
 */
async function checkPhoneFraud(rawPhone, { forVendor = false, credits = null } = {}) {
  const phone = cleanPhone(rawPhone);
  if (!/^01\d{9}$/.test(phone)) {
    return {
      phone: rawPhone,
      available: false,
      message: 'অনুগ্রহ করে সঠিক ১১ ডিজিটের মোবাইল নম্বর প্রদান করুন।'
    };
  }

  const { store, storeOrders, isBlocked, readFailed } = await getInternalPhoneData(phone);
  const base = { phone, available: true, store, storeOrders, isBlocked };
  let externalState = 'not_used';

  const settings = await getSettings();
  const outOfChecks = { phone, available: true, limitReached: true };
  if (!forVendor || settings.bdcourier_vendor_enabled !== '0') {
    const apiKey = String(settings.bdcourier_api_key || '').trim();
    externalState = 'off';
    if (apiKey && settings.bdcourier_enabled !== '0') {
      // A saved answer costs nothing: BD Courier is not asked again.
      const saved = await readSaved(phone);
      if (saved) return liveResult(base, saved.live, { externalState: 'saved', savedAt: saved.fetchedAt, checkUsed: false });
      const hold = credits ? await credits.reserve(phone) : null;
      if (hold && !hold.allowed) return outOfChecks;
      let live = null;
      try {
        live = await queryBdCourier(phone, apiKey);
      } catch (err) {
        externalState = 'failed';
        logger.warn(`BD Courier query failed: ${err.message}`);
        if (hold) await hold.release();
      }
      if (live) {
        await keepResult(phone, live);
        return liveResult(base, live, { externalState: 'ok', checkUsed: Boolean(hold) });
      }
    }
  }
  // Without BD Courier nothing is used, but a vendor with no check left still gets no result.
  if (externalState !== 'failed' && credits && !(await credits.hasCredit())) return outOfChecks;

  const successRate = percent(store.delivered, store.finished);
  let kind = 'history';
  if (readFailed) kind = 'unknown';
  else if (!store.total) kind = 'new';
  else if (!store.finished) kind = 'open';

  return {
    ...base,
    successRate,
    rating: ratingFor(successRate),
    kind,
    totalParcels: store.total,
    totalDelivered: store.delivered,
    totalReturned: store.returned,
    couriers: [],
    externalState,
    checkUsed: false,
    isLiveApi: false,
    provider: 'internal_store'
  };
}

async function checkPlan() {
  const settings = await getSettings();
  const apiKey = String(settings.bdcourier_api_key || '').trim();
  if (!apiKey) {
    return { success: false, configured: false, status: 'unconfigured', message: 'BD Courier API key not yet configured' };
  }
  return {
    success: true,
    configured: true,
    status: 'active',
    data: {
      plan_name: settings.bdcourier_plan || 'Active Plan',
      calls_remaining: settings.bdcourier_calls || 'Unlimited',
      due_date: settings.bdcourier_due_date || 'Active'
    }
  };
}

module.exports = {
  checkPhoneFraud,
  checkPlan,
  cleanPhone
};
