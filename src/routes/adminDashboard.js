const express = require('express');
const db = require('../db/database');
const { requireAdmin } = require('../middleware/auth');
const { env } = require('../config/env');
const dashboardRepository = require('../repositories/adminDashboardRepository');
const adminAssistant = require('../services/adminAssistantService');
const { asyncHandler } = require('../utils/asyncHandler');
const { requireCsrf } = require('../middleware/csrf');
const { requirePermission } = require('../middleware/rbac');
const { recordAuditLog } = require('../repositories/auditLogRepository');

const router = express.Router();

router.use('/admin', requireAdmin);

// Main Dashboard. Production/MySQL reads are isolated in the async repository.
router.get('/admin/dashboard', requirePermission('dashboard.view'), asyncHandler(async (req, res) => {
  if (env.db.client === 'mysql') {
    const [data, vendorReview, pendingTrustRequests, returnAttention, pendingBlogs] = await Promise.all([dashboardRepository.getDashboardData(), require('../repositories/vendorProductReview').pendingSummary(), require('../repositories/vendorTrustSubscriptionRepository').pendingCount(), require('../repositories/returnLogisticsRepository').adminAttentionCounts(), require('../repositories/adminBlogRepository').pendingBlogCount()]);
    return res.render('admin/dashboard', { ...data, vendorReview, pendingTrustRequests, returnAttention, pendingBlogs });
  }
  // Legacy local prototype only; SQLite is prohibited by the DB guard in production/MySQL.
  const totalOrders = db.get('SELECT COUNT(*) AS c FROM orders').c;
  const pendingOrders = db.get("SELECT COUNT(*) AS c FROM orders WHERE status = 'pending'").c;
  const deliveredRow = db.get(
    "SELECT COUNT(*) AS c, COALESCE(SUM(amount), 0) AS rev FROM orders WHERE status = 'completed'"
  );
  const lowStockCount = db.get('SELECT COUNT(*) AS c FROM products WHERE stock < 10').c;

  // Today's snapshot
  const todayStr = new Date().toISOString().slice(0, 10);
  const todayOrdersRow = db.get(
    "SELECT COUNT(*) AS c, COALESCE(SUM(amount), 0) AS rev FROM orders WHERE substr(created_at, 1, 10) = ? AND status != 'cancelled'",
    todayStr
  );
  const todayDeliveredRev = db.get(
    "SELECT COALESCE(SUM(amount), 0) AS rev FROM orders WHERE substr(created_at, 1, 10) = ? AND status = 'completed'",
    todayStr
  ).rev;

  // Traffic sources
  const trafficRows = db.all(
    `SELECT COALESCE(NULLIF(traffic_source, ''), 'Direct') AS source, COUNT(*) AS cnt
     FROM orders GROUP BY source ORDER BY cnt DESC`
  );
  const trafficSources = trafficRows.map((r) => ({
    source: r.source,
    count: r.cnt,
    percent: totalOrders > 0 ? ((r.cnt / totalOrders) * 100).toFixed(1) : '0.0',
  }));

  // Last 7 days trend
  const trendLabels = [];
  const trendData = [];
  const monthsShort = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  for (let i = 6; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const iso = d.toISOString().slice(0, 10);
    trendLabels.push(`${monthsShort[d.getMonth()]} ${d.getDate()}`);
    const cnt = db.get('SELECT COUNT(*) AS c FROM orders WHERE substr(created_at, 1, 10) = ?', iso).c;
    trendData.push(cnt);
  }

  // Order Status breakdown for Donut chart
  const statusBreakdown = db.all(
    `SELECT os.name, os.color, COUNT(o.id) AS cnt
     FROM order_statuses os
     LEFT JOIN orders o ON o.status = os.slug
     GROUP BY os.id
     HAVING cnt > 0
     ORDER BY os.sort_order ASC`
  );

  // Products & Categories
  const totalProducts = db.get('SELECT COUNT(*) AS c FROM products').c;
  const dashboardProducts = db.all(
    `SELECT p.*, c.name AS category_name
     FROM products p
     LEFT JOIN categories c ON c.id = p.category_id
     ORDER BY p.id ASC LIMIT 8`
  );

  const dashboardCategories = db.all(
    `SELECT c.id, c.name, COUNT(p.id) AS product_count
     FROM categories c
     LEFT JOIN products p ON p.category_id = c.id
     GROUP BY c.id
     ORDER BY c.sort_order ASC, c.id ASC`
  );

  // Recent Orders
  const recentOrders = db.all(
    `SELECT o.*, COALESCE(os.name, o.status) AS status_label, COALESCE(os.badge_class, 'sb-1') AS badge_class
     FROM orders o
     LEFT JOIN order_statuses os ON os.slug = o.status
     ORDER BY o.id DESC LIMIT 8`
  );

  // Finance Summary
  const credits = db.get("SELECT COALESCE(SUM(amount), 0) AS s FROM fund_transactions WHERE type = 'credit'").s;
  const debits = db.get("SELECT COALESCE(SUM(amount), 0) AS s FROM fund_transactions WHERE type = 'debit'").s;
  const fundBalance = credits - debits + deliveredRow.rev;
  const totalExpenses = db.get('SELECT COALESCE(SUM(amount), 0) AS s FROM expenses').s;
  const todayExpenses = db.get(
    'SELECT COALESCE(SUM(amount), 0) AS s FROM expenses WHERE expense_date = ?',
    todayStr
  ).s;
  const currentMonthPrefix = todayStr.slice(0, 7);
  const monthlyExpenses = db.get(
    'SELECT COALESCE(SUM(amount), 0) AS s FROM expenses WHERE substr(expense_date, 1, 7) = ?',
    currentMonthPrefix
  ).s;

  const formattedDate = new Date().toLocaleDateString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });


  const { getVisitorAnalytics } = require('../services/visitorTrackingService');
  const visitorAnalytics = await getVisitorAnalytics();

  return res.render('admin/dashboard', {
    formattedDate, totalOrders, pendingOrders, totalRevenue: deliveredRow.rev,
    deliveredCount: deliveredRow.c, lowStockCount, todayOrders: todayOrdersRow.c,
    todayRevenue: todayOrdersRow.rev, todayDeliveredRev, trafficSources, trendLabels,
    trendData, statusBreakdown, totalProducts, dashboardProducts, dashboardCategories,
    recentOrders, fundBalance, totalExpenses, todayExpenses, monthlyExpenses,
    visitorAnalytics
  });
}));

// Graceful async widgets: never contact external providers unless a verified adapter is configured.
const unconfiguredProviderWidget = async (_req, res, kind) => {
  let s = null;
  if (env.db.client === 'mysql') {
    try {
      const settingsRepo = require('../repositories/settingsRepository');
      s = await settingsRepo.getAllSettings();
    } catch (_e) {
      s = null;
    }
  } else {
    try {
      s = db.getSettings();
    } catch (_e) {
      s = null;
    }
  }
  if (kind === 'sms') {
    if (s && s.bulksms_api_key && s.bulksms_enabled !== '0') {
      return res.status(200).json({ success: true, configured: true, status: 'active', balance: s.bulksms_balance || '0.00' });
    }
  }
  if (kind === 'bdcourier') {
    if (s && s.bdcourier_api_key && s.bdcourier_enabled !== '0') {
      return res.status(200).json({ success: true, configured: true, status: 'active', data: { plan_name: s.bdcourier_plan || 'Active Plan' } });
    }
  }
  const message = 'API credentials not yet configured';
  const body = { success: false, configured: false, status: 'unconfigured', message };
  if (kind === 'bdcourier') Object.assign(body, { data: null });
  return res.status(200).json(body);
};
router.get('/admin/smsgeteway/balance', requirePermission('dashboard.view'), asyncHandler(async (req, res) => unconfiguredProviderWidget(req, res, 'sms')));
router.get('/admin/bdcourier/my-plan', requirePermission('dashboard.view'), asyncHandler(async (req, res) => unconfiguredProviderWidget(req, res, 'bdcourier')));
router.get('/admin/steadfast/dashboard-widget', requirePermission('dashboard.view'), asyncHandler(async (req, res) => unconfiguredProviderWidget(req, res, 'steadfast')));

// Real-time New Order Polling (Toast + Chime)
router.get('/admin/api/analytics/visitors', requirePermission('dashboard.view'), asyncHandler(async (_req, res) => {
  const { getVisitorAnalytics } = require('../services/visitorTrackingService');
  const data = await getVisitorAnalytics();
  return res.json({ success: true, ...data });
}));

router.get('/admin/orders/poll-new', requirePermission('orders.poll'), asyncHandler(async (req, res) => {
  if (env.db.client === 'mysql') {
    const raw = Number.parseInt(req.query.after_id || '0', 10);
    const result = await dashboardRepository.getPollNewOrders(Number.isSafeInteger(raw) && raw > 0 ? raw : 0);
    if (req.query.init) return res.json({ init: true, latest_id: result.latestId, orders: [] });
    return res.json({ latest_id: result.latestId, orders: result.orders });
  }
  const latestRow = db.get('SELECT COALESCE(MAX(id), 0) AS max_id FROM orders');
  const latestId = latestRow ? latestRow.max_id : 0;

  if (req.query.init) {
    return res.json({ init: true, latest_id: latestId, orders: [] });
  }

  const afterId = parseInt(req.query.after_id || '0', 10) || 0;
  if (afterId <= 0) {
    return res.json({ latest_id: latestId, orders: [] });
  }

  const newOrders = db.all(
    `SELECT o.*, COALESCE(os.name, o.status) AS status_name
     FROM orders o
     LEFT JOIN order_statuses os ON os.slug = o.status
     WHERE o.id > ?
     ORDER BY o.id ASC LIMIT 5`,
    afterId
  );

  const enriched = newOrders.map((o) => {
    const items = db.all(
      'SELECT product_name AS name, product_image AS image FROM order_items WHERE order_id = ?',
      o.id
    );
    return {
      id: o.id,
      invoice_id: o.invoice_id,
      customer_name: o.customer_name,
      phone: o.phone,
      amount: o.amount,
      status_name: o.status_name,
      created_at: o.created_at,
      products: items.slice(0, 4),
      more_count: Math.max(0, items.length - 4),
      process_url: `/admin/order/view/${o.id}`,
    };
  });

  return res.json({ latest_id: latestId, orders: enriched });
}));

// New Orders Modal Popup
router.get('/admin/dashboard/new-orders-popup', requirePermission('orders.popup.view'), asyncHandler(async (_req, res) => {
  if (env.db.client === 'mysql') {
    const result = await dashboardRepository.getUnseenOrders();
    return res.json({ show: result.orders.length > 0, latest_id: result.latestId, orders: result.orders });
  }
  const latestId = db.get('SELECT COALESCE(MAX(id), 0) AS m FROM orders').m;
  const unseen = db.all(
    `SELECT o.*, COALESCE(os.name, 'Pending') AS status_name
     FROM orders o
     LEFT JOIN order_statuses os ON os.slug = o.status
     WHERE o.is_seen = 0
     ORDER BY o.id DESC LIMIT 10`
  );
  res.json({
    show: unseen.length > 0,
    latest_id: latestId,
    orders: unseen.map((o) => ({
      id: o.id,
      invoice_id: o.invoice_id,
      customer_name: o.customer_name,
      phone: o.phone,
      amount: o.amount,
      status_name: o.status_name,
      created_at: o.created_at,
      process_url: `/admin/order/view/${o.id}`,
    })),
  });
}));

router.post('/admin/dashboard/dismiss-new-orders-popup', requirePermission('orders.popup.dismiss'), requireCsrf, asyncHandler(async (req, res) => {
  if (env.db.client === 'mysql') await dashboardRepository.dismissUnseenOrders({id:req.adminUser?.id,ip:req.ip,userAgent:req.get('user-agent')||''});
  else db.run('UPDATE orders SET is_seen = 1 WHERE is_seen = 0');
  return res.json({ success: true });
}));

// Gemini AI Assistant (Full Page + Slide-over Widget API)
async function readReportData() {
  if (env.db.client === 'mysql') return dashboardRepository.getAssistantSnapshot();
  // Legacy local prototype only.
  const count = (sql, ...args) => db.get(sql, ...args).c;
  const today = new Date().toISOString().slice(0, 10);
  const completed = db.get("SELECT COALESCE(SUM(amount), 0) AS c FROM orders WHERE status = 'completed'").c;
  const expenses = count('SELECT COALESCE(SUM(amount), 0) AS c FROM expenses');
  const credits = count("SELECT COALESCE(SUM(amount), 0) AS c FROM fund_transactions WHERE type = 'credit'");
  const debits = count("SELECT COALESCE(SUM(amount), 0) AS c FROM fund_transactions WHERE type = 'debit'");
  return {
    todayOrders: count('SELECT COUNT(*) AS c FROM orders WHERE substr(created_at, 1, 10) = ?', today),
    pendingOrders: count("SELECT COUNT(*) AS c FROM orders WHERE status = 'pending'"),
    totalOrders: count('SELECT COUNT(*) AS c FROM orders'),
    totalProducts: count('SELECT COUNT(*) AS c FROM products'),
    lowStock: db.all('SELECT name, stock FROM products WHERE stock < 20 ORDER BY stock ASC LIMIT 5'),
    totalRevenue: completed,
    totalExpenses: expenses,
    fundBalance: credits - debits + completed,
  };
}

// Gemini reads the question; every figure in the answer is added here, on our own server.
async function buildSmartAdminReply(message, { locale, settings, history }) {
  const bn = locale !== 'en';
  const ai = await adminAssistant.ask({ question: message, locale, settings, history });
  const reports = ai.source === 'ai' ? ai.reports : adminAssistant.reportsByKeyword(message);
  const figures = reports.length ? adminAssistant.formatReports(reports, await readReportData()) : '';
  const notes = {
    privacy: bn ? 'ফোন, ইমেইল, লিংক বা অর্ডার নম্বর থাকায় প্রশ্নটি AI-তে পাঠানো হয়নি।' : 'The question was not sent to the AI because it contains a phone number, email, link or order number.',
    limit: bn ? 'আজকের AI উত্তরের সীমা শেষ।' : "Today's AI answer limit is used up.",
    failed: bn ? 'AI এখন উত্তর দিতে পারেনি। সেটিংস পেজ থেকে সংযোগ পরীক্ষা করুন।' : 'The AI could not answer. Test the connection on the settings page.',
    off: figures ? '' : (bn
      ? 'AI এখনো বন্ধ আছে। চালু করতে "Gemini AI" সেটিংস পেজে যান। AI ছাড়া শুধু অর্ডার, স্টক, টাকার হিসাব ও অনুমোদনের অপেক্ষার রিপোর্ট দেখানো যায়।'
      : 'The AI is off. Switch it on in the Gemini AI settings page. Without it only the order, stock, money and waiting reports are available.'),
  };
  const text = ai.source === 'ai' ? ai.reply : notes[ai.source];
  return { reply: [text, figures].filter(Boolean).join('\n\n'), source: ai.source, reports, turns: ai.turns };
}

router.get('/admin/gemini-chat', requirePermission('assistant.report'), (req, res) => {
  const chatHistory = req.session.geminiHistory || [];
  res.render('admin/gemini-chat', { chatHistory, aiOn: adminAssistant.isOn(res.locals.siteSettings || {}) });
});

router.post('/admin/gemini-chat/send', requirePermission('assistant.report'), requireCsrf, asyncHandler(async (req, res) => {
  const msg = String(req.body.message || '').trim();
  if (!msg) {
    return res.status(400).json({ success: false, message: 'বার্তা খালি রাখা যাবে না।' });
  }
  const { reply, source, reports, turns } = await buildSmartAdminReply(msg, {
    locale: req.locale, settings: res.locals.siteSettings || {}, history: req.session.adminAssistantTurns || [],
  });
  if (turns) req.session.adminAssistantTurns = turns;
  const intent = reports[0] === 'stock' ? 'inventory' : reports[0] === 'money' ? 'finance' : reports[0] || 'general';
  await recordAuditLog({actorType:'admin',actorId:req.adminUser?.id,action:'admin.assistant.report',entityType:'dashboard_report',entityId:intent,metadata:{intent,source},ipAddress:req.ip,userAgent:req.get('user-agent')||''});
  if (!Array.isArray(req.session.geminiHistory)) {
    req.session.geminiHistory = [];
  }
  req.session.geminiHistory.push({ role: 'user', text: msg.slice(0, 1000) });
  req.session.geminiHistory.push({ role: 'bot', text: reply });
  req.session.geminiHistory = req.session.geminiHistory.slice(-40);
  return res.json({ success: true, reply, source });
}));

router.post('/admin/gemini-chat/clear', requirePermission('assistant.report'), requireCsrf, asyncHandler(async (req, res) => {
  const clearedCount=Array.isArray(req.session.geminiHistory)?req.session.geminiHistory.length:0;
  await recordAuditLog({actorType:'admin',actorId:req.adminUser?.id,action:'admin.assistant.context.cleared',entityType:'admin_session',entityId:req.sessionID,metadata:{clearedCount},ipAddress:req.ip,userAgent:req.get('user-agent')||''});
  req.session.geminiHistory = [];
  delete req.session.adminAssistantTurns;
  return res.json({ success: true });
}));

router.post('/admin/gemini-chat/refresh-context', requirePermission('assistant.report'), requireCsrf, (_req, res) => {
  res.json({ success: true, message: 'ডাটাবেস কনটেক্সট রিফ্রেশ হয়েছে।' });
});

module.exports = router;
