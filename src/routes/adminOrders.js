const express = require('express');
const crypto = require('crypto');
const db = require('../db/database');
const { requireAdmin } = require('../middleware/auth');
const { requireCsrf } = require('../middleware/csrf');
const { requirePermission } = require('../middleware/rbac');
const { env } = require('../config/env');
const { asyncHandler } = require('../utils/asyncHandler');
const { AppError, ConflictError, ValidationError, NotFoundError, AuthorizationError } = require('../utils/errors');
const adminOrderReadRepository = require('../repositories/adminOrderReadRepository');
const adminOrderStatusRepository = require('../repositories/adminOrderStatusRepository');
const adminPosRepository = require('../repositories/adminPosRepository');
const adminOrderMutationRepository = require('../repositories/adminOrderMutationRepository');
const adminDelete = require('../repositories/adminDeleteRepository');
const ownOrderCourier = require('../services/ownOrderCourierService');
const { localizeError } = require('../utils/bnErrors');
const adminCustomerRepository = require('../repositories/adminCustomerRepository');
const logger = require('../utils/logger');

/** True only when the caller asked for JSON. A browser form or page visit also accepts "any type", so it gets a page. */
function wantsJson(req) { return req.accepts(['html', 'json']) === 'json' || Boolean(req.is('application/json')); }

/** req.flash() empties the message when it is read, so each kind is read once. */
function courierFlash(req) {
  if (!req.flash) return null;
  const success = (req.flash('success') || [])[0];
  const error = (req.flash('error') || [])[0];
  return success ? { message: success, type: 'success' } : error ? { message: error, type: 'danger' } : null;
}

const router = express.Router();
router.use('/admin', requireAdmin);

const fulfillmentActor = (req) => ({ userId: req.adminUser?.id || null, platformAdmin: true });
const fulfillmentRepository = () => require('../repositories/vendorOrderRepository');
// Browser forms send Accept: text/html,*/* so html must be preferred over json here.
const fulfillmentDone = (req,res,result) => {
  if (req.accepts(['html','json'])==='json') return res.json({data:result});
  req.session.flash = { type: 'success', message: req.locale === 'en' ? 'Vendor order updated.' : 'ভেন্ডর পার্সেল আপডেট হয়েছে।' };
  return res.redirect('/admin/reseller-commerce#orders');
};
router.post('/admin/fulfillment/sub-orders/:subOrderId/delivery-mode', requirePermission('orders.manage'), requireCsrf, asyncHandler(async (req,res) => {
  const result=await fulfillmentRepository().setDeliveryMode({subOrderId:req.params.subOrderId,deliveryMode:req.body.delivery_mode,actor:fulfillmentActor(req)});
  return fulfillmentDone(req,res,result);
}));
router.post('/admin/fulfillment/sub-orders/:subOrderId/booking-result', requirePermission('orders.manage'), requireCsrf, asyncHandler(async (req,res) => {
  const result=await fulfillmentRepository().recordBookingResult({subOrderId:req.params.subOrderId,courierCode:req.body.courier_code,trackingReference:req.body.tracking_reference,resultCode:req.body.result_code,note:req.body.note,actor:fulfillmentActor(req)});
  return fulfillmentDone(req,res,result);
}));
router.post('/admin/fulfillment/sub-orders/:subOrderId/handover', requirePermission('orders.manage'), requireCsrf, asyncHandler(async (req,res) => {
  const result=await fulfillmentRepository().recordPhysicalHandover({subOrderId:req.params.subOrderId,note:req.body.note,actor:fulfillmentActor(req)});
  return fulfillmentDone(req,res,result);
}));
router.post('/admin/fulfillment/sub-orders/:subOrderId/status', requirePermission('orders.manage'), requireCsrf, asyncHandler(async (req,res) => {
  const result=await fulfillmentRepository().transitionSubOrder({subOrderId:req.params.subOrderId,toStatus:req.body.to_status,note:req.body.note,actor:fulfillmentActor(req)});
  return fulfillmentDone(req,res,result);
}));

// ─── Vendor Courier Booking Approval Queue ───
router.get('/admin/courier/requests', requirePermission('orders.manage'), asyncHandler(async (req, res) => {
  const approvalRepo = require('../repositories/vendorCourierApprovalRepository');
  const status = req.query.status || 'all';
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const data = await approvalRepo.listBookingRequests({ status, page, perPage: 25 });

  if (wantsJson(req) && !req.query.html) {
    return res.json({ success: true, data: data.requests, pagination: data.pagination });
  }

  // The pickup point and live position of each parcel are shown beside its request.
  let pickupStores = null;
  if (require('../config/env').env.db.client === 'mysql') {
    pickupStores = await require('../repositories/courierApiAdminRepository').vendorPickupStores();
    const tracking = require('../services/courierTrackingService');
    const byOrder = new Map();
    for (const item of data.requests) {
      if (item.status !== 'booked') continue;
      if (!byOrder.has(item.order_id)) byOrder.set(item.order_id, await tracking.safeOrderParcels(item.order_id, { locale: req.locale }));
      item.parcel = byOrder.get(item.order_id).find((parcel) => parcel.subOrderId === Number(item.sub_order_id)) || null;
    }
  }

  return res.render('admin/courier-requests', {
    pickupStores,
    pageTitle: req.locale === 'bn' ? 'ভেন্ডর কুরিয়ার বুকিং অনুমোদন কিউ' : 'Vendor Courier Booking Approvals',
    requests: data.requests,
    pagination: data.pagination,
    filterStatus: status,
    flash: courierFlash(req),
    csrfToken: req.csrfToken ? req.csrfToken() : '',
  });
}));

router.post('/admin/courier/requests/:id/approve', requirePermission('orders.manage'), requireCsrf, asyncHandler(async (req, res) => {
  const approvalRepo = require('../repositories/vendorCourierApprovalRepository');
  const adminId = req.session?.adminUser?.id || 1;
  try {
    const result = await approvalRepo.approveBookingRequest({
      requestId: req.params.id,
      adminId,
      courierCodeOverride: req.body.courier_code,
      useMainStore: req.body.use_main_store === '1',
      note: req.body.note,
    });
    const tracking = result.request?.tracking_id || result.booking?.trackingId || '';
    req.flash('success', `কুরিয়ার বুকিং সফলভাবে অনুমোদিত ও সম্পন্ন হয়েছে (ট্র্যাকিং: ${tracking})।`);
  } catch (err) {
    req.flash('error', `কুরিয়ার বুকিং ব্যর্থ হয়েছে: ${err.message}`);
  }
  return res.redirect('/admin/courier/requests');
}));

router.post('/admin/courier/vendor-store', requirePermission('settings.manage'), requireCsrf, asyncHandler(async (req, res) => {
  try {
    await require('../repositories/courierApiAdminRepository').setVendorPickupStore(req.body.vendor_id, req.body.store_id,
      { id: req.adminUser?.id || null, ip: req.ip || '', userAgent: req.get('user-agent') || '' });
    req.adminDomainAudit = true;
    req.flash('success', req.locale === 'bn' ? 'ভেন্ডরের পিকআপ স্টোর সেভ হয়েছে।' : 'The vendor pickup store was saved.');
  } catch (err) {
    if (!(err instanceof AppError) || err.statusCode >= 500) throw err;
    req.flash('error', err.message);
  }
  return res.redirect('/admin/courier/requests');
}));

router.post('/admin/courier/requests/:id/reject', requirePermission('orders.manage'), requireCsrf, asyncHandler(async (req, res) => {
  const approvalRepo = require('../repositories/vendorCourierApprovalRepository');
  const adminId = req.session?.adminUser?.id || 1;
  try {
    await approvalRepo.rejectBookingRequest({
      requestId: req.params.id,
      adminId,
      rejectionReason: req.body.rejection_reason || req.body.reason || 'Admin rejected the request',
      note: req.body.note,
    });
    req.flash('success', 'কুরিয়ার বুকিং অনুরোধ সফলভাবে প্রত্যাখ্যান করা হয়েছে।');
  } catch (err) {
    req.flash('error', `প্রত্যাখ্যান ব্যর্থ হয়েছে: ${err.message}`);
  }
  return res.redirect('/admin/courier/requests');
}));

router.post('/admin/courier/requests/recover-stale', requirePermission('orders.manage'), requireCsrf, asyncHandler(async (req, res) => {
  const approvalRepo = require('../repositories/vendorCourierApprovalRepository');
  const adminId = req.session?.adminUser?.id || 1;
  const olderThanMinutes = parseInt(req.body.older_than_minutes, 10) || 5;
  try {
    const result = await approvalRepo.recoverStaleBookingRequests({
      olderThanMinutes,
      actorId: adminId
    });
    if (wantsJson(req) && !req.query.html) {
      return res.json({ success: true, ...result });
    }
    req.flash('success', `স্টেল বুকিং রিকভারি সম্পন্ন হয়েছে (মোট: ${result.scanned}, উদ্ধার: ${result.recovered}, ইন-রিভিউ: ${result.inReview}, ক্লিয়ার: ${result.cleared})।`);
  } catch (err) {
    if (wantsJson(req) && !req.query.html) {
      return res.status(500).json({ success: false, error: err.message });
    }
    req.flash('error', `স্টেল বুকিং রিকভারি ব্যর্থ হয়েছে: ${err.message}`);
  }
  return res.redirect('/admin/courier/requests');
}));

// Multi-courier quote comparison and recommendation
router.get('/admin/fulfillment/sub-orders/:subOrderId/courier-quotes', requirePermission('orders.manage'), asyncHandler(async (req, res) => {
  const courierRepo = require('../repositories/courierIntegrationRepository');
  const quotes = await courierRepo.getShipmentQuotesAndRecommendation({
    subOrderId: req.params.subOrderId,
    actor: fulfillmentActor(req)
  });
  return res.json({ success: true, data: quotes });
}));

// Multi-courier one-click booking
router.post('/admin/fulfillment/sub-orders/:subOrderId/one-click-book', requirePermission('orders.manage'), requireCsrf, asyncHandler(async (req, res) => {
  const courierRepo = require('../repositories/courierIntegrationRepository');
  const result = await courierRepo.executeOneClickBooking({
    subOrderId: req.params.subOrderId,
    courierCode: req.body.courier_code,
    idempotencyKey: req.body.idempotency_key,
    note: req.body.note,
    actor: fulfillmentActor(req)
  });
  if (wantsJson(req) && !req.body.redirect) {
    return res.json({ success: true, data: result });
  }
  req.flash('success', `Courier booked successfully with ${result.courierName} (Tracking: ${result.trackingId})`);
  return res.redirect('/admin/reseller-commerce');
}));

// Multi-courier tracking status synchronization
router.post('/admin/fulfillment/sub-orders/:subOrderId/track-sync', requirePermission('orders.manage'), requireCsrf, asyncHandler(async (req, res) => {
  const courierRepo = require('../repositories/courierIntegrationRepository');
  const result = await courierRepo.syncShipmentTracking({
    subOrderId: req.params.subOrderId,
    actor: fulfillmentActor(req)
  });
  if (wantsJson(req) && !req.body.redirect) {
    return res.json({ success: true, data: result });
  }
  req.flash('success', req.locale === 'en' ? 'Shipment tracking status updated.' : 'পার্সেলের অবস্থা আপডেট হয়েছে।');
  return res.redirect('/admin/reseller-commerce');
}));

// Multi-courier booking reconciliation
router.post('/admin/fulfillment/sub-orders/:subOrderId/reconcile-booking', requirePermission('orders.manage'), requireCsrf, asyncHandler(async (req, res) => {
  const courierRepo = require('../repositories/courierIntegrationRepository');
  const result = await courierRepo.reconcileBookingResult({
    subOrderId: req.params.subOrderId,
    actor: fulfillmentActor(req)
  });
  if (wantsJson(req) && !req.body.redirect) {
    return res.json({ success: true, data: result });
  }
  req.flash(result.outcome === 'unknown_error' ? 'error' : 'success', result.message || 'Booking reconciliation completed.');
  return res.redirect('/admin/reseller-commerce');
}));

// Multi-courier ambiguous shipments monitoring & reporting
router.get('/admin/fulfillment/ambiguous-shipments', requirePermission('orders.manage'), asyncHandler(async (req, res) => {
  const courierRepo = require('../repositories/courierIntegrationRepository');
  const result = await courierRepo.listAmbiguousShipments({
    status: req.query.status,
    courierCode: req.query.courier,
    vendorId: req.query.vendorId,
    olderThanMinutes: req.query.olderThanMinutes,
    search: req.query.search,
    page: req.query.page,
    limit: req.query.limit,
    actor: fulfillmentActor(req)
  });

  if (wantsJson(req) && !req.query.html) {
    return res.json({ success: true, data: result.shipments, pagination: result.pagination });
  }

  const flash = res.locals.flash || null;

  return res.render('admin/ambiguous-courier-shipments', {
    pageTitle: 'Courier Operations & Monitoring Center',
    subtitle: 'কুরিয়ার বুকিং, অমীমাংসিত পার্সেল ও ডেলিভারি ট্র্যাকিং অপারেশন্স',
    shipments: result.shipments,
    pagination: result.pagination,
    summary: result.summary || {},
    filters: req.query,
    csrfToken: req.csrfToken(),
    locale: req.locale || 'bn',
    flash
  });
}));

// Multi-courier shipment audit trail & history
router.get('/admin/fulfillment/shipments/:shipmentId/audit-trail', requirePermission('orders.manage'), asyncHandler(async (req, res) => {
  const courierRepo = require('../repositories/courierIntegrationRepository');
  const result = await courierRepo.getShipmentAuditTrail({
    shipmentId: req.params.shipmentId,
    actor: fulfillmentActor(req)
  });
  return res.json({ success: true, data: result });
}));

// Super Admin manual override for ambiguous courier booking
router.post('/admin/fulfillment/shipments/:shipmentId/manual-override', requirePermission('orders.manage'), requireCsrf, asyncHandler(async (req, res) => {
  const user = req.adminUser || (req.res?.locals?.adminUser);
  const roleSlug = String(user?.role_slug || user?.role_name || '').trim().toLowerCase().replace(/\s+/g, '_');
  const isSuperAdmin = roleSlug === 'super_admin' || roleSlug === 'superadmin' || String(user?.role_name || '').toLowerCase().includes('super admin');

  if (!isSuperAdmin) {
    throw new AuthorizationError('Manual override of ambiguous courier booking requires Super Admin authorization.');
  }

  const courierRepo = require('../repositories/courierIntegrationRepository');
  const result = await courierRepo.resolveAmbiguousBookingOverride({
    shipmentId: req.params.shipmentId,
    resolution: req.body.resolution,
    providerEvidence: req.body.provider_evidence,
    trackingReference: req.body.tracking_reference,
    note: req.body.note,
    actor: { userId: user?.id, isSuperAdmin: true, platformAdmin: true }
  });

  if (wantsJson(req) && !req.body.redirect) {
    return res.json({ success: true, data: result });
  }

  req.flash('success', result.message);
  return res.redirect('/admin/fulfillment/ambiguous-shipments');
}));

function bdtInputToPaisa(value) {
  try { return require('../utils/money').bdtToPaisa(value); }
  catch (_error) { throw new (require('../utils/errors').ValidationError)('Enter a valid collected amount in taka.'); }
}

// Multi-courier COD remittance recording & reconciliation
router.post('/admin/fulfillment/shipments/:shipmentId/reconcile-cod', requirePermission('orders.manage'), requireCsrf, asyncHandler(async (req, res) => {
  const codRepo = require('../repositories/courierCodRepository');
  const result = await codRepo.reconcileCourierCollection({
    shipmentId: req.params.shipmentId,
    collectedAmountPaisa: req.body.collected_amount_bdt !== undefined ? bdtInputToPaisa(req.body.collected_amount_bdt) : req.body.collected_amount_paisa,
    remittanceRef: req.body.remittance_ref,
    bankTransRef: req.body.bank_trans_ref,
    courierName: req.body.courier_name,
    consignmentId: req.body.consignment_id,
    courierFeePaisa: req.body.courier_fee_paisa || 0,
    codFeePaisa: req.body.cod_fee_paisa || 0,
    actor: fulfillmentActor(req)
  });

  if (wantsJson(req) && !req.body.redirect) {
    return res.json({ success: true, data: result });
  }

  if (req.body.redirect === 'commerce') {
    req.session.flash = { type: result.status === 'reconciled' ? 'success' : 'error', message: result.status === 'reconciled' ? 'COD collection reconciled.' : 'Collected amount does not match the expected COD; recorded as a discrepancy.' };
    return res.redirect('/admin/reseller-commerce#cod');
  }
  req.flash('success', result.orderPaid ? 'Courier COD collection reconciled. All order shipments verified; order payment marked as PAID.' : `Courier COD collection reconciled with status: ${result.status}.`);
  return res.redirect('/admin/fulfillment/ambiguous-shipments?status=all');
}));

// Multi-courier delivery & fulfillment performance analytics for admin
router.get('/admin/fulfillment/analytics', requirePermission('orders.manage'), asyncHandler(async (req, res) => {
  const courierRepo = require('../repositories/courierIntegrationRepository');
  const analytics = await courierRepo.getDeliveryAnalytics({
    vendorId: req.query.vendor_id || null,
    fromDate: req.query.from_date || null,
    toDate: req.query.to_date || null,
    actor: fulfillmentActor(req)
  });
  return res.json({ success: true, analytics });
}));

// Trigger immediate active shipments tracking synchronization runner
router.post('/admin/fulfillment/sync-active-tracking', requirePermission('orders.manage'), requireCsrf, asyncHandler(async (req, res) => {
  const syncRunner = require('../../scripts/sync-courier-tracking');
  const result = await syncRunner.run({ limit: Number(req.body.limit || 50), shouldClosePool: false });
  if (wantsJson(req) && !req.body.redirect) {
    return res.json({ success: true, result });
  }
  req.flash('success', `Active shipment tracking synchronized: ${result.synchronized} updated, ${result.delivered} delivered, ${result.failedDelivery} failed, ${result.returned} returned.`);
  return res.redirect('/admin/fulfillment/ambiguous-shipments?status=all');
}));

function generateInvoiceId() {
  for (let i = 0; i < 10; i++) {
    const code = String(Math.floor(10000 + Math.random() * 90000));
    const exists = db.get('SELECT id FROM orders WHERE invoice_id = ?', code);
    if (!exists) return code;
  }
  return String(Date.now()).slice(-6);
}
function handleOrderMutationError(err, req, res, redirectTo) {
  if (!(err instanceof AppError) || err.statusCode >= 500) return false;
  if (req.accepts(['json', 'html']) === 'json') res.status(err.statusCode).json({ error:err.code, message:err.message });
  else { req.flash('error',err.message); res.redirect(redirectTo); }
  return true;
}
function orderActor(req) { return { id:req.adminUser?.id ?? null,ip:req.ip,userAgent:req.get('user-agent')||'' }; }

async function quickCourierLocals(req) {
  const canBook = Boolean(req.res?.locals?.hasPermission?.('orders.manage'));
  return { canBookCourier: canBook, quickCouriers: canBook ? await ownOrderCourier.listQuickCouriers() : [] };
}

// ─── POS System (/admin/order/create) ───
router.get('/admin/order/create', asyncHandler(async (req, res) => {
  if (env.db.client === 'mysql') {
    const formData = await adminPosRepository.listPosFormData();
    return res.render('admin/pos', { ...formData, csrfToken: req.csrfToken() });
  }
  const products = db.all(
    `SELECT p.*, c.name AS category_name
     FROM products p
     LEFT JOIN categories c ON c.id = p.category_id
     WHERE p.status = 1
     ORDER BY p.id DESC`
  );
  const categories = db.all('SELECT * FROM categories WHERE status = 1 ORDER BY sort_order ASC');
  const customers = db.all('SELECT * FROM customers ORDER BY id DESC LIMIT 100');
  const couriers = db.all('SELECT id, name, code, status FROM courier_apis WHERE status = 1');

  res.render('admin/pos', {
    products,
    categories,
    customers,
    couriers,
  });
}));

router.post('/admin/order/create', asyncHandler(async (req, res) => {
  if (env.db.client === 'mysql') {
    try {
      const result = await adminPosRepository.createPosOrder(req.body, {
        id: req.adminUser?.id ?? null, ip: req.ip, userAgent: req.get('user-agent') || '',
      });
      req.adminDomainAudit = true;
      req.flash('success', `POS order #${result.invoiceNo} created successfully.`);
      return res.redirect(`/admin/order/view/${result.id}`);
    } catch (err) {
      if (err instanceof ValidationError || err instanceof NotFoundError || err instanceof ConflictError) {
        req.flash('error', err.message);
        return res.redirect('/admin/order/create');
      }
      throw err;
    }
  }
  try {
    const {
      customer_name,
      phone,
      address,
      shipping_area,
      shipping_charge,
      discount,
      payment_method,
      status,
      courier_name,
      note,
      items_json,
    } = req.body;

    const items = JSON.parse(items_json || '[]');
    if (!customer_name || !phone || !items.length) {
      req.flash('error', 'গ্রাহকের নাম, ফোন এবং কমপক্ষে ১টি প্রোডাক্ট নির্বাচন করুন।');
      return res.redirect('/admin/order/create');
    }

    const subtotal = items.reduce((s, it) => s + Number(it.price || 0) * Number(it.qty || 1), 0);
    const ship = Number(shipping_charge || 0);
    const disc = Number(discount || 0);
    const total = Math.max(0, subtotal + ship - disc);
    const inv = generateInvoiceId();

    const orderRes = db.run(
      `INSERT INTO orders
      (invoice_id, customer_name, phone, address, shipping_area, shipping_charge, subtotal, discount, amount,
       payment_method, payment_status, status, courier_name, traffic_source, order_type, note, is_seen)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'POS', 'pos', ?, 1)`,
      inv,
      customer_name.trim(),
      phone.trim(),
      (address || 'POS Walk-in / Phone Order').trim(),
      shipping_area || 'ঢাকার ভিতরে',
      ship,
      subtotal,
      disc,
      total,
      payment_method || 'Cash On Delivery',
      payment_method === 'Cash' ? 'paid' : 'unpaid',
      status || 'processing',
      courier_name || '',
      note || ''
    );

    const orderId = orderRes.lastInsertRowid;
    for (const it of items) {
      const qty = Math.max(1, Number(it.qty || 1));
      db.run(
        `INSERT INTO order_items (order_id, product_id, product_name, product_image, price, qty, size)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        orderId,
        it.id || null,
        it.name,
        it.image || '/uploads/brand/no-photo.svg',
        Number(it.price || 0),
        qty,
        it.size || '১ কেজি'
      );
      if (it.id) {
        db.run(
          'UPDATE products SET stock = MAX(0, stock - ?), sold_count = sold_count + ? WHERE id = ?',
          qty,
          qty,
          it.id
        );
      }
    }

    const existingCust = db.get('SELECT id FROM customers WHERE phone = ?', phone.trim());
    if (!existingCust) {
      db.run(
        'INSERT INTO customers (name, phone, address, total_orders) VALUES (?, ?, ?, 1)',
        customer_name.trim(),
        phone.trim(),
        address || ''
      );
    } else {
      db.run('UPDATE customers SET total_orders = total_orders + 1 WHERE id = ?', existingCust.id);
    }

    req.flash('success', `POS অর্ডার #${inv} সফলভাবে তৈরি হয়েছে!`);
    res.redirect(`/admin/order/view/${orderId}`);
  } catch (err) {
    logger.error('POS order creation failed', {
      code: err && err.code ? String(err.code).slice(0, 64) : 'POS_CREATE_FAILED',
      mysqlCode: err && err.mysqlCode ? String(err.mysqlCode).slice(0, 64) : undefined,
      errno: err && Number.isFinite(Number(err.errno)) ? Number(err.errno) : undefined,
      requestId: req.requestId || '',
    });
    req.flash('error', 'অর্ডার তৈরি করতে সমস্যা হয়েছে।');
    res.redirect('/admin/order/create');
  }
}));

// ─── View / Process Single Order ───
router.get('/admin/order/view/:id', asyncHandler(async (req, res) => {
  if (env.db.client === 'mysql') {
    const detail = await adminOrderReadRepository.getAdminOrderDetail(req.params.id);
    if (!detail) {
      req.flash('error', 'অর্ডার খুঁজে পাওয়া যায়নি।');
      return res.redirect('/admin/order/all');
    }
    const mutationKeys={orderUpdate:crypto.randomUUID(),statusTransition:crypto.randomUUID(),itemAdd:crypto.randomUUID(),itemQty:{},itemRemove:{}};
    for(const item of detail.items){mutationKeys.itemQty[item.id]=crypto.randomUUID();mutationKeys.itemRemove[item.id]=crypto.randomUUID();}
    const courierPanel = await ownOrderCourier.getBookingPanel(detail.order.id);
    const parcels = await require('../services/courierTrackingService').safeOrderParcels(detail.order.id, { locale: req.locale });
    return res.render('admin/order-detail', { ...detail, courierPanel, parcels, mutationKeys, csrfToken:req.csrfToken() });
  }
  const order = db.get(
    `SELECT o.*, COALESCE(os.name, o.status) AS status_label, COALESCE(os.badge_class, 'sb-1') AS badge_class
     FROM orders o
     LEFT JOIN order_statuses os ON os.slug = o.status
     WHERE o.id = ?`,
    req.params.id
  );
  if (!order) {
    req.flash('error', 'অর্ডার খুঁজে পাওয়া যায়নি।');
    return res.redirect('/admin/order/all');
  }
  db.run('UPDATE orders SET is_seen = 1 WHERE id = ?', order.id);

  const items = db.all('SELECT * FROM order_items WHERE order_id = ?', order.id);
  const statuses = db.all('SELECT * FROM order_statuses WHERE status = 1 ORDER BY sort_order ASC');
  const couriers = db.all('SELECT id, name, code, status FROM courier_apis WHERE status = 1');
  const deliveryBoys = db.all('SELECT * FROM delivery_boys WHERE status = 1');
  const allProducts = db.all('SELECT id, name, new_price, sizes FROM products WHERE status = 1 ORDER BY name ASC');

  const mutationKeys={orderUpdate:crypto.randomUUID(),statusTransition:crypto.randomUUID(),itemAdd:crypto.randomUUID(),itemQty:{},itemRemove:{}};
  for(const item of items){mutationKeys.itemQty[item.id]=crypto.randomUUID();mutationKeys.itemRemove[item.id]=crypto.randomUUID();}
  res.render('admin/order-detail', {
    order,
    items,
    statuses,
    couriers,
    deliveryBoys,
    allProducts,
    mutationKeys,
    csrfToken:req.csrfToken(),
  });
}));

function recalcOrderTotals(orderId) {
  const ord = db.get('SELECT * FROM orders WHERE id = ?', orderId);
  if (!ord) return;
  const rows = db.all('SELECT price, qty FROM order_items WHERE order_id = ?', orderId);
  const subtotal = rows.reduce((s, r) => s + Number(r.price || 0) * Number(r.qty || 1), 0);
  const total = Math.max(0, subtotal + Number(ord.shipping_charge || 0) - Number(ord.discount || 0));
  db.run('UPDATE orders SET subtotal = ?, amount = ? WHERE id = ?', subtotal, total, orderId);
}

router.post('/admin/order/:id/item-add', asyncHandler(async (req, res) => {
  if(env.db.client==='mysql'){
    try{
      const result=await adminOrderMutationRepository.addOrderItem(req.params.id,req.body,orderActor(req));
      req.adminDomainAudit=true;
      req.flash('success',`Product added to order #${result.orderId}.`);
      return res.redirect(`/admin/order/view/${result.orderId}`);
    }catch(err){if(handleOrderMutationError(err,req,res,`/admin/order/view/${req.params.id}`))return;throw err;}
  }
  const orderId = Number(req.params.id);
  const prod = db.get('SELECT * FROM products WHERE id = ?', Number(req.body.product_id));
  const qty = Math.max(1, Number(req.body.qty || 1));
  if (prod) {
    const existing = db.get(
      'SELECT * FROM order_items WHERE order_id = ? AND product_id = ?',
      orderId,
      prod.id
    );
    if (existing) {
      db.run('UPDATE order_items SET qty = qty + ? WHERE id = ?', qty, existing.id);
    } else {
      db.run(
        `INSERT INTO order_items (order_id, product_id, product_name, product_image, price, qty, size)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        orderId,
        prod.id,
        prod.name,
        prod.image,
        Number(prod.new_price),
        qty,
        (prod.sizes || '১ কেজি').split(',')[0].trim()
      );
    }
    db.run('UPDATE products SET stock = MAX(0, stock - ?), sold_count = sold_count + ? WHERE id = ?', qty, qty, prod.id);
    recalcOrderTotals(orderId);
    req.flash('success', `"${prod.name}" অর্ডারে যোগ করা হয়েছে!`);
  }
  res.redirect(`/admin/order/view/${orderId}`);
}));

router.post('/admin/order/:id/item-update/:itemId', asyncHandler(async (req, res) => {
  if(env.db.client==='mysql'){
    try{
      const result=await adminOrderMutationRepository.updateOrderItem(req.params.id,req.params.itemId,req.body,orderActor(req));
      req.adminDomainAudit=true;
      req.flash('success',result.quantity===0?'Order item removed.':'Order item quantity updated.');
      return res.redirect(`/admin/order/view/${result.orderId}`);
    }catch(err){if(handleOrderMutationError(err,req,res,`/admin/order/view/${req.params.id}`))return;throw err;}
  }
  const orderId = Number(req.params.id);
  const item = db.get('SELECT * FROM order_items WHERE id = ? AND order_id = ?', req.params.itemId, orderId);
  if (item) {
    const newQty = Number(req.body.qty);
    if (newQty <= 0) {
      db.run('DELETE FROM order_items WHERE id = ?', item.id);
      if (item.product_id) {
        db.run('UPDATE products SET stock = stock + ? WHERE id = ?', Number(item.qty), item.product_id);
      }
    } else {
      const diff = newQty - Number(item.qty);
      db.run('UPDATE order_items SET qty = ? WHERE id = ?', newQty, item.id);
      if (item.product_id && diff !== 0) {
        db.run('UPDATE products SET stock = MAX(0, stock - ?) WHERE id = ?', diff, item.product_id);
      }
    }
    recalcOrderTotals(orderId);
    req.flash('success', 'অর্ডারের পণ্যের পরিমাণ আপডেট হয়েছে।');
  }
  res.redirect(`/admin/order/view/${orderId}`);
}));

// ─── Courier booking for the shop's own parcel ───
router.post('/admin/order/:id/book-courier', requirePermission('orders.manage'), requireCsrf, asyncHandler(async (req, res) => {
  const back = `/admin/order/view/${Number(req.params.id) || 0}`;
  // The order list books with a background request and shows the answer in the row.
  const inline = String(req.get('accept') || '').startsWith('application/json');
  try {
    const result = await ownOrderCourier.bookOwnOrder({
      orderId: req.params.id, courierId: req.body.courier_id, areaId: req.body.area_id, areaName: req.body.area_name,
      note: req.body.note, confirmedNoParcel: req.body.confirm_no_parcel === '1', actor: orderActor(req), locale: req.locale
    });
    req.adminDomainAudit = true;
    const message = req.locale === 'bn'
      ? `${result.courierName}-এ বুকিং হয়েছে। ট্র্যাকিং আইডি: ${result.trackingId} (COD ৳${result.codTaka})`
      : `Booked with ${result.courierName}. Tracking ID: ${result.trackingId} (COD ৳${result.codTaka})`;
    if (inline) return res.json({ success: true, message, ...result });
    req.flash(result.statusFailed ? 'error' : 'success', [message, result.statusNote].filter(Boolean).join(' '));
  } catch (err) {
    if (!(err instanceof AppError) || err.statusCode >= 500) throw err;
    if (inline) return res.status(err.statusCode || 400).json({ success: false, message: err.message });
    req.flash('error', err.message);
  }
  return res.redirect(back);
}));

router.post('/admin/order/:id/courier-status', requirePermission('orders.manage'), requireCsrf, asyncHandler(async (req, res) => {
  const back = `/admin/order/view/${Number(req.params.id) || 0}`;
  try {
    const result = await ownOrderCourier.checkOwnOrderStatus(req.params.id, req.locale);
    req.flash('success', `${result.courierName} · ${result.trackingId}: ${result.rawStatus}`);
  } catch (err) {
    if (!(err instanceof AppError) || err.statusCode >= 500) throw err;
    req.flash('error', err.message);
  }
  return res.redirect(back);
}));

router.get('/admin/courier/redx-areas', requirePermission('orders.manage'), asyncHandler(async (req, res) => {
  const client = require('../db/mysqlPool');
  const row = await client.queryOne('SELECT * FROM courier_apis WHERE id=? AND status=1', [Number(req.query.courier) || 0]);
  const adapter = row ? require('../services/courier/CourierProviderFactory').createAdapter(row) : null;
  const district = String(req.query.district || '').trim().slice(0, 80);
  if (!adapter || typeof adapter.listAreas !== 'function' || !district) return res.json({ ok: false, message: 'Choose RedX and type a district name.', areas: [] });
  try {
    return res.json(await adapter.listAreas(district));
  } catch (err) {
    return res.json({ ok: false, message: String(err.message).slice(0, 200), areas: [] });
  }
}));

router.post('/admin/order/:id/send-courier', (_req, res) => {
  return res.status(409).json({ error: 'PROVIDER_ACTION_DISABLED', message: 'Courier booking is disabled until a verified provider workflow returns an actual booking and tracking reference. No booking was made.' });
});

// ─── Printable Invoice ───
router.get('/admin/order/invoice/:id', asyncHandler(async (req, res) => {
  if (env.db.client === 'mysql') {
    const invoice = await adminOrderReadRepository.getAdminInvoice(req.params.id);
    if (!invoice) return res.redirect('/admin/order/all');
    return res.render('admin/order-invoice', invoice);
  }
  const order = db.get(
    `SELECT o.*, COALESCE(os.name, o.status) AS status_label
     FROM orders o
     LEFT JOIN order_statuses os ON os.slug = o.status
     WHERE o.id = ?`,
    req.params.id
  );
  if (!order) return res.redirect('/admin/order/all');
  const items = db.all('SELECT * FROM order_items WHERE order_id = ?', order.id);
  return res.render('admin/order-invoice', { order, items });
}));

// ─── Update Order ───
router.post('/admin/order/update/:id', asyncHandler(async (req, res) => {
  if(env.db.client==='mysql'){
    try{
      const result=await adminOrderMutationRepository.updateAdminOrder(req.params.id,req.body,orderActor(req));
      req.adminDomainAudit=true;
      req.flash('success',`Order #${result.orderId} updated successfully.`);
      return res.redirect(`/admin/order/view/${result.orderId}`);
    }catch(err){if(handleOrderMutationError(err,req,res,`/admin/order/view/${req.params.id}`))return;throw err;}
  }
  const order = db.get('SELECT * FROM orders WHERE id = ?', req.params.id);
  if (!order) return res.redirect('/admin/order/all');

  const {
    customer_name,
    phone,
    address,
    shipping_charge,
    discount,
    status,
    payment_status,
    courier_name,
    courier_tracking_id,
    delivery_boy_id,
    admin_note,
  } = req.body;

  const ship = Number(shipping_charge ?? order.shipping_charge);
  const disc = Number(discount ?? order.discount);
  const total = Math.max(0, Number(order.subtotal) + ship - disc);

  let tracking = courier_tracking_id || order.courier_tracking_id || '';
  if (status === 'in-courier' && !tracking) {
    req.flash('error', req.locale === 'en' ? 'Courier status cannot be set without a verified provider tracking reference.' : 'কুরিয়ারের আসল ট্র্যাকিং নম্বর ছাড়া কুরিয়ার অবস্থা বসানো যাবে না।');
    return res.redirect(`/admin/order/view/${req.params.id}`);
  }

  db.run(
    `UPDATE orders
     SET customer_name = ?, phone = ?, address = ?, shipping_charge = ?, discount = ?, amount = ?,
         status = ?, payment_status = ?, courier_name = ?, courier_tracking_id = ?, delivery_boy_id = ?, admin_note = ?
     WHERE id = ?`,
    customer_name || order.customer_name,
    phone || order.phone,
    address || order.address,
    ship,
    disc,
    total,
    status || order.status,
    payment_status || order.payment_status,
    courier_name || '',
    tracking,
    delivery_boy_id ? Number(delivery_boy_id) : null,
    admin_note || '',
    order.id
  );
  creditEarningsOnOrderCompleted(order, status || order.status);

  req.flash('success', `অর্ডার #${order.invoice_id} সফলভাবে আপডেট হয়েছে!`);
  res.redirect(`/admin/order/view/${order.id}`);
}));

// ─── Quick Status Change & Bulk Actions ───
function creditEarningsOnOrderCompleted(prevOrder, newStatus) {
  if (!prevOrder || prevOrder.status === 'completed' || newStatus !== 'completed') return;

  // 1. Credit Reseller Profit if reseller order
  if (prevOrder.reseller_id && Number(prevOrder.reseller_profit || 0) > 0) {
    db.run(
      'UPDATE resellers SET balance = balance + ? WHERE id = ?',
      Number(prevOrder.reseller_profit),
      prevOrder.reseller_id
    );
  }

  // 2. Credit Vendor Earnings (minus commission) for vendor items in this order
  const items = db.all(
    `SELECT oi.price, oi.qty, p.vendor_id, v.commission_rate
     FROM order_items oi
     JOIN products p ON p.id = oi.product_id
     JOIN vendors v ON v.id = p.vendor_id
     WHERE oi.order_id = ? AND p.vendor_id IS NOT NULL`,
    prevOrder.id
  );
  for (const it of items) {
    const gross = Number(it.price || 0) * Number(it.qty || 1);
    const comm = (gross * Number(it.commission_rate || 10)) / 100;
    const net = Math.max(0, Math.round(gross - comm));
    db.run('UPDATE vendors SET balance = balance + ? WHERE id = ?', net, it.vendor_id);
  }
}

router.post('/admin/order/:id/confirm-cod-payment', requirePermission('orders.manage'), requireCsrf, asyncHandler(async (req, res) => {
  const back = `/admin/order/view/${Number(req.params.id) || 0}`;
  try {
    await require('../repositories/partnerSettlementRepository').confirmDeliveredOrderPayment({ orderId: req.params.id, reference: req.body.reference, actor: orderActor(req) });
    req.adminDomainAudit = true; req.flash('success', 'টাকা পাওয়া রেকর্ড করা হয়েছে; অর্ডার এখন Paid।');
  } catch (err) {
    if (!(err instanceof AppError) || err.statusCode >= 500) throw err;
    req.flash('error', err.message);
  }
  return res.redirect(back);
}));

router.post('/admin/order/:id/status', asyncHandler(async (req,res)=>{
  if(env.db.client==='mysql'){
    try{
      const phase08Repo=require('../repositories/phase08Repository');
      await phase08Repo.transitionOrder(req.params.id,req.body.status,req.body.reason,{id:req.adminUser?.id??null,type:'admin',ip:req.ip||'',userAgent:req.get('user-agent')||''},req.body.request_key);
      req.adminDomainAudit=true;req.flash('success', req.locale === 'en' ? 'Order status updated.' : 'অর্ডারের অবস্থা বদলানো হয়েছে।');
      return res.redirect(`/admin/order/view/${req.params.id}`);
    }catch(err){if(handleOrderMutationError(err,req,res,`/admin/order/view/${req.params.id}`))return;throw err;}
  }
  const order=db.get('SELECT id,status FROM orders WHERE id=?',req.params.id);
  if(!order)return res.status(404).send('Order not found.');
  db.run('UPDATE orders SET status=?,is_seen=1 WHERE id=?',req.body.status,order.id);
  req.flash('success','অর্ডার স্ট্যাটাস পরিবর্তন হয়েছে।');
  return res.redirect(`/admin/order/view/${req.params.id}`);
}));

router.post(['/admin/order/:id/verify-payment', '/admin/orders/:id/verify-payment'], asyncHandler(async (req, res, next) => {
  const adminManualPaymentRepository = require('../repositories/adminManualPaymentRepository');
  const actor = orderActor(req);
  try {
    const result = await adminManualPaymentRepository.approveOrderManualPayment(req.params.id, actor);
    if (req.accepts('json') && !req.headers['content-type']?.includes('form')) {
      return res.json({ success: true, message: 'Payment successfully verified.', ...result });
    }
    req.flash('success', `Payment for Order #${req.params.id} successfully verified and confirmed.`);
    return res.redirect(req.get('Referrer') || `/admin/order/view/${req.params.id}`);
  } catch (err) {
    if (handleOrderMutationError(err, req, res, req.get('Referrer') || `/admin/order/view/${req.params.id}`)) return;
    return next(err);
  }
}));

router.post('/admin/order/status-quick', asyncHandler(async (req, res) => {
  if(env.db.client==='mysql'){
    try{
      await adminOrderMutationRepository.transitionOrder(req.body.order_id,req.body.status,req.body,orderActor(req));
      req.adminDomainAudit=true;
      req.flash('success', req.locale === 'en' ? 'Order status updated.' : 'অর্ডারের অবস্থা বদলানো হয়েছে।');
      return res.redirect(req.get('Referrer')||'/admin/order/all');
    }catch(err){if(handleOrderMutationError(err,req,res,req.get('Referrer')||'/admin/order/all'))return;throw err;}
  }
  const { order_id, status } = req.body;
  if (order_id && status) {
    const prev = db.get('SELECT * FROM orders WHERE id = ?', order_id);
    db.run('UPDATE orders SET status = ?, is_seen = 1 WHERE id = ?', status, order_id);
    creditEarningsOnOrderCompleted(prev, status);
    req.flash('success', 'অর্ডার স্ট্যাটাস পরিবর্তন হয়েছে।');
  }
  res.redirect(req.get('Referrer') || '/admin/order/all');
}));

// One message only: the session keeps a single flash at a time.
function flashBulkDelete(req, result) {
  const bn = req.locale === 'bn';
  const done = bn ? `${result.deleted.length}টি অর্ডার মুছে ফেলা হয়েছে।` : `${result.deleted.length} order(s) deleted.`;
  if (!result.skipped.length) return req.flash('success', done);
  const lines = result.skipped.slice(0, 10).map((row) => `ID ${row.id}: ${localizeError(row.reason, req.locale)}`).join(' | ');
  return req.flash('error', `${done} ${bn ? `${result.skipped.length}টি মোছা হয়নি` : `${result.skipped.length} not deleted`} — ${lines}`);
}

router.post('/admin/order/bulk-action', asyncHandler(async (req, res) => {
  if(env.db.client==='mysql'){
    try{
      const result=await adminOrderMutationRepository.bulkOrderAction(req.body,orderActor(req));
      req.adminDomainAudit=true;
      if(result.target==='delete')flashBulkDelete(req,result);
      else req.flash('success',req.locale==='bn'?`${result.ids.length}টি অর্ডারের স্ট্যাটাস আপডেট হয়েছে।`:`${result.ids.length} order(s) updated to ${result.target}.`);
      return res.redirect(req.get('Referrer')||'/admin/order/all');
    }catch(err){if(handleOrderMutationError(err,req,res,req.get('Referrer')||'/admin/order/all'))return;throw err;}
  }
  let ids = req.body.order_ids || [];
  if (!Array.isArray(ids)) ids = [ids];
  ids = ids.map((x) => Number(x)).filter(Boolean);

  const action = String(req.body.bulk_action || '');
  if (!ids.length || !action) {
    req.flash('error', 'অর্ডার এবং অ্যাকশন নির্বাচন করুন।');
    return res.redirect(req.get('Referrer') || '/admin/order/all');
  }

  if (action.startsWith('courier:')) {
    req.flash('error', req.locale === 'en' ? 'Bulk courier booking is disabled until a verified provider workflow is configured. No bookings were made.' : 'একসাথে কুরিয়ার বুকিং এখনো চালু নেই। কোনো বুকিং হয়নি।');
    return res.redirect(req.get('Referrer') || '/admin/order/all');
  }

  if (action === 'delete') {
    for (const id of ids) {
      db.run('DELETE FROM order_items WHERE order_id = ?', id);
      db.run('DELETE FROM orders WHERE id = ?', id);
    }
    req.flash('success', `${ids.length} টি অর্ডার ডিলিট করা হয়েছে।`);
  } else {
    for (const id of ids) {
      db.run('UPDATE orders SET status = ?, is_seen = 1 WHERE id = ?', action, id);
    }
    req.flash('success', `${ids.length} টি অর্ডারের স্ট্যাটাস আপডেট হয়েছে!`);
  }

  res.redirect(req.get('Referrer') || '/admin/order/all');
}));

router.post('/admin/order/delete/:id', requirePermission('orders.manage'), requireCsrf, asyncHandler(async (req, res) => {
  if(env.db.client==='mysql'){
    const back=/\/admin\/order\/view\//.test(req.get('Referrer')||'')?'/admin/order/all':(req.get('Referrer')||'/admin/order/all');
    try{
      const result=await adminDelete.deleteOrder(req.params.id,orderActor(req));
      req.adminDomainAudit=true;
      req.flash('success',req.locale==='bn'?`অর্ডার #${result.invoiceNo} মুছে ফেলা হয়েছে।`:`Order #${result.invoiceNo} was deleted.`);
      return res.redirect(back);
    }catch(err){if(handleOrderMutationError(err,req,res,req.get('Referrer')||'/admin/order/all'))return;throw err;}
  }
  db.run('DELETE FROM order_items WHERE order_id = ?', req.params.id);
  db.run('DELETE FROM orders WHERE id = ?', req.params.id);
  req.flash('success', 'অর্ডার সফলভাবে মুছে ফেলা হয়েছে।');
  res.redirect(req.get('Referrer') || '/admin/order/all');
}));

// ─── Reseller Orders ───
router.get('/admin/reseller-orders', asyncHandler(async (req, res) => {
  if (env.db.client === 'mysql') {
    const data = await adminOrderReadRepository.listAdminResellerOrders();
    data.orders = data.orders.map((order) => ({ ...order, courier_bookable: ownOrderCourier.isListBookable(order) }));
    return res.render('admin/orders', { ...(await quickCourierLocals(req)), allowOrderDelete:true, pageTitle:'Reseller Orders', statusFilter:'reseller', searchQuery:'', bulkRequestKey:crypto.randomUUID(), ...data });
  }
  const orders = db.all(
    `SELECT o.*, COALESCE(os.name, o.status) AS status_label, COALESCE(os.badge_class, 'sb-1') AS badge_class
     FROM orders o
     LEFT JOIN order_statuses os ON os.slug = o.status
     WHERE o.order_type = 'reseller' OR o.reseller_id IS NOT NULL
     ORDER BY o.id DESC`
  );
  const statuses = db.all('SELECT * FROM order_statuses WHERE status = 1 ORDER BY sort_order ASC');
  res.render('admin/orders', {
    pageTitle: 'Reseller Orders',
    statusFilter: 'reseller',
    orders,
    statuses,
    searchQuery: '',
    statusCounts: {},
  });
}));

// ─── Incomplete Orders ───
router.get('/admin/incomplete-orders', (_req, res) => {
  if (env.db.client === 'mysql') return res.redirect('/admin/phase08/incomplete');
  const rows = db.all('SELECT * FROM incomplete_orders ORDER BY id DESC');
  res.render('admin/crud-module', {
    pageTitle: 'Incomplete / Abandoned Orders',
    subtitle: 'চেকআউট ফর্ম পূরণ শুরু করে অসম্পূর্ণ রাখা অর্ডারসমূহ (এক ক্লিকে অর্ডারে রূপান্তর করুন)',
    createAction: '/admin/incomplete-orders/create',
    deletePrefix: env.db.client === 'mysql' ? '' : '/admin/incomplete-orders/delete',
    customActionPrefix: '/admin/incomplete-orders/convert',
    customActionLabel: 'Convert to Order',
    columns: [
      { key: 'id', label: 'ID' },
      { key: 'customer_name', label: 'Customer' },
      { key: 'phone', label: 'Phone' },
      { key: 'address', label: 'Address' },
      { key: 'cart_summary', label: 'Items' },
      { key: 'estimated_amount', label: 'Amount (৳)', type: 'currency' },
      { key: 'status', label: 'Status', type: 'badge' },
      { key: 'created_at', label: 'Captured At' },
    ],
    fields: [
      { name: 'customer_name', label: 'Customer Name', type: 'text', required: true },
      { name: 'phone', label: 'Phone Number', type: 'text', required: true },
      { name: 'address', label: 'Address', type: 'text' },
      { name: 'cart_summary', label: 'Cart Items', type: 'text', required: true },
      { name: 'estimated_amount', label: 'Estimated Amount (৳)', type: 'number', required: true },
    ],
    rows,
  });
});

router.post('/admin/incomplete-orders/create', (req, res) => {
  if (env.db.client === 'mysql') return res.status(409).send('Legacy incomplete-order creation is disabled; use the consented checkout recovery workflow.');
  const { customer_name, phone, address, cart_summary, estimated_amount } = req.body;
  db.run(
    'INSERT INTO incomplete_orders (customer_name, phone, address, cart_summary, estimated_amount) VALUES (?, ?, ?, ?, ?)',
    customer_name || 'Guest',
    phone || '',
    address || '',
    cart_summary || '',
    Number(estimated_amount || 0)
  );
  req.flash('success', 'Incomplete order record যোগ করা হয়েছে।');
  res.redirect('/admin/incomplete-orders');
});

router.post('/admin/incomplete-orders/convert/:id', (req, res) => {
  if (env.db.client === 'mysql') return res.status(409).send('Legacy incomplete-order conversion is disabled; a recovery order must originate from its consented checkout session.');
  const inc = db.get('SELECT * FROM incomplete_orders WHERE id = ?', req.params.id);
  if (inc) {
    const inv = generateInvoiceId();
    const amt = Number(inc.estimated_amount || 500);
    const ordRes = db.run(
      `INSERT INTO orders
      (invoice_id, customer_name, phone, address, subtotal, amount, status, traffic_source, note, is_seen)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', 'Abandoned Recovery', ?, 1)`,
      inv,
      inc.customer_name || 'Recovered Customer',
      inc.phone,
      inc.address || 'ঢাকা',
      amt,
      amt + 60,
      `Recovered from Incomplete Order: ${inc.cart_summary}`
    );
    db.run(
      `INSERT INTO order_items (order_id, product_id, product_name, price, qty)
       VALUES (?, 1, ?, ?, 1)`,
      ordRes.lastInsertRowid,
      inc.cart_summary || 'দেশি লিচু ফ্রেশ প্যাক',
      amt
    );
    db.run("UPDATE incomplete_orders SET status = 'converted' WHERE id = ?", inc.id);
    req.flash('success', `অর্ডার #${inv} হিসেবে সফলভাবে কনভার্ট করা হয়েছে!`);
  }
  res.redirect('/admin/incomplete-orders');
});

router.post('/admin/incomplete-orders/delete/:id', (req, res) => {
  if (env.db.client === 'mysql') return res.status(409).send('Recovery history is retained; withdrawal and state changes use the consent-aware workflow.');
  db.run('DELETE FROM incomplete_orders WHERE id = ?', req.params.id);
  req.flash('success', 'রেকর্ড মুছে ফেলা হয়েছে।');
  res.redirect('/admin/incomplete-orders');
});

// ─── Order Status Manage ───
router.get('/admin/orderstatus/manage', asyncHandler(async (_req, res) => {
  const rows = env.db.client === 'mysql'
    ? await adminOrderStatusRepository.listOrderStatuses()
    : db.all('SELECT * FROM order_statuses ORDER BY sort_order ASC');
  res.render('admin/crud-module', {
    pageTitle: 'Order Status Management',
    subtitle: 'অর্ডার প্রসেসিং স্ট্যাটাস ও ব্যাজ কালার কাস্টমাইজ করুন',
    createAction: '/admin/orderstatus/create',
    deletePrefix: env.db.client === 'mysql' ? '' : '/admin/orderstatus/delete',
    customActionPrefix: env.db.client === 'mysql' ? '/admin/orderstatus/deactivate' : '',
    customActionLabel: 'Deactivate',
    customActionHideWhenInactive: env.db.client === 'mysql',
    columns: [
      { key: 'id', label: '#' },
      { key: 'name', label: 'Status Name' },
      { key: 'slug', label: 'Slug' },
      { key: 'color', label: 'Color', type: 'color' },
      { key: 'sort_order', label: 'Sort Order' },
      { key: 'status', label: 'Active', type: 'status' },
    ],
    fields: [
      { name: 'name', label: 'Status Name', type: 'text', required: true },
      { name: 'slug', label: 'Slug (e.g. hold)', type: 'text', required: true },
      { name: 'color', label: 'Color Hex', type: 'color', value: '#3b82f6' },
      { name: 'sort_order', label: 'Sort Order', type: 'number', value: '8' },
    ],
    rows,
  });
}));

router.post('/admin/orderstatus/create', asyncHandler(async (req, res) => {
  if (env.db.client === 'mysql') {
    await adminOrderStatusRepository.createOrderStatus(req.body, {
      id: req.adminUser?.id ?? null, ip: req.ip, userAgent: req.get('user-agent'),
    });
    req.adminDomainAudit = true;
  } else {
    const { name, slug, color, sort_order } = req.body;
    const cleanSlug = String(slug || name || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-');
    db.run('INSERT INTO order_statuses (name, slug, color, sort_order) VALUES (?, ?, ?, ?)', name, cleanSlug, color || '#3b82f6', Number(sort_order || 8));
  }
  req.flash('success', 'নতুন অর্ডার স্ট্যাটাস তৈরি হয়েছে।');
  res.redirect('/admin/orderstatus/manage');
}));

router.post('/admin/orderstatus/deactivate/:id', asyncHandler(async (req, res) => {
  if (env.db.client !== 'mysql') return res.status(404).send('Not found.');
  await adminOrderStatusRepository.deactivateOrderStatus(req.params.id, {
    id: req.adminUser?.id ?? null, ip: req.ip, userAgent: req.get('user-agent'),
  });
  req.adminDomainAudit = true;
  req.flash('success', 'অর্ডার স্ট্যাটাস নিষ্ক্রিয় করা হয়েছে; পুরোনো অর্ডারের লেবেল সংরক্ষিত আছে।');
  res.redirect('/admin/orderstatus/manage');
}));

router.post('/admin/orderstatus/delete/:id', (req, res, next) => {
  if (env.db.client === 'mysql') return next(new ConflictError('Order-status definitions are retained to preserve historical order labels; use Deactivate instead.'));
  db.run('DELETE FROM order_statuses WHERE id = ?', req.params.id);
  req.flash('success', 'স্ট্যাটাস ডিলিট হয়েছে।');
  res.redirect('/admin/orderstatus/manage');
});

// ─── IP / Phone Block ───
router.get('/admin/customer/ip-block', asyncHandler(async (_req, res) => {
  const rows=env.db.client==='mysql'
    ? await adminCustomerRepository.listIpBlocks()
    : db.all('SELECT * FROM ip_blocks ORDER BY id DESC');
  res.render('admin/crud-module', {
    pageTitle: 'IP & Phone Block List',
    subtitle: 'ফেইক অর্ডার প্রতিরোধে সন্দেহজনক IP অ্যাড্রেস অথবা মোবাইল নম্বর ব্লক করুন',
    createAction: '/admin/customer/ip-block/create',
    deletePrefix: '/admin/customer/ip-block/delete',
    columns: [
      { key: 'id', label: '#' },
      { key: 'ip_or_phone', label: 'Blocked IP / Phone' },
      { key: 'reason', label: 'Reason' },
      { key: 'status', label: 'Active', type: 'status' },
      { key: 'created_at', label: 'Blocked At' },
    ],
    fields: [
      { name: 'ip_or_phone', label: 'IP Address or Phone Number', type: 'text', required: true },
      { name: 'reason', label: 'Block Reason', type: 'text', value: 'Repeated fake orders' },
    ],
    rows,
  });
}));

router.post('/admin/customer/ip-block/create', asyncHandler(async (req, res) => {
  if(env.db.client==='mysql'){
    const result=await adminCustomerRepository.createIpBlock(req.body,{
      id:req.adminUser?.id||null,ip:req.ip||'',userAgent:req.get('user-agent')||'',
    });
    req.adminDomainAudit=true;
    req.flash('success',`IP / phone block #${result.id} created.`);
    return res.redirect('/admin/customer/ip-block');
  }
  db.run(
    'INSERT INTO ip_blocks (ip_or_phone, reason) VALUES (?, ?)',
    String(req.body.ip_or_phone || '').trim(),
    req.body.reason || 'Fake order prevention'
  );
  req.flash('success', 'IP / মোবাইল নম্বর সফলভাবে ব্লক তালিকায় যুক্ত হয়েছে।');
  res.redirect('/admin/customer/ip-block');
}));

router.post('/admin/customer/ip-block/delete/:id', requireCsrf, asyncHandler(async (req, res) => {
  if (env.db.client !== 'mysql') {
    db.run('DELETE FROM ip_blocks WHERE id = ?', req.params.id);
    return res.redirect('/admin/customer/ip-block');
  }
  try {
    await adminDelete.deleteIpBlock(req.params.id, orderActor(req));
    req.adminDomainAudit = true;
    req.flash('success', req.locale === 'bn' ? 'ব্লক তুলে নেওয়া হয়েছে।' : 'The block was removed.');
  } catch (err) { if (!(err instanceof AppError) || err.statusCode >= 500) throw err; req.flash('error', err.message); }
  return res.redirect('/admin/customer/ip-block');
}));

// ─── Refunds ───
router.get('/admin/refunds', (req, res) => {
  if (env.db.client === 'mysql') return res.redirect('/admin/phase08/refunds' + (req.query.status ? `?status=${encodeURIComponent(req.query.status)}` : ''));
  const statusFilter = req.query.status || '';
  const rows = statusFilter
    ? db.all('SELECT * FROM refunds WHERE status = ? ORDER BY id DESC', statusFilter)
    : db.all('SELECT * FROM refunds ORDER BY id DESC');

  res.render('admin/crud-module', {
    pageTitle: statusFilter ? `Refunds (${statusFilter.toUpperCase()})` : 'All Refunds',
    subtitle: 'কাস্টমার রিফান্ড রিকোয়েস্ট যাচাই, অ্যাপ্রুভ এবং প্রসেস করুন',
    createAction: '/admin/refunds/create',
    deletePrefix: env.db.client === 'mysql' ? '' : '/admin/refunds/delete',
    customActionPrefix: '/admin/refunds/advance',
    customActionLabel: 'Approve / Process',
    columns: [
      { key: 'id', label: '#' },
      { key: 'invoice_id', label: 'Invoice #' },
      { key: 'customer_name', label: 'Customer' },
      { key: 'phone', label: 'Phone' },
      { key: 'amount', label: 'Refund Amount', type: 'currency' },
      { key: 'method', label: 'Method' },
      { key: 'reason', label: 'Reason' },
      { key: 'status', label: 'Status', type: 'badge' },
    ],
    fields: [
      { name: 'invoice_id', label: 'Order Invoice #', type: 'text', required: true },
      { name: 'customer_name', label: 'Customer Name', type: 'text', required: true },
      { name: 'phone', label: 'Phone Number', type: 'text', required: true },
      { name: 'amount', label: 'Amount (৳)', type: 'number', required: true },
      { name: 'method', label: 'Refund Method (bKash/Nagad/Bank)', type: 'text', value: 'bKash' },
      { name: 'reason', label: 'Reason', type: 'textarea', required: true },
    ],
    rows,
  });
});

router.post('/admin/refunds/create', (req, res) => {
  if (env.db.client === 'mysql') return res.status(409).send('Legacy refund creation is disabled; no refund request was recorded or paid.');
  const { invoice_id, customer_name, phone, amount, method, reason } = req.body;
  db.run(
    'INSERT INTO refunds (invoice_id, customer_name, phone, amount, method, reason, status) VALUES (?, ?, ?, ?, ?, ?, ?)',
    invoice_id,
    customer_name,
    phone,
    Number(amount || 0),
    method || 'bKash',
    reason || '',
    'pending'
  );
  req.flash('success', 'রিফান্ড রিকোয়েস্ট তৈরি হয়েছে।');
  res.redirect('/admin/refunds');
});

router.post('/admin/refunds/advance/:id', (req, res) => {
  if (env.db.client === 'mysql') return res.status(409).send('Legacy refund advancement is disabled; no refund was initiated.');
  const ref = db.get('SELECT * FROM refunds WHERE id = ?', req.params.id);
  if (ref) {
    const nextStatus =
      ref.status === 'pending' ? 'approved' : ref.status === 'approved' ? 'processed' : 'processed';
    db.run('UPDATE refunds SET status = ? WHERE id = ?', nextStatus, ref.id);
    req.flash('success', `রিফান্ড স্ট্যাটাস "${nextStatus.toUpperCase()}" করা হয়েছে।`);
  }
  res.redirect(req.get('Referrer') || '/admin/refunds');
});

router.post('/admin/refunds/delete/:id', (req, res) => {
  if (env.db.client === 'mysql') return res.status(409).send('Refund records are retained.');
  db.run('DELETE FROM refunds WHERE id = ?', req.params.id);
  req.flash('success', 'রিফান্ড রেকর্ড ডিলিট হয়েছে।');
  res.redirect('/admin/refunds');
});

// ─── Orders List (/admin/orders and legacy /admin/order/:status) ───
async function renderAdminOrderList(req,res,statusParam){
  const q=String(req.query.q||'').trim();
  const titleMap={all:'All Orders',pending:'Pending Orders',processing:'Processing Orders','on-the-way':'On The Way Orders','in-courier':'In Courier Orders',completed:'Completed Orders',unpaid:'Unpaid Orders',cancelled:'Cancelled Orders'};
  if(env.db.client==='mysql'){
    const data=await adminOrderReadRepository.listAdminOrders({statusParam,searchQuery:q,page:req.query.page||1,perPage:25});
    data.orders=data.orders.map(order=>({...order,status_request_key:crypto.randomUUID(),courier_bookable:ownOrderCourier.isListBookable(order)}));
    return res.render('admin/orders',{...(await quickCourierLocals(req)),allowOrderDelete:true,pageTitle:titleMap[statusParam]||`Orders (${statusParam})`,statusFilter:statusParam,searchQuery:q,bulkRequestKey:crypto.randomUUID(),paginationPath:req.path==='/admin/orders'?'/admin/orders':`/admin/order/${encodeURIComponent(statusParam)}`,...data});
  }
  let where='WHERE 1=1';const params=[];
  if(statusParam&&statusParam!=='all'){
    if(statusParam==='unpaid')where+=" AND (o.payment_status='unpaid' OR o.status='unpaid')";
    else{where+=' AND o.status=?';params.push(statusParam);}
  }
  if(q){where+=' AND (o.invoice_id LIKE ? OR o.customer_name LIKE ? OR o.phone LIKE ?)';params.push(`%${q}%`,`%${q}%`,`%${q}%`);}
  const orders=db.all(`SELECT o.*,COALESCE(os.name,o.status) AS status_label,COALESCE(os.badge_class,'sb-1') AS badge_class FROM orders o LEFT JOIN order_statuses os ON os.slug=o.status ${where} ORDER BY o.id DESC`,...params);
  const statuses=db.all('SELECT * FROM order_statuses WHERE status=1 ORDER BY sort_order ASC');
  const countRows=db.all('SELECT status,COUNT(*) AS c FROM orders GROUP BY status');
  const total=db.get('SELECT COUNT(*) AS c FROM orders');const statusCounts={all:Number(total?.c||0)};
  for(const row of countRows)statusCounts[row.status]=Number(row.c||0);
  return res.render('admin/orders',{pageTitle:titleMap[statusParam]||`Orders (${statusParam})`,statusFilter:statusParam,orders,statuses,searchQuery:q,statusCounts,allowOrderDelete:true});
}
router.get(/^\/admin\/order\/([0-9]+)$/,(req,res)=>res.redirect(`/admin/order/view/${req.params[0]}`));
router.get('/admin/orders',asyncHandler(async(req,res)=>renderAdminOrderList(req,res,String(req.query.status||'all'))));
router.get('/admin/order/:status',asyncHandler(async(req,res)=>renderAdminOrderList(req,res,String(req.params.status||'all'))));

module.exports = router;
