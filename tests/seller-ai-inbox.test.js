'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const chat = require('../src/services/sellerBot/chat');
const employee = require('../src/services/sellerBot/employee');
const graph = require('../src/services/sellerBot/graph');
const { assertCouponProduct, sellerFundedUnit, couponAmount } = require('../src/repositories/checkoutRepository');

const panjabi = { id: 8, vendor_id: 3, name: 'সুতি পাঞ্জাবি', name_bn: 'সুতি পাঞ্জাবি', slug: 'panjabi', new_price: 1200, is_in_stock: true,
  variants: [{ id: 81, size_label: 'M', is_in_stock: true, price_paisa: 0 }, { id: 82, size_label: 'L', is_in_stock: true, price_paisa: 0 }] };
const pan = { id: 7, vendor_id: 3, name: 'নন-স্টিক ফ্রাই প্যান', slug: 'pan', new_price: 850, is_in_stock: true, variants: [] };
const site = { inside: 70, outside: 130, paymentMethods: ['ক্যাশ অন ডেলিভারি', 'বিকাশ'] };
const base = { products: [panjabi, pan], site, settings: { salutation: 'bhaiya_apu', caption_lang: 'bn' }, origin: 'https://mrtumi.com', minPrices: { 8: 100000 }, bargainEnabled: true };

function talk(lines, extra = {}) {
  let state = null; const turns = [];
  for (const text of lines) { const t = chat.chatTurn({ ...base, ...extra, text, state }); state = t.state; turns.push(t); }
  return turns;
}

test('offers step down and never go below the seller lowest price', () => {
  assert.deepEqual(chat.offerLadder(120000, 100000), [112000, 105000, 100000]);
  assert.deepEqual(chat.offerLadder(85000, 85000), []);
  const t = talk(['পাঞ্জাবির দাম কত?', 'একটু কম হবে?', 'আরো কমান', 'আরো কম', 'আরো কম', '৮০০ দিব']);
  assert.match(t[0].reply, /এআই সহকারী/); assert.match(t[0].reply, /৳১২০০/);
  assert.match(t[1].reply, /৳১১২০/); assert.match(t[2].reply, /৳১০৫০/);
  assert.match(t[3].reply, /৳১০০০ এটাই শেষ দাম/); assert.match(t[4].reply, /৳১০০০ এটাই শেষ দাম/);
  assert.match(t[5].reply, /৳১০০০/); assert.doesNotMatch(t.map((x) => x.reply).join(' '), /৳৯|৳৮০০/);
});

test('a fair customer offer is accepted, but never above what the bot already offered', () => {
  const t = talk(['পাঞ্জাবি', 'কম হবে?', '১১০০ দিব']);
  assert.match(t[2].reply, /৳১১০০ তে দিচ্ছি/);
  const u = talk(['পাঞ্জাবি', 'কম হবে?', 'আরো কমান', '১১০০ হবে?']);
  assert.match(u[3].reply, /৳১০৫০ তে দিচ্ছি/);
});

test('bargaining off or no lowest price means a fixed price', () => {
  assert.match(talk(['পাঞ্জাবি', 'কম হবে?'], { bargainEnabled: false })[1].reply, /দাম ফিক্সড: ৳১২০০/);
  assert.match(talk(['প্যানের দাম কত', 'last price?'])[1].reply, /দাম ফিক্সড: ৳৮৫০/);
});

test('ordering asks size, name, phone, address, shows a summary, then asks for the checkout link', () => {
  const t = talk(['পাঞ্জাবির দাম কত', 'কম হবে?', 'ok', 'XL', 'L', 'রহিম উদ্দিন', '01712', '০১৭১২-৩৪৫৬৭৮', 'যাত্রাবাড়ী', 'বাসা ১২, রোড ৫, যাত্রাবাড়ী, ঢাকা', 'হ্যাঁ']);
  assert.match(t[2].reply, /৳১১২০ তে দিচ্ছি/); assert.match(t[2].reply, /সাইজ/);
  assert.match(t[3].reply, /আছে: M, L/);
  assert.match(t[4].reply, /নাম/); assert.equal(t[5].logText, '[নাম]');
  assert.match(t[6].reply, /ঠিক মনে হচ্ছে না/); assert.match(t[7].reply, /ঠিকানা/);
  assert.match(t[8].reply, /বিস্তারিত/);
  assert.match(t[9].reply, /দাম: ৳১১২০ \(আগে ৳১২০০\)/); assert.match(t[9].reply, /01712345678/);
  assert.doesNotMatch(t[9].logReply, /রহিম|01712345678|যাত্রাবাড়ী/);
  const last = t[10];
  assert.equal(last.action, 'checkout'); assert.match(last.reply, /\{LINK\}/);
  assert.deepEqual(last.checkout, { productId: 8, variantId: 82, qty: 1, listPaisa: 120000, agreedPaisa: 112000, name: 'রহিম উদ্দিন', phone: '01712345678', address: 'বাসা ১২, রোড ৫, যাত্রাবাড়ী, ঢাকা' });
  assert.equal(last.state.name, ''); assert.equal(last.state.step, '');
});

test('the customer can cancel or redo the order', () => {
  assert.match(talk(['প্যান অর্ডার করব', 'বাতিল'])[1].reply, /বাতিল করা হলো/);
  const t = talk(['প্যান অর্ডার করব', 'করিম', '01812345678', 'House 3, Mirpur 10, Dhaka', 'না']);
  assert.match(t[4].reply, /আবার/); assert.equal(t[4].state.step, 'name');
});

test('inbox messages are answered within 24 hours, in order, once each; links carry a seller-funded coupon', async () => {
  const now = new Date('2026-12-13T10:00:00Z');
  const events = new Map(); const sent = []; const chats = new Map(); const coupons = []; const links = []; let polled = null;
  const repo = {
    getWorkingEmployee: async () => ({ vendor_id: 3, page_id: '999', token: 't', connection_status: 'connected', bot_enabled: 1, inbox_enabled: 1, bargain_enabled: 1, bot_mode: 'live', exam_passed_at: '2026-12-01', vendor_status: 1, lifecycle_status: 'active', inbox_since: '2026-12-13 09:00:00', caption_lang: 'bn' }),
    listKnowledge: async () => [], siteFacts: async () => site, minPrices: async () => ({ 8: 100000 }),
    getChat: async (_v, ref) => chats.get(ref) || null, saveChat: async (_v, ref, s) => { chats.set(ref, s); },
    recordEvent: async (_v, e) => { if (events.has(e.externalId)) return null; events.set(e.externalId, e); return events.size; },
    finishEvent: async () => {}, useKnowledge: async () => {}, markBroken: async () => {},
    markInboxPolled: async (_v, x = {}) => { polled = x; },
    createBargainCoupon: async (_v, c) => { coupons.push(c); return 'AITEST'; },
    createCheckoutLink: async (_v, l) => { links.push(l); return 'tok123'; },
  };
  const msgs = [
    { id: 'm0', from: { id: '555' }, message: 'পুরনো মেসেজ', created_time: '2026-12-13T08:00:00+0000' },
    { id: 'm1', from: { id: '555' }, message: 'পাঞ্জাবির দাম কত?', created_time: '2026-12-13T09:10:00+0000' },
    { id: 'm2', from: { id: '999' }, message: 'seller', created_time: '2026-12-13T09:11:00+0000' },
    { id: 'm3', from: { id: '555' }, message: 'কম হবে?', created_time: '2026-12-13T09:12:00+0000' },
  ];
  const deps = { repo, now: () => now, origin: 'https://mrtumi.com', getSettings: async () => ({}), sellerProducts: async () => [panjabi, pan], findProduct: async () => null,
    graph: { ...graph, recentConversations: async () => [{ id: 'c1', messages: msgs }], sendMessage: async (x) => { sent.push(x); return `out${sent.length}`; } } };
  const r = await employee.pollInbox(3, deps);
  assert.equal(r.handled, 2); assert.deepEqual(sent.map((x) => x.recipientId), ['555', '555']);
  assert.match(sent[1].message, /৳১১২০/); assert.equal(polled.newestSeen, '2026-12-13 09:12:00');
  assert.equal((await employee.pollInbox(3, deps)).handled, 2); assert.equal(sent.length, 2, 'duplicates are not answered again');

  const url = await employee.makeCheckoutLink({ vendor_id: 3 }, { productId: 8, variantId: 82, qty: 1, listPaisa: 120000, agreedPaisa: 105000, name: 'ক', phone: '01712345678', address: 'ঢাকা' }, deps);
  assert.equal(url, 'https://mrtumi.com/o/tok123');
  assert.deepEqual(coupons[0], { productId: 8, discountPaisa: 15000, minPurchasePaisa: 120000 });
  assert.equal(links[0].couponCode, 'AITEST'); assert.equal(links[0].prefill.phone, '01712345678');
});

test('practice mode or switched off: nothing is sent and no link is made', async () => {
  const sent = []; const links = [];
  const emp = { vendor_id: 3, page_id: '999', token: 't', bot_enabled: 1, inbox_enabled: 1, bot_mode: 'shadow', vendor_status: 1, lifecycle_status: 'active' };
  const repo = { listKnowledge: async () => [], siteFacts: async () => site, minPrices: async () => ({}), getChat: async () => ({ ...chat.emptyState(), step: 'confirm', productId: 7, name: 'ক', phone: '01712345678', address: 'ঢাকা ঢাকা ঢাকা', greeted: true }),
    saveChat: async () => {}, recordEvent: async () => 1, finishEvent: async () => {}, createCheckoutLink: async () => { links.push(1); return 'x'; } };
  const deps = { repo, getSettings: async () => ({}), sellerProducts: async () => [pan], graph: { sendMessage: async () => { sent.push(1); } } };
  assert.equal(await employee.handleMessage(emp, { id: 'a', from: { id: '5' }, message: 'হ্যাঁ' }, deps), 'draft');
  assert.equal(await employee.handleMessage({ ...emp, bot_mode: 'live', exam_passed_at: 'x', bot_enabled: 0 }, { id: 'b', from: { id: '5' }, message: 'দাম?' }, deps), 'switched-off');
  assert.equal(sent.length, 0); assert.equal(links.length, 0);
});

test('a bargained coupon needs its product and comes out of that seller share only', () => {
  const row = { code: 'AIX', discount_type: 'fixed', discount_value: 15000, min_purchase_paisa: 120000, status: 1, usage_limit: 1, used_count: 0, funded_by_vendor_id: 3, only_product_id: 8 };
  assert.throws(() => assertCouponProduct(row, [{ productId: 7 }]), { code: 'VALIDATION_ERROR' });
  assert.doesNotThrow(() => assertCouponProduct(row, [{ productId: 8 }]));
  const coupon = couponAmount(row, 120000);
  assert.equal(sellerFundedUnit(row, coupon, { productId: 8, qty: 1 }, 3), 15000);
  assert.equal(sellerFundedUnit(row, coupon, { productId: 7, qty: 1 }, 3), 0);
  assert.equal(sellerFundedUnit(row, coupon, { productId: 8, qty: 1 }, 4), 0);
  assert.equal(sellerFundedUnit({ ...row, funded_by_vendor_id: null }, coupon, { productId: 8, qty: 1 }, 3), 0);
  assert.throws(() => couponAmount({ ...row, used_count: 1 }, 120000), { code: 'VALIDATION_ERROR' });
});

test('Messenger replies use the 24-hour RESPONSE type and the token stays out of the URL', async () => {
  let seen = null;
  const fetchImpl = async (url, init) => { seen = { url, init }; return { ok: true, json: async () => ({ message_id: 'mid.1' }) }; };
  assert.equal(await graph.sendMessage({ pageId: '999', recipientId: '555', token: 'SECRET', appSecret: 's', message: 'hi', fetchImpl }), 'mid.1');
  assert.doesNotMatch(seen.url, /SECRET/);
  const body = new URLSearchParams(seen.init.body);
  assert.equal(body.get('messaging_type'), 'RESPONSE'); assert.equal(JSON.parse(body.get('recipient')).id, '555');
});

test('"what do you have?" lists in-stock products with live prices', () => {
  const r = chat.chatTurn({ ...base, text: 'tumar kache ki ki product ache', state: null });
  assert.match(r.reply, /সুতি পাঞ্জাবি: ৳১২০০/); assert.match(r.reply, /নন-স্টিক ফ্রাই প্যান: ৳৮৫০/);
});
