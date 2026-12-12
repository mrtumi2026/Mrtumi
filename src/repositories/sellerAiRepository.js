'use strict';

/**
 * Storage for the MR.TUMI AI কর্মচারী. Every query is scoped by vendor_id, so one seller's
 * employee never reads another seller's data. MR.TUMI admins read through the admin functions.
 */
const { getPool, createQueryClient } = require('../db/mysqlPool');
const { encryptProviderToken, decryptProviderToken } = require('../utils/providerTokenSecurity');

let override = null;
const db = () => override || createQueryClient(getPool());
/** Tests pass an in-memory client. */
function useClient(client) { override = client; }

const SETTINGS = {
  bot_enabled: 'bool', auto_post: 'bool', review_first: 'bool', use_emoji: 'bool', use_hashtags: 'bool',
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
  const { page_token: token, ...rest } = row;
  return { ...rest, study_summary: parseJson(row.study_summary_json), exam: parseJson(row.exam_json), has_token: Boolean(token) };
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
  return { ...shape(row), token: decryptProviderToken(String(row.page_token || '')) || '' };
}
async function getWorkingEmployee(vendorId) {
  const row = await db().queryOne(`SELECT e.*, v.shop_name, v.status AS vendor_status, v.lifecycle_status
    FROM seller_ai_employees e JOIN vendors v ON v.id=e.vendor_id WHERE e.vendor_id=? LIMIT 1`, [vendorId]);
  if (!row) return null;
  return { ...shape(row), token: decryptProviderToken(String(row.page_token || '')) || '' };
}
async function pageOwner(pageId) {
  const row = await db().queryOne('SELECT vendor_id FROM seller_ai_employees WHERE page_id=? LIMIT 1', [String(pageId)]);
  return row ? Number(row.vendor_id) : null;
}

async function connectPage(vendorId, page) {
  await db().execute(`UPDATE seller_ai_employees SET page_id=?, page_name=?, page_url=?, page_token=?, ig_user_id=?, connection_status='connected',
      study_status='waiting', bot_mode='shadow', shadow_until=DATE_ADD(NOW(), INTERVAL 3 DAY) WHERE vendor_id=?`,
  [page.id, page.name, page.link || '', encryptProviderToken(page.token), page.igUserId || null, vendorId]);
}
async function disconnectPage(vendorId) {
  await db().execute(`UPDATE seller_ai_employees SET page_id=NULL, page_token=NULL, ig_user_id=NULL, connection_status='not_connected', study_status='waiting' WHERE vendor_id=?`, [vendorId]);
}
async function markBroken(vendorId) {
  await db().execute("UPDATE seller_ai_employees SET connection_status='broken' WHERE vendor_id=?", [vendorId]);
}
async function saveSettings(vendorId, input) {
  const s = cleanSettings(input);
  await db().execute(`UPDATE seller_ai_employees SET bot_enabled=?, auto_post=?, review_first=?, use_emoji=?, use_hashtags=?, comment_mode=?, salutation=?, caption_lang=?, brand_voice=?, settings_saved=1 WHERE vendor_id=?`,
    [s.bot_enabled, s.auto_post, s.review_first, s.use_emoji, s.use_hashtags, s.comment_mode, s.salutation, s.caption_lang, s.brand_voice, vendorId]);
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

/** Live delivery charges and switched-on payment methods, exactly as checkout shows them. */
async function siteFacts(settings = {}) {
  const gateways = await db().queryAll("SELECT name, code FROM payment_gateways WHERE status=1 AND is_active=1 ORDER BY id").catch(() => []);
  const names = gateways.map((g) => String(g.code) === 'cod' ? 'ক্যাশ অন ডেলিভারি' : String(g.name)).filter(Boolean);
  return { inside: Number(settings.inside_dhaka_charge || 0), outside: Number(settings.outside_dhaka_charge || 0), paymentMethods: [...new Set(names)] };
}

module.exports = {
  useClient, cleanSettings, ensureEmployee, getEmployee, getWorkingEmployee, getWorkingEmployeeByPage, pageOwner, connectPage, disconnectPage, markBroken, saveSettings, setSwitch, setMode, setStudy, saveExam,
  listKnowledge, countKnowledge, addKnowledge, replacePageHistory, updateKnowledge, deleteKnowledge, useKnowledge,
  recordEvent, finishEvent, isBotReply, findEvent, getEvent, resolveEvent, openQuestions, recentEvents,
  postForProduct, productForPost, savePost, getPost, updatePost, listPosts, siteFacts,
};
