'use strict';

const MYSQL_HOST = String(process.env.MYSQL_TEST_HOST || '').trim();
const REQUIRED = process.env.MYSQL_TEST_REQUIRED === 'true';
const SKIP = 'SKIPPED locally: no disposable MySQL/MariaDB service; required in exact database CI.';
if (REQUIRED && !MYSQL_HOST) throw new Error('MYSQL_TEST_REQUIRED=true but MYSQL_TEST_HOST was not provided.');
if (MYSQL_HOST) {
  process.env.NODE_ENV = 'test';
  process.env.DB_CLIENT = 'mysql';
  process.env.DB_HOST = MYSQL_HOST;
  process.env.DB_PORT = String(process.env.MYSQL_TEST_PORT || 3306);
  process.env.DB_NAME = process.env.MYSQL_TEST_DB || 'mrtumi_test';
  process.env.DB_USER = process.env.MYSQL_TEST_USER || 'mrtumi_test';
  process.env.DB_PASSWORD = process.env.MYSQL_TEST_PASSWORD || 'mrtumi_test_pw';
}

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { stageOf } = require('../src/services/courier/pathaoStatus');
const PathaoAdapter = require('../src/services/courier/adapters/PathaoAdapter');

test('Pathao statuses before pickup never move a parcel forward', () => {
  const adapter = new PathaoAdapter({ code: 'pathao', sandbox: 1 });
  for (const raw of ['Pending', 'Pickup_Requested', 'Pickup Requested', 'Assigned_for_Pickup']) {
    assert.equal(adapter.normalizeStatus(raw), 'booked', raw);
  }
  for (const raw of ['Pickup_Failed', 'Pickup_Cancelled', 'On_Hold', 'Partial_Delivery', 'Return', 'Something New', '']) {
    assert.equal(adapter.normalizeStatus(raw), 'hold', raw);
  }
  for (const raw of ['Picked', 'At_the_Sorting_HUB', 'In_Transit', 'Received_at_Last_Mile_HUB', 'Assigned_for_Delivery']) {
    assert.equal(adapter.normalizeStatus(raw), 'in_transit', raw);
  }
  assert.equal(adapter.normalizeStatus('Delivered'), 'delivered');
  assert.equal(adapter.normalizeStatus('Delivery_Failed'), 'failed_delivery');
  assert.equal(stageOf('order.assigned-for-pickup').key, 'assigned_for_pickup');
  assert.equal(stageOf('order.returned-to-merchant').state, 'returned');
  assert.equal(stageOf('order.paid').state, 'hold');
});

test('The booking request sends the vendor pickup store when one is given', async () => {
  const adapter = new PathaoAdapter({ code: 'pathao', sandbox: 0, api_key: 'test-token', service_options_json: JSON.stringify({ store_id: 111 }) });
  const sent = [];
  adapter.authenticatedFetch = async (_url, options) => {
    sent.push(JSON.parse(options.body));
    return { ok: true, status: 200, json: async () => ({ data: { consignment_id: `DT${sent.length}` } }) };
  };
  const parcel = { invoiceNo: 'INV-1', recipient: { name: 'Test', phone: '01700000000', address: '12 Test Road, Dhaka' }, parcel: {}, codAmountPaisa: 0 };
  await adapter.bookShipment(parcel);
  await adapter.bookShipment({ ...parcel, pickupStoreId: 222 });
  assert.deepEqual(sent.map((body) => body.store_id), [111, 222]);
});

test('The webhook is outside sessions and the customer page shows no courier notes', () => {
  const root = path.join(__dirname, '..');
  const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  assert.ok(server.indexOf("require('./src/routes/courierWebhook')") < server.indexOf('app.use(sessionManager)'));
  const customer = fs.readFileSync(path.join(root, 'views/customer/order-detail.ejs'), 'utf8');
  assert.match(customer, /courier-timeline', \{ parcel: parcel, showReason: false \}/);
});

test('Signed Pathao reports update the vendor parcel, the timeline and nothing about money', { skip: !MYSQL_HOST && SKIP, timeout: 120000 }, async () => {
  const mysql = require('../src/db/mysqlPool');
  const { resetDisposableMysqlDatabase } = require('../scripts/qa/mysql-test-database');
  const { encryptProviderToken } = require('../src/utils/providerTokenSecurity');
  const tracking = require('../src/services/courierTrackingService');
  const courierRepo = require('../src/repositories/courierIntegrationRepository');
  const courierAdmin = require('../src/repositories/courierApiAdminRepository');
  await resetDisposableMysqlDatabase(mysql.getPool());
  const db = mysql.createQueryClient(mysql.getPool());

  const admin = Number((await db.execute("INSERT INTO users (name,email,password_hash,role_label,status) VALUES ('Admin','track-admin@example.invalid','x','Super Admin',1)")).insertId);
  const vendor = Number((await db.execute("INSERT INTO vendors (shop_name,owner_name,phone,email,password_hash,address,district,status) VALUES ('Track Shop','Owner','01711111111','track-vendor@example.invalid','x','5 Vendor Road, Feni','Feni',1)")).insertId);
  const order = Number((await db.execute(
    `INSERT INTO orders (invoice_no,customer_name,customer_phone,shipping_address,shipping_zone,payment_method,payment_status,order_status,total_paisa,cod_due_paisa,created_at,updated_at)
     VALUES ('INV-TRACK-1','Buyer','01722222222','10 Buyer Road, Dhaka','Inside Dhaka','cod','unpaid','processing',50000,50000,UTC_TIMESTAMP(),UTC_TIMESTAMP())`)).insertId);
  const subOrder = Number((await db.execute(
    `INSERT INTO vendor_sub_orders (order_id,vendor_id,vendor_order_no,status,delivery_mode,cod_due_paisa,vendor_entitlement_paisa,marketplace_fee_paisa,net_payable_paisa,created_at,updated_at)
     VALUES (?,?,'VSO-TRACK-1','ready_for_pickup',NULL,50000,45000,5000,45000,UTC_TIMESTAMP(),UTC_TIMESTAMP())`, [order, vendor])).insertId);
  await db.execute("DELETE FROM courier_apis WHERE code='pathao'");
  await db.execute(
    "INSERT INTO courier_apis (name,code,provider_type,base_url,api_key,status,sandbox,service_options_json) VALUES ('Pathao','pathao','pathao','https://api-hermes.pathao.com','test-token',1,0,?)",
    [JSON.stringify({ store_id: 111 })]);

  // No webhook secret saved yet: the address does not exist.
  assert.equal((await tracking.handlePathaoWebhook({ signature: 'anything', body: { event: 'webhook_integration' } })).status, 404);

  // A vendor parcel without its own pickup store is not booked from the wrong address.
  await assert.rejects(
    () => courierRepo.executeOneClickBooking({ subOrderId: subOrder, courierCode: 'pathao', actor: { userId: admin, platformAdmin: true } }),
    /no Pathao pickup store/);
  await courierAdmin.setVendorPickupStore(vendor, '222', { id: admin });
  assert.deepEqual(await courierAdmin.vendorPickupStores(), { [String(vendor)]: 222 });
  await assert.rejects(() => courierAdmin.setVendorPickupStore(vendor, '12abc', { id: admin }), /must be a number/);

  const originalFetch = PathaoAdapter.prototype.authenticatedFetch;
  let bookedStore = null;
  PathaoAdapter.prototype.authenticatedFetch = async function fake(url, options = {}) {
    if (options.method === 'POST' && /\/orders$/.test(url)) bookedStore = JSON.parse(options.body).store_id;
    return { ok: true, status: 200, json: async () => ({ data: { consignment_id: 'DT-TRACK-9' } }) };
  };
  try {
    await courierRepo.executeOneClickBooking({ subOrderId: subOrder, courierCode: 'pathao', actor: { userId: admin, platformAdmin: true } });
  } finally {
    PathaoAdapter.prototype.authenticatedFetch = originalFetch;
  }
  assert.equal(bookedStore, 222, 'the rider collects from the vendor store');

  const options = courierAdmin.parseOptions((await db.queryOne("SELECT service_options_json FROM courier_apis WHERE code='pathao'")).service_options_json);
  options.webhook_secret_enc = encryptProviderToken('webhook-secret-for-tests');
  options.webhook_response_secret_enc = encryptProviderToken('integration-value-123');
  await db.execute("UPDATE courier_apis SET service_options_json=? WHERE code='pathao'", [JSON.stringify(options)]);
  const send = (event, extra = {}, signature = 'webhook-secret-for-tests') =>
    tracking.handlePathaoWebhook({ signature, body: { event, consignment_id: 'DT-TRACK-9', updated_at: `2026-11-30 10:00:00 ${event}`, ...extra } });
  const state = () => db.queryOne(
    `SELECT so.status AS sub_status, fs.status AS parcel_status, fs.picked_up_at, fs.delivered_at, o.order_status, o.payment_status, o.paid_paisa
       FROM vendor_sub_orders so JOIN fulfillment_shipments fs ON fs.vendor_sub_order_id=so.id JOIN orders o ON o.id=so.order_id WHERE so.id=?`, [subOrder]);

  assert.equal((await send('order.delivered', {}, 'wrong-secret')).status, 401);
  assert.equal((await send('order.delivered', {}, '')).status, 401);
  const handshake = await send('webhook_integration');
  assert.equal(handshake.status, 202);
  assert.equal(handshake.headers['X-Pathao-Merchant-Webhook-Integration-Secret'], 'integration-value-123');

  assert.equal((await send('order.assigned-for-pickup')).status, 202);
  assert.equal((await state()).sub_status, 'ready_for_pickup');
  assert.equal((await state()).picked_up_at, null);

  await send('order.picked');
  await send('order.picked');
  let now = await state();
  assert.equal(now.sub_status, 'in_transit');
  assert.ok(now.picked_up_at);
  assert.equal(now.order_status, 'shipped');

  await send('order.assigned-for-delivery', { reason: '<b>call first</b>' });
  await send('order.delivered');
  await send('order.delivered');
  await send('order.in-transit'); // a late report never moves a delivered parcel back
  now = await state();
  assert.equal(now.sub_status, 'delivered');
  assert.equal(now.parcel_status, 'delivered');
  assert.equal(now.order_status, 'delivered');
  assert.equal(now.payment_status, 'unpaid', 'a courier report never marks money as received');
  assert.equal(Number(now.paid_paisa || 0), 0);
  const earnings = await db.queryOne("SELECT COUNT(*) AS n, COALESCE(SUM(amount_paisa),0) AS total FROM vendor_transactions WHERE sub_order_id=? AND transaction_type='pending_entitlement'", [subOrder]);
  assert.equal(Number(earnings.n), 1, 'the vendor earning is recorded once');
  assert.equal(Number(earnings.total), 45000);

  await send('order.paid', { collected_amount: 500 });
  assert.equal((await state()).payment_status, 'unpaid');

  const unknown = await tracking.handlePathaoWebhook({ signature: 'webhook-secret-for-tests', body: { event: 'order.delivered', consignment_id: 'NOT-OURS-1' } });
  assert.equal(unknown.status, 202);
  assert.equal(Number((await db.queryOne("SELECT COUNT(*) AS n FROM courier_webhook_logs WHERE event_id LIKE 'NOT-OURS-1|%'")).n), 0);
  assert.equal(Number((await db.queryOne("SELECT COUNT(*) AS n FROM courier_webhook_logs WHERE event_id LIKE 'DT-TRACK-9|picked|%'")).n), 1);

  const parcels = await tracking.getOrderParcels(order, { locale: 'bn' });
  assert.equal(parcels.length, 1, 'the vendor tracking number copied onto the order is not shown twice');
  assert.equal(parcels[0].trackingId, 'DT-TRACK-9');
  assert.equal(parcels[0].stage, 'ডেলিভারি সম্পন্ন');
  const labels = parcels[0].events.map((event) => event.label);
  for (const label of ['পিকআপের জন্য রাইডার দেওয়া হয়েছে', 'রাইডার পার্সেল গ্রহণ করেছে', 'ডেলিভারির জন্য রাইডার বের হয়েছে', 'গ্রাহকের কাছে পৌঁছে দেওয়া হয়েছে']) {
    assert.ok(labels.includes(label), label);
  }
  assert.ok(parcels[0].events.every((event) => !/[<>]/.test(event.reason)));
  assert.deepEqual(await tracking.getOrderParcels(order, { locale: 'bn', vendorId: vendor + 999 }), []);
  assert.equal((await tracking.getOrderParcels(order, { locale: 'en', vendorId: vendor })).length, 1);

  await tracking.recordCheck({ courierCode: 'pathao', consignmentId: 'DT-TRACK-9', status: 'On_Hold' });
  assert.equal(await tracking.recordCheck({ courierCode: 'pathao', consignmentId: 'DT-TRACK-9', status: 'On Hold' }), false);

  await mysql.closePool();
});
