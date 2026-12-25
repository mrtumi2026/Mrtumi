'use strict';

/**
 * The MR.TUMI AI কর্মচারী at work: studies the seller's Page, answers comments, posts approved products.
 * Every outside call (database, Facebook, product data) is passed in through `deps` so tests stay offline.
 * Nothing here throws into a caller: a Facebook problem never disturbs approving a product or a webhook reply.
 */
const { env } = require('../../config/env');
const { logger } = require('../../utils/logger');
const brain = require('./brain');
const graph = require('./graph');
const chat = require('./chat');

function defaultDeps() {
  const storefront = require('../../repositories/storefrontRepository');
  return {
    repo: require('../../repositories/sellerAiRepository'),
    graph,
    meta: env.meta,
    origin: env.appUrl,
    getSettings: () => require('../../repositories/settingsRepository').getAllSettings(),
    findProduct: async (id) => (await storefront.getStorefrontProductDetail(String(id), { locale: 'bn' }))?.product || null,
    sellerProducts: async (vendorId) => (await storefront.listStorefrontProducts({ vendorId, perPage: 48, locale: 'bn' }))?.items || [],
    now: () => new Date(),
  };
}
const withDeps = (deps) => ({ ...defaultDeps(), ...deps });

function featureReady(meta = env.meta) { return Boolean(meta.appId && meta.appSecret); }
/** The seller's own app signs its own calls; MR.TUMI's reviewed app uses the server secret. */
const secretFor = (employee, d) => (employee && employee.connect_method === 'own_app' ? employee.appSecret || '' : d.meta.appSecret);
/** Admin switch in settings that stops every seller's employee at once. */
const allOff = (settings = {}) => String(settings.seller_ai_all_off || '') === '1';
const publicOrigin = (origin) => (/^https:\/\//.test(String(origin || '')) ? String(origin).replace(/\/+$/, '') : '');

/** Everything `brain.decide` needs for one seller. Product facts come live from MR.TUMI. */
async function context(employee, { productId = null, d }) {
  const [settings, products, knowledge] = await Promise.all([d.getSettings(), d.sellerProducts(employee.vendor_id), d.repo.listKnowledge(employee.vendor_id, { status: 'active' })]);
  let product = null;
  if (productId) {
    const found = await d.findProduct(productId);
    if (found && Number(found.vendor_id) === Number(employee.vendor_id)) product = found;
  }
  return { product, products, knowledge, site: await d.repo.siteFacts(settings), siteSettings: settings, settings: employee, origin: publicOrigin(d.origin) || String(d.origin || '') };
}

// ── Study: the first job after the Page is connected ──
async function runStudy(vendorId, deps = {}) {
  const d = withDeps(deps);
  try {
    const employee = await d.repo.getWorkingEmployee(vendorId);
    if (!employee || employee.connection_status !== 'connected' || !employee.token) return 'not-connected';
    await d.repo.setStudy(vendorId, 'studying');
    const history = await d.graph.fetchHistory({ pageId: employee.page_id, token: employee.token, appSecret: secretFor(employee, d), fetchImpl: d.fetchImpl });
    const result = brain.studyHistory({ pageId: employee.page_id, posts: history.posts, conversations: history.conversations });
    await d.repo.replacePageHistory(vendorId, result.pairs);
    const learned = { active: result.pairs.filter((p) => p.status === 'active').length, review: result.pairs.filter((p) => p.status === 'review').length };
    await d.repo.setStudy(vendorId, 'done', { ...result.profile, learned, inboxProblem: history.inboxProblem || '' });
    return 'done';
  } catch (error) {
    logger.warn('Seller AI study failed', { vendorId, problem: error.safe ? error.message : 'unexpected' });
    if (error.tokenBroken) await Promise.resolve(d.repo.markBroken(vendorId)).catch(() => {});
    await Promise.resolve(d.repo.setStudy(vendorId, 'failed', { problem: error.safe ? error.message : 'unexpected' })).catch(() => {});
    return 'failed';
  }
}

// ── Comments ──
/** The seller answered a customer by hand: that answer becomes memory (no tokens next time). */
async function learnFromSeller(employee, value, d) {
  const parentId = String(value.parent_id || '');
  if (!parentId || parentId === String(value.post_id || '')) return 'not-a-reply';
  if (await d.repo.isBotReply(employee.vendor_id, value.comment_id)) return 'own-reply';
  const question = await d.repo.findEvent(employee.vendor_id, 'comment', parentId);
  const answer = brain.stripPii(String(value.message || '')).trim();
  if (!question || !question.customer_text || answer.length < 2 || brain.hasPii(value.message)) return 'nothing-to-learn';
  const key = brain.normalize(question.customer_text).slice(0, 500);
  if (!key) return 'nothing-to-learn';
  const intent = brain.detectIntent(question.customer_text);
  const review = /\d{6,}/.test(answer) || brain.mentionsMoney(answer) || ['price', 'stock'].includes(intent);
  await d.repo.addKnowledge(employee.vendor_id, { question: question.customer_text.slice(0, 500), question_key: key, answer: answer.slice(0, 1000), intent, source: 'seller_reply', status: review ? 'review' : 'active' });
  await d.repo.resolveEvent(employee.vendor_id, question.id);
  return review ? 'learned-for-review' : 'learned';
}

async function handleComment(pageId, value, deps = {}) {
  const d = withDeps(deps);
  if (value?.item !== 'comment' || value.verb !== 'add' || !value.comment_id) return 'ignored';
  const employee = await d.repo.getWorkingEmployeeByPage(pageId);
  if (!employee || employee.connection_status !== 'connected' || !employee.token) return 'no-employee';
  if (String(value.from?.id || '') === String(pageId)) return learnFromSeller(employee, value, d);
  // Our own reply, seen again while checking the Page (Facebook may hide who wrote it).
  if (await d.repo.isBotReply(employee.vendor_id, value.comment_id)) return 'own-reply';

  const text = String(value.message || '').trim();
  const productId = value.post_id ? await d.repo.productForPost(employee.vendor_id, value.post_id) : null;
  const active = Number(employee.vendor_status) === 1 && employee.lifecycle_status === 'active';
  const ctx = await context(employee, { productId, d });
  // MR.TUMI keeps full control: a stopped employee, or the switch for all sellers, overrides the seller.
  const working = active && Number(employee.bot_enabled) === 1 && !Number(employee.admin_blocked) && !allOff(ctx.siteSettings);
  const decision = text ? brain.decide({ text, ...ctx }) : { intent: 'praise', action: 'like', text: '', privateText: '', source: 'rule', needsSeller: false };
  // Customers get replies only after the seller switched to live AND the employee passed the test-chat exam.
  const shadow = employee.bot_mode !== 'live' || !employee.exam_passed_at;
  const eventId = await d.repo.recordEvent(employee.vendor_id, {
    channel: 'comment', externalId: value.comment_id, postId: value.post_id, productId: decision.productId || productId,
    customerText: brain.stripPii(text), intent: decision.intent, action: !working ? 'skipped' : shadow ? 'draft' : decision.action,
    replyText: [decision.text, decision.privateText].filter(Boolean).join(' || '), source: decision.source, needsSeller: decision.needsSeller,
  });
  if (!eventId) return 'duplicate';
  if (!working) return 'switched-off';
  if (shadow) return 'draft';
  if (decision.knowledgeId) await d.repo.useKnowledge(employee.vendor_id, decision.knowledgeId);
  const auth = { token: employee.token, appSecret: secretFor(employee, d), fetchImpl: d.fetchImpl };
  try {
    let replyId = '';
    if (decision.action === 'like' || decision.action === 'reply') await d.graph.likeComment({ commentId: value.comment_id, ...auth }).catch(() => {});
    if (decision.privateText) await d.graph.privateReply({ pageId, commentId: value.comment_id, message: decision.privateText, ...auth });
    if (decision.text && decision.action !== 'skip') replyId = await d.graph.replyToComment({ commentId: value.comment_id, message: decision.text, ...auth });
    await d.repo.finishEvent(employee.vendor_id, eventId, { action: decision.action === 'like' ? 'liked' : decision.action === 'reply' ? 'replied' : decision.action, replyExternalId: replyId });
    return decision.action;
  } catch (error) {
    if (error.tokenBroken) await d.repo.markBroken(employee.vendor_id);
    await d.repo.finishEvent(employee.vendor_id, eventId, { action: 'failed' });
    logger.warn('Seller AI reply failed', { vendorId: employee.vendor_id, problem: error.safe ? error.message : 'unexpected' });
    return 'failed';
  }
}

/** Meta sends a batch of Page changes. Comments are handled; inbox messages come in the next step. */
async function handleWebhook(body, deps = {}) {
  const results = [];
  if (body?.object !== 'page' || !Array.isArray(body.entry)) return results;
  for (const entry of body.entry.slice(0, 50)) {
    for (const change of (entry.changes || []).slice(0, 50)) {
      if (change.field !== 'feed') continue;
      try { results.push(await handleComment(String(entry.id), change.value || {}, deps)); }
      catch (error) { logger.warn('Seller AI webhook item failed', { problem: error.safe ? error.message : 'unexpected' }); results.push('error'); }
    }
  }
  return results;
}

// ── Checking the Page every few minutes ──
/** DATETIME values arrive as Date objects or as 'YYYY-MM-DD HH:MM:SS' in UTC. */
function asDate(value) {
  if (!value) return null;
  if (value instanceof Date) return value;
  const text = String(value);
  const t = new Date(/T/.test(text) ? text : `${text.replace(' ', 'T')}Z`);
  return Number.isNaN(t.getTime()) ? null : t;
}
const toDbTime = (iso) => { const t = new Date(iso); return Number.isNaN(t.getTime()) ? null : t.toISOString().slice(0, 19).replace('T', ' '); };

/** New comments since the last check go through the same steps as a webhook. Old comments are never answered. */
async function pollComments(vendorId, deps = {}) {
  const d = withDeps(deps);
  const employee = await d.repo.getWorkingEmployee(vendorId);
  if (!employee || employee.connection_status !== 'connected' || !employee.token) return { checked: 0 };
  const since = asDate(employee.poll_since);
  let comments;
  try {
    comments = await d.graph.recentComments({ pageId: employee.page_id, token: employee.token, appSecret: secretFor(employee, d), fetchImpl: d.fetchImpl });
  } catch (error) {
    if (error.tokenBroken) await d.repo.markBroken(vendorId);
    await d.repo.markPolled(vendorId);
    return { checked: 0, problem: error.safe ? error.message : 'unexpected' };
  }
  let newest = null; let handled = 0;
  for (const c of comments) {
    const at = new Date(String(c.created_time || '').replace(/\+0000$/, 'Z'));
    if (!since || Number.isNaN(at.getTime()) || at <= since) continue;
    await handleComment(employee.page_id, { item: 'comment', verb: 'add', comment_id: String(c.id), post_id: c.post_id, parent_id: c.parent?.id ? String(c.parent.id) : c.post_id, from: c.from || {}, message: c.message || '' }, d);
    handled += 1;
    newest = c.created_time;
  }
  await d.repo.markPolled(vendorId, newest ? toDbTime(String(newest).replace(/\+0000$/, 'Z')) : null);
  return { checked: comments.length, handled };
}

// ── Inbox (Messenger) ──
const INBOX_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Coupon for a bargained price (paid from the seller share) and the one-time checkout link. */
async function makeCheckoutLink(employee, order, deps = {}) {
  const d = withDeps(deps);
  let couponCode = '';
  if (order.agreedPaisa && order.agreedPaisa < order.listPaisa) {
    couponCode = await d.repo.createBargainCoupon(employee.vendor_id, {
      productId: order.productId, discountPaisa: (order.listPaisa - order.agreedPaisa) * order.qty, minPurchasePaisa: order.listPaisa * order.qty,
    });
  }
  const token = await d.repo.createCheckoutLink(employee.vendor_id, {
    productId: order.productId, variantId: order.variantId, qty: order.qty, couponCode, prefill: { name: order.name, phone: order.phone, address: order.address },
  });
  return `${String(publicOrigin(d.origin) || d.origin || '').replace(/\/+$/, '')}/o/${token}`;
}

/** Everything the inbox chat needs besides the message: live facts, memory, the seller's lowest prices. */
async function chatInput(employee, d) {
  const ctx = await context(employee, { d });
  const bargainEnabled = Number(employee.bargain_enabled) === 1;
  return { ...ctx, bargainEnabled, minPrices: bargainEnabled ? await d.repo.minPrices(employee.vendor_id) : {} };
}

/**
 * One customer message in the Page inbox. msg: { id, from: { id }, message, created_time }.
 * Same rules as comments: the seller's switch, MR.TUMI's stop, and practice mode until the exam is passed.
 */
async function handleMessage(employee, msg, deps = {}) {
  const d = withDeps(deps);
  const customer = String(msg.from?.id || '');
  if (!customer || !msg.id || customer === String(employee.page_id)) return 'ignored';
  const input = await chatInput(employee, d);
  const active = Number(employee.vendor_status) === 1 && employee.lifecycle_status === 'active';
  const working = active && Number(employee.bot_enabled) === 1 && Number(employee.inbox_enabled ?? 1) === 1 && !Number(employee.admin_blocked) && !allOff(input.siteSettings);
  const shadow = employee.bot_mode !== 'live' || !employee.exam_passed_at;
  const state = await d.repo.getChat(employee.vendor_id, customer);
  const turn = chat.chatTurn({ text: msg.message || '', state, ...input });
  const eventId = await d.repo.recordEvent(employee.vendor_id, {
    channel: 'message', externalId: msg.id, productId: turn.productId, customerText: turn.logText, intent: turn.intent,
    action: !working ? 'skipped' : shadow ? 'draft' : turn.action, replyText: turn.logReply, source: turn.source, needsSeller: turn.needsSeller,
  });
  if (!eventId) return 'duplicate';
  if (!working) return 'switched-off';
  let reply = turn.reply;
  if (turn.action === 'checkout') reply = reply.replace('{LINK}', shadow ? '[checkout link]' : await makeCheckoutLink(employee, turn.checkout, d));
  await d.repo.saveChat(employee.vendor_id, customer, turn.state);
  if (shadow) return 'draft';
  if (!reply || turn.action === 'skip') { await d.repo.finishEvent(employee.vendor_id, eventId, { action: 'skipped' }); return 'skip'; }
  if (turn.knowledgeId) await d.repo.useKnowledge(employee.vendor_id, turn.knowledgeId);
  try {
    const sentId = await d.graph.sendMessage({ pageId: employee.page_id, recipientId: customer, message: reply, token: employee.token, appSecret: secretFor(employee, d), fetchImpl: d.fetchImpl });
    await d.repo.finishEvent(employee.vendor_id, eventId, { action: turn.action === 'checkout' ? 'link_sent' : turn.action === 'reply' ? 'replied' : turn.action, replyExternalId: sentId });
    return turn.action;
  } catch (error) {
    if (error.tokenBroken) await d.repo.markBroken(employee.vendor_id);
    await d.repo.finishEvent(employee.vendor_id, eventId, { action: 'failed' });
    logger.warn('Seller AI inbox reply failed', { vendorId: employee.vendor_id, problem: error.safe ? error.message : 'unexpected' });
    return 'failed';
  }
}

/** New inbox messages since the last check, oldest first. Old messages and those past 24 hours are never answered. */
async function pollInbox(vendorId, deps = {}) {
  const d = withDeps(deps);
  const employee = await d.repo.getWorkingEmployee(vendorId);
  if (!employee || employee.connection_status !== 'connected' || !employee.token || Number(employee.inbox_enabled ?? 1) !== 1) return { checked: 0 };
  const since = asDate(employee.inbox_since);
  // First check after this update: start from now, so nothing old is answered.
  if (!since) { await d.repo.markInboxPolled(vendorId); return { checked: 0 }; }
  let conversations;
  try {
    conversations = await d.graph.recentConversations({ pageId: employee.page_id, token: employee.token, appSecret: secretFor(employee, d), fetchImpl: d.fetchImpl });
  } catch (error) {
    if (error.tokenBroken) await d.repo.markBroken(vendorId);
    await d.repo.markInboxPolled(vendorId, { problem: error.safe ? error.message : 'unexpected' });
    return { checked: 0, problem: error.safe ? error.message : 'unexpected' };
  }
  const now = d.now().getTime();
  const fresh = [];
  let newest = null;
  for (const conversation of conversations) {
    for (const m of conversation.messages) {
      const at = new Date(String(m.created_time || '').replace(/\+0000$/, 'Z'));
      if (Number.isNaN(at.getTime()) || at <= since) continue;
      if (!newest || at > newest) newest = at;
      if (String(m.from?.id || '') === String(employee.page_id) || now - at.getTime() > INBOX_WINDOW_MS) continue;
      fresh.push({ ...m, at });
    }
  }
  fresh.sort((a, b) => a.at - b.at);
  let handled = 0;
  for (const m of fresh) {
    await handleMessage(employee, m, d).catch((error) => logger.warn('Seller AI inbox item failed', { problem: error.safe ? error.message : 'unexpected' }));
    handled += 1;
  }
  await d.repo.markInboxPolled(vendorId, { newestSeen: newest ? newest.toISOString().slice(0, 19).replace('T', ' ') : null });
  return { checked: conversations.length, handled };
}

/** The seller tries the inbox chat (bargaining, ordering) as a customer. Nothing goes to Facebook, no link is made. */
async function testInbox(vendorId, text, state, deps = {}) {
  const d = withDeps(deps);
  const employee = await d.repo.ensureEmployee(vendorId);
  const turn = chat.chatTurn({ text: String(text || '').slice(0, 500), state, ...(await chatInput(employee, d)) });
  return { ...turn, reply: turn.reply.replace('{LINK}', `${String(publicOrigin(d.origin) || d.origin || '').replace(/\/+$/, '')}/o/…`) };
}

const POLL_EVERY_MS = 2 * 60 * 1000;
let polling = false; let lastPoll = 0; let timer = null;
/** Checks every connected Page that is due. Safe to call often: runs at most once every 2 minutes. */
async function pollDue(deps = {}) {
  const d = withDeps(deps);
  if (allOff(await d.getSettings())) return 0;
  const due = await d.repo.dueForPolling(20);
  for (const row of due) {
    await pollComments(Number(row.vendor_id), deps).catch(() => {});
    if (Number(row.inbox_enabled ?? 1) === 1) await pollInbox(Number(row.vendor_id), deps).catch(() => {});
  }
  if (d.repo.purgeOld) await Promise.resolve(d.repo.purgeOld()).catch(() => {});
  await autoImportDue(deps).catch((error) => logger.warn('Post auto-import failed', { problem: error.safe ? error.message : 'unexpected' }));
  return due.length;
}

/** New Page posts become draft products by themselves: a few sellers per pass, each at most once every 5 minutes. */
async function autoImportDue(deps = {}) {
  const d = withDeps(deps);
  if (!d.repo.dueForAutoImport) return 0;
  const importFromPage = d.importFromPage || require('./postImport').importFromPage;
  const rows = await d.repo.dueForAutoImport(3, 5);
  let ran = 0;
  for (const row of rows) {
    const since = asDate(row.auto_import_since);
    if (!since) continue;
    // A seller connected through MR.TUMI's app needs that app to be set up; the seller's own app works by itself.
    if (row.connect_method === 'login' && !featureReady(d.meta)) continue;
    await importFromPage(Number(row.vendor_id), deps, { since }).catch(() => {});
    ran += 1;
  }
  return ran;
}
function maybePoll() {
  if (env.db.client !== 'mysql' || env.isTest || process.env.NODE_ENV === 'test') return;
  const now = Date.now();
  if (polling || now - lastPoll < POLL_EVERY_MS) return;
  lastPoll = now; polling = true;
  setImmediate(() => { pollDue().catch((error) => logger.warn('Seller AI polling failed', { problem: error.safe ? error.message : 'unexpected' })).finally(() => { polling = false; }); });
}
/** A timer in the running app, plus maybePoll on site visits in case the host pauses idle apps. */
function startPolling() {
  if (timer || env.db.client !== 'mysql' || env.isTest || process.env.NODE_ENV === 'test') return;
  timer = setInterval(maybePoll, POLL_EVERY_MS);
  if (timer.unref) timer.unref();
}

// ── Products ──
async function publishCaption(employee, productId, caption, d) {
  const product = await d.findProduct(productId);
  const origin = publicOrigin(d.origin);
  return d.graph.publishPost({ pageId: employee.page_id, token: employee.token, appSecret: secretFor(employee, d), message: caption, link: brain.productUrl(origin, product), fetchImpl: d.fetchImpl });
}

/** Called after admin approval. Posts at once, or saves a draft when the seller chose "review first". */
async function announceVendorProduct(productId, deps = {}) {
  const d = withDeps(deps);
  try {
    const origin = publicOrigin(d.origin);
    if (!origin) return 'no-public-address';
    const product = await d.findProduct(productId);
    if (!product || !product.vendor_id || !(Number(product.new_price) > 0)) return 'not-public';
    const employee = await d.repo.getWorkingEmployee(product.vendor_id);
    if (!employee || employee.connection_status !== 'connected' || !employee.token || !Number(employee.auto_post)) return 'not-set-up';
    if (employee.connect_method === 'login' && !featureReady(d.meta)) return 'off';
    if (Number(employee.admin_blocked) || allOff(await d.getSettings())) return 'stopped-by-admin';
    if (await d.repo.postForProduct(product.vendor_id, product.id)) return 'already';
    const caption = brain.buildCaption(product, employee, { origin, shopName: employee.shop_name });
    if (Number(employee.review_first)) { await d.repo.savePost(product.vendor_id, { productId: product.id, status: 'draft', caption }); return 'draft'; }
    try {
      const fbPostId = await d.graph.publishPost({ pageId: employee.page_id, token: employee.token, appSecret: secretFor(employee, d), message: caption, link: brain.productUrl(origin, product), fetchImpl: d.fetchImpl });
      await d.repo.savePost(product.vendor_id, { productId: product.id, status: 'posted', caption, fbPostId });
      return 'posted';
    } catch (error) {
      if (error.tokenBroken) await d.repo.markBroken(product.vendor_id);
      await d.repo.savePost(product.vendor_id, { productId: product.id, status: 'failed', caption, problem: error.safe ? error.message : 'unexpected' });
      return 'failed';
    }
  } catch (error) {
    logger.warn('Seller AI product post failed', { productId: String(productId), problem: error.safe ? error.message : 'unexpected' });
    return 'failed';
  }
}

/** The seller approved a draft (possibly with an edited caption). */
async function publishDraft(vendorId, postId, { caption } = {}, deps = {}) {
  const d = withDeps(deps);
  const post = await d.repo.getPost(vendorId, postId);
  if (!post || !['draft', 'failed'].includes(post.status)) return 'not-found';
  const employee = await d.repo.getWorkingEmployee(vendorId);
  if (!employee || employee.connection_status !== 'connected' || !employee.token) return 'not-connected';
  const text = String(caption || post.caption).slice(0, 5000);
  if (!publicOrigin(d.origin)) return 'no-public-address';
  try {
    const fbPostId = await publishCaption(employee, post.product_id, text, d);
    await d.repo.updatePost(vendorId, postId, { status: 'posted', fbPostId, caption: text });
    return 'posted';
  } catch (error) {
    if (error.tokenBroken) await d.repo.markBroken(vendorId);
    await d.repo.updatePost(vendorId, postId, { status: 'failed', problem: error.safe ? error.message : 'unexpected', caption: text });
    return 'failed';
  }
}

/** The seller talks to the employee as a customer would. Nothing goes to Facebook, no tokens. */
async function testChat(vendorId, text, deps = {}) {
  const d = withDeps(deps);
  const employee = await d.repo.ensureEmployee(vendorId);
  const ctx = await context(employee, { d });
  return brain.decide({ text: String(text || '').slice(0, 500), ...ctx });
}

/** Starts (or restarts) the exam: 10 questions answered by the employee, each waiting for the seller's mark. */
async function startExam(vendorId, deps = {}) {
  const d = withDeps(deps);
  const me = await d.repo.ensureEmployee(vendorId);
  const ctx = await context(me, { d });
  const items = brain.examQuestions({ products: ctx.products, summary: me.study_summary }).map((q) => {
    const answer = brain.decide({ text: q, ...ctx });
    const shown = answer.action === 'like' ? '(লাইক দেবে)' : answer.action === 'skip' ? '(চুপ থাকবে)' : [answer.text, answer.privateText].filter(Boolean).join(' | ');
    return { q, a: shown.slice(0, 1000), action: answer.action, ok: null };
  });
  const exam = { items, started_at: d.now().toISOString() };
  await d.repo.saveExam(vendorId, exam, false);
  return exam;
}

/** The seller marks one answer right or wrong. All 10 right = passed. */
async function markExam(vendorId, index, ok, deps = {}) {
  const d = withDeps(deps);
  const me = await d.repo.getEmployee(vendorId);
  const exam = me && me.exam;
  const i = Number(index);
  if (!exam || !Array.isArray(exam.items) || !Number.isInteger(i) || i < 0 || i >= exam.items.length) return { ok: false, problem: 'not-found' };
  exam.items[i].ok = Boolean(ok);
  const passed = brain.examPassed(exam);
  await d.repo.saveExam(vendorId, exam, passed);
  return { ok: true, passed };
}

/** The seller answers a question the employee could not: saved as memory and marked done. */
async function teachAnswer(vendorId, { eventId = null, question = '', answer = '' }, deps = {}) {
  const d = withDeps(deps);
  let q = String(question || '').trim();
  if (eventId) {
    const event = await d.repo.getEvent(vendorId, eventId);
    if (!event) return { ok: false, problem: 'not-found' };
    q = q || String(event.customer_text || '');
  }
  const a = brain.stripPii(String(answer || '')).trim();
  const key = brain.normalize(q).slice(0, 500);
  if (key.length < 2 || a.length < 2) return { ok: false, problem: 'too-short' };
  const id = await d.repo.addKnowledge(vendorId, { question: brain.stripPii(q).slice(0, 500), question_key: key, answer: a.slice(0, 1000), intent: brain.detectIntent(q), source: 'taught', status: 'active' });
  if (eventId) await d.repo.resolveEvent(vendorId, eventId);
  return { ok: true, id };
}

module.exports = { allOff, autoImportDue, pollComments, pollInbox, handleMessage, testInbox, makeCheckoutLink, pollDue, maybePoll, startPolling, startExam, markExam, featureReady, runStudy, handleComment, handleWebhook, announceVendorProduct, publishDraft, testChat, teachAnswer, learnFromSeller };
