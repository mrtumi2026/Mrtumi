'use strict';

/**
 * The admin panel assistant, answered by Google Gemini.
 *
 * Gemini only receives the admin's question and a short guide to the admin menu. It explains
 * where to do things and names which report the question needs. The report itself, with every
 * order, stock and money figure, is written on this server and never sent to Google.
 * It is off until the owner switches it on.
 */
const assistant = require('./storeAssistantService');
const { logger } = require('../utils/logger');

const REPORTS = ['orders', 'stock', 'money', 'waiting'];

const GUIDE = [
  'New order by hand: /admin/order/create. All orders: /admin/order/all. Pending orders: /admin/order/pending.',
  'Courier requests from vendors waiting for approval: /admin/courier/requests. Courier API settings: /admin/courierapi/manage.',
  'Refunds: /admin/refunds.',
  'Add a product: /admin/products/create. Own products: /admin/inhouse-products/manage. Vendor products waiting for approval: /admin/products/pending.',
  'Stock and purchasing: /admin/phase06. Categories: /admin/categories/manage. Brands: /admin/brands/manage.',
  'Flash Sale and Hot Deal: /admin/deals. Home page layout: /admin/home-page. Banners: /admin/banner/manage. Benefit boxes (Feature Bar): /admin/features/manage.',
  'Coupons: /admin/coupon/manage. Wallet credit: /admin/wallet-credit.',
  'Customers: /admin/customer. Customer account recovery: /admin/customer/recovery. Complaints: /admin/complaints. Contact messages: /admin/contact-messages.',
  'Product reviews waiting: /admin/review/pending. Blogs: /admin/blogs. Blog community: /admin/blog/community.',
  'Check a customer phone number for fraud risk: /admin/manual-fraud-check.',
  'Vendors: /admin/vendors. Vendor applications: /admin/vendor-applications. Vendor withdrawals: /admin/vendor-withdrawals.',
  'Resellers: /admin/resellers. Reseller deposits: /admin/reseller-deposits. Affiliates: /admin/affiliates. Delivery riders: /admin/delivery-boys. Delivery locations: /admin/delivery/divisions.',
  'Fund: /admin/fund. Expenses: /admin/expenses. Payment records: /admin/payment-records. Payment gateways: /admin/payment-gateways.',
  'Reports: /admin/reports/orders, /admin/reports/stock, /admin/reports/expenses, /admin/reports/purchases, /admin/reports/profit-loss.',
  'General settings: /admin/settings/manage. SMS: /admin/smsgeteway/manage. Email: /admin/email-setting. Website AI chat and this assistant: /admin/gemini-ai/settings.',
  'Change your password: /admin/account/password. Admin users: /admin/users/manage. Audit log: /admin/audit-logs.',
].join('\n');

const SYSTEM = (locale) => [
  'You help the administrator of a Bangladeshi online shop use their admin panel.',
  'You are given no business data. You do not know any order, customer, stock, sales or money figure. Never state or guess a number about this shop.',
  `When the question needs the shop's own figures, add one last line "REPORTS: names" choosing only from: ${REPORTS.join(', ')}.`,
  'orders = order counts today, pending and total. stock = products and low stock. money = fund balance, expenses and delivered sales. waiting = things waiting for the admin to approve.',
  'The server adds those reports under your answer, so just say in one line what is shown below. You cannot analyse the figures because you cannot see them; say so if asked to.',
  'For how-to questions, use only the ADMIN GUIDE and give the page address. If the guide does not cover it, say you do not know. Do not invent buttons, features or steps.',
  'You may give general advice about running and marketing a small online shop, and write drafts such as product descriptions or posts, without inventing facts about this shop or its products.',
  'You cannot change anything in the system.',
  `Reply in the language of the question (Bangla script for Bangla or Banglish). If unclear, use ${locale === 'en' ? 'English' : 'Bangla'}.`,
  'Plain text, no Markdown, at most eight short lines.',
  `\nADMIN GUIDE\n${GUIDE}`,
].join('\n');

const isOn = (settings = {}) => settings.gemini_admin_enabled === '1' && Boolean(assistant.readConfig(settings).apiKey);

/** Simple word matching, used when the AI is off or fails. */
function reportsByKeyword(question) {
  const q = String(question || '').toLowerCase();
  const wanted = [];
  if (/order|today|অর্ডার|আজ/.test(q)) wanted.push('orders');
  if (/product|stock|স্টক|প্রোডাক্ট|পণ্য/.test(q)) wanted.push('stock');
  if (/fund|expense|revenue|sales|profit|হিসাব|রেভিনিউ|খরচ|লাভ|বিক্রি|ফান্ড/.test(q)) wanted.push('money');
  if (/pending|approv|waiting|অপেক্ষ|অনুমোদন|পেন্ডিং/.test(q)) wanted.push('waiting');
  return wanted;
}

const money = (value) => `৳${Number(value || 0).toLocaleString('en-IN')}`;

/** Writes the chosen reports from figures read on this server. */
function formatReports(names, data) {
  const blocks = {
    orders: () => ['📊 অর্ডার', `• আজকের অর্ডার: ${data.todayOrders} টি`, `• পেন্ডিং: ${data.pendingOrders} টি`, `• সর্বমোট: ${data.totalOrders} টি`],
    stock: () => [
      '📦 পণ্য ও স্টক', `• চালু পণ্য: ${data.totalProducts} টি`,
      `• সবচেয়ে কম স্টক: ${data.lowStock.length ? data.lowStock.map((p) => `${p.name} (${p.stock})`).join(', ') : 'কোনো পণ্য নেই'}`,
    ],
    money: () => ['💰 টাকার হিসাব', `• ফান্ড ব্যালেন্স: ${money(data.fundBalance)}`, `• মোট খরচ: ${money(data.totalExpenses)}`, `• ডেলিভার্ড বিক্রি: ${money(data.totalRevenue)}`],
    waiting: () => [
      '⏳ আপনার অনুমোদনের অপেক্ষায়',
      `• ভেন্ডর আবেদন: ${data.pendingVendorApplications || 0}`, `• ভেন্ডর পণ্য: ${data.pendingProducts || 0}`,
      `• পেমেন্ট যাচাই: ${data.pendingManualPaymentCount || 0}`, `• কুরিয়ার অনুরোধ: ${data.pendingCourierRequests || 0}`,
      `• রিসেলার: ${data.pendingResellers || 0}`, `• অ্যাফিলিয়েট: ${data.pendingAffiliates || 0}`,
    ],
  };
  return REPORTS.filter((name) => names.includes(name)).map((name) => blocks[name]().join('\n')).join('\n\n');
}

/** Splits Gemini's "REPORTS: a, b" line from its answer. */
function readReports(text) {
  const wanted = [];
  const kept = [];
  for (const line of String(text).split('\n')) {
    const match = line.match(/^\s*REPORTS\s*:(.*)$/i);
    if (!match) { kept.push(line); continue; }
    for (const raw of match[1].toLowerCase().split(/[^a-z]+/)) {
      if (REPORTS.includes(raw) && !wanted.includes(raw)) wanted.push(raw);
    }
  }
  return { reply: kept.join('\n').trim(), reports: wanted };
}

/**
 * Asks Gemini. Returns { source: 'ai', reply, reports, turns }, { source: 'privacy' },
 * or { source: 'off' | 'limit' | 'failed' } when the caller should answer by itself.
 * `history` holds only earlier questions and Gemini's own words, never report figures.
 */
async function ask({ question, locale, settings, history = [], fetchImpl }) {
  if (!isOn(settings)) return { source: 'off' };
  const clean = String(question || '').trim().slice(0, 1000);
  if (assistant.hasPersonalData(clean)) return { source: 'privacy' };
  const config = assistant.readConfig(settings);
  if (!assistant.takeDailySlot(config.dailyLimit)) return { source: 'limit' };
  try {
    const past = (Array.isArray(history) ? history : []).slice(-assistant.MAX_TURNS);
    const raw = await assistant.callGemini({ config, system: SYSTEM(locale), question: clean, history: past, fetchImpl });
    const { reply, reports } = readReports(raw);
    if (!reply && !reports.length) return { source: 'failed' };
    return { source: 'ai', reply, reports, turns: [...past, { q: clean, a: (reply || 'Report shown.').slice(0, 700) }].slice(-assistant.MAX_TURNS) };
  } catch (error) {
    logger.warn('Admin assistant AI call failed', { message: String(error.message).slice(0, 200) });
    return { source: 'failed' };
  }
}

module.exports = { REPORTS, isOn, reportsByKeyword, formatReports, readReports, ask };
