'use strict';

/**
 * Storage for the MR.TUMI AI কর্মচারী. Every query is scoped by vendor_id, so one seller's
 * employee never reads another seller's data. MR.TUMI admins read through the admin functions.
 */
const { getPool, createQueryClient } = require('../db/mysqlPool');
const crypto = require('node:crypto');
const { encryptProviderToken, decryptProviderToken } = require('../utils/providerTokenSecurity');

let override = null;
const db = () => override || createQueryClient(getPool());
/** Tests pass an in-memory client. */
function useClient(client) { override = client; }

const SETTINGS = {
  bot_enabled: 'bool', inbox_enabled: 'bool', bargain_enabled: 'bool', auto_post: 'bool', review_first: 'bool', use_emoji: 'bool', use_hashtags: 'bool',
  comment_mode: ['comment', 'inbox'], salutation: ['bhaiya_apu', 'sir_madam'], caption_lang: ['bn', 'banglish', 'en'], brand_voice: 'text',
};

function cleanSettings(input = {}) {
  const out = {};
  for (const [key, kind] of Object.entries(SETTINGS)) {
    if (kind === 'bool') out[key] = ['1', 'on', 'true', 1, true].includes(input[key]) ? 1 : 0;
    else if (kind === 'text') out[key] = String(input[key] || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    else out[key] = kind.includes(input[key]) ? input[key] : kind[0];
  }
  return out;
}

function parseJson(value) {
  if (!value) return null;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch (_e) { return null; }
}
function shape(row) {
  if (!row) return null;
  const { page_token: token, own_app_secret: secret, ...rest } = row;
  return { ...rest, study_summary: parseJson(row.study_summary_json), exam: parseJson(row.exam_json), import_result: parseJson(row.import_result_json), has_token: Boolean(token) };
}

/** Called at seller registration and on first visit: every seller gets one employee. */
async function ensureEmployee(vendorId) {
  await db().execute('INSERT IGNORE INTO seller_ai_employees (vendor_id) VALUES (?)', [vendorId]);
  return getEmployee(vendorId);
}
async function getEmployee(vendorId) {
  return shape(await db().queryOne('SELECT * FROM seller_ai_employees WHERE vendor_id=?', [vendorId]));
}
/** Employee with its decrypted page token, for server-side Facebook calls only. */
async function getWorkingEmployeeByPage(pageId) {
  const row = await db().queryOne(`SELECT e.*, v.shop_name, v.status AS vendor_status, v.lifecycle_status
    FROM seller_ai_employees e JOIN vendors v ON v.id=e.vendor_id WHERE e.page_id=? LIMIT 1`, [String(pageId)]);
  if (!row) return null;
  return working(row);
}
/** Server-side only: decrypted Page token and, for the seller's own Meta app, its secret. */
function working(row) {
  return { ...shape(row), token: decryptProviderToken(String(row.page_token || '')) || '', appSecret: row.own_app_secret ? decryptProviderToken(String(row.own_app_secret)) || '' : '' };
}
async function getWorkingEmployee(vendorId) {
  const row = await db().queryOne(`SELECT e.*, v.shop_name, v.status AS vendor_status, v.lifecycle_status
    FROM seller_ai_employees e JOIN vendors v ON v.id=e.vendor_id WHERE e.vendor_id=? LIMIT 1`, [vendorId]);
  if (!row) return null;
  return working(row);
}
async function pageOwner(pageId) {
  const row = await db().queryOne('SELECT vendor_id FROM seller_ai_employees WHERE page_id=? LIMIT 1', [String(pageId)]);
  return row ? Number(row.vendor_id) : null;
}

async function connectPage(vendorId, page, { method = 'own_app', appId = null, appSecret = '' } = {}) {
  await db().execute(`UPDATE seller_ai_employees SET page_id=?, page_name=?, page_url=?, page_token=?, ig_user_id=?, connection_status='connected',
      connect_method=?, own_app_id=?, own_app_secret=?, poll_since=NOW(), inbox_since=NOW(), auto_import_since=NOW(), inbox_problem='', study_status='waiting', bot_mode='shadow', shadow_until=DATE_ADD(NOW(), INTERVAL 3 DAY), exam_passed_at=NULL WHERE vendor_id=?`,
  [page.id, page.name, page.link || '', encryptProviderToken(page.token), page.igUserId || null, method === 'login' ? 'login' : 'own_app',
    method === 'login' ? null : appId, method === 'login' || !appSecret ? null : encryptProviderToken(appSecret), vendorId]);
}
/** Employees whose Page is checked for new comments (no webhook arrives for customers without Meta review). */
async function dueForPolling(limit = 20) {
  return db().queryAll(`SELECT e.vendor_id, e.inbox_enabled FROM seller_ai_employees e JOIN vendors v ON v.id=e.vendor_id
    WHERE e.connection_status='connected' AND e.bot_enabled=1 AND e.admin_blocked=0 AND v.status=1 AND v.lifecycle_status='active'
      AND (e.last_polled_at IS NULL OR e.last_polled_at < DATE_SUB(NOW(), INTERVAL 2 MINUTE))
    ORDER BY e.last_polled_at IS NULL DESC, e.last_polled_at LIMIT ${Math.min(Number(limit) || 20, 100)}`);
}
async function markPolled(vendorId, newestSeen = null) {
  if (newestSeen) await db().execute('UPDATE seller_ai_employees SET last_polled_at=NOW(), poll_since=GREATEST(COALESCE(poll_since, ?), ?) WHERE vendor_id=?', [newestSeen, newestSeen, vendorId]);
  else await db().execute('UPDATE seller_ai_employees SET last_polled_at=NOW() WHERE vendor_id=?', [vendorId]);
}
async function disconnectPage(vendorId) {
  await db().execute(`UPDATE seller_ai_employees SET page_id=NULL, page_token=NULL, ig_user_id=NULL, own_app_id=NULL, own_app_secret=NULL, connection_status='not_connected', study_status='waiting' WHERE vendor_id=?`, [vendorId]);
}
async function markBroken(vendorId) {
  await db().execute("UPDATE seller_ai_employees SET connection_status='broken' WHERE vendor_id=?", [vendorId]);
}
async function saveSettings(vendorId, input) {
  const s = cleanSettings(input);
  await db().execute(`UPDATE seller_ai_employees SET bot_enabled=?, inbox_enabled=?, bargain_enabled=?, auto_post=?, review_first=?, use_emoji=?, use_hashtags=?, comment_mode=?, salutation=?, caption_lang=?, brand_voice=?, settings_saved=1 WHERE vendor_id=?`,
    [s.bot_enabled, s.inbox_enabled, s.bargain_enabled, s.auto_post, s.review_first, s.use_emoji, s.use_hashtags, s.comment_mode, s.salutation, s.caption_lang, s.brand_voice, vendorId]);
  return s;
}
async function setSwitch(vendorId, on) {
  await db().execute('UPDATE seller_ai_employees SET bot_enabled=? WHERE vendor_id=?', [on ? 1 : 0, vendorId]);
}
async function setMode(vendorId, mode) {
  await db().execute('UPDATE seller_ai_employees SET bot_mode=? WHERE vendor_id=?', [mode === 'live' ? 'live' : 'shadow', vendorId]);
}
async function setStudy(vendorId, status, summary = undefined) {
  if (summary === undefined) await db().execute('UPDATE seller_ai_employees SET study_status=? WHERE vendor_id=?', [status, vendorId]);
  else await db().execute('UPDATE seller_ai_employees SET study_status=?, study_summary_json=?, studied_at=NOW() WHERE vendor_id=?', [status, JSON.stringify(summary), vendorId]);
}

/** Saves the exam; passing sets the date, any change before passing clears it. */
async function saveExam(vendorId, exam, passed) {
  await db().execute(`UPDATE seller_ai_employees SET exam_json=?, exam_passed_at=${passed ? 'COALESCE(exam_passed_at, NOW())' : 'NULL'} WHERE vendor_id=?`, [JSON.stringify(exam), vendorId]);
}

// ── Knowledge ──
async function listKnowledge(vendorId, { status = null, limit = 500 } = {}) {
  const where = status ? 'AND status=?' : "AND status<>'off'";
  return db().queryAll(`SELECT id, question, question_key, answer, intent, source, status, times_used, updated_at FROM seller_ai_knowledge WHERE vendor_id=? ${where} ORDER BY status='review' DESC, times_used DESC, id DESC LIMIT ${Math.min(Number(limit) || 500, 1000)}`, status ? [vendorId, status] : [vendorId]);
}
async function countKnowledge(vendorId) {
  const rows = await db().queryAll('SELECT status, COUNT(*) AS n FROM seller_ai_knowledge WHERE vendor_id=? GROUP BY status', [vendorId]);
  const out = { active: 0, review: 0, off: 0 };
  for (const row of rows) out[row.status] = Number(row.n);
  return out;
}
async function addKnowledge(vendorId, { question, question_key: key, answer, intent = 'other', source = 'taught', status = 'active' }) {
  const existing = await db().queryOne('SELECT id FROM seller_ai_knowledge WHERE vendor_id=? AND question_key=? LIMIT 1', [vendorId, key]);
  if (existing) {
    await db().execute('UPDATE seller_ai_knowledge SET question=?, answer=?, intent=?, source=?, status=? WHERE id=? AND vendor_id=?', [question, answer, intent, source, status, existing.id, vendorId]);
    return Number(existing.id);
  }
  const result = await db().execute('INSERT INTO seller_ai_knowledge (vendor_id, question, question_key, answer, intent, source, status) VALUES (?,?,?,?,?,?,?)', [vendorId, question, key, answer, intent, source, status]);
  return Number(result.insertId);
}
/** Page history is read again on every study; answers the seller taught are never replaced. */
async function replacePageHistory(vendorId, pairs) {
  await db().execute("DELETE FROM seller_ai_knowledge WHERE vendor_id=? AND source='page_history'", [vendorId]);
  for (const pair of pairs) {
    const taught = await db().queryOne("SELECT id FROM seller_ai_knowledge WHERE vendor_id=? AND question_key=? AND source<>'page_history' LIMIT 1", [vendorId, pair.question_key]);
    if (!taught) await db().execute("INSERT INTO seller_ai_knowledge (vendor_id, question, question_key, answer, intent, source, status) VALUES (?,?,?,?,?,'page_history',?)", [vendorId, pair.question, pair.question_key, pair.answer, pair.intent, pair.status]);
  }
}
async function updateKnowledge(vendorId, id, { answer, status }) {
  const sets = []; const params = [];
  if (answer !== undefined) { sets.push('answer=?'); params.push(answer); }
  if (status !== undefined) { sets.push('status=?'); params.push(status); }
  if (!sets.length) return 0;
  const result = await db().execute(`UPDATE seller_ai_knowledge SET ${sets.join(', ')} WHERE id=? AND vendor_id=?`, [...params, id, vendorId]);
  return Number(result.affectedRows || 0);
}
async function deleteKnowledge(vendorId, id) {
  const result = await db().execute('DELETE FROM seller_ai_knowledge WHERE id=? AND vendor_id=?', [id, vendorId]);
  return Number(result.affectedRows || 0);
}
async function useKnowledge(vendorId, id) {
  await db().execute('UPDATE seller_ai_knowledge SET times_used=times_used+1 WHERE id=? AND vendor_id=?', [id, vendorId]);
}

// ── Events ──
/** Returns the new id, or null when this comment was already handled (Facebook can send it twice). */
async function recordEvent(vendorId, event) {
  const result = await db().execute(`INSERT IGNORE INTO seller_ai_events (vendor_id, channel, external_id, post_id, product_id, customer_text, intent, action, reply_text, answer_source, needs_seller)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`, [vendorId, event.channel || 'comment', String(event.externalId).slice(0, 120), String(event.postId || '').slice(0, 120), event.productId || null,
    String(event.customerText || '').slice(0, 1000), event.intent || 'other', event.action || 'none', String(event.replyText || '').slice(0, 1000), event.source || '', event.needsSeller ? 1 : 0]);
  return Number(result.affectedRows) ? Number(result.insertId) : null;
}
async function finishEvent(vendorId, id, { action, replyExternalId = '' }) {
  await db().execute('UPDATE seller_ai_events SET action=?, reply_external_id=? WHERE id=? AND vendor_id=?', [action, String(replyExternalId).slice(0, 120), id, vendorId]);
}
async function isBotReply(vendorId, commentId) {
  return Boolean(await db().queryOne('SELECT id FROM seller_ai_events WHERE vendor_id=? AND reply_external_id=? LIMIT 1', [vendorId, String(commentId)]));
}
async function findEvent(vendorId, channel, externalId) {
  return db().queryOne('SELECT * FROM seller_ai_events WHERE vendor_id=? AND channel=? AND external_id=? LIMIT 1', [vendorId, channel, String(externalId)]);
}
async function getEvent(vendorId, id) {
  return db().queryOne('SELECT * FROM seller_ai_events WHERE vendor_id=? AND id=? LIMIT 1', [vendorId, id]);
}
async function resolveEvent(vendorId, id) {
  await db().execute('UPDATE seller_ai_events SET resolved_at=NOW() WHERE id=? AND vendor_id=?', [id, vendorId]);
}
async function openQuestions(vendorId, limit = 100) {
  return db().queryAll(`SELECT id, channel, customer_text, intent, action, created_at FROM seller_ai_events WHERE vendor_id=? AND needs_seller=1 AND resolved_at IS NULL ORDER BY id DESC LIMIT ${Math.min(Number(limit) || 100, 300)}`, [vendorId]);
}
async function recentEvents(vendorId, limit = 30) {
  return db().queryAll(`SELECT id, channel, customer_text, intent, action, reply_text, answer_source, needs_seller, resolved_at, created_at FROM seller_ai_events WHERE vendor_id=? AND channel<>'test' ORDER BY id DESC LIMIT ${Math.min(Number(limit) || 30, 100)}`, [vendorId]);
}

// ── Posts ──
async function postForProduct(vendorId, productId) {
  return db().queryOne("SELECT * FROM seller_ai_posts WHERE vendor_id=? AND product_id=? AND status IN ('draft','posted') LIMIT 1", [vendorId, productId]);
}
async function productForPost(vendorId, fbPostId) {
  const row = await db().queryOne("SELECT product_id FROM seller_ai_posts WHERE vendor_id=? AND fb_post_id=? LIMIT 1", [vendorId, String(fbPostId)]);
  return row ? Number(row.product_id) : null;
}
async function savePost(vendorId, { productId, status, caption, fbPostId = null, problem = '' }) {
  const result = await db().execute(`INSERT INTO seller_ai_posts (vendor_id, product_id, status, caption, fb_post_id, problem, posted_at) VALUES (?,?,?,?,?,?,${status === 'posted' ? 'NOW()' : 'NULL'})`,
    [vendorId, productId, status, caption, fbPostId, String(problem).slice(0, 200)]);
  return Number(result.insertId);
}
async function getPost(vendorId, id) {
  return db().queryOne('SELECT * FROM seller_ai_posts WHERE vendor_id=? AND id=? LIMIT 1', [vendorId, id]);
}
async function updatePost(vendorId, id, { status, fbPostId = null, problem = '', caption }) {
  await db().execute(`UPDATE seller_ai_posts SET status=?, fb_post_id=COALESCE(?, fb_post_id), problem=?, caption=COALESCE(?, caption)${status === 'posted' ? ', posted_at=NOW()' : ''} WHERE id=? AND vendor_id=?`,
    [status, fbPostId, String(problem).slice(0, 200), caption === undefined ? null : caption, id, vendorId]);
}
async function listPosts(vendorId, limit = 20) {
  return db().queryAll(`SELECT sp.id, sp.product_id, sp.status, sp.caption, sp.problem, sp.posted_at, sp.created_at, p.name_bn, p.name_en FROM seller_ai_posts sp JOIN products p ON p.id=sp.product_id WHERE sp.vendor_id=? ORDER BY sp.id DESC LIMIT ${Math.min(Number(limit) || 20, 100)}`, [vendorId]);
}

// ── Inbox ──
/** Inbox checked: newest message time seen, and why Facebook refused (empty when it answered). */
async function markInboxPolled(vendorId, { newestSeen = null, problem = '' } = {}) {
  await db().execute(`UPDATE seller_ai_employees SET inbox_problem=?, inbox_since=${newestSeen ? 'GREATEST(COALESCE(inbox_since, ?), ?)' : 'COALESCE(inbox_since, NOW())'} WHERE vendor_id=?`,
    newestSeen ? [String(problem).slice(0, 120), newestSeen, newestSeen, vendorId] : [String(problem).slice(0, 120), vendorId]);
}
/** Where one conversation stands. Gone 24 hours after the customer's last message. */
async function getChat(vendorId, customerRef) {
  const row = await db().queryOne('SELECT state_enc FROM seller_ai_chats WHERE vendor_id=? AND customer_ref=? AND expires_at > NOW() LIMIT 1', [vendorId, String(customerRef)]);
  if (!row) return null;
  try { return JSON.parse(decryptProviderToken(String(row.state_enc)) || 'null'); } catch (_e) { return null; }
}
async function saveChat(vendorId, customerRef, state) {
  const enc = encryptProviderToken(JSON.stringify(state || {}));
  await db().execute(`INSERT INTO seller_ai_chats (vendor_id, customer_ref, state_enc, expires_at) VALUES (?,?,?, DATE_ADD(NOW(), INTERVAL 24 HOUR))
    ON DUPLICATE KEY UPDATE state_enc=VALUES(state_enc), expires_at=VALUES(expires_at)`, [vendorId, String(customerRef).slice(0, 64), enc]);
}
/** Removes finished conversations and old checkout links, so no customer details stay longer than needed. */
async function purgeOld() {
  await db().execute('DELETE FROM seller_ai_chats WHERE expires_at < NOW()');
  await db().execute('UPDATE seller_ai_checkout_links SET prefill_enc=NULL WHERE prefill_enc IS NOT NULL AND expires_at < NOW()');
}

// ── Lowest prices for bargaining (hidden from customers) ──
async function minPrices(vendorId) {
  const rows = await db().queryAll('SELECT product_id, min_price_paisa FROM seller_ai_min_prices WHERE vendor_id=?', [vendorId]);
  return Object.fromEntries(rows.map((r) => [Number(r.product_id), Number(r.min_price_paisa)]));
}
/** The seller's products with their lowest price, for the bargaining settings table. */
async function listMinPriceProducts(vendorId, limit = 200) {
  return db().queryAll(`SELECT p.id, p.name_bn, p.name_en, p.regular_price_paisa, p.sale_price_paisa, m.min_price_paisa
    FROM products p LEFT JOIN seller_ai_min_prices m ON m.vendor_id=p.vendor_id AND m.product_id=p.id
    WHERE p.vendor_id=? AND p.is_archived=0 AND p.approval_status='approved' ORDER BY p.id DESC LIMIT ${Math.min(Number(limit) || 200, 500)}`, [vendorId]);
}
/** Saves (or clears, with 0) one lowest price. Only for the seller's own product and below its price. */
async function setMinPrice(vendorId, productId, minPaisa) {
  const product = await db().queryOne('SELECT id, regular_price_paisa, sale_price_paisa FROM products WHERE id=? AND vendor_id=? LIMIT 1', [productId, vendorId]);
  if (!product) return 'not-found';
  const price = Number(product.sale_price_paisa) > 0 ? Number(product.sale_price_paisa) : Number(product.regular_price_paisa);
  const min = Math.round(Number(minPaisa) || 0);
  if (!min) { await db().execute('DELETE FROM seller_ai_min_prices WHERE vendor_id=? AND product_id=?', [vendorId, productId]); return 'cleared'; }
  if (min < 100 || min >= price) return 'invalid';
  await db().execute('INSERT INTO seller_ai_min_prices (vendor_id, product_id, min_price_paisa) VALUES (?,?,?) ON DUPLICATE KEY UPDATE min_price_paisa=VALUES(min_price_paisa)', [vendorId, productId, min]);
  return 'saved';
}

// ── Checkout links ──
const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
/**
 * A bargained price as a coupon: one use, this product only, 24 hours. The seller pays it from the
 * seller share (funded_by_vendor_id), so MR.TUMI's commission is not reduced.
 */
async function createBargainCoupon(vendorId, { productId, discountPaisa, minPurchasePaisa }) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const code = `AI${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
    const result = await db().execute(`INSERT IGNORE INTO coupons (code, discount_type, discount_value, min_purchase_paisa, max_discount_paisa, usage_limit, used_count, expires_at, status, funded_by_vendor_id, only_product_id)
      VALUES (?, 'fixed', ?, ?, ?, 1, 0, DATE_ADD(NOW(), INTERVAL 24 HOUR), 1, ?, ?)`, [code, discountPaisa, minPurchasePaisa, discountPaisa, vendorId, productId]);
    if (Number(result.affectedRows)) return code;
  }
  throw new Error('Could not create a coupon code');
}
/** Returns the secret token for the link. Only its hash is stored; the details are encrypted. */
async function createCheckoutLink(vendorId, { productId, variantId = null, qty = 1, couponCode = '', prefill = {} }) {
  const token = crypto.randomBytes(24).toString('base64url');
  await db().execute(`INSERT INTO seller_ai_checkout_links (token_hash, vendor_id, product_id, variant_id, qty, coupon_code, prefill_enc, expires_at)
    VALUES (?,?,?,?,?,?,?, DATE_ADD(NOW(), INTERVAL 24 HOUR))`, [hashToken(token), vendorId, productId, variantId || null, Math.max(1, Math.min(10, Number(qty) || 1)), couponCode, encryptProviderToken(JSON.stringify(prefill))]);
  return token;
}
/**
 * Opens a link once. Later opens work only in the same browser (the caller keeps the link id in the
 * session), so a forwarded link cannot show the customer's details to someone else.
 */
async function openCheckoutLink(token, { allowIds = [] } = {}) {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(String(token || ''))) return null;
  const row = await db().queryOne('SELECT * FROM seller_ai_checkout_links WHERE token_hash=? AND expires_at > NOW() LIMIT 1', [hashToken(token)]);
  if (!row) return null;
  if (row.opened_at && !allowIds.map(Number).includes(Number(row.id))) return null;
  if (!row.opened_at) {
    const claimed = await db().execute('UPDATE seller_ai_checkout_links SET opened_at=NOW() WHERE id=? AND opened_at IS NULL', [row.id]);
    if (!Number(claimed.affectedRows)) return null;
  }
  let prefill = {};
  try { prefill = JSON.parse(decryptProviderToken(String(row.prefill_enc || '')) || '{}') || {}; } catch (_e) { prefill = {}; }
  return { id: Number(row.id), vendorId: Number(row.vendor_id), productId: Number(row.product_id), variantId: row.variant_id ? Number(row.variant_id) : null, qty: Number(row.qty) || 1, couponCode: String(row.coupon_code || ''), prefill };
}

// ── MR.TUMI admin: sees every seller's employee and can stop any of them ──
async function adminList({ limit = 200 } = {}) {
  return db().queryAll(`SELECT e.vendor_id, v.shop_name, e.page_name, e.page_url, e.connection_status, e.connect_method, e.study_status, e.bot_mode, e.bot_enabled, e.admin_blocked, e.admin_note,
      e.exam_passed_at, e.last_polled_at, e.updated_at,
      (SELECT COUNT(*) FROM seller_ai_knowledge k WHERE k.vendor_id=e.vendor_id AND k.status='active') AS knowledge,
      (SELECT COUNT(*) FROM seller_ai_events ev WHERE ev.vendor_id=e.vendor_id AND ev.created_at > DATE_SUB(NOW(), INTERVAL 7 DAY)) AS events_7d,
      (SELECT COUNT(*) FROM seller_ai_events ev WHERE ev.vendor_id=e.vendor_id AND ev.needs_seller=1 AND ev.resolved_at IS NULL) AS open_questions
    FROM seller_ai_employees e JOIN vendors v ON v.id=e.vendor_id ORDER BY e.updated_at DESC LIMIT ${Math.min(Number(limit) || 200, 1000)}`);
}
async function adminSetBlocked(vendorId, blocked, note = '') {
  const result = await db().execute('UPDATE seller_ai_employees SET admin_blocked=?, admin_note=? WHERE vendor_id=?', [blocked ? 1 : 0, String(note || '').slice(0, 200), vendorId]);
  return Number(result.affectedRows || 0);
}

/** Live delivery charges and switched-on payment methods, exactly as checkout shows them. */
async function siteFacts(settings = {}) {
  const gateways = await db().queryAll("SELECT name, code FROM payment_gateways WHERE status=1 AND is_active=1 ORDER BY id").catch(() => []);
  // Customers know the brands, not our gateway setup: "bKash Online" and "bKash Send Money" are both বিকাশ.
  const brand = (g) => {
    const code = String(g.code || '').toLowerCase();
    if (code === 'cod') return 'ক্যাশ অন ডেলিভারি';
    for (const [key, name] of [['bkash', 'বিকাশ'], ['nagad', 'নগদ'], ['rocket', 'রকেট'], ['bangla_qr', 'বাংলা QR']]) if (code.startsWith(key)) return name;
    return String(g.name || '');
  };
  const names = gateways.map(brand).filter(Boolean);
  return { inside: Number(settings.inside_dhaka_charge || 0), outside: Number(settings.outside_dhaka_charge || 0), paymentMethods: [...new Set(names)] };
}

// ── Products read from the seller's Facebook posts (drafts only the seller sees) ──
/** Claims the import for this seller. False while another import is running (a stuck one is taken over after `staleMinutes`). */
async function startImport(vendorId, staleMinutes = 15) {
  const result = await db().execute(`UPDATE seller_ai_employees SET import_status='running', import_started_at=NOW()
    WHERE vendor_id=? AND (import_status<>'running' OR import_started_at IS NULL OR import_started_at < DATE_SUB(NOW(), INTERVAL ? MINUTE))`, [vendorId, Math.max(1, Number(staleMinutes) || 15)]);
  return Number(result.affectedRows) === 1;
}
/** Without a summary the last result stays as it was. */
async function finishImport(vendorId, status, summary) {
  const done = status === 'failed' ? 'failed' : 'done';
  if (summary === undefined) await db().execute('UPDATE seller_ai_employees SET import_status=? WHERE vendor_id=?', [done, vendorId]);
  else await db().execute('UPDATE seller_ai_employees SET import_status=?, import_result_json=? WHERE vendor_id=?', [done, JSON.stringify(summary || {}), vendorId]);
}
async function idSet(sql, vendorId, ids) {
  const list = [...new Set((ids || []).map((x) => String(x)).filter(Boolean))].slice(0, 200);
  if (!list.length) return new Set();
  const rows = await db().queryAll(`${sql} AND fb_post_id IN (${list.map(() => '?').join(',')})`, [vendorId, ...list]);
  return new Set(rows.map((r) => String(r.fb_post_id)));
}
/** Posts the AI Manager itself made from website products. */
const botPostIds = (vendorId, ids) => idSet('SELECT fb_post_id FROM seller_ai_posts WHERE vendor_id=?', vendorId, ids);
/** Posts read before, whatever became of them (a dismissed post is not brought back). */
const importedPostIds = (vendorId, ids) => idSet('SELECT fb_post_id FROM seller_ai_imports WHERE vendor_id=?', vendorId, ids);
const fbTime = (value) => { const t = new Date(String(value || '').replace(/\+0000$/, 'Z')); return Number.isNaN(t.getTime()) ? null : t.toISOString().slice(0, 19).replace('T', ' '); };
/** Saves one draft. Returns its id, or 0 when the post was already saved. */
async function saveImport(vendorId, { fbPostId, postText = '', postUrl = '', postedAt = null, draft = {}, photos = [], readBy = 'rules' }) {
  const result = await db().execute(`INSERT IGNORE INTO seller_ai_imports (vendor_id, fb_post_id, status, post_text, post_url, posted_at, draft_json, photos_json, read_by)
    VALUES (?,?,'draft',?,?,?,?,?,?)`, [vendorId, String(fbPostId).slice(0, 120), String(postText).slice(0, 5000), String(postUrl).slice(0, 300), fbTime(postedAt),
    JSON.stringify(draft || {}), JSON.stringify((photos || []).slice(0, 10)), readBy === 'ai' ? 'ai' : 'rules']);
  return Number(result.affectedRows) === 1 ? Number(result.insertId) : 0;
}
function shapeImport(row) {
  if (!row) return null;
  const { draft_json: draft, photos_json: photos, ...rest } = row;
  const list = parseJson(photos);
  return { ...rest, draft: parseJson(draft) || {}, photos: Array.isArray(list) ? list.filter((p) => /^\/uploads\/custom\/[\w.-]+$/.test(String(p))) : [] };
}
async function listImports(vendorId, limit = 30) {
  const rows = await db().queryAll(`SELECT i.id, i.fb_post_id, i.status, i.post_url, i.posted_at, i.draft_json, i.photos_json, i.read_by, i.product_id, i.created_at, p.approval_status
    FROM seller_ai_imports i LEFT JOIN products p ON p.id=i.product_id WHERE i.vendor_id=? AND i.status IN ('draft','submitting','submitted') ORDER BY i.id DESC LIMIT ${Math.min(Number(limit) || 30, 100)}`, [vendorId]);
  return rows.map(shapeImport);
}
async function getImport(vendorId, importId) {
  return shapeImport(await db().queryOne('SELECT * FROM seller_ai_imports WHERE id=? AND vendor_id=?', [importId, vendorId]));
}
/** One submit at a time: a double click cannot make two products. A submit cut off midway is freed after 10 minutes. */
async function claimImport(vendorId, importId) {
  const result = await db().execute(`UPDATE seller_ai_imports SET status='submitting' WHERE id=? AND vendor_id=?
    AND (status='draft' OR (status='submitting' AND updated_at < DATE_SUB(NOW(), INTERVAL 10 MINUTE)))`, [importId, vendorId]);
  return Number(result.affectedRows) === 1;
}
async function releaseImport(vendorId, importId) {
  await db().execute("UPDATE seller_ai_imports SET status='draft' WHERE id=? AND vendor_id=? AND status='submitting'", [importId, vendorId]);
}
async function finishSubmit(vendorId, importId, productId) {
  await db().execute("UPDATE seller_ai_imports SET status='submitted', product_id=? WHERE id=? AND vendor_id=? AND status='submitting'", [productId, importId, vendorId]);
}
async function dismissImport(vendorId, importId) {
  const result = await db().execute("UPDATE seller_ai_imports SET status='dismissed' WHERE id=? AND vendor_id=? AND status='draft'", [importId, vendorId]);
  return Number(result.affectedRows) === 1;
}
/** Sellers whose new Page posts are read by themselves, at most once every `everyMinutes`. */
async function dueForAutoImport(limit = 3, everyMinutes = 5) {
  return db().queryAll(`SELECT e.vendor_id, e.auto_import_since, e.connect_method FROM seller_ai_employees e JOIN vendors v ON v.id=e.vendor_id
    WHERE e.connection_status='connected' AND e.auto_import=1 AND e.auto_import_since IS NOT NULL AND e.admin_blocked=0
      AND v.status=1 AND v.lifecycle_status IN ('pending','active','action_required')
      AND (e.import_started_at IS NULL OR e.import_started_at < DATE_SUB(NOW(), INTERVAL ? MINUTE))
    ORDER BY e.import_started_at IS NULL DESC, e.import_started_at LIMIT ${Math.min(Number(limit) || 3, 20)}`, [Math.max(1, Number(everyMinutes) || 5)]);
}
/** Switching it back on starts from now, so posts made while it was off are left for the button. */
async function setAutoImport(vendorId, on) {
  if (on) await db().execute('UPDATE seller_ai_employees SET auto_import_since=IF(auto_import=0 OR auto_import_since IS NULL, NOW(), auto_import_since), auto_import=1 WHERE vendor_id=?', [vendorId]);
  else await db().execute('UPDATE seller_ai_employees SET auto_import=0 WHERE vendor_id=?', [vendorId]);
}
/** The post's other photos, shown under the main one. Only on the seller's own product while it waits for approval. */
async function setImportGallery(vendorId, productId, photos) {
  const list = (photos || []).filter((p) => /^\/uploads\/custom\/[\w.-]+$/.test(String(p))).slice(0, 10);
  if (!list.length) return;
  await db().execute("UPDATE products SET gallery_json=? WHERE id=? AND vendor_id=? AND approval_status='pending'", [JSON.stringify(list), productId, vendorId]);
}

module.exports = {
  useClient, cleanSettings, ensureEmployee, getEmployee, getWorkingEmployee, getWorkingEmployeeByPage, pageOwner, connectPage, disconnectPage, markBroken, dueForPolling, markPolled, saveSettings, setSwitch, setMode, setStudy, saveExam,
  listKnowledge, countKnowledge, addKnowledge, replacePageHistory, updateKnowledge, deleteKnowledge, useKnowledge,
  recordEvent, finishEvent, isBotReply, findEvent, getEvent, resolveEvent, openQuestions, recentEvents,
  adminList, adminSetBlocked,
  postForProduct, productForPost, savePost, getPost, updatePost, listPosts, siteFacts,
  startImport, finishImport, botPostIds, importedPostIds, saveImport, listImports, getImport, claimImport, releaseImport, finishSubmit, dismissImport, setImportGallery, dueForAutoImport, setAutoImport,
  markInboxPolled, getChat, saveChat, purgeOld, minPrices, listMinPriceProducts, setMinPrice, createBargainCoupon, createCheckoutLink, openCheckoutLink, hashToken,
};
