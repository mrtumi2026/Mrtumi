'use strict';

/**
 * MR.TUMI AI কর্মচারী: the seller's pages in the vendor panel, Facebook Login, and Meta's webhook.
 * Works only on MySQL and only when META_APP_ID / META_APP_SECRET are set; otherwise the page explains that.
 */
const crypto = require('node:crypto');
const express = require('express');
const { env } = require('../config/env');
const { requireVendor } = require('../middleware/auth');
const { requireCsrf } = require('../middleware/csrf');
const { createRateLimiter } = require('../middleware/rateLimit');
const { asyncHandler } = require('../utils/asyncHandler');
const { encryptProviderToken, decryptProviderToken } = require('../utils/providerTokenSecurity');
const { logger } = require('../utils/logger');
const repo = require('../repositories/sellerAiRepository');
const employee = require('../services/sellerBot/employee');
const brain = require('../services/sellerBot/brain');
const graph = require('../services/sellerBot/graph');
const postImport = require('../services/sellerBot/postImport');

const router = express.Router();
const mysqlActive = () => env.db.client === 'mysql';
const origin = () => (/^https:\/\//.test(env.appUrl) ? env.appUrl.replace(/\/+$/, '') : '');
const redirectUri = () => `${origin()}/vendor/ai-employee/callback`;
const L = (req, en, bn) => (req.locale === 'en' ? en : bn);
const id = (value) => { const n = Number(value); return Number.isInteger(n) && n > 0 ? n : null; };

// ── Meta webhook: signed server-to-server calls, mounted before sessions ──
const webhook = express.Router();
webhook.get('/webhooks/meta', (req, res) => {
  const token = env.meta.webhookVerifyToken;
  const given = String(req.query['hub.verify_token'] || '');
  const same = token && given.length === token.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token));
  if (req.query['hub.mode'] === 'subscribe' && same) return res.type('text/plain').send(String(req.query['hub.challenge'] || '').slice(0, 200));
  return res.sendStatus(403);
});
webhook.post('/webhooks/meta', (req, res) => {
  if (!mysqlActive() || !employee.featureReady()) return res.sendStatus(404);
  if (!graph.validSignature(req.rawBody, req.get('x-hub-signature-256'), env.meta.appSecret)) return res.sendStatus(401);
  // Meta wants a quick 200; the work continues after the answer.
  res.sendStatus(200);
  setImmediate(() => { employee.handleWebhook(req.body).catch((error) => logger.warn('Seller AI webhook failed', { problem: error.safe ? error.message : 'unexpected' })); });
  return undefined;
});

// ── Seller pages ──
// Open to a newly registered seller too (pending approval): the employee can be hired and start learning at once.
async function sellerOnly(req, res, next) {
  if (!mysqlActive()) return res.redirect('/vendor/dashboard');
  try {
    const vendor = await require('../db/mysqlPool').queryOne('SELECT id, shop_name, status, lifecycle_status FROM vendors WHERE id=?', [req.session.vendorUser.id]);
    if (!vendor || Number(vendor.status) !== 1 || !['pending', 'active', 'action_required'].includes(vendor.lifecycle_status)) return res.redirect('/vendor/onboarding');
    req.aiVendor = vendor;
    return next();
  } catch (error) { return next(error); }
}
// MR.TUMI admin keeps full control: when it stops a seller's employee, the seller can still look but not change or restart it.
async function notStopped(req, res, next) {
  try {
    const me = await repo.getEmployee(req.aiVendor.id);
    if (me && Number(me.admin_blocked)) { req.flash('error', L(req, 'MR.TUMI has paused your MR.TUMI AI Manager. Contact MR.TUMI support.', 'MR.TUMI আপনার মিস্টার তুমি এআই ম্যানেজার বন্ধ রেখেছে। MR.TUMI সাপোর্টে যোগাযোগ করুন।')); return res.redirect('/vendor/ai-employee'); }
    return next();
  } catch (error) { return next(error); }
}
const gate = [requireVendor, sellerOnly];
const writeLimiter = createRateLimiter({ keyPrefix: 'seller_ai_write', windowMs: 60 * 60 * 1000, max: 300, keyGenerator: (req) => String(req.session.vendorUser.id) });

router.get('/vendor/ai-employee', gate, asyncHandler(async (req, res) => {
  const vendorId = req.aiVendor.id;
  const me = await repo.ensureEmployee(vendorId);
  const [counts, open, events, posts, site, minPriceProducts, imports] = await Promise.all([
    repo.countKnowledge(vendorId), repo.openQuestions(vendorId, 20), repo.recentEvents(vendorId, 30), repo.listPosts(vendorId, 20), repo.siteFacts(res.locals.siteSettings || {}), repo.listMinPriceProducts(vendorId), repo.listImports(vendorId, 30),
  ]);
  const ready = brain.readiness({ employee: me, activeKnowledge: counts.active, reviewKnowledge: counts.review, openQuestions: open.length, site });
  const testResult = req.session.aiTest || null;
  delete req.session.aiTest;
  const pages = (req.session.aiPages && req.session.aiPages.until > Date.now()) ? req.session.aiPages.list.map(({ id: pid, name }) => ({ id: pid, name })) : [];
  res.render('vendor/ai-employee', {
    title: L(req, 'MR.TUMI AI Manager', 'মিস্টার তুমি এআই ম্যানেজার'), me, counts, open, events, posts, site, ready, pages,
    featureReady: employee.featureReady(), publicAddress: Boolean(origin()), allOff: employee.allOff(res.locals.siteSettings || {}), vendorActive: req.aiVendor.lifecycle_status === 'active',
    testResult, minPriceProducts, imports, inboxTest: req.session.aiInboxTest || null,
  });
}));

// The seller tries the inbox chat. The conversation is kept in the seller's own session only.
router.post('/vendor/ai-employee/inbox-test', gate, requireCsrf, notStopped, writeLimiter, asyncHandler(async (req, res) => {
  const text = String(req.body.message || '').trim().slice(0, 500);
  if (text) {
    const prev = req.session.aiInboxTest || { state: null, log: [] };
    const turn = await employee.testInbox(req.aiVendor.id, text, prev.state);
    req.session.aiInboxTest = { state: turn.state, log: [...prev.log, { q: text, a: turn.action === 'skip' ? '' : turn.reply, checkout: turn.action === 'checkout', needsSeller: turn.needsSeller }].slice(-12) };
  }
  res.redirect('/vendor/ai-employee#inbox-chat');
}));
router.post('/vendor/ai-employee/inbox-test/reset', gate, requireCsrf, (req, res) => {
  delete req.session.aiInboxTest;
  res.redirect('/vendor/ai-employee#inbox-chat');
});

// Lowest prices for bargaining: one box per product, empty = fixed price.
router.post('/vendor/ai-employee/min-prices', gate, requireCsrf, notStopped, writeLimiter, asyncHandler(async (req, res) => {
  let saved = 0; let invalid = 0;
  for (const [key, value] of Object.entries(req.body || {}).slice(0, 600)) {
    const match = /^min_(\d{1,12})$/.exec(key);
    if (!match) continue;
    const taka = String(value || '').trim();
    if (taka && !/^\d{1,9}$/.test(taka)) { invalid += 1; continue; }
    const result = await repo.setMinPrice(req.aiVendor.id, Number(match[1]), taka ? Number(taka) * 100 : 0);
    if (result === 'invalid') invalid += 1; else if (result === 'saved') saved += 1;
  }
  if (invalid) req.flash('error', L(req, `${invalid} lowest price(s) were not saved: each must be below the product price.`, `${invalid}টি সর্বনিম্ন দাম সেভ হয়নি: দাম পণ্যের দামের চেয়ে কম হতে হবে।`));
  else req.flash('success', L(req, 'Lowest prices saved.', 'সর্বনিম্ন দাম সেভ হয়েছে।'));
  res.redirect('/vendor/ai-employee#bargain');
}));

router.post('/vendor/ai-employee/settings', gate, requireCsrf, notStopped, writeLimiter, asyncHandler(async (req, res) => {
  await repo.ensureEmployee(req.aiVendor.id);
  await repo.saveSettings(req.aiVendor.id, req.body);
  req.flash('success', L(req, 'Settings saved.', 'সেটিংস সেভ হয়েছে।'));
  res.redirect('/vendor/ai-employee#settings');
}));

router.post('/vendor/ai-employee/switch', gate, requireCsrf, notStopped, writeLimiter, asyncHandler(async (req, res) => {
  const on = req.body.on === '1';
  await repo.setSwitch(req.aiVendor.id, on);
  req.flash('success', on ? L(req, 'Your AI Manager is answering now.', 'এআই ম্যানেজার এখন উত্তর দিচ্ছে।') : L(req, 'Your AI Manager is resting. You answer yourself.', 'এআই ম্যানেজার বিশ্রামে। এখন আপনি নিজে উত্তর দেবেন।'));
  res.redirect('/vendor/ai-employee');
}));

router.post('/vendor/ai-employee/mode', gate, requireCsrf, notStopped, writeLimiter, asyncHandler(async (req, res) => {
  const live = req.body.mode === 'live';
  if (live) {
    const me = await repo.getEmployee(req.aiVendor.id);
    if (!me || !me.exam_passed_at) { req.flash('error', L(req, 'Pass the test-chat exam first.', 'আগে পরীক্ষার চ্যাটে পাস করতে হবে।')); return res.redirect('/vendor/ai-employee#exam'); }
  }
  await repo.setMode(req.aiVendor.id, live ? 'live' : 'shadow');
  req.flash('success', live ? L(req, 'Your AI Manager will now reply to customers.', 'এখন থেকে এআই ম্যানেজার কাস্টমারকে নিজে উত্তর দেবে।') : L(req, 'Practice mode: replies are only shown to you.', 'অনুশীলন মোড: উত্তর শুধু আপনাকে দেখাবে, কাস্টমারকে পাঠাবে না।'));
  return res.redirect('/vendor/ai-employee');
}));

router.post('/vendor/ai-employee/exam/start', gate, requireCsrf, notStopped, writeLimiter, asyncHandler(async (req, res) => {
  await employee.startExam(req.aiVendor.id);
  res.redirect('/vendor/ai-employee#exam');
}));
router.post('/vendor/ai-employee/exam/:index/mark', gate, requireCsrf, notStopped, writeLimiter, asyncHandler(async (req, res) => {
  const result = await employee.markExam(req.aiVendor.id, req.params.index, req.body.ok === '1');
  if (result.passed) req.flash('success', L(req, 'Passed! You can now let your AI Manager reply to customers.', 'পাস করেছে! এখন এআই ম্যানেজারকে কাস্টমারের উত্তর দেওয়া চালু করতে পারেন।'));
  res.redirect('/vendor/ai-employee#exam');
}));

router.post('/vendor/ai-employee/test', gate, requireCsrf, notStopped, writeLimiter, asyncHandler(async (req, res) => {
  const text = String(req.body.message || '').trim().slice(0, 500);
  if (text) {
    const answer = await employee.testChat(req.aiVendor.id, text);
    req.session.aiTest = { question: text, answer: answer.text, privateText: answer.privateText, action: answer.action, source: answer.source, intent: answer.intent };
  }
  res.redirect('/vendor/ai-employee#test-chat');
}));

// Facebook Login: the seller allows MR.TUMI to work on their Page. A Page link alone cannot give this access.
router.get('/vendor/ai-employee/connect', gate, (req, res) => {
  if (!employee.featureReady() || !origin()) { req.flash('error', L(req, 'Facebook connection is not switched on yet.', 'ফেসবুক সংযোগ এখনো চালু হয়নি।')); return res.redirect('/vendor/ai-employee'); }
  const state = crypto.randomBytes(24).toString('hex');
  req.session.aiOauthState = { state, until: Date.now() + 10 * 60 * 1000 };
  return res.redirect(graph.loginUrl({ appId: env.meta.appId, redirectUri: redirectUri(), state }));
});

router.get('/vendor/ai-employee/callback', gate, asyncHandler(async (req, res) => {
  const saved = req.session.aiOauthState; delete req.session.aiOauthState;
  const state = String(req.query.state || '');
  if (!saved || saved.until < Date.now() || state.length !== saved.state.length || !crypto.timingSafeEqual(Buffer.from(state), Buffer.from(saved.state))) {
    req.flash('error', L(req, 'The Facebook step expired. Please try again.', 'ফেসবুকের ধাপের সময় শেষ। আবার চেষ্টা করুন।')); return res.redirect('/vendor/ai-employee');
  }
  if (!req.query.code) { req.flash('error', L(req, 'Facebook permission was not given.', 'ফেসবুকে অনুমতি দেওয়া হয়নি।')); return res.redirect('/vendor/ai-employee'); }
  try {
    const userToken = await graph.exchangeCode({ appId: env.meta.appId, appSecret: env.meta.appSecret, redirectUri: redirectUri(), code: String(req.query.code) });
    const pages = await graph.listPages({ userToken, appSecret: env.meta.appSecret });
    if (!pages.length) { req.flash('error', L(req, 'No Page was shared. Choose your shop Page in the Facebook window.', 'কোনো পেজ শেয়ার করা হয়নি। ফেসবুকের জানালায় আপনার দোকানের পেজটি বেছে নিন।')); return res.redirect('/vendor/ai-employee'); }
    req.session.aiPages = { until: Date.now() + 10 * 60 * 1000, method: 'login', list: pages.map((p) => ({ ...p, token: encryptProviderToken(p.token) })) };
  } catch (error) {
    logger.warn('Seller AI Facebook login failed', { vendorId: req.aiVendor.id, problem: error.safe ? error.message : 'unexpected' });
    req.flash('error', L(req, 'Facebook did not answer. Please try again.', 'ফেসবুক উত্তর দেয়নি। আবার চেষ্টা করুন।'));
  }
  return res.redirect('/vendor/ai-employee#connect');
}));

// The seller's own Meta app (no Meta review, no trade licence): App ID, App Secret and a token from Graph API Explorer.
router.post('/vendor/ai-employee/own-app', gate, requireCsrf, notStopped, writeLimiter, asyncHandler(async (req, res) => {
  const appId = String(req.body.app_id || '').trim();
  const appSecret = String(req.body.app_secret || '').trim();
  const token = String(req.body.user_token || '').trim();
  if (!/^\d{5,30}$/.test(appId) || !/^[a-f0-9]{32}$/i.test(appSecret) || token.length < 20 || token.length > 1000) {
    req.flash('error', L(req, 'Check the App ID (numbers only), the App Secret (32 letters and numbers) and the token.', 'App ID (শুধু সংখ্যা), App Secret (৩২ অক্ষর) আর টোকেন ঠিকমতো কপি হয়েছে কিনা দেখুন।'));
    return res.redirect('/vendor/ai-employee/setup');
  }
  try {
    const longToken = await graph.longLivedUserToken({ appId, appSecret, token });
    const pages = await graph.listPages({ userToken: longToken, appSecret });
    if (!pages.length) { req.flash('error', L(req, 'No Page came with this token. In Graph API Explorer, allow your Page and copy the token again.', 'এই টোকেনে কোনো পেজ আসেনি। Graph API Explorer-এ পেজের অনুমতি দিয়ে আবার টোকেন কপি করুন।')); return res.redirect('/vendor/ai-employee/setup'); }
    req.session.aiPages = { until: Date.now() + 10 * 60 * 1000, method: 'own_app', appId, appSecret: encryptProviderToken(appSecret), list: pages.map((p) => ({ ...p, token: encryptProviderToken(p.token) })) };
  } catch (error) {
    logger.warn('Seller AI own-app connect failed', { vendorId: req.aiVendor.id, problem: error.safe ? error.message : 'unexpected' });
    req.flash('error', L(req, 'Facebook did not accept these. The token lasts about 1 hour: copy a new one and try again.', 'ফেসবুক এগুলো গ্রহণ করেনি। টোকেন প্রায় ১ ঘণ্টা কাজ করে: নতুন টোকেন কপি করে আবার চেষ্টা করুন।'));
    return res.redirect('/vendor/ai-employee/setup');
  }
  return res.redirect('/vendor/ai-employee#connect');
}));

router.get('/vendor/ai-employee/setup', gate, (req, res) => {
  res.render('vendor/ai-employee-setup', { title: L(req, 'Connect your Page', 'পেজ যুক্ত করার নিয়ম'), callbackOrigin: origin() || 'https://mrtumi.com' });
});

router.post('/vendor/ai-employee/pick', gate, requireCsrf, notStopped, writeLimiter, asyncHandler(async (req, res) => {
  const stash = req.session.aiPages;
  const page = stash && stash.until > Date.now() ? stash.list.find((p) => p.id === String(req.body.page_id || '')) : null;
  if (!page) { req.flash('error', L(req, 'Please connect with Facebook again.', 'আবার ফেসবুক দিয়ে কানেক্ট করুন।')); return res.redirect('/vendor/ai-employee'); }
  const owner = await repo.pageOwner(page.id);
  if (owner && owner !== req.aiVendor.id) { req.flash('error', L(req, 'This Page is already connected to another MR.TUMI shop.', 'এই পেজটি MR.TUMI-র অন্য একটি দোকানের সাথে যুক্ত।')); return res.redirect('/vendor/ai-employee'); }
  const token = decryptProviderToken(page.token);
  const ownApp = stash.method === 'own_app';
  const appSecret = ownApp ? decryptProviderToken(stash.appSecret) : env.meta.appSecret;
  try {
    await graph.subscribePage({ pageId: page.id, token, appSecret });
  } catch (error) {
    // With the seller's own app the Page is also checked every 2 minutes, so this is not fatal there.
    if (!ownApp) {
      req.flash('error', L(req, 'Facebook did not let us watch this Page. Check that you are an admin of it.', 'ফেসবুক এই পেজে কাজ করার অনুমতি দেয়নি। আপনি পেজের অ্যাডমিন কিনা দেখুন।'));
      return res.redirect('/vendor/ai-employee');
    }
  }
  await repo.ensureEmployee(req.aiVendor.id);
  await repo.connectPage(req.aiVendor.id, { ...page, token }, { method: ownApp ? 'own_app' : 'login', appId: stash.appId || null, appSecret: ownApp ? appSecret : '' });
  delete req.session.aiPages;
  // First job: read the Page. Runs in the background; the page shows progress.
  setImmediate(() => { employee.runStudy(req.aiVendor.id).catch(() => {}); });
  req.flash('success', L(req, `Connected to ${page.name}. Your AI Manager is now reading the Page.`, `${page.name} যুক্ত হয়েছে। এআই ম্যানেজার এখন পেজের পুরনো পোস্ট ও কমেন্ট পড়ছে।`));
  return res.redirect('/vendor/ai-employee');
}));

router.post('/vendor/ai-employee/restudy', gate, requireCsrf, notStopped, writeLimiter, asyncHandler(async (req, res) => {
  const me = await repo.getEmployee(req.aiVendor.id);
  if (me && me.connection_status === 'connected' && me.study_status !== 'studying') setImmediate(() => { employee.runStudy(req.aiVendor.id).catch(() => {}); });
  req.flash('success', L(req, 'Reading the Page again.', 'পেজ আবার পড়া শুরু হয়েছে।'));
  res.redirect('/vendor/ai-employee');
}));

router.post('/vendor/ai-employee/disconnect', gate, requireCsrf, writeLimiter, asyncHandler(async (req, res) => {
  const me = await repo.getWorkingEmployee(req.aiVendor.id);
  if (me && me.page_id && me.token) await graph.unsubscribePage({ pageId: me.page_id, token: me.token, appSecret: me.connect_method === 'own_app' ? me.appSecret : env.meta.appSecret }).catch(() => {});
  await repo.disconnectPage(req.aiVendor.id);
  req.flash('success', L(req, 'Page disconnected. Nothing more will be posted or answered.', 'পেজ বিচ্ছিন্ন হয়েছে। আর কোনো পোস্ট বা উত্তর যাবে না।'));
  res.redirect('/vendor/ai-employee');
}));

router.post('/vendor/ai-employee/posts/:id/approve', gate, requireCsrf, notStopped, writeLimiter, asyncHandler(async (req, res) => {
  const result = await employee.publishDraft(req.aiVendor.id, id(req.params.id), { caption: req.body.caption });
  req.flash(result === 'posted' ? 'success' : 'error', result === 'posted' ? L(req, 'Posted on your Page.', 'আপনার পেজে পোস্ট হয়েছে।') : L(req, 'Could not post. Try again later.', 'পোস্ট করা যায়নি। পরে আবার চেষ্টা করুন।'));
  res.redirect('/vendor/ai-employee#posts');
}));
router.post('/vendor/ai-employee/posts/:id/reject', gate, requireCsrf, notStopped, writeLimiter, asyncHandler(async (req, res) => {
  const post = await repo.getPost(req.aiVendor.id, id(req.params.id));
  if (post && post.status === 'draft') await repo.updatePost(req.aiVendor.id, post.id, { status: 'rejected' });
  res.redirect('/vendor/ai-employee#posts');
}));

// ── Products from the seller's Facebook posts: drafts only, the seller submits, MR.TUMI admin approves ──
router.post('/vendor/ai-employee/imports/fetch', gate, requireCsrf, notStopped, writeLimiter, asyncHandler(async (req, res) => {
  const me = await repo.getEmployee(req.aiVendor.id);
  if (!me || me.connection_status !== 'connected') req.flash('error', L(req, 'Connect your Facebook Page first.', 'আগে আপনার ফেসবুক পেজ কানেক্ট করুন।'));
  else if (employee.allOff(res.locals.siteSettings || {}) || (me.connect_method === 'login' && !employee.featureReady())) req.flash('error', L(req, 'MR.TUMI has paused this for now.', 'MR.TUMI এখন এটি বন্ধ রেখেছে।'));
  else {
    // Photos and AI reading take a while; the work continues after the answer.
    setImmediate(() => { postImport.importFromPage(req.aiVendor.id).catch((error) => logger.warn('Post import failed', { problem: error.safe ? error.message : 'unexpected' })); });
    req.flash('success', L(req, 'Reading your newest posts. Refresh this page in a minute to see the drafts.', 'আপনার নতুন পোস্টগুলো পড়া শুরু হয়েছে। এক মিনিট পরে পেজটি রিফ্রেশ করলে খসড়াগুলো দেখবেন।'));
  }
  res.redirect('/vendor/ai-employee#imports');
}));

// New posts read by themselves: on by default, the seller can switch it off. Switching back on starts from now.
router.post('/vendor/ai-employee/imports/auto', gate, requireCsrf, notStopped, writeLimiter, asyncHandler(async (req, res) => {
  await repo.ensureEmployee(req.aiVendor.id);
  const on = String(req.body.auto_import || '') === '1';
  await repo.setAutoImport(req.aiVendor.id, on);
  req.flash('success', on
    ? L(req, 'Your new posts will now become drafts by themselves within a few minutes.', 'এখন থেকে নতুন পোস্ট দিলে কয়েক মিনিটের মধ্যে নিজে থেকেই খসড়া হয়ে যাবে।')
    : L(req, 'New posts will not be read by themselves. You can still press the button.', 'নতুন পোস্ট আর নিজে থেকে পড়া হবে না। বাটন চেপে পড়াতে পারবেন।'));
  res.redirect('/vendor/ai-employee#imports');
}));

/** The product form, opened with what the post said. Category and stock stay empty for the seller. */
async function importForm(req, res, item, { draft, formError = '', status = 200 } = {}) {
  const sql = require('../db/mysqlPool');
  const { offerFormValues } = require('../services/commissionRules');
  const [categories, brands, vendor] = await Promise.all([
    sql.queryAll('SELECT id,name_bn AS name,status FROM categories WHERE status=1 ORDER BY sort_order,id'),
    sql.queryAll('SELECT id,name_bn AS name,status FROM brands WHERE status=1 ORDER BY id'),
    sql.queryOne('SELECT commission_rate_bps FROM vendors WHERE id=?', [req.aiVendor.id]),
  ]);
  res.locals.offerFormValues = offerFormValues;
  res.locals.vendorMarketPct = Number(vendor?.commission_rate_bps || 0) / 100;
  const main = item.photos.includes(String(draft.main_photo || '')) ? String(draft.main_photo) : item.photos[0];
  return res.status(status).render('vendor/product-form', {
    title: L(req, 'Product from your Facebook post', 'Facebook পোস্ট থেকে পণ্য'), product: null, categories, brands, variants: [], draft, formError,
    importDraft: { action: `/vendor/ai-employee/imports/${item.id}/submit`, photos: item.photos, main, postUrl: item.post_url || '', readBy: item.read_by },
  });
}
router.get('/vendor/ai-employee/imports/:id', gate, asyncHandler(async (req, res) => {
  const item = await repo.getImport(req.aiVendor.id, id(req.params.id));
  if (!item || item.status !== 'draft') return res.redirect('/vendor/ai-employee#imports');
  return importForm(req, res, item, { draft: postImport.formDraft(item) });
}));
router.post('/vendor/ai-employee/imports/:id/submit', gate, requireCsrf, notStopped, writeLimiter, asyncHandler(async (req, res, next) => {
  const vendorId = req.aiVendor.id;
  const importId = id(req.params.id);
  const item = await repo.getImport(vendorId, importId);
  if (!item || item.status !== 'draft') { req.flash('error', L(req, 'This draft was already submitted or removed.', 'এই খসড়াটি আগেই জমা হয়েছে বা বাদ দেওয়া হয়েছে।')); return res.redirect('/vendor/ai-employee#imports'); }
  const body = req.body || {};
  const several = String(body.sell_mode || '') === 'options';
  const stocks = (Array.isArray(body.variant_stock) ? body.variant_stock : [body.variant_stock]).map((v) => String(v ?? '').trim());
  const rowsTyped = (Array.isArray(body.variant_size) ? body.variant_size : [body.variant_size]).map((v, i) => String(v ?? '').trim() || String((Array.isArray(body.variant_color) ? body.variant_color : [body.variant_color])[i] ?? '').trim());
  // The post never says these; the seller must give them.
  const missing = !body.category_id ? L(req, 'Choose a category.', 'একটি ক্যাটাগরি বেছে নিন।')
    : (several ? rowsTyped.some((typed, i) => typed && !stocks[i]) : !String(body.stock ?? '').trim()) ? L(req, 'Enter the stock for every size or colour.', 'প্রতিটি সাইজ/কালারের স্টক লিখুন।') : '';
  if (missing) return importForm(req, res, item, { draft: body, formError: missing, status: 400 });
  if (!(await repo.claimImport(vendorId, importId))) { req.flash('error', L(req, 'This draft is already being submitted.', 'এই খসড়াটি জমা হচ্ছে।')); return res.redirect('/vendor/ai-employee#imports'); }
  const main = item.photos.includes(String(body.main_photo || '')) ? String(body.main_photo) : item.photos[0];
  try {
    const input = { ...body, image_url: main, image: undefined, variant_photos: {}, slug: require('../utils/slug').seoSlugFromEnglishName(body.name_en) };
    // Always waits for MR.TUMI admin approval, even for a Trusted seller.
    const productId = await require('../repositories/vendorPortalRepository').saveProduct(vendorId, input, { forceReview: true });
    await repo.setImportGallery(vendorId, productId, item.photos.filter((p) => p !== main));
    await repo.finishSubmit(vendorId, importId, productId);
    req.flash('success', L(req, 'Submitted. The product shows in the shop after MR.TUMI admin approves it.', 'জমা হয়েছে। MR.TUMI অ্যাডমিন অনুমোদন দিলে পণ্যটি দোকানে দেখাবে।'));
    return res.redirect('/vendor/products');
  } catch (error) {
    await repo.releaseImport(vendorId, importId);
    if (!(error && error.statusCode >= 400 && error.statusCode < 500)) return next(error);
    const shown = req.locale === 'en' ? (error.messageEn || error.message) : require('../utils/bnErrors').localizeError(error.message, req.locale);
    return importForm(req, res, item, { draft: body, formError: shown, status: 400 });
  }
}));
router.post('/vendor/ai-employee/imports/:id/dismiss', gate, requireCsrf, notStopped, writeLimiter, asyncHandler(async (req, res) => {
  await repo.dismissImport(req.aiVendor.id, id(req.params.id));
  res.redirect('/vendor/ai-employee#imports');
}));

// ── Teach page: answers the seller gives are memory, used without AI tokens ──
router.get('/vendor/ai-employee/teach', gate, asyncHandler(async (req, res) => {
  await repo.ensureEmployee(req.aiVendor.id);
  const [open, knowledge] = await Promise.all([repo.openQuestions(req.aiVendor.id, 100), repo.listKnowledge(req.aiVendor.id)]);
  res.render('vendor/ai-employee-teach', { title: L(req, 'Teach your AI Manager', 'এআই ম্যানেজারকে শেখান'), open, knowledge, prefill: String(req.query.q || '').slice(0, 200) });
}));
router.post('/vendor/ai-employee/teach', gate, requireCsrf, notStopped, writeLimiter, asyncHandler(async (req, res) => {
  const result = await employee.teachAnswer(req.aiVendor.id, { eventId: id(req.body.event_id), question: req.body.question, answer: req.body.answer });
  req.flash(result.ok ? 'success' : 'error', result.ok ? L(req, 'Learned. Next time it answers by itself.', 'শিখে নিয়েছে। পরের বার নিজেই উত্তর দেবে।') : L(req, 'Write both the question and the answer.', 'প্রশ্ন ও উত্তর দুটোই লিখুন।'));
  res.redirect('/vendor/ai-employee/teach');
}));
router.post('/vendor/ai-employee/teach/:id', gate, requireCsrf, notStopped, writeLimiter, asyncHandler(async (req, res) => {
  const knowledgeId = id(req.params.id);
  if (req.body.do === 'delete') await repo.deleteKnowledge(req.aiVendor.id, knowledgeId);
  else {
    const answer = brain.stripPii(String(req.body.answer || '')).trim().slice(0, 1000);
    await repo.updateKnowledge(req.aiVendor.id, knowledgeId, { answer: answer.length >= 2 ? answer : undefined, status: req.body.do === 'off' ? 'off' : 'active' });
  }
  req.flash('success', L(req, 'Saved.', 'সেভ হয়েছে।'));
  res.redirect('/vendor/ai-employee/teach');
}));
router.post('/vendor/ai-employee/questions/:id/close', gate, requireCsrf, notStopped, writeLimiter, asyncHandler(async (req, res) => {
  const eventId = id(req.params.id);
  if (eventId) await repo.resolveEvent(req.aiVendor.id, eventId);
  res.redirect(req.body.back === 'teach' ? '/vendor/ai-employee/teach' : '/vendor/ai-employee');
}));

// ── MR.TUMI admin: every seller's employee in one place, with a stop switch per seller and for all ──
const { requireAdmin } = require('../middleware/auth');
const adminGate = [requireAdmin, (req, res, next) => (mysqlActive() ? next() : res.redirect('/admin/dashboard'))];
router.get('/admin/seller-ai', adminGate, asyncHandler(async (req, res) => {
  const rows = await repo.adminList();
  res.render('admin/seller-ai', { title: 'মিস্টার তুমি এআই ম্যানেজার: সব সেলার', rows, allOff: employee.allOff(res.locals.siteSettings || {}) });
}));
router.get('/admin/seller-ai/:vendorId', adminGate, asyncHandler(async (req, res) => {
  const vendorId = id(req.params.vendorId);
  const me = vendorId ? await repo.getEmployee(vendorId) : null;
  if (!me) return res.redirect('/admin/seller-ai');
  const [events, knowledge, posts, open] = await Promise.all([repo.recentEvents(vendorId, 100), repo.listKnowledge(vendorId), repo.listPosts(vendorId, 50), repo.openQuestions(vendorId, 100)]);
  const shop = await require('../db/mysqlPool').queryOne('SELECT shop_name FROM vendors WHERE id=?', [vendorId]);
  res.render('admin/seller-ai-detail', { title: `মিস্টার তুমি এআই ম্যানেজার: ${shop ? shop.shop_name : vendorId}`, me, shopName: shop ? shop.shop_name : '', events, knowledge, posts, open });
}));
router.post('/admin/seller-ai/:vendorId/stop', adminGate, requireCsrf, asyncHandler(async (req, res) => {
  const vendorId = id(req.params.vendorId);
  const stop = req.body.stop === '1';
  if (vendorId) await repo.adminSetBlocked(vendorId, stop, stop ? req.body.note : '');
  req.flash('success', stop ? 'এই সেলারের মিস্টার তুমি এআই ম্যানেজার বন্ধ করা হয়েছে।' : 'এই সেলারের মিস্টার তুমি এআই ম্যানেজার আবার চালু করা যাবে।');
  res.redirect(req.get('Referrer') || '/admin/seller-ai');
}));
router.post('/admin/seller-ai-all', adminGate, requireCsrf, asyncHandler(async (req, res) => {
  const off = req.body.off === '1';
  await require('../repositories/settingsRepository').setSetting('seller_ai_all_off', off ? '1' : '0');
  req.flash('success', off ? 'সব সেলারের মিস্টার তুমি এআই ম্যানেজার বন্ধ করা হয়েছে।' : 'সব সেলারের মিস্টার তুমি এআই ম্যানেজার আবার চালু।');
  res.redirect('/admin/seller-ai');
}));

module.exports = router;
module.exports.webhook = webhook;
