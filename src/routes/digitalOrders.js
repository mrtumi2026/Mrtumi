'use strict';

/**
 * Pages of a digital goods order: the customer's page, and the admin's and seller's pages.
 * Chat opens after the payment is confirmed; the seller side delivers the service there.
 */
const express = require('express');
const { asyncHandler } = require('../utils/asyncHandler');
const { requireCustomer, requireAdmin, requireVendor } = require('../middleware/auth');
const { requireCsrf } = require('../middleware/csrf');
const { requirePermission } = require('../middleware/rbac');
const { createRateLimiter } = require('../middleware/rateLimit');
const mysql = require('../db/mysqlPool');
const digital = require('../services/digitalGoodsService');
const { localizeError } = require('../utils/bnErrors');
const { orderStatusLabel, paymentStatusLabel } = require('../utils/orderLabels');

const router = express.Router();
const db = () => mysql.createQueryClient(mysql.getPool());
const actionLimiter = createRateLimiter({ keyPrefix: 'digital_order_action', windowMs: 60_000, max: 30 });
const noStore = (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); };

async function pageData(orderId, viewer) {
  const order = await digital.loadOrder(null, orderId);
  const warranty = await digital.warrantyState(orderId);
  const product = await db().queryOne('SELECT id,COALESCE(NULLIF(name_bn,\'\'),name_en) AS name FROM products WHERE id=?', [warranty.productId]);
  // The seller's service details are only shown once the payment is confirmed.
  const deliveries = order.payment_status === 'paid' ? await digital.listDeliveries(orderId) : [];
  const messages = order.payment_status === 'paid' ? await digital.listMessages(orderId, viewer) : [];
  const replacements = await db().queryAll('SELECT id,reason,status,due_at,created_at FROM digital_replacements WHERE order_id=? ORDER BY id DESC LIMIT 20', [orderId]);
  return { order, warranty, product, deliveries, messages, replacements };
}

function failed(req, res, back, error) {
  req.flash('error', localizeError(error?.message || 'Something went wrong.', req.locale));
  return res.redirect(back);
}

function flashOf(req) { return { success: (req.flash('success') || [])[0] || '', error: (req.flash('error') || [])[0] || '' }; }

const idOf = (req) => { const id = Number(req.params.id); return Number.isSafeInteger(id) && id > 0 ? id : null; };

// ── Customer ────────────────────────────────────────────────────────────────

async function ownedByCustomer(req, id) {
  const row = await db().queryOne("SELECT id FROM orders WHERE id=? AND customer_id=? AND fulfilment_type='digital'", [id, req.session.customerUser.id]);
  return Boolean(row);
}

router.get('/customer/digital/:id', requireCustomer, noStore, asyncHandler(async (req, res) => {
  const id = idOf(req);
  if (!id || !(await ownedByCustomer(req, id))) return res.sendStatus(404);
  const data = await pageData(id, 'customer');
  const isEn = req.locale === 'en';
  return res.render('customer/digital-order', {
    ...data, isEn, base: `/customer/digital/${id}`, csrfToken: req.csrfToken(), flash: flashOf(req),
    statusText: `${orderStatusLabel(data.order.order_status, isEn)} · ${paymentStatusLabel(data.order.payment_status, isEn)}`,
    totalText: `৳${(Number(data.order.total_paisa) / 100).toLocaleString('en-IN')}`,
  });
}));

router.get('/customer/digital/:id/messages.json', requireCustomer, noStore, asyncHandler(async (req, res) => {
  const id = idOf(req);
  if (!id || !(await ownedByCustomer(req, id))) return res.sendStatus(404);
  const row = await db().queryOne('SELECT COUNT(*) AS n FROM digital_order_messages WHERE order_id=?', [id]);
  return res.json({ count: Number(row?.n || 0) });
}));

router.post('/customer/digital/:id/message', requireCustomer, actionLimiter, requireCsrf, asyncHandler(async (req, res) => {
  const id = idOf(req); const back = `/customer/digital/${id}`;
  if (!id || !(await ownedByCustomer(req, id))) return res.sendStatus(404);
  try { await digital.postMessage({ orderId: id, senderType: 'customer', senderId: req.session.customerUser.id, body: req.body.body }); }
  catch (error) { return failed(req, res, back, error); }
  return res.redirect(back);
}));

router.post('/customer/digital/:id/replacement', requireCustomer, actionLimiter, requireCsrf, asyncHandler(async (req, res) => {
  const id = idOf(req); const back = `/customer/digital/${id}`;
  if (!id || !(await ownedByCustomer(req, id))) return res.sendStatus(404);
  try {
    const made = await digital.requestReplacement({ orderId: id, customerId: req.session.customerUser.id, reason: req.body.reason });
    req.flash('success', req.locale === 'en' ? `Request sent. You will get the replacement within ${made.dueHours} hours.` : `অনুরোধ পাঠানো হয়েছে। ${made.dueHours} ঘণ্টার মধ্যে রিপ্লেসমেন্ট পাবেন।`);
  } catch (error) { return failed(req, res, back, error); }
  return res.redirect(back);
}));

// ── Reseller: the reseller is the buyer side and passes the details on to the end customer ──

const requireReseller = require('../middleware/auth').requireReseller;
async function ownedByReseller(req, id) {
  const row = await db().queryOne("SELECT id FROM orders WHERE id=? AND reseller_id=? AND fulfilment_type='digital'", [id, req.session.resellerUser.id]);
  return Boolean(row);
}

router.get('/reseller/digital/:id', requireReseller, noStore, asyncHandler(async (req, res) => {
  const id = idOf(req);
  if (!id || !(await ownedByReseller(req, id))) return res.sendStatus(404);
  const data = await pageData(id, 'customer');
  const isEn = req.locale === 'en';
  return res.render('reseller/digital-order', {
    ...data, isEn, base: `/reseller/digital/${id}`, csrfToken: req.csrfToken(), flash: flashOf(req),
    statusText: `${orderStatusLabel(data.order.order_status, isEn)} · ${paymentStatusLabel(data.order.payment_status, isEn)}`,
    totalText: `৳${(Number(data.order.total_paisa) / 100).toLocaleString('en-IN')}`,
  });
}));

router.get('/reseller/digital/:id/messages.json', requireReseller, noStore, asyncHandler(async (req, res) => {
  const id = idOf(req);
  if (!id || !(await ownedByReseller(req, id))) return res.sendStatus(404);
  const row = await db().queryOne('SELECT COUNT(*) AS n FROM digital_order_messages WHERE order_id=?', [id]);
  return res.json({ count: Number(row?.n || 0) });
}));

router.post('/reseller/digital/:id/message', requireReseller, actionLimiter, requireCsrf, asyncHandler(async (req, res) => {
  const id = idOf(req); const back = `/reseller/digital/${id}`;
  if (!id || !(await ownedByReseller(req, id))) return res.sendStatus(404);
  try { await digital.postMessage({ orderId: id, senderType: 'customer', senderId: req.session.resellerUser.id, body: req.body.body }); }
  catch (error) { return failed(req, res, back, error); }
  return res.redirect(back);
}));

router.post('/reseller/digital/:id/replacement', requireReseller, actionLimiter, requireCsrf, asyncHandler(async (req, res) => {
  const id = idOf(req); const back = `/reseller/digital/${id}`;
  if (!id || !(await ownedByReseller(req, id))) return res.sendStatus(404);
  try {
    const made = await digital.requestReplacement({ orderId: id, resellerId: req.session.resellerUser.id, reason: req.body.reason });
    req.flash('success', req.locale === 'en' ? `Request sent. The replacement is due within ${made.dueHours} hours.` : `অনুরোধ পাঠানো হয়েছে। ${made.dueHours} ঘণ্টার মধ্যে রিপ্লেসমেন্ট পাওয়া যাবে।`);
  } catch (error) { return failed(req, res, back, error); }
  return res.redirect(back);
}));

// ── Admin ───────────────────────────────────────────────────────────────────

const adminGuard = [requireAdmin, requirePermission('orders.manage')];
const adminActor = (req) => ({ type: 'admin', id: req.adminUser?.id || null });

const LIST_SQL = `SELECT o.id,o.invoice_no,o.customer_name,o.customer_phone,o.order_status,o.payment_status,o.total_paisa,o.created_at,
    p.id AS product_id,COALESCE(NULLIF(p.name_bn,''),p.name_en) AS product_name,p.vendor_id,
    (SELECT COUNT(*) FROM digital_order_messages m WHERE m.order_id=o.id AND m.sender_type='customer' AND m.read_at IS NULL) AS unread,
    (SELECT COUNT(*) FROM digital_replacements r WHERE r.order_id=o.id AND r.status IN ('requested','overdue')) AS open_replacements
  FROM orders o JOIN order_items oi ON oi.order_id=o.id AND oi.id=(SELECT MIN(id) FROM order_items WHERE order_id=o.id)
  JOIN products p ON p.id=oi.product_id WHERE o.fulfilment_type='digital'`;

router.get('/admin/digital-orders', ...adminGuard, noStore, asyncHandler(async (req, res) => {
  const rows = await db().queryAll(`${LIST_SQL} ORDER BY (o.payment_status='pending_verification') DESC, open_replacements DESC, o.id DESC LIMIT 300`);
  return res.render('admin/digital-orders', { rows, scope: 'admin', basePath: '/admin/digital-orders' });
}));

router.get('/admin/digital-orders/:id', ...adminGuard, noStore, asyncHandler(async (req, res) => {
  const id = idOf(req); if (!id) return res.sendStatus(404);
  const data = await pageData(id, 'staff').catch(() => null);
  if (!data) return res.sendStatus(404);
  const payment = await db().queryOne("SELECT id,gateway_code,provider_trx_id,sender_number,amount_paisa,status FROM order_payments WHERE order_id=? ORDER BY id DESC LIMIT 1", [id]);
  return res.render('admin/digital-order', { ...data, payment, base: `/admin/digital-orders/${id}`, csrfToken: req.csrfToken(), flash: flashOf(req), scope: 'admin' });
}));

router.get('/admin/digital-orders/:id/messages.json', ...adminGuard, noStore, asyncHandler(async (req, res) => {
  const id = idOf(req); if (!id) return res.sendStatus(404);
  const row = await db().queryOne('SELECT COUNT(*) AS n FROM digital_order_messages WHERE order_id=?', [id]);
  return res.json({ count: Number(row?.n || 0) });
}));

router.post('/admin/digital-orders/:id/payment', ...adminGuard, actionLimiter, requireCsrf, asyncHandler(async (req, res) => {
  const id = idOf(req); const back = `/admin/digital-orders/${id}`; if (!id) return res.sendStatus(404);
  try {
    const payment = await db().queryOne("SELECT id FROM order_payments WHERE order_id=? AND status='pending_verification' ORDER BY id DESC LIMIT 1", [id]);
    if (!payment) throw new Error('This order has no payment waiting for verification.');
    const decision = req.body.decision === 'reject' ? 'reject' : 'approve';
    await require('../repositories/adminManualPaymentRepository').decideManualPayment(payment.id, decision, { id: req.adminUser?.id || null, ip: req.ip || '', userAgent: req.get('user-agent') || '' });
    req.flash('success', decision === 'approve' ? 'Payment confirmed. The chat is open now.' : 'Payment rejected.');
  } catch (error) { return failed(req, res, back, error); }
  return res.redirect(back);
}));

router.post('/admin/digital-orders/:id/message', ...adminGuard, actionLimiter, requireCsrf, asyncHandler(async (req, res) => {
  const id = idOf(req); const back = `/admin/digital-orders/${id}`; if (!id) return res.sendStatus(404);
  try { await digital.postMessage({ orderId: id, senderType: 'staff', senderId: req.adminUser?.id || null, body: req.body.body }); }
  catch (error) { return failed(req, res, back, error); }
  return res.redirect(back);
}));

router.post('/admin/digital-orders/:id/deliver', ...adminGuard, actionLimiter, requireCsrf, asyncHandler(async (req, res) => {
  const id = idOf(req); const back = `/admin/digital-orders/${id}`; if (!id) return res.sendStatus(404);
  try { await digital.deliver({ orderId: id, payload: req.body.payload, actor: adminActor(req) }); req.flash('success', 'Delivered. The order is complete.'); }
  catch (error) { return failed(req, res, back, error); }
  return res.redirect(back);
}));

router.post('/admin/digital-orders/:id/replacement/:rid/resolve', ...adminGuard, actionLimiter, requireCsrf, asyncHandler(async (req, res) => {
  const id = idOf(req); const back = `/admin/digital-orders/${id}`; if (!id) return res.sendStatus(404);
  try {
    const rep = await db().queryOne('SELECT id FROM digital_replacements WHERE id=? AND order_id=?', [Number(req.params.rid), id]);
    if (!rep) return res.sendStatus(404);
    await digital.resolveReplacement({ replacementId: rep.id, payload: req.body.payload, actor: adminActor(req) });
    req.flash('success', 'Replacement sent.');
  } catch (error) { return failed(req, res, back, error); }
  return res.redirect(back);
}));

// ── Seller (vendor) ─────────────────────────────────────────────────────────

async function ownedByVendor(req, id) {
  const row = await db().queryOne(
    `SELECT o.id FROM orders o JOIN order_items oi ON oi.order_id=o.id JOIN products p ON p.id=oi.product_id
      WHERE o.id=? AND o.fulfilment_type='digital' AND p.vendor_id=? LIMIT 1`, [id, req.session.vendorUser.id]);
  return Boolean(row);
}
const vendorActor = (req) => ({ type: 'vendor', id: req.session.vendorUser.id });

router.get('/vendor/digital-orders', requireVendor, noStore, asyncHandler(async (req, res) => {
  const rows = await db().queryAll(`${LIST_SQL} AND p.vendor_id=? ORDER BY open_replacements DESC, o.id DESC LIMIT 300`, [req.session.vendorUser.id]);
  return res.render('vendor/digital-orders', { rows, basePath: '/vendor/digital-orders' });
}));

router.get('/vendor/digital-orders/:id', requireVendor, noStore, asyncHandler(async (req, res) => {
  const id = idOf(req);
  if (!id || !(await ownedByVendor(req, id))) return res.sendStatus(404);
  const data = await pageData(id, 'staff');
  return res.render('vendor/digital-order', { ...data, base: `/vendor/digital-orders/${id}`, csrfToken: req.csrfToken(), flash: flashOf(req), scope: 'vendor' });
}));

router.get('/vendor/digital-orders/:id/messages.json', requireVendor, noStore, asyncHandler(async (req, res) => {
  const id = idOf(req);
  if (!id || !(await ownedByVendor(req, id))) return res.sendStatus(404);
  const row = await db().queryOne('SELECT COUNT(*) AS n FROM digital_order_messages WHERE order_id=?', [id]);
  return res.json({ count: Number(row?.n || 0) });
}));

router.post('/vendor/digital-orders/:id/message', requireVendor, actionLimiter, requireCsrf, asyncHandler(async (req, res) => {
  const id = idOf(req); const back = `/vendor/digital-orders/${id}`;
  if (!id || !(await ownedByVendor(req, id))) return res.sendStatus(404);
  try { await digital.postMessage({ orderId: id, senderType: 'vendor', senderId: req.session.vendorUser.id, body: req.body.body }); }
  catch (error) { return failed(req, res, back, error); }
  return res.redirect(back);
}));

router.post('/vendor/digital-orders/:id/deliver', requireVendor, actionLimiter, requireCsrf, asyncHandler(async (req, res) => {
  const id = idOf(req); const back = `/vendor/digital-orders/${id}`;
  if (!id || !(await ownedByVendor(req, id))) return res.sendStatus(404);
  try { await digital.deliver({ orderId: id, payload: req.body.payload, actor: vendorActor(req) }); req.flash('success', 'Delivered. The order is complete.'); }
  catch (error) { return failed(req, res, back, error); }
  return res.redirect(back);
}));

router.post('/vendor/digital-orders/:id/replacement/:rid/resolve', requireVendor, actionLimiter, requireCsrf, asyncHandler(async (req, res) => {
  const id = idOf(req); const back = `/vendor/digital-orders/${id}`;
  if (!id || !(await ownedByVendor(req, id))) return res.sendStatus(404);
  try {
    const rep = await db().queryOne('SELECT id FROM digital_replacements WHERE id=? AND order_id=?', [Number(req.params.rid), id]);
    if (!rep) return res.sendStatus(404);
    await digital.resolveReplacement({ replacementId: rep.id, payload: req.body.payload, actor: vendorActor(req) });
    req.flash('success', 'Replacement sent.');
  } catch (error) { return failed(req, res, back, error); }
  return res.redirect(back);
}));


// ── Warranty on a product (what the buyer is promised at the time of sale) ──

function warrantyInput(body) {
  const days = Math.floor(Number(body.warranty_days || 0));
  if (!Number.isFinite(days) || days < 0 || days > 365) throw new Error('Guarantee days must be between 0 and 365.');
  const note = String(body.warranty_note || '').replace(/\u0000/g, '').trim().slice(0, 300);
  return { days, note: days ? note : '' };
}

router.post('/admin/digital-warranty/:productId', ...adminGuard, actionLimiter, requireCsrf, asyncHandler(async (req, res) => {
  const back = `/admin/phase06/products/${Number(req.params.productId)}/edit`;
  try {
    const w = warrantyInput(req.body);
    const r = await db().execute('UPDATE products SET warranty_days=?,warranty_note=? WHERE id=?', [w.days, w.note, Number(req.params.productId)]);
    if (!r.affectedRows) return res.sendStatus(404);
    req.flash('success', 'Guarantee saved.');
  } catch (error) { return failed(req, res, back, error); }
  return res.redirect(back);
}));

router.post('/vendor/digital-warranty/:productId', requireVendor, actionLimiter, requireCsrf, asyncHandler(async (req, res) => {
  const back = `/vendor/products/edit/${Number(req.params.productId)}`;
  try {
    const w = warrantyInput(req.body);
    const r = await db().execute('UPDATE products SET warranty_days=?,warranty_note=? WHERE id=? AND vendor_id=?', [w.days, w.note, Number(req.params.productId), req.session.vendorUser.id]);
    if (!r.affectedRows) return res.sendStatus(404);
    req.flash('success', 'Guarantee saved.');
  } catch (error) { return failed(req, res, back, error); }
  return res.redirect(back);
}));

// ── Red flags (admin) ──

router.get('/admin/digital-flags', ...adminGuard, noStore, asyncHandler(async (req, res) => {
  const flags = await db().queryAll(`SELECT f.id,f.actor_type,f.actor_id,f.order_id,f.replacement_id,f.reason,f.created_at,f.resolved_at,
      CASE f.actor_type WHEN 'vendor' THEN (SELECT shop_name FROM vendors WHERE id=f.actor_id) ELSE '' END AS actor_name,
      (SELECT invoice_no FROM orders WHERE id=f.order_id) AS invoice_no
    FROM seller_red_flags f ORDER BY (f.resolved_at IS NULL) DESC, f.id DESC LIMIT 200`);
  const hours = await digital.replaceHours(null);
  return res.render('admin/digital-flags', { flags, hours, csrfToken: req.csrfToken(), flash: flashOf(req) });
}));

router.post('/admin/digital-flags/:id/resolve', ...adminGuard, actionLimiter, requireCsrf, asyncHandler(async (req, res) => {
  const r = await db().execute('UPDATE seller_red_flags SET resolved_at=UTC_TIMESTAMP() WHERE id=? AND resolved_at IS NULL', [Number(req.params.id)]);
  req.flash(r.affectedRows ? 'success' : 'error', r.affectedRows ? 'Red flag cleared.' : 'Already cleared.');
  return res.redirect('/admin/digital-flags');
}));

router.post('/admin/digital-flags/hours', ...adminGuard, actionLimiter, requireCsrf, asyncHandler(async (req, res) => {
  const h = Math.floor(Number(req.body.hours));
  if (!Number.isFinite(h) || h < 1 || h > 240) { req.flash('error', 'Hours must be between 1 and 240.'); return res.redirect('/admin/digital-flags'); }
  await db().execute("INSERT INTO settings (setting_key,setting_value) VALUES ('digital_replace_hours',?) ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value)", [String(h)]);
  req.flash('success', 'Saved.');
  return res.redirect('/admin/digital-flags');
}));

module.exports = router;
