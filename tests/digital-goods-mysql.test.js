'use strict';

/** Digital goods: fixed category, chat, delivery, warranty replacement, red flags. */
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const MYSQL_HOST = String(process.env.MYSQL_TEST_HOST || '').trim();
if (process.env.MYSQL_TEST_REQUIRED === 'true' && !MYSQL_HOST) throw new Error('MYSQL_TEST_REQUIRED=true, but MYSQL_TEST_HOST was not provided.');
process.env.NODE_ENV = 'test';
process.env.LOG_SILENT = 'true';
if (MYSQL_HOST) {
  process.env.DB_CLIENT = 'mysql';
  process.env.DB_HOST = MYSQL_HOST;
  process.env.DB_PORT = String(process.env.MYSQL_TEST_PORT || 3306);
  process.env.DB_NAME = process.env.MYSQL_TEST_DB || 'mrtumi_test';
  process.env.DB_USER = process.env.MYSQL_TEST_USER || 'mrtumi_test';
  process.env.DB_PASSWORD = process.env.MYSQL_TEST_PASSWORD || 'mrtumi_test_pw';
}

describe('Digital goods', { skip: !MYSQL_HOST }, () => {
  const { getPool, createQueryClient, closePool } = require('../src/db/mysqlPool');
  const { resetDisposableMysqlDatabase } = require('../scripts/qa/mysql-test-database');
  const digital = require('../src/services/digitalGoodsService');
  const catalog = require('../src/repositories/adminCatalogRepository');
  let db; let seq = 0; let vendor; let digitalCat; let physicalCat; let customer;

  before(async () => {
    db = createQueryClient(getPool()); await resetDisposableMysqlDatabase(getPool());
    vendor = (await db.execute("INSERT INTO vendors (shop_name,owner_name,phone,password_hash,status,lifecycle_status) VALUES ('Sub Shop','Owner','01711120055','x',1,'active')")).insertId;
    digitalCat = (await db.queryOne("SELECT id FROM categories WHERE slug='digital-goods'")).id;
    physicalCat = (await db.execute("INSERT INTO categories (name_bn,name_en,slug,status) VALUES ('সাধারণ','Plain','plain-cat',1)")).insertId;
    customer = (await db.execute("INSERT INTO customers (name,phone,password_hash,status) VALUES ('Buyer','01712340001','x',1)")).insertId;
  });
  after(async () => { if (MYSQL_HOST) await closePool(); });

  async function product(categoryId, { vendorId = null, warranty = 30 } = {}) {
    seq += 1;
    return (await db.execute('INSERT INTO products (sku,slug,name_bn,name_en,category_id,vendor_id,regular_price_paisa,sale_price_paisa,stock_on_hand,approval_status,status,warranty_days,warranty_note) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [`DG-${seq}`, `dg-${seq}`, 'পণ্য', 'Product', categoryId, vendorId, 50000, 50000, 99, 'approved', 1, warranty, warranty ? `${warranty} days replacement` : ''])).insertId;
  }
  async function order(productId, { paid = true } = {}) {
    seq += 1;
    const id = (await db.execute("INSERT INTO orders (invoice_no,customer_id,customer_name,customer_phone,shipping_address,order_status,payment_status,total_paisa,fulfilment_type) VALUES (?,?,?,?,?,'pending',?,50000,'digital')",
      [`INV-D${seq}`, customer, 'Buyer', '01712340001', '-', paid ? 'paid' : 'pending_verification'])).insertId;
    await db.execute('INSERT INTO order_items (order_id,product_id,product_name,qty,unit_price_paisa,line_total_paisa) VALUES (?,?,?,?,?,?)', [id, productId, 'Product', 1, 50000, 50000]);
    return id;
  }

  test('the Digital Goods category is fixed and only its products count as digital', async () => {
    const dp = await product(digitalCat); const pp = await product(physicalCat);
    const set = await digital.digitalProductIds(null, [dp, pp]);
    assert.deepEqual([...set], [Number(dp)]);
    await assert.rejects(catalog.deleteTaxonomy('categories', digitalCat, {}), /fixed/);
    await assert.rejects(catalog.toggleTaxonomyStatus('categories', digitalCat, {}), /fixed/);
    await assert.rejects(catalog.updateTaxonomy('categories', digitalCat, { name: 'Other', slug: 'other', icon: 'x', sort_order: '1' }, {}), /fixed/);
  });

  test('chat is closed until the payment is confirmed, then limited against spam and repeats', async () => {
    const p = await product(digitalCat);
    const unpaid = await order(p, { paid: false });
    await assert.rejects(digital.postMessage({ orderId: unpaid, senderType: 'customer', senderId: customer, body: 'hello' }), /payment is confirmed/);
    const o = await order(p);
    await digital.postMessage({ orderId: o, senderType: 'customer', senderId: customer, body: 'hello' });
    await assert.rejects(digital.postMessage({ orderId: o, senderType: 'customer', senderId: customer, body: 'hello' }), /just sent/);
    await assert.rejects(digital.postMessage({ orderId: o, senderType: 'customer', senderId: customer, body: '   ' }), /required/);
    await assert.rejects(digital.postMessage({ orderId: o, senderType: 'customer', senderId: customer, body: 'x'.repeat(2001) }), /at most/);
    for (let i = 0; i < 39; i += 1) await digital.postMessage({ orderId: o, senderType: 'customer', senderId: customer, body: `m${i}` });
    await assert.rejects(digital.postMessage({ orderId: o, senderType: 'customer', senderId: customer, body: 'one more' }), /Too many/);
    await digital.postMessage({ orderId: o, senderType: 'staff', senderId: 1, body: 'welcome' });
    assert.equal(await digital.unreadCount(o, 'customer'), 1);
    const list = await digital.listMessages(o, 'customer');
    assert.equal(list.at(-1).body, 'welcome');
    assert.equal(await digital.unreadCount(o, 'customer'), 0);
  });

  test('delivery is stored encrypted, needs a paid order and completes it', async () => {
    const p = await product(digitalCat);
    const unpaid = await order(p, { paid: false });
    await assert.rejects(digital.deliver({ orderId: unpaid, payload: 'a@b.com / pass', actor: { type: 'admin', id: 1 } }), /Confirm the payment/);
    const o = await order(p);
    await digital.deliver({ orderId: o, payload: 'login: user@example.com pass: S3cret', actor: { type: 'admin' } });
    const raw = await db.queryOne('SELECT payload_enc FROM digital_order_deliveries WHERE order_id=?', [o]);
    assert.ok(!raw.payload_enc.includes('S3cret'));
    assert.equal((await digital.listDeliveries(o))[0].text, 'login: user@example.com pass: S3cret');
    assert.equal((await db.queryOne('SELECT order_status FROM orders WHERE id=?', [o])).order_status, 'delivered');
    await assert.rejects(digital.deliver({ orderId: o, payload: 'again' }), /already closed/);
  });

  test('replacement: needs a warranty, only the buyer, one open request at a time', async () => {
    const none = await product(digitalCat, { vendorId: vendor, warranty: 0 });
    const o0 = await order(none); await digital.deliver({ orderId: o0, payload: 'x' });
    await assert.rejects(digital.requestReplacement({ orderId: o0, customerId: customer, reason: 'broken' }), /no replacement guarantee/);
    const p = await product(digitalCat, { vendorId: vendor, warranty: 30 });
    const o = await order(p);
    await assert.rejects(digital.requestReplacement({ orderId: o, customerId: customer, reason: 'broken' }), /not been delivered/);
    await digital.deliver({ orderId: o, payload: 'acct 1' });
    await assert.rejects(digital.requestReplacement({ orderId: o, customerId: customer + 99, reason: 'broken' }), /not found/);
    const rep = await digital.requestReplacement({ orderId: o, customerId: customer, reason: 'login fails' });
    assert.equal(rep.dueHours, 48);
    await assert.rejects(digital.requestReplacement({ orderId: o, customerId: customer, reason: 'again' }), /already open/);
    assert.equal(await digital.hasOpenReplacement(null, o), true);
    await digital.resolveReplacement({ replacementId: rep.id, payload: 'acct 2', actor: { type: 'admin' } });
    assert.equal(await digital.hasOpenReplacement(null, o), false);
    assert.deepEqual((await digital.listDeliveries(o)).map((d) => d.kind), ['delivery', 'replacement']);
  });

  test('guarantee period over: no request', async () => {
    const p = await product(digitalCat, { vendorId: vendor, warranty: 7 });
    const o = await order(p); await digital.deliver({ orderId: o, payload: 'acct' });
    await db.execute("UPDATE digital_order_deliveries SET created_at=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 8 DAY) WHERE order_id=?", [o]);
    await assert.rejects(digital.requestReplacement({ orderId: o, customerId: customer, reason: 'late' }), /period .* is over/);
  });

  test('no replacement in time: red flag stops the seller, replacing lifts it', async () => {
    const p = await product(digitalCat, { vendorId: vendor, warranty: 30 });
    const o = await order(p); await digital.deliver({ orderId: o, payload: 'acct' });
    const rep = await digital.requestReplacement({ orderId: o, customerId: customer, reason: 'dead' });
    assert.deepEqual(await digital.sweepOverdueReplacements(), { overdue: 0, flagged: 0 });
    await db.execute("UPDATE digital_replacements SET due_at=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 1 HOUR) WHERE id=?", [rep.id]);
    assert.deepEqual(await digital.sweepOverdueReplacements(), { overdue: 1, flagged: 1 });
    assert.deepEqual(await digital.sweepOverdueReplacements(), { overdue: 0, flagged: 0 });
    assert.equal(await digital.hasOpenReplacement(null, o), true);
    await assert.rejects(digital.assertSellerCanSell(null, 'vendor', vendor), /cannot sell/);
    await digital.resolveReplacement({ replacementId: rep.id, payload: 'acct 2', actor: { type: 'vendor', id: vendor } });
    await assert.doesNotReject(digital.assertSellerCanSell(null, 'vendor', vendor));
  });

  test('vendor money stays pending for 72 hours and an open replacement keeps it waiting', async () => {
    const settlements = require('../src/repositories/partnerSettlementRepository');
    const p = await product(digitalCat, { vendorId: vendor, warranty: 30 });
    const o = await order(p);
    const item = (await db.queryOne('SELECT id FROM order_items WHERE order_id=?', [o])).id;
    const sub = (await db.execute("INSERT INTO vendor_sub_orders (order_id,vendor_id,vendor_order_no,status,vendor_entitlement_paisa,marketplace_fee_paisa) VALUES (?,?,?, 'order_placed',45000,5000)", [o, vendor, `VO-${o}`])).insertId;
    await db.execute('INSERT INTO vendor_sub_order_items (vendor_sub_order_id,order_item_id,quantity) VALUES (?,?,1)', [sub, item]);
    await digital.deliver({ orderId: o, payload: 'acct', actor: { type: 'admin' } });
    assert.equal((await db.queryOne('SELECT status FROM vendor_sub_orders WHERE id=?', [sub])).status, 'delivered');
    const pending = async () => Number((await db.queryOne('SELECT pending_settlement AS n FROM vendor_wallets WHERE vendor_id=?', [vendor])).n);
    const available = async () => Number((await db.queryOne('SELECT available_balance AS n FROM vendor_wallets WHERE vendor_id=?', [vendor])).n);
    const before = await available();
    assert.ok(await pending() >= 45000);
    // 7-day ordinary window must not matter; 1 day in: nothing is released yet.
    await settlements.processMaturedSettlements({ returnWindowDays: 0 });
    assert.equal(await available(), before);
    // After 73 hours it is released, unless a replacement is open.
    await db.execute("UPDATE vendor_sub_orders SET delivered_at=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 73 HOUR) WHERE id=?", [sub]);
    await db.execute("UPDATE order_status_history SET created_at=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 73 HOUR) WHERE order_id=?", [o]);
    const rep = await digital.requestReplacement({ orderId: o, customerId: customer, reason: 'dead' });
    await settlements.processMaturedSettlements({ returnWindowDays: 0 });
    assert.equal(await available(), before, 'open replacement holds the money');
    await digital.resolveReplacement({ replacementId: rep.id, payload: 'acct 2', actor: { type: 'admin' } });
    await settlements.processMaturedSettlements({ returnWindowDays: 0 });
    assert.equal(await available(), before + 45000);
  });

  test('a reseller sells a digital product without address or stock, chats with the seller and asks for a replacement', async () => {
    const resellerOrders = require('../src/repositories/resellerOrderRepository');
    await db.execute('UPDATE reseller_commerce_settings SET official_price_mode_enabled=1,reseller_price_mode_enabled=1,platform_fee_paisa=0,platform_fee_bps=0 WHERE id=1');
    const p = await product(digitalCat, { vendorId: vendor, warranty: 30 });
    await db.execute("UPDATE products SET stock_on_hand=0,vendor_stock_on_hand=0,reseller_mode='commission',reseller_rate_bps=1000 WHERE id=?", [p]);
    const reseller = (await db.execute("INSERT INTO resellers (name,shop_name,phone,password_hash,status,verified) VALUES ('R','Shop R','01711220099','x',1,1)")).insertId;
    const made = await resellerOrders.create({ product_id: p, qty: 1, customer_name: 'End Buyer', phone: '01712345600', pricing_mode: 'marketplace_official', request_key: 'digital-reseller-order-key-000001' }, { resellerId: reseller, shippingPaisa: NaN });
    assert.equal(made.digital, true);
    const row = await db.queryOne('SELECT fulfilment_type,shipping_paisa,shipping_address FROM orders WHERE id=?', [made.id]);
    assert.deepEqual([row.fulfilment_type, Number(row.shipping_paisa), row.shipping_address], ['digital', 0, '-']);
    await assert.rejects(digital.postMessage({ orderId: made.id, senderType: 'customer', senderId: reseller, body: 'hi' }), /payment is confirmed/);
    await db.execute("UPDATE orders SET payment_status='paid' WHERE id=?", [made.id]);
    await digital.postMessage({ orderId: made.id, senderType: 'customer', senderId: reseller, body: 'please send the login' });
    await digital.deliver({ orderId: made.id, payload: 'login x', actor: { type: 'admin' } });
    await assert.rejects(digital.requestReplacement({ orderId: made.id, resellerId: reseller + 1, reason: 'no' }), /not found/);
    const rep = await digital.requestReplacement({ orderId: made.id, resellerId: reseller, reason: 'login fails' });
    assert.ok(rep.id);
    // The vendor is red-flagged and cannot take reseller orders either.
    await db.execute("UPDATE digital_replacements SET due_at=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 1 HOUR) WHERE id=?", [rep.id]);
    await digital.sweepOverdueReplacements();
    await assert.rejects(resellerOrders.create({ product_id: p, qty: 1, customer_name: 'B', phone: '01712345601', pricing_mode: 'marketplace_official', request_key: 'digital-reseller-order-key-000002' }, { resellerId: reseller, shippingPaisa: 0 }), /unresolved problem/);
  });
});
