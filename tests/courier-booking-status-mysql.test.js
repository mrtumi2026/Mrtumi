'use strict';

/** A courier booking moves the order forward by itself, with the usual stock and history work. */
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const MYSQL_HOST = String(process.env.MYSQL_TEST_HOST || '').trim();
const SKIP_REASON = 'SKIPPED locally: no disposable MySQL/MariaDB service; required in exact database CI.';
if (process.env.MYSQL_TEST_REQUIRED === 'true' && !MYSQL_HOST) throw new Error('MYSQL_TEST_REQUIRED=true, but MYSQL_TEST_HOST was not provided.');
process.env.NODE_ENV = 'test'; process.env.LOG_SILENT = 'true';
if (MYSQL_HOST) { process.env.DB_CLIENT = 'mysql'; process.env.DB_HOST = MYSQL_HOST; process.env.DB_PORT = String(process.env.MYSQL_TEST_PORT || 3306); process.env.DB_NAME = process.env.MYSQL_TEST_DB || 'mrtumi_test'; process.env.DB_USER = process.env.MYSQL_TEST_USER || 'mrtumi_test'; process.env.DB_PASSWORD = process.env.MYSQL_TEST_PASSWORD || 'mrtumi_test_pw'; }
const { getPool, createQueryClient, closePool } = require('../src/db/mysqlPool');
const { resetDisposableMysqlDatabase } = require('../scripts/qa/mysql-test-database');
const checkout = require('../src/repositories/checkoutRepository');
const vendorOrders = require('../src/repositories/vendorOrderRepository');
const courier = require('../src/services/ownOrderCourierService');

describe('Courier booking changes the order status', () => {
  let db = null; const suffix = String(Date.now()).slice(-8); let ownProduct; let vendorProduct; let vendorId; let zoneId; let courierId; let seq = 0;
  before(async () => {
    if (!MYSQL_HOST) return;
    const pool = getPool(); db = createQueryClient(pool); await resetDisposableMysqlDatabase(pool);
    ownProduct = (await db.execute("INSERT INTO products(sku,name_bn,name_en,slug,sale_price_paisa,regular_price_paisa,stock_on_hand,status,approval_status) VALUES(?,'নিজের','Own',?,10000,10000,20,1,'approved')", [`CB-O-${suffix}`, `cb-own-${suffix}`])).insertId;
    vendorId = (await db.execute("INSERT INTO vendors(shop_name,owner_name,phone,password_hash,verified,status,lifecycle_status) VALUES('Courier Shop','Owner',?,'x',1,1,'active')", [`017${suffix}`])).insertId;
    vendorProduct = (await db.execute("INSERT INTO products(sku,name_bn,name_en,slug,vendor_id,sale_price_paisa,regular_price_paisa,vendor_stock_on_hand,status,approval_status) VALUES(?,'ভেন্ডর','Vendor',?,?,20000,20000,20,1,'approved')", [`CB-V-${suffix}`, `cb-vendor-${suffix}`, vendorId])).insertId;
    zoneId = (await db.execute("INSERT INTO delivery_locations(division,district,upazila,delivery_charge_paisa,status) VALUES('Dhaka',?,'Test',6000,1)", [`Cb-${suffix}`])).insertId;
    courierId = (await db.execute("INSERT INTO courier_apis(name,code,provider_type,sandbox,status) VALUES('Mock Courier',?,'mock',1,1)", [`mock-${suffix}`])).insertId;
    await db.execute("UPDATE payment_gateways SET status=1,is_active=1 WHERE code='cod'");
  });
  after(async () => { if (MYSQL_HOST) await closePool(); });

  const place = (cart, phone = '01712345670') => checkout.createOrder({ customer_name: 'Courier Test', phone, address: 'House 1, Test Road', delivery_location_id: zoneId, payment_method: 'cod' }, { locale: 'en', requestKey: `cb-${(seq += 1)}-${suffix}`, cart });
  const order = (id) => db.queryOne('SELECT order_status,courier_tracking_id FROM orders WHERE id=?', [id]);
  const book = (id) => courier.bookOwnOrder({ orderId: id, courierId, actor: { id: null }, locale: 'en' });
  const stock = async () => {
    const rows = await db.queryAll('SELECT stock_on_hand,stock_reserved,vendor_stock_on_hand,vendor_stock_reserved FROM products WHERE id IN (?,?) ORDER BY id', [ownProduct, vendorProduct]);
    return [Number(rows[0].stock_on_hand), Number(rows[0].stock_reserved), Number(rows[1].vendor_stock_on_hand), Number(rows[1].vendor_stock_reserved)];
  };
  const history = async (id) => (await db.queryAll('SELECT to_status FROM order_status_history WHERE order_id=? AND vendor_sub_order_id IS NULL ORDER BY id', [id])).map((r) => r.to_status);

  test('a shop-only order becomes shipped, with stock and history', { skip: !MYSQL_HOST ? SKIP_REASON : false }, async () => {
    const created = await place([{ product_id: ownProduct, qty: 2 }]);
    const result = await book(created.id);
    assert.deepEqual([result.statusChanged, result.orderStatus, result.statusFailed], [true, 'shipped', false]);
    const row = await order(created.id);
    assert.deepEqual([row.order_status, row.courier_tracking_id], ['shipped', result.trackingId]);
    assert.deepEqual((await stock()).slice(0, 2), [18, 0]);
    assert.deepEqual((await history(created.id)).slice(-3), ['confirmed', 'processing', 'shipped']);
    await assert.rejects(() => book(created.id), /already has tracking ID/);
  });

  test('a rejected booking leaves the order as it was', { skip: !MYSQL_HOST ? SKIP_REASON : false }, async () => {
    const created = await place([{ product_id: ownProduct, qty: 1 }], '01999999999');
    const before = (await order(created.id)).order_status;
    await assert.rejects(() => book(created.id), /did not accept the booking/);
    const row = await order(created.id);
    assert.deepEqual([row.order_status, row.courier_tracking_id], [before, '']);
    assert.deepEqual((await stock()).slice(0, 2), [18, 1]);
  });

  test('no parcel is created when the stock cannot be held', { skip: !MYSQL_HOST ? SKIP_REASON : false }, async () => {
    const created = await place([{ product_id: ownProduct, qty: 1 }]);
    await db.execute("UPDATE stock_reservations SET status='released' WHERE reservation_key=?", [`order:${created.id}`]);
    await assert.rejects(() => book(created.id), /No courier parcel was created/);
    assert.equal((await order(created.id)).courier_tracking_id, '');
    const attempts = await db.queryOne("SELECT COUNT(*) AS n FROM audit_logs WHERE entity_type='order' AND entity_id=? AND action LIKE 'courier.own_order.%'", [String(created.id)]);
    assert.equal(Number(attempts.n), 0);
    await db.execute("UPDATE stock_reservations SET status='active' WHERE reservation_key=?", [`order:${created.id}`]);
  });

  test('a mixed order waits for the vendor parcel, then ships by itself', { skip: !MYSQL_HOST ? SKIP_REASON : false }, async () => {
    const before = await stock();
    const created = await place([{ product_id: ownProduct, qty: 1 }, { product_id: vendorProduct, qty: 3 }]);
    const result = await book(created.id);
    assert.deepEqual([result.orderStatus, result.statusFailed], ['processing', false]);
    assert.match(result.statusNote, /vendor parcel is not handed over/);
    assert.deepEqual(await stock(), [before[0], before[1] + 1, before[2], before[3] + 3]);

    const sub = await db.queryOne('SELECT id FROM vendor_sub_orders WHERE order_id=?', [created.id]);
    const user = await db.queryOne('SELECT id FROM users ORDER BY id LIMIT 1');
    const userId = user ? Number(user.id) : Number((await db.execute("INSERT INTO users(name,email,password_hash) VALUES('QA','cb-admin@example.test','x')")).insertId);
    const admin = { platformAdmin: true, userId };
    for (const status of ['vendor_accepted', 'processing', 'packed', 'ready_for_pickup']) await vendorOrders.transitionSubOrder({ subOrderId: sub.id, toStatus: status, actor: admin });
    assert.equal((await order(created.id)).order_status, 'processing');
    await vendorOrders.setDeliveryMode({ subOrderId: sub.id, deliveryMode: 'platform_managed', actor: admin });
    await vendorOrders.recordBookingResult({ subOrderId: sub.id, courierCode: 'manual', trackingReference: `V-${suffix}`, resultCode: 'succeeded', actor: admin });
    const handover = await vendorOrders.recordPhysicalHandover({ subOrderId: sub.id, actor: admin });
    assert.equal(handover.parentStatus, 'shipped');
    assert.equal((await order(created.id)).order_status, 'shipped');
    assert.deepEqual(await stock(), [before[0] - 1, before[1], before[2] - 3, before[3]]);
  });
});
