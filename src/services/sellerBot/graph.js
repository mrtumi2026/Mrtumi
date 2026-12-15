'use strict';

/**
 * Calls to Meta's Graph API for the seller's own Page. Every function takes fetchImpl so tests never
 * reach Facebook. Tokens travel in the request body or the Authorization header, never in a logged URL.
 */
const crypto = require('node:crypto');

const VERSION = 'v26.0';
const API_ROOT = `https://graph.facebook.com/${VERSION}/`;
const DIALOG = `https://www.facebook.com/${VERSION}/dialog/oauth`;
const TIMEOUT_MS = 15_000;
// What the seller is asked to allow. Each needs Meta App Review before sellers outside the test list can use it.
const SCOPES = ['pages_show_list', 'pages_read_engagement', 'pages_read_user_content', 'pages_manage_posts', 'pages_manage_engagement', 'pages_messaging', 'pages_manage_metadata', 'business_management'];

function proof(token, appSecret) {
  return appSecret ? crypto.createHmac('sha256', appSecret).update(token).digest('hex') : '';
}

class GraphError extends Error {
  constructor(status, code) {
    super(`Facebook answered ${status}${code ? ` (code ${code})` : ''}`);
    this.safe = true; this.status = status; this.code = code || 0;
    // 190: the token no longer works (password change, page access removed). The seller must connect again.
    this.tokenBroken = code === 190 || code === 102;
  }
}

async function call(path, { method = 'GET', token = '', appSecret = '', params = {}, fetchImpl = fetch } = {}) {
  const url = new URL(path.startsWith('https://') ? path : `${API_ROOT}${path.replace(/^\/+/, '')}`);
  if (url.hostname !== 'graph.facebook.com') throw new Error('Only graph.facebook.com may be called');
  url.searchParams.delete('access_token');
  const init = { method, headers: {}, signal: AbortSignal.timeout(TIMEOUT_MS) };
  const extra = { ...params };
  const p = token ? proof(token, appSecret) : '';
  if (p) extra.appsecret_proof = p;
  if (method === 'GET' || method === 'DELETE') {
    for (const [k, v] of Object.entries(extra)) url.searchParams.set(k, String(v));
    if (token) init.headers.Authorization = `Bearer ${token}`;
  } else {
    init.headers['Content-Type'] = 'application/x-www-form-urlencoded';
    init.body = new URLSearchParams({ ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [k, String(v)])), ...(token ? { access_token: token } : {}) }).toString();
  }
  const response = await fetchImpl(url.toString(), init);
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new GraphError(response.status, Number(body?.error?.code) || 0);
  }
  return response.json();
}

function loginUrl({ appId, redirectUri, state }) {
  const url = new URL(DIALOG);
  url.searchParams.set('client_id', appId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('state', state);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', SCOPES.join(','));
  return url.toString();
}

/** Login code → long-lived user token (about 60 days). Page tokens made from it do not expire. */
async function exchangeCode({ appId, appSecret, redirectUri, code, fetchImpl }) {
  const short = await call('oauth/access_token', { params: { client_id: appId, client_secret: appSecret, redirect_uri: redirectUri, code }, fetchImpl });
  if (!short?.access_token) throw new GraphError(400, 0);
  const long = await call('oauth/access_token', { params: { grant_type: 'fb_exchange_token', client_id: appId, client_secret: appSecret, fb_exchange_token: short.access_token }, fetchImpl });
  return String(long?.access_token || short.access_token);
}

/**
 * The seller's own Meta app: a short user token copied from Graph API Explorer becomes a
 * long-lived one, so the Page tokens made from it do not expire.
 */
async function longLivedUserToken({ appId, appSecret, token, fetchImpl }) {
  const data = await call('oauth/access_token', { params: { grant_type: 'fb_exchange_token', client_id: appId, client_secret: appSecret, fb_exchange_token: token }, fetchImpl });
  if (!data?.access_token) throw new GraphError(400, 0);
  return String(data.access_token);
}

/** Pages the seller manages and allowed. */
async function listPages({ userToken, appSecret, fetchImpl }) {
  const data = await call('me/accounts', { token: userToken, appSecret, params: { fields: 'id,name,link,access_token,instagram_business_account{id}', limit: 50 }, fetchImpl });
  return (data?.data || []).filter((p) => /^\d{5,30}$/.test(String(p.id)) && p.access_token).map((p) => ({
    id: String(p.id), name: String(p.name || '').slice(0, 191), link: String(p.link || '').slice(0, 300), token: String(p.access_token), igUserId: p.instagram_business_account?.id ? String(p.instagram_business_account.id) : null,
  }));
}

/** Starts the comment and message notifications for this Page. */
function subscribePage({ pageId, token, appSecret, fetchImpl }) {
  return call(`${pageId}/subscribed_apps`, { method: 'POST', token, appSecret, params: { subscribed_fields: 'feed,messages' }, fetchImpl });
}
function unsubscribePage({ pageId, token, appSecret, fetchImpl }) {
  return call(`${pageId}/subscribed_apps`, { method: 'DELETE', token, appSecret, fetchImpl });
}
async function publishPost({ pageId, token, appSecret, message, link, fetchImpl }) {
  const data = await call(`${pageId}/feed`, { method: 'POST', token, appSecret, params: { message, link }, fetchImpl });
  if (!data?.id) throw new GraphError(502, 0);
  return String(data.id);
}
async function replyToComment({ commentId, token, appSecret, message, fetchImpl }) {
  const data = await call(`${commentId}/comments`, { method: 'POST', token, appSecret, params: { message }, fetchImpl });
  return String(data?.id || '');
}
function likeComment({ commentId, token, appSecret, fetchImpl }) {
  return call(`${commentId}/likes`, { method: 'POST', token, appSecret, fetchImpl });
}
/** One private message to the person who commented (Meta allows one, within 7 days of the comment). */
async function privateReply({ pageId, commentId, token, appSecret, message, fetchImpl }) {
  const data = await call(`${pageId}/messages`, { method: 'POST', token, appSecret, params: { recipient: JSON.stringify({ comment_id: commentId }), message: JSON.stringify({ text: message }) }, fetchImpl });
  return String(data?.message_id || '');
}

async function collect(path, { token, appSecret, params, max, fetchImpl }) {
  const items = [];
  let next = path; let first = true;
  while (next && items.length < max) {
    const data = await call(next, { token, appSecret, params: first ? params : {}, fetchImpl });
    first = false;
    items.push(...(data?.data || []));
    const following = data?.paging?.next;
    next = following && new URL(following).hostname === 'graph.facebook.com' ? following : null;
  }
  return items.slice(0, max);
}

/**
 * The Page's past posts with comments and the seller's replies, and past inbox conversations.
 * Only what Facebook returns; inbox history can be missing if the permission is not granted yet.
 */
async function fetchHistory({ pageId, token, appSecret, fetchImpl, maxPosts = 300, maxConversations = 200 }) {
  const posts = await collect(`${pageId}/posts`, {
    token, appSecret, fetchImpl, max: maxPosts,
    params: { fields: 'id,message,created_time,comments.limit(50){id,message,from,created_time,comments.limit(5){id,message,from}}', limit: 50 },
  });
  let conversations = []; let inboxProblem = '';
  try {
    conversations = await collect(`${pageId}/conversations`, {
      token, appSecret, fetchImpl, max: maxConversations,
      params: { fields: 'messages.limit(30){message,from,created_time}', platform: 'messenger', limit: 50 },
    });
  } catch (error) {
    inboxProblem = error.safe ? error.message : 'no answer';
  }
  return { posts, conversations, inboxProblem };
}

/**
 * Newest comments and replies on the Page's recent posts, oldest first. Used every few minutes because,
 * without Meta review, no webhook arrives for customers' comments.
 */
async function recentComments({ pageId, token, appSecret, fetchImpl, posts = 15 }) {
  const data = await call(`${pageId}/posts`, {
    token, appSecret, fetchImpl,
    params: { fields: 'id,comments.filter(stream).order(reverse_chronological).limit(50){id,message,from,created_time,parent{id}}', limit: posts },
  });
  const out = [];
  for (const post of data?.data || []) {
    for (const c of post.comments?.data || []) out.push({ ...c, post_id: String(post.id) });
  }
  return out.sort((a, b) => String(a.created_time || '').localeCompare(String(b.created_time || '')));
}

/**
 * Inbox conversations changed most recently, each with its newest messages (oldest first).
 * Used every few minutes, like comments. Facebook answers only when the app may read the Page inbox.
 */
async function recentConversations({ pageId, token, appSecret, fetchImpl, limit = 20 }) {
  const data = await call(`${pageId}/conversations`, {
    token, appSecret, fetchImpl,
    params: { platform: 'messenger', fields: 'id,updated_time,messages.limit(10){id,message,from,created_time}', limit },
  });
  return (data?.data || []).map((c) => ({
    id: String(c.id || ''),
    updated_time: c.updated_time || '',
    messages: [...(c.messages?.data || [])].sort((a, b) => String(a.created_time || '').localeCompare(String(b.created_time || ''))),
  }));
}

const FB_IMAGE_HOST = /(^|\.)fbcdn\.net$/;
/** Only Facebook's own picture servers, over https. Anything else in a post is ignored. */
function photoUrl(src) {
  try { const url = new URL(String(src || '')); return url.protocol === 'https:' && FB_IMAGE_HOST.test(url.hostname) ? url.toString() : ''; } catch (_e) { return ''; }
}
function postPhotos(post, max = 10) {
  const found = [];
  const take = (a) => { if (a && (a.media_type === 'photo' || a.type === 'photo')) { const u = photoUrl(a.media?.image?.src); if (u && !found.includes(u)) found.push(u); } };
  for (const a of post.attachments?.data || []) {
    if (a.media_type === 'album' || a.subattachments) for (const sub of a.subattachments?.data || []) take(sub);
    else take(a);
  }
  if (!found.length && post.full_picture && (post.attachments?.data || []).some((a) => a.media_type === 'photo' || a.media_type === 'album')) { const u = photoUrl(post.full_picture); if (u) found.push(u); }
  return found.slice(0, max);
}
/**
 * The Page's own newest posts with their photos, for turning them into draft products.
 * Needs only pages_read_engagement, which the AI Manager already asks for.
 */
async function productPosts({ pageId, token, appSecret, fetchImpl, limit = 25 }) {
  const data = await call(`${pageId}/posts`, {
    token, appSecret, fetchImpl,
    params: { fields: 'id,message,created_time,permalink_url,full_picture,attachments{media_type,type,media{image{src}},subattachments.limit(10){media_type,type,media{image{src}}}}', limit: Math.min(50, limit) },
  });
  return (data?.data || []).filter((p) => p && p.id).map((p) => {
    let link = '';
    try { const u = new URL(String(p.permalink_url || '')); if (u.protocol === 'https:' && /(^|\.)facebook\.com$/.test(u.hostname)) link = u.toString().slice(0, 300); } catch (_e) { link = ''; }
    return { id: String(p.id).slice(0, 120), message: String(p.message || ''), created_time: p.created_time || '', permalink_url: link, photos: postPhotos(p) };
  });
}

/** A reply to a customer who wrote within the last 24 hours (Meta's standard messaging window). */
async function sendMessage({ pageId, recipientId, token, appSecret, message, fetchImpl }) {
  const data = await call(`${pageId}/messages`, {
    method: 'POST', token, appSecret, fetchImpl,
    params: { recipient: JSON.stringify({ id: String(recipientId) }), messaging_type: 'RESPONSE', message: JSON.stringify({ text: String(message).slice(0, 2000) }) },
  });
  return String(data?.message_id || '');
}

/** True when the X-Hub-Signature-256 header was made with our app secret over these exact bytes. */
function validSignature(rawBody, header, appSecret) {
  if (!appSecret || !Buffer.isBuffer(rawBody) || typeof header !== 'string' || !header.startsWith('sha256=')) return false;
  const expected = Buffer.from(crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex'));
  const given = Buffer.from(header.slice(7));
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

module.exports = { VERSION, SCOPES, GraphError, call, productPosts, photoUrl, loginUrl, exchangeCode, longLivedUserToken, recentComments, recentConversations, sendMessage, listPages, subscribePage, unsubscribePage, publishPost, replyToComment, likeComment, privateReply, fetchHistory, validSignature };
