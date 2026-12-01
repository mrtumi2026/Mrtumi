'use strict';

/**
 * Posts a newly published product to the shop's own Facebook Page.
 *
 * Off until the owner saves a Page ID and Page access token and switches it on.
 * A post carries only what the product page already shows: name, price and link.
 * Each attempt is written to the audit log, which also stops a product being posted twice.
 */
const { env } = require('../config/env');
const storefrontRepo = require('../repositories/storefrontRepository');
const { recordAuditLog } = require('../repositories/auditLogRepository');
const { getPool, createQueryClient } = require('../db/mysqlPool');
const { decryptProviderToken } = require('../utils/providerTokenSecurity');
const { logger } = require('../utils/logger');

const API_ROOT = 'https://graph.facebook.com/v26.0/';
const TIMEOUT_MS = 15_000;
const POSTED = 'product.facebook.posted';
const FAILED = 'product.facebook.failed';
const sending = new Set();

function readConfig(settings = {}) {
  const pageId = String(settings.fb_page_id || '').trim();
  const token = String(decryptProviderToken(String(settings.fb_page_access_token || '')) || '').trim();
  return {
    enabled: settings.fb_page_auto_post === '1',
    pageId: /^\d{5,30}$/.test(pageId) ? pageId : '',
    token: token.startsWith('enc:') ? '' : token,
  };
}

function buildMessage(product) {
  const lines = [`🛒 ${product.name}${product.unit ? ` (${product.unit})` : ''}`, `দাম: ৳${product.new_price}`];
  if (product.has_discount && product.old_price > product.new_price) lines[1] += ` (আগের দাম ৳${product.old_price})`;
  lines.push('অর্ডার করতে নিচের লিংকে যান।');
  return lines.join('\n');
}

/** Facebook's own error number is enough to look the problem up; the token is never repeated. */
async function graphError(response) {
  const body = await response.json().catch(() => null);
  const error = new Error(`Facebook answered ${response.status}${body?.error?.code ? ` (code ${Number(body.error.code)})` : ''}`);
  error.safe = true;
  return error;
}

async function publish({ config, message, link, fetchImpl = fetch }) {
  const response = await fetchImpl(`${API_ROOT}${config.pageId}/feed`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ message, link, access_token: config.token }).toString(),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw await graphError(response);
  const data = await response.json();
  if (!data?.id) throw Object.assign(new Error('Facebook returned no post id'), { safe: true });
  return String(data.id);
}

/** Reads the Page name only. Nothing is posted. */
async function testConnection(settings, { fetchImpl = fetch } = {}) {
  const config = readConfig(settings);
  if (!config.pageId || !config.token) return { ok: false, problem: 'missing' };
  try {
    const response = await fetchImpl(`${API_ROOT}${config.pageId}?fields=name`, {
      headers: { Authorization: `Bearer ${config.token}` }, signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw await graphError(response);
    return { ok: true, name: String((await response.json())?.name || '').slice(0, 120) };
  } catch (error) {
    return { ok: false, problem: error.safe ? error.message : 'no-answer' };
  }
}

const client = () => createQueryClient(getPool());

async function wasPosted(productId) {
  if (env.db.client !== 'mysql') return false;
  return Boolean(await client().queryOne('SELECT id FROM audit_logs WHERE action=? AND entity_type=? AND entity_id=? LIMIT 1', [POSTED, 'product', String(productId)]));
}

/** The last few attempts, shown on the settings page. */
async function recentAttempts(limit = 10) {
  if (env.db.client !== 'mysql') return [];
  const rows = await client().queryAll(`SELECT action,entity_id,after_json,created_at FROM audit_logs WHERE action IN (?,?) AND entity_type='product' ORDER BY id DESC LIMIT ${Math.min(Number(limit) || 10, 50)}`, [POSTED, FAILED]);
  return rows.map((row) => {
    let detail = row.after_json;
    if (typeof detail === 'string') { try { detail = JSON.parse(detail); } catch (_e) { detail = {}; } }
    return { ok: row.action === POSTED, productId: Number(row.entity_id), name: String(detail?.name || ''), problem: String(detail?.problem || ''), at: row.created_at };
  });
}

/**
 * Posts one product if everything is ready. Never throws: a Facebook problem must not
 * disturb saving or approving a product. Returns a short word saying what happened.
 */
async function announceProduct(productId, { settings, actor = {}, deps = {} } = {}) {
  const { appUrl = env.appUrl, fetchImpl, findProduct = (id) => storefrontRepo.getStorefrontProductDetail(String(id), { locale: 'bn' }),
    alreadyPosted = wasPosted, log = recordAuditLog } = deps;
  const config = readConfig(settings);
  if (!config.enabled || !config.pageId || !config.token) return 'off';
  const origin = String(appUrl || '').replace(/\/+$/, '');
  if (!/^https:\/\//.test(origin)) return 'no-public-address';
  const key = String(productId);
  if (sending.has(key)) return 'busy';
  sending.add(key);
  let name = '';
  try {
    if (await alreadyPosted(productId)) return 'already';
    // Only a product that visitors can already open is announced.
    const product = (await findProduct(productId))?.product;
    if (!product || !(Number(product.new_price) > 0)) return 'not-public';
    name = String(product.name).slice(0, 150);
    const postId = await publish({ config, message: buildMessage(product), link: `${origin}/product/${encodeURIComponent(product.slug)}`, fetchImpl });
    await log({ actorType: 'admin', actorId: actor.id || null, action: POSTED, entityType: 'product', entityId: productId, metadata: { name, postId }, ipAddress: actor.ip || '', userAgent: actor.userAgent || '' });
    return 'posted';
  } catch (error) {
    const problem = error.safe ? error.message : 'no answer or unexpected problem';
    logger.warn('Facebook Page post failed', { productId: key, problem });
    await Promise.resolve(log({ actorType: 'admin', actorId: actor.id || null, action: FAILED, entityType: 'product', entityId: productId, metadata: { name, problem } })).catch(() => {});
    return 'failed';
  } finally {
    sending.delete(key);
  }
}

module.exports = { readConfig, buildMessage, publish, testConnection, recentAttempts, announceProduct };
