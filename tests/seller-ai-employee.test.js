'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const brain = require('../src/services/sellerBot/brain');
const graph = require('../src/services/sellerBot/graph');
const employee = require('../src/services/sellerBot/employee');
const { cleanSettings } = require('../src/repositories/sellerAiRepository');

const shirt = { id: 7, vendor_id: 3, name: 'সুতি শার্ট', name_bn: 'সুতি শার্ট', slug: 'cotton-shirt', new_price: 850, old_price: 1000, has_discount: true, is_in_stock: true, category_id: 2, category_name: 'শার্ট',
  variants: [{ size_label: 'M', is_in_stock: true }, { size_label: 'L', is_in_stock: false }, { size_label: 'XL', is_in_stock: true }], size_options: ['M', 'L', 'XL'] };
const panjabi = { id: 8, vendor_id: 3, name: 'পাঞ্জাবি', name_bn: 'পাঞ্জাবি', slug: 'panjabi', new_price: 1200, old_price: 1200, is_in_stock: true, category_id: 2, variants: [] };
const site = { inside: 70, outside: 130, paymentMethods: ['ক্যাশ অন ডেলিভারি', 'bKash'] };
const settings = { salutation: 'bhaiya_apu', caption_lang: 'bn', comment_mode: 'comment' };
const origin = 'https://mrtumi.com';

test('customer words are sorted into intents in Bangla, Banglish and English', () => {
  const cases = { 'dam koto?': 'price', pp: 'price', 'দাম কত ভাই': 'price', 'সাইজ কি আছে?': 'stock', 'XL ache?': 'stock', 'ঢাকার বাইরে ডেলিভারি চার্জ কত': 'delivery', 'bkash e pay kora jabe?': 'payment',
    '❤️': 'praise', 'খুব সুন্দর': 'praise', 'কোয়ালিটি ভালো তো?': 'question', 'ভুয়া পেজ, পণ্য পাইনি': 'complaint', 'order korbo': 'order', 'details plz': 'detail' };
  for (const [text, intent] of Object.entries(cases)) assert.equal(brain.detectIntent(text), intent, text);
});

test('phone numbers and emails are removed before saving; old money amounts are spotted', () => {
  assert.equal(brain.stripPii('call 01712-345678 or ০১৮১২৩৪৫৬৭৮, a@b.com'), 'call [ফোন] or [ফোন], [ইমেইল]');
  assert.ok(brain.mentionsMoney('দাম ৫০০ টাকা')); assert.ok(brain.mentionsMoney('price 450tk')); assert.ok(!brain.mentionsMoney('১০০% সুতি'));
});

test('price questions are answered from live MR.TUMI data with the product link', () => {
  const r = brain.decide({ text: 'dam koto?', product: shirt, products: [shirt, panjabi], site, settings, origin });
  assert.equal(r.action, 'reply'); assert.equal(r.source, 'site');
  assert.match(r.text, /^ভাইয়া\/আপু, সুতি শার্ট এর দাম ৳৮৫০ \(আগের দাম ৳১০০০\)।/);
  assert.match(r.text, /স্টকে আছে: M, XL।/);
  assert.match(r.text, /https:\/\/mrtumi\.com\/product\/cotton-shirt/);
  const inbox = brain.decide({ text: 'pp', product: shirt, site, settings: { ...settings, comment_mode: 'inbox', salutation: 'sir_madam' }, origin });
  assert.match(inbox.text, /^স্যার\/ম্যাডাম, ইনবক্সে/); assert.match(inbox.privateText, /৳৮৫০/);
});

test('no guessing: unknown product asks the seller, out of stock suggests the same seller\'s items', () => {
  const unknown = brain.decide({ text: 'dam koto?', products: [shirt, panjabi], site, settings, origin });
  assert.equal(unknown.action, 'unanswered'); assert.ok(unknown.needsSeller); assert.doesNotMatch(unknown.text, /৳/);
  const named = brain.decide({ text: 'পাঞ্জাবি দাম কত?', products: [shirt, panjabi], site, settings, origin });
  assert.equal(named.productId, 8);
  const out = brain.decide({ text: 'available?', product: { ...shirt, is_in_stock: false }, products: [shirt, panjabi], site, settings, origin });
  assert.match(out.text, /স্টকে নেই/); assert.match(out.text, /panjabi/);
});

test('complaints alert the seller, praise is only liked, delivery and payment come from the site', () => {
  assert.equal(brain.decide({ text: 'ফেক পেজ', site, settings }).action, 'alert');
  assert.equal(brain.decide({ text: '😍😍', site, settings }).action, 'like');
  assert.match(brain.decide({ text: 'delivery charge koto?', site, settings }).text, /৳৭০.*৳১৩০/);
  assert.match(brain.decide({ text: 'বিকাশে দেওয়া যাবে?', site, settings }).text, /bKash/);
  const noFee = brain.decide({ text: 'delivery charge koto?', site: { inside: 0, outside: 0, paymentMethods: [] }, settings });
  assert.equal(noFee.action, 'unanswered');
});

test('taught answers are used from memory with no AI call', () => {
  const knowledge = [{ id: 4, question: 'কাপড় কি সুতি', question_key: 'কাপড় কি সুতি', answer: 'জি, ১০০% সুতি।', status: 'active' }, { id: 5, question_key: 'ফেরত দেওয়া যাবে', answer: 'old', status: 'review' }];
  const r = brain.decide({ text: 'কাপড়টা কি সুতি?', knowledge, site, settings });
  assert.equal(r.source, 'memory'); assert.equal(r.knowledgeId, 4); assert.match(r.text, /১০০% সুতি/);
  assert.notEqual(brain.decide({ text: 'ফেরত দেওয়া যাবে?', knowledge, site, settings }).knowledgeId, 5);
  const priced = [{ id: 6, question_key: 'অফার আছে', answer: 'আজ ৫০০ টাকায় পাবেন', status: 'active' }];
  assert.equal(brain.decide({ text: 'অফার আছে?', knowledge: priced, site, settings }).knowledgeId, null);
});

test('captions carry MR.TUMI price, sizes and link; switches remove emoji and hashtags', () => {
  const c = brain.buildCaption(shirt, { caption_lang: 'bn', use_emoji: 1, use_hashtags: 1, brand_voice: 'ঈদ কালেকশন' }, { origin, shopName: 'Tumi Mart' });
  assert.match(c, /দাম: ৳৮৫০ \(আগের দাম ৳১০০০\)/); assert.match(c, /স্টকে আছে: M, XL/); assert.match(c, /ঈদ কালেকশন/); assert.match(c, /#MRTUMI #শার্ট #TumiMart/);
  const plain = brain.buildCaption(shirt, { caption_lang: 'en', use_emoji: 0, use_hashtags: 0 }, { origin });
  assert.doesNotMatch(plain, /#|🛍️/); assert.match(plain, /Price: Tk 850/);
});

test('studying a Page learns the seller\'s answers and style, never phone numbers or old prices', () => {
  const page = { id: '99' }; const c = (id, message, from, comments = []) => ({ id, message, from, comments: { data: comments } });
  const posts = [{ message: 'নতুন শার্ট #eid', comments: { data: [
    c('1', 'কাপড় কি সুতি?', { id: '5' }, [c('1a', 'জি আপু, ১০০% সুতি 😊', page)]),
    c('2', 'কাপড় কি সুতি', { id: '6' }, [c('2a', 'জি আপু, ১০০% সুতি 😊', page)]),
    c('3', 'দাম কত?', { id: '7' }, [c('3a', 'আপু দাম ৮০০ টাকা', page)]),
    c('4', 'নম্বর দিন', { id: '8' }, [c('4a', 'কল করুন 01712345678', page)]),
    c('5', 'সুন্দর', { id: '9' }),
  ] } }];
  const conversations = [{ messages: { data: [{ message: 'ভাইয়া হোম ডেলিভারি হয়?', from: { id: '10' }, created_time: '2026-01-01T10:00:00' }, { message: 'জি আপু, সারা দেশে', from: page, created_time: '2026-01-01T10:05:00' }] } }];
  const { pairs, profile } = brain.studyHistory({ pageId: '99', posts, conversations });
  const cotton = pairs.find((p) => p.question_key === 'কাপড় কি সুতি');
  assert.equal(cotton.status, 'active'); assert.equal(cotton.count, 2);
  assert.equal(pairs.find((p) => p.intent === 'price').status, 'review');
  assert.ok(!JSON.stringify(pairs).includes('01712345678'));
  assert.ok(pairs.some((p) => p.answer === 'জি আপু, সারা দেশে'));
  assert.equal(profile.language, 'bn'); assert.equal(profile.salutation, 'bhaiya_apu'); assert.equal(profile.usesHashtags, true); assert.equal(profile.customerComments, 5);
});

test('readiness shows what is missing', () => {
  const low = brain.readiness({ employee: { connection_status: 'not_connected' }, site });
  assert.ok(low.score < 30); assert.equal(low.items.find((i) => i.key === 'site').done, true);
  const high = brain.readiness({ employee: { connection_status: 'connected', study_status: 'done', settings_saved: 1, exam_passed_at: '2026-12-12' }, activeKnowledge: 12, site });
  assert.equal(brain.readiness({ employee: { connection_status: 'connected', study_status: 'done', settings_saved: 1 }, activeKnowledge: 12, site }).score, 80);
  assert.equal(high.score, 100);
});

test('Meta signatures, login link and token handling', async () => {
  const body = Buffer.from('{"object":"page"}');
  const sig = `sha256=${crypto.createHmac('sha256', 'app-secret').update(body).digest('hex')}`;
  assert.ok(graph.validSignature(body, sig, 'app-secret'));
  assert.ok(!graph.validSignature(body, sig, 'other'));
  assert.ok(!graph.validSignature(Buffer.from('{"object":"user"}'), sig, 'app-secret'));
  assert.ok(!graph.validSignature(body, undefined, 'app-secret'));
  const url = new URL(graph.loginUrl({ appId: '123', redirectUri: 'https://mrtumi.com/vendor/ai-employee/callback', state: 'abc' }));
  assert.equal(url.searchParams.get('state'), 'abc'); assert.match(url.searchParams.get('scope'), /pages_manage_engagement/);
  const seen = [];
  const fetchImpl = async (u, init) => { seen.push({ u, init }); return { ok: true, json: async () => ({ data: [], id: '1_2' }) }; };
  await graph.call('me/accounts', { token: 'secret-token', appSecret: 's', fetchImpl });
  assert.ok(!seen[0].u.includes('secret-token')); assert.equal(seen[0].init.headers.Authorization, 'Bearer secret-token'); assert.match(seen[0].u, /appsecret_proof=/);
  await assert.rejects(graph.call('https://evil.example/x', { fetchImpl }), /graph\.facebook\.com/);
  await assert.rejects(graph.call('x', { fetchImpl: async () => ({ ok: false, status: 400, json: async () => ({ error: { code: 190 } }) }) }), (e) => e.tokenBroken === true);
});

function fakeWorld(overrides = {}) {
  const calls = { graph: [], events: [], finished: [], learned: [], posts: [], resolved: [], broken: 0 };
  const emp = { vendor_id: 3, page_id: '99', token: 'page-token', connection_status: 'connected', bot_enabled: 1, bot_mode: 'live', exam_passed_at: '2026-12-12 10:00:00', vendor_status: 1, lifecycle_status: 'active',
    connect_method: 'login', salutation: 'bhaiya_apu', caption_lang: 'bn', comment_mode: 'comment', auto_post: 1, review_first: 0, use_emoji: 1, use_hashtags: 1, shop_name: 'Tumi Mart', ...overrides.employee };
  const events = new Map();
  const repo = {
    getWorkingEmployeeByPage: async (id) => (id === '99' ? emp : null), getWorkingEmployee: async () => emp, ensureEmployee: async () => emp,
    listKnowledge: async () => [], siteFacts: async () => site, productForPost: async (v, post) => (post === '99_1' ? 7 : null), useKnowledge: async () => {},
    recordEvent: async (v, e) => { if (events.has(e.externalId)) return null; const id = events.size + 1; events.set(e.externalId, { id, customer_text: e.customerText, ...e }); calls.events.push(e); return id; },
    finishEvent: async (v, id, f) => { calls.finished.push(f); }, markBroken: async () => { calls.broken += 1; },
    isBotReply: async (v, id) => id === 'bot-1', findEvent: async (v, ch, id) => events.get(id) || null, resolveEvent: async (v, id) => { calls.resolved.push(id); },
    addKnowledge: async (v, k) => { calls.learned.push(k); return 1; },
    postForProduct: async () => (overrides.already ? { id: 1 } : null), savePost: async (v, p) => { calls.posts.push(p); return 1; },
    ...overrides.repo,
  };
  const g = {
    likeComment: async (a) => { calls.graph.push(['like', a.commentId]); }, replyToComment: async (a) => { calls.graph.push(['reply', a.commentId, a.message]); return 'bot-1'; },
    privateReply: async (a) => { calls.graph.push(['private', a.commentId, a.message]); return 'm1'; },
    publishPost: async (a) => { calls.graph.push(['post', a.message, a.link]); return '99_5'; },
    ...overrides.graph,
  };
  const deps = { repo, graph: g, meta: { appId: '1', appSecret: 's' }, origin, getSettings: async () => ({}), findProduct: async (id) => (id === 7 ? shirt : null), sellerProducts: async () => [shirt, panjabi] };
  return { calls, deps, emp };
}
const comment = (fields) => ({ item: 'comment', verb: 'add', comment_id: 'c1', post_id: '99_1', parent_id: '99_1', from: { id: '555' }, message: 'dam koto?', ...fields });

test('live mode replies on Facebook once; duplicates and other pages are ignored', async () => {
  const { calls, deps } = fakeWorld();
  assert.equal(await employee.handleComment('99', comment(), deps), 'reply');
  assert.deepEqual(calls.graph.map((c) => c[0]), ['like', 'reply']);
  assert.match(calls.graph[1][2], /৳৮৫০/);
  assert.equal(calls.finished[0].action, 'replied'); assert.equal(calls.finished[0].replyExternalId, 'bot-1');
  assert.equal(await employee.handleComment('99', comment(), deps), 'duplicate');
  assert.equal(await employee.handleComment('123', comment({ comment_id: 'c9' }), deps), 'no-employee');
  assert.equal(calls.graph.length, 2);
});

test('practice mode and the off switch never touch Facebook', async () => {
  const shadow = fakeWorld({ employee: { bot_mode: 'shadow' } });
  assert.equal(await employee.handleComment('99', comment(), shadow.deps), 'draft');
  assert.equal(shadow.calls.events[0].action, 'draft'); assert.match(shadow.calls.events[0].replyText, /৳৮৫০/);
  const off = fakeWorld({ employee: { bot_enabled: 0 } });
  assert.equal(await employee.handleComment('99', comment(), off.deps), 'switched-off');
  const noExam = fakeWorld({ employee: { exam_passed_at: null } });
  assert.equal(await employee.handleComment('99', comment(), noExam.deps), 'draft');
  assert.equal(noExam.calls.graph.length, 0);
  const pending = fakeWorld({ employee: { lifecycle_status: 'pending' } });
  assert.equal(await employee.handleComment('99', comment(), pending.deps), 'switched-off');
  assert.equal(shadow.calls.graph.length + off.calls.graph.length + pending.calls.graph.length, 0);
});

test('the seller\'s own reply is learned; the bot\'s own reply and price answers are not used blindly', async () => {
  const { calls, deps } = fakeWorld({ employee: { bot_mode: 'shadow' } });
  await employee.handleComment('99', comment({ comment_id: 'q1', message: 'কাপড় কি সুতি?' }), deps);
  assert.equal(await employee.handleComment('99', comment({ comment_id: 'r1', parent_id: 'q1', from: { id: '99' }, message: 'জি ১০০% সুতি' }), deps), 'learned');
  assert.equal(calls.learned[0].source, 'seller_reply'); assert.equal(calls.learned[0].status, 'active'); assert.deepEqual(calls.resolved, [1]);
  assert.equal(await employee.handleComment('99', comment({ comment_id: 'bot-1', parent_id: 'q1', from: { id: '99' }, message: 'x' }), deps), 'own-reply');
  await employee.handleComment('99', comment({ comment_id: 'q2', message: 'pp' }), deps);
  assert.equal(await employee.handleComment('99', comment({ comment_id: 'r2', parent_id: 'q2', from: { id: '99' }, message: '৮৫০ টাকা' }), deps), 'learned-for-review');
  assert.equal(await employee.handleComment('99', comment({ comment_id: 'r3', parent_id: 'q1', from: { id: '99' }, message: 'call 01712345678' }), deps), 'nothing-to-learn');
});

test('a broken Facebook token marks the page for reconnecting', async () => {
  const broken = async () => { throw new graph.GraphError(400, 190); };
  const { calls, deps } = fakeWorld({ graph: { replyToComment: broken } });
  assert.equal(await employee.handleComment('99', comment(), deps), 'failed');
  assert.equal(calls.broken, 1); assert.equal(calls.finished[0].action, 'failed');
});

test('approved products post to the seller\'s Page, or wait as a draft when the seller asked to review', async () => {
  const live = fakeWorld();
  assert.equal(await employee.announceVendorProduct(7, live.deps), 'posted');
  assert.equal(live.calls.graph[0][2], 'https://mrtumi.com/product/cotton-shirt'); assert.equal(live.calls.posts[0].status, 'posted');
  const review = fakeWorld({ employee: { review_first: 1 } });
  assert.equal(await employee.announceVendorProduct(7, review.deps), 'draft'); assert.equal(review.calls.graph.length, 0);
  assert.equal(await employee.announceVendorProduct(7, fakeWorld({ already: true }).deps), 'already');
  assert.equal(await employee.announceVendorProduct(7, { ...live.deps, meta: { appId: '', appSecret: '' } }), 'off');
  assert.equal(await employee.announceVendorProduct(7, { ...live.deps, origin: 'http://localhost:3000' }), 'no-public-address');
  assert.equal(await employee.announceVendorProduct(7, fakeWorld({ employee: { auto_post: 0 } }).deps), 'not-set-up');
});

test('teaching saves the answer without phone numbers and closes the question', async () => {
  const { calls, deps } = fakeWorld({ repo: { getEvent: async () => ({ id: 4, customer_text: 'রং কয়টা?' }) } });
  assert.deepEqual(await employee.teachAnswer(3, { eventId: 4, answer: 'তিনটা রং, কল 01712345678' }, deps), { ok: true, id: 1 });
  assert.equal(calls.learned[0].answer, 'তিনটা রং, কল [ফোন]'); assert.deepEqual(calls.resolved, [4]);
  assert.equal((await employee.teachAnswer(3, { question: 'a', answer: '' }, deps)).ok, false);
});

test('settings are limited to known choices', () => {
  const s = cleanSettings({ comment_mode: 'spam', salutation: 'sir_madam', caption_lang: 'fr', auto_post: '1', brand_voice: 'x'.repeat(500) });
  assert.equal(s.comment_mode, 'comment'); assert.equal(s.salutation, 'sir_madam'); assert.equal(s.caption_lang, 'bn'); assert.equal(s.auto_post, 1); assert.equal(s.review_first, 0); assert.equal(s.brand_voice.length, 200);
});

test('wiring: signed webhook before sessions, seller pages protected by login and CSRF', () => {
  const server = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  assert.ok(server.indexOf("require('./src/routes/sellerAiEmployee').webhook") < server.indexOf('app.use(sessionManager)'));
  assert.ok(server.indexOf("app.use(require('./src/routes/sellerAiEmployee'));") < server.indexOf('app.use(vendorPanelRoutes)'));
  assert.match(server, /req\.rawBody = Buffer\.from\(buf\)/);
  const routes = fs.readFileSync(path.join(__dirname, '../src/routes/sellerAiEmployee.js'), 'utf8');
  for (const line of routes.split('\n').filter((l) => /router\.post\('\/vendor/.test(l))) assert.match(line, /gate, requireCsrf(, notStopped)?,/, line);
  for (const line of routes.split('\n').filter((l) => /router\.(post|get)\('\/admin/.test(l))) assert.match(line, /adminGate/, line);
  const rbac = require('../src/middleware/legacyAdminRbac');
  assert.equal(rbac.policyForAdminRoute('POST', '/admin/seller-ai/3/stop').key, 'vendors.manage');
  assert.equal(rbac.policyForAdminRoute('POST', '/admin/seller-ai-all').key, 'vendors.manage');
  for (const line of routes.split('\n').filter((l) => /router\.get\(/.test(l))) assert.match(line, /gate|adminGate/i, line);
  assert.match(routes, /validSignature\(req\.rawBody/);
  const catalog = fs.readFileSync(path.join(__dirname, '../src/routes/adminCatalog.js'), 'utf8');
  assert.match(catalog, /sellerAiEmployee\.announceVendorProduct\(approved\.id\)/);
});

test('the exam: 10 questions, all must be marked right before the employee may reply', async () => {
  const qs = brain.examQuestions({ products: [shirt], summary: { topQuestions: [{ text: 'দাম কত?' }, { text: 'কাপড় কি সুতি?' }] } });
  assert.equal(qs.length, 10);
  assert.match(qs[0], /সুতি শার্ট এর দাম কত/);
  assert.ok(qs.includes('কাপড় কি সুতি?'));
  assert.ok(!qs.includes('দাম কত?'), 'a near-copy of a fixed question is not asked twice');
  let saved = null; let passedFlag = null;
  const { deps, emp } = fakeWorld({ repo: { saveExam: async (v, exam, passed) => { saved = exam; passedFlag = passed; }, getEmployee: async () => ({ ...emp, exam: saved }) } });
  const exam = await employee.startExam(3, deps);
  assert.equal(exam.items.length, 10); assert.equal(passedFlag, false);
  assert.match(exam.items[0].a, /৳৮৫০/);
  for (let i = 0; i < 9; i += 1) assert.equal((await employee.markExam(3, i, true, deps)).passed, false);
  assert.equal((await employee.markExam(3, 9, false, deps)).passed, false);
  assert.equal((await employee.markExam(3, 9, true, deps)).passed, true); assert.equal(passedFlag, true);
  assert.equal((await employee.markExam(3, 42, true, deps)).ok, false);
});

test('MR.TUMI keeps control: a stopped employee or the all-off switch never replies or posts', async () => {
  const stopped = fakeWorld({ employee: { admin_blocked: 1 } });
  assert.equal(await employee.handleComment('99', comment(), stopped.deps), 'switched-off');
  assert.equal(await employee.announceVendorProduct(7, stopped.deps), 'stopped-by-admin');
  const all = fakeWorld();
  all.deps.getSettings = async () => ({ seller_ai_all_off: '1' });
  assert.equal(await employee.handleComment('99', comment(), all.deps), 'switched-off');
  assert.equal(await employee.announceVendorProduct(7, all.deps), 'stopped-by-admin');
  assert.equal(stopped.calls.graph.length + all.calls.graph.length, 0);
});

test('the seller\'s own Meta app works without MR.TUMI\'s app and signs with its own secret', async () => {
  const seen = [];
  const { deps } = fakeWorld({ employee: { connect_method: 'own_app', appSecret: 'seller-secret' }, graph: { publishPost: async (a) => { seen.push(a.appSecret); return '99_7'; } } });
  deps.meta = { appId: '', appSecret: '' };
  assert.equal(await employee.announceVendorProduct(7, deps), 'posted');
  assert.deepEqual(seen, ['seller-secret']);
});

test('checking the Page every 2 minutes answers only new comments, once', async () => {
  let polled = null;
  const list = [
    { id: 'old', message: 'dam koto?', from: { id: '5' }, created_time: '2026-12-13T03:00:00+0000', post_id: '99_1' },
    { id: 'n1', message: 'dam koto?', from: { id: '5' }, created_time: '2026-12-13T04:10:00+0000', post_id: '99_1' },
    { id: 'bot-1', message: 'ভাইয়া/আপু...', created_time: '2026-12-13T04:10:30+0000', post_id: '99_1', parent: { id: 'n1' } },
  ];
  const { calls, deps } = fakeWorld({ employee: { poll_since: '2026-12-13 04:00:00' }, repo: { markPolled: async (v, newest) => { polled = newest; } }, graph: { recentComments: async () => list } });
  const result = await employee.pollComments(3, deps);
  assert.equal(result.handled, 2);
  assert.deepEqual(calls.events.map((e) => e.externalId), ['n1']);
  assert.equal(calls.graph.filter((c) => c[0] === 'reply').length, 1);
  assert.equal(polled, '2026-12-13 04:10:30');
});

test('a shortened product name with a Bangla ending still finds the product, and an unclear one finds none', () => {
  const brain = require('../src/services/sellerBot/brain');
  const products = [
    { id: 1, name_bn: 'নন-স্টিক ফ্রাই প্যান ২৪ সেমি', name_en: 'Non-stick Fry Pan 24cm' },
    { id: 2, name_bn: 'স্টিলের পানির বোতল ১ লিটার', name_en: 'Steel Water Bottle 1L' },
    { id: 3, name_bn: 'স্টিলের পানির জগ', name_en: 'Steel Water Jug' },
  ];
  assert.equal(brain.findNamedProduct('নন-স্টিক প্যানের দাম কত?', products)?.id, 1);
  assert.equal(brain.findNamedProduct('fry pan price?', products)?.id, 1);
  assert.equal(brain.findNamedProduct('পানির বোতলটা কত', products)?.id, 2);
  assert.equal(brain.findNamedProduct('স্টিলের পানির দাম', products), null);
  assert.equal(brain.findNamedProduct('লাল ছাতা আছে?', products), null);
});

test('the setup guide lists every permission the bot asks Facebook for, except Messenger (not in the Page use case)', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const view = fs.readFileSync(path.join(__dirname, '../views/vendor/ai-employee-setup.ejs'), 'utf8');
  const graph = require('../src/services/sellerBot/graph');
  for (const scope of graph.SCOPES.filter((s) => s !== 'pages_messaging')) assert.match(view, new RegExp(`name: '${scope}'`));
});

test('page study lists only real questions, not reviews or thanks, and "হাদিয়া কত" is a price question', () => {
  const brain = require('../src/services/sellerBot/brain');
  const page = { id: 'P' };
  const c = (id, message) => ({ id, message, from: { id: 'u' + id } });
  const posts = [{ id: 'P_1', message: 'x', comments: { data: [
    c(1, 'Excellent'), c(2, 'Tnks for your information'), c(3, 'Delivered with precision. Will order again inshallah.'),
    c(4, 'আমার 5 লিটার তেল লাগবে, হাদিয়া কত?'), c(5, 'ডেলিভারি চার্জ কত?'), c(6, 'মডেল অনেক সেই'),
  ] } }];
  const { profile } = brain.studyHistory({ pageId: page.id, posts, conversations: [] });
  assert.deepEqual(profile.topQuestions.map((q) => q.text).sort(), ['আমার 5 লিটার তেল লাগবে, হাদিয়া কত?', 'ডেলিভারি চার্জ কত?'].sort());
  assert.equal(brain.detectIntent('হাদিয়া কত?'), 'price');
});
