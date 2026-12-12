'use strict';

/** Digital goods checkout: no address, advance payment only, never mixed with ordinary goods. */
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

describe('Digital goods checkout', { skip: !MYSQL_HOST }, () => {
  const { getPool, createQueryClient, closePool } = require('../src/db/mysqlPool');
  const { resetDisposableMysqlDatabase } = require('../scripts/qa/mysql-test-database');
  const checkout = require('../src/repositories/checkoutRepository');
  const digital = require('../src/services/digitalGoodsService');
  const manual = require('../src/repositories/adminManualPaymentRepository');
  let db; let seq = 0; let digitalCat; let plainCat; let zone; let vendorId;

  before(async () => {
    db = createQueryClient(getPool()); await resetDisposableMysqlDatabase(getPool());
    digitalCat = (await db.queryOne("SELECT id FROM categories WHERE slug='digital-goods'")).id;
    plainCat = (await db.execute("INSERT INTO categories (name_bn,name_en,slug,status) VALUES ('সাধারণ','Plain','plain-co',1)")).insertId;
    zone = (await db.execute("INSERT INTO delivery_locations (division,district,upazila,delivery_charge_paisa,status) VALUES ('Dhaka','Dhaka','Dhanmondi',6000,1)")).insertId;
    vendorId = (await db.execute("INSERT INTO vendors (shop_name,owner_name,phone,password_hash,status,lifecycle_status) VALUES ('Sub Shop','Owner','01711120077','x',1,'active')")).insertId;
    await db.execute("UPDATE payment_gateways SET status=1,is_active=1,mode='manual',gateway_type='manual',account_number='01712345678',instructions='Send money',instructions_bn='সেন্ড মানি' WHERE code='bkash_manual'");
  });
  after(async () => { if (MYSQL_HOST) await closePool(); });

  async function product(categoryId, { vendor = null } = {}) {
    seq += 1;
    return (await db.execute('INSERT INTO products (sku,slug,name_bn,name_en,category_id,vendor_id,regular_price_paisa,sale_price_paisa,stock_on_hand,vendor_stock_on_hand,approval_status,status,warranty_days) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [`CK-${seq}`, `ck-${seq}`, 'পণ্য', 'Product', categoryId, vendor, 90000, 90000, 50, 50, 'approved', 1, 30])).insertId;
  }
  const buy = (productId, extra = {}, opts = {}) => {
    seq += 1;
    return checkout.createOrder({ customer_name: 'Buyer', phone: `0171234${String(1000 + seq)}`, payment_method: 'bkash_manual', trx_id: `TRX${seq}ABC`, sender_number: '01712345999', ...extra },
      { digitalMode: true, requestKey: `digital:test:${seq}-abcdefghij`, cart: [{ product_id: productId, qty: 1 }], clearSavedCart: false, ip: `10.1.0.${seq}`, ...opts });
  };

  test('a digital order can use an admin coupon and pay by Bangla QR', async () => {
    await db.execute("INSERT INTO coupons(code,discount_type,discount_value,min_purchase_paisa,max_discount_paisa,usage_limit,used_count,expires_at,status) VALUES('DG10','percent',10,0,NULL,5,0,UTC_TIMESTAMP()+INTERVAL 2 DAY,1)");
    const p = await product(digitalCat);
    const quote = await checkout.validateCoupon('dg10', [{ product_id: p, qty: 1 }]);
    assert.equal(quote.amount, 9000);
    // Bangla QR is off until a QR picture is uploaded
    await assert.rejects(buy(p, { payment_method: 'bangla_qr_manual', coupon_code: 'DG10' }, { ip: '10.7.0.1' }));
    await db.execute("UPDATE payment_gateways SET status=1,is_active=1,qr_image_url='/uploads/custom/test-qr.png',instructions='Scan the QR',instructions_bn='QR স্ক্যান করুন' WHERE code='bangla_qr_manual'");
    const methods = await checkout.listCheckoutMethods();
    assert.ok(methods.some((m) => m.code === 'bangla_qr_manual' && m.qr_image_url === '/uploads/custom/test-qr.png'));
    const order = await buy(p, { payment_method: 'bangla_qr_manual', coupon_code: 'DG10' }, { ip: '10.7.0.2' });
    const row = await db.queryOne('SELECT total_paisa,discount_paisa,fulfilment_type FROM orders WHERE id=?', [order.id]);
    assert.equal(Number(row.total_paisa), 81000);
    assert.equal(Number(row.discount_paisa), 9000);
    const pay = await db.queryOne('SELECT gateway_code,status FROM order_payments WHERE order_id=?', [order.id]);
    assert.equal(pay.gateway_code, 'bangla_qr_manual');
    assert.equal(pay.status, 'pending_verification');
    // the admin can approve it like any manual payment
    await assert.doesNotReject(manual.approveOrderManualPayment(order.id, { id: null }));
  });

  test('a digital order has no address, no delivery charge, waits for payment and opens chat once confirmed', async () => {
    const p = await product(digitalCat);
    const result = await buy(p);
    const row = await db.queryOne('SELECT fulfilment_type,shipping_paisa,total_paisa,payment_status,payment_method,shipping_zone FROM orders WHERE id=?', [result.id]);
    assert.deepEqual([row.fulfilment_type, Number(row.shipping_paisa), Number(row.total_paisa), row.payment_status, row.shipping_zone], ['digital', 0, 90000, 'pending_verification', 'Digital']);
    await assert.rejects(digital.postMessage({ orderId: result.id, senderType: 'customer', body: 'hi' }), /payment is confirmed/);
    await manual.approveOrderManualPayment(result.id, { id: null });
    await digital.postMessage({ orderId: result.id, senderType: 'customer', body: 'hi' });
    assert.equal((await db.queryOne('SELECT payment_status FROM orders WHERE id=?', [result.id])).payment_status, 'paid');
  });

  test('cash on delivery is refused for digital goods', async () => {
    const p = await product(digitalCat);
    await assert.rejects(buy(p, { payment_method: 'cod' }), /paid in advance/);
  });

  test('digital goods cannot be bought through the ordinary checkout, and ordinary goods not through the digital one', async () => {
    const dp = await product(digitalCat); const pp = await product(plainCat);
    await assert.rejects(checkout.createOrder({ customer_name: 'Buyer', phone: '01712340011', address: 'House 1, Road 2', delivery_location_id: zone, payment_method: 'cod' },
      { requestKey: 'ordinary-checkout-key-1', cart: [{ product_id: dp, qty: 1 }], clearSavedCart: false, ip: '10.0.0.2' }), /Buy now/);
    await assert.rejects(buy(pp), /not a digital goods order/);
  });

  test('a seller with an open red flag cannot sell anything', async () => {
    const dp = await product(digitalCat, { vendor: vendorId }); const pp = await product(plainCat, { vendor: vendorId });
    await db.execute("INSERT INTO seller_red_flags (actor_type,actor_id,reason) VALUES ('vendor',?,'test')", [vendorId]);
    await assert.rejects(buy(dp), /cannot sell/);
    await assert.rejects(checkout.createOrder({ customer_name: 'Buyer', phone: '01712340022', address: 'House 1, Road 2', delivery_location_id: zone, payment_method: 'cod' },
      { requestKey: 'ordinary-checkout-key-2', cart: [{ product_id: pp, qty: 1 }], clearSavedCart: false, ip: '10.0.0.3' }), /cannot sell/);
    await db.execute('UPDATE seller_red_flags SET resolved_at=UTC_TIMESTAMP() WHERE actor_id=?', [vendorId]);
    await assert.doesNotReject(buy(dp));
  });

  test('the same TrxID cannot pay two orders and a repeated request returns the same order', async () => {
    const p = await product(digitalCat);
    const first = await buy(p, { trx_id: 'DUPTRX99' });
    await assert.rejects(buy(p, { trx_id: 'duptrx99' }), /আগেই ব্যবহার/);
    const again = await checkout.createOrder({ customer_name: 'Buyer', phone: '01712340033', payment_method: 'bkash_manual', trx_id: 'KEYTRX1', sender_number: '01712345999' },
      { digitalMode: true, requestKey: 'digital:test:same-key-0001', cart: [{ product_id: p, qty: 1 }], clearSavedCart: false, ip: '10.0.0.1' });
    const replay = await checkout.createOrder({ customer_name: 'Buyer', phone: '01712340033', payment_method: 'bkash_manual', trx_id: 'KEYTRX1', sender_number: '01712345999' },
      { digitalMode: true, requestKey: 'digital:test:same-key-0001', cart: [{ product_id: p, qty: 1 }], clearSavedCart: false, ip: '10.0.0.1' });
    assert.equal(replay.id, again.id);
    assert.ok(first.id);
  });

  test('fake and repeated digital orders are held back', async () => {
    const a = await product(digitalCat); const b = await product(digitalCat); const c = await product(digitalCat); const d = await product(digitalCat);
    const phone = '01799990001';
    const first = await buy(a, { phone }, { ip: '10.9.0.1' });
    // same item twice while the first waits for payment
    await assert.rejects(buy(a, { phone }, { ip: '10.9.0.2' }), /already have an order for this item/);
    await buy(b, { phone }, { ip: '10.9.0.3' }); await buy(c, { phone }, { ip: '10.9.0.4' });
    await assert.rejects(buy(d, { phone }, { ip: '10.9.0.5' }), /several digital orders/);
    // once the payment is confirmed the slot is free again
    await manual.approveOrderManualPayment(first.id, { id: null });
    await assert.doesNotReject(buy(d, { phone }, { ip: '10.9.0.6' }));
    // one connection cannot fill the queue with different phones
    for (let i = 0; i < 6; i += 1) await buy(await product(digitalCat), {}, { ip: '10.9.9.9' });
    await assert.rejects(buy(await product(digitalCat), {}, { ip: '10.9.9.9' }), /Too many digital orders/);
    // made-up TrxIDs: three rejected payments lock the phone for the day
    const bad = '01788880001';
    for (let i = 0; i < 3; i += 1) {
      const o = await buy(await product(digitalCat), { phone: bad }, { ip: `10.8.0.${i + 1}` });
      await db.execute("UPDATE order_payments SET status='rejected' WHERE order_id=?", [o.id]);
      await db.execute("UPDATE orders SET payment_status='rejected' WHERE id=?", [o.id]);
    }
    await assert.rejects(buy(await product(digitalCat), { phone: bad }, { ip: '10.8.0.9' }), /could not be verified/);
  });
});
