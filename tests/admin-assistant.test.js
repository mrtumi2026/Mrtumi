'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const assistant = require('../src/services/adminAssistantService');

const settings = { gemini_admin_enabled: '1', gemini_api_key: 'test-key' };
const reply = (text) => ({ ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text }] } }] }) });
const data = {
  todayOrders: 7, pendingOrders: 3, totalOrders: 91, totalProducts: 40, lowStock: [{ name: 'মধু', stock: 2 }],
  fundBalance: 125000, totalExpenses: 4300, totalRevenue: 98765, pendingProducts: 5,
};

test('the admin assistant is off by default and needs its own switch', async () => {
  const never = async () => { throw new Error('Google must not be called'); };
  assert.deepEqual(await assistant.ask({ question: 'today orders', locale: 'en', settings: {}, fetchImpl: never }), { source: 'off' });
  assert.deepEqual(await assistant.ask({ question: 'today orders', locale: 'en', settings: { gemini_enabled: '1', gemini_api_key: 'k' }, fetchImpl: never }), { source: 'off' });
});

test('Google receives the question and menu guide, never the shop figures; the server writes the report', async () => {
  let sent = '';
  const result = await assistant.ask({
    question: 'আজ ব্যবসা কেমন?', locale: 'bn', settings,
    fetchImpl: async (_url, init) => { sent = init.body; return reply('নিচে হিসাব দেখুন।\nREPORTS: orders, money, secrets'); },
  });
  assert.equal(result.source, 'ai');
  assert.equal(result.reply, 'নিচে হিসাব দেখুন।');
  assert.deepEqual(result.reports, ['orders', 'money']);
  const body = JSON.parse(sent);
  assert.equal(body.contents.length, 1);
  assert.equal(body.contents[0].parts[0].text, 'আজ ব্যবসা কেমন?');
  const figures = assistant.formatReports(result.reports, data);
  assert.match(figures, /আজকের অর্ডার: 7/);
  assert.match(figures, /৳1,25,000/);
  for (const secret of ['125000', '1,25,000', '98765', '98,765', '4300', 'মধু']) assert.ok(!sent.includes(secret), secret);
  // The next question carries only earlier words, no figures.
  let second = '';
  await assistant.ask({ question: 'আরও বলো', locale: 'bn', settings, history: result.turns, fetchImpl: async (_url, init) => { second = init.body; return reply('ঠিক আছে'); } });
  assert.ok(!second.includes('৳'));
});

test('questions with personal data stay on the server and failures fall back quietly', async () => {
  const never = async () => { throw new Error('must not run'); };
  assert.equal((await assistant.ask({ question: '01712345678 এর অর্ডার', locale: 'bn', settings, fetchImpl: never })).source, 'privacy');
  assert.equal((await assistant.ask({ question: 'orders', locale: 'en', settings, fetchImpl: async () => ({ ok: false, status: 429, json: async () => ({}) }) })).source, 'failed');
  assert.deepEqual(assistant.reportsByKeyword('স্টক আর খরচ দেখাও'), ['stock', 'money']);
  assert.match(assistant.formatReports(['waiting'], data), /ভেন্ডর পণ্য: 5/);
});

test('every page the assistant guide names exists in the admin menu or routes', () => {
  const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const source = read('src/services/adminAssistantService.js');
  const routes = fs.readdirSync(path.join(__dirname, '..', 'src/routes')).map((file) => read(`src/routes/${file}`)).join('\n') + read('views/admin/partials/sidebar.ejs');
  const guide = source.slice(source.indexOf('const GUIDE'), source.indexOf("].join('\\n');"));
  const pages = guide.match(/\/admin\/[a-z0-9/-]+/g);
  assert.ok(pages.length > 40);
  for (const page of pages) assert.ok(routes.includes(page), `${page} is not a known admin page`);
});
