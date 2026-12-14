'use strict';

/** Product-wise returns, refunds paid by hand and free delivery on one campaign. */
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
const { getPool, createQueryClient, closePool } = require('../src/db/mysqlPool');
const { resetDisposableMysqlDatabase } = require('../scripts/qa/mysql-test-database');
const phase08 = require('../src/repositories/phase08Repository');
const checkout = require('../src/repositories/checkoutRepository');
const d7 = require('../src/repositories/d7Repository');
const storefront = require('../src/repositories/storefrontRepository');

describe('Terms features — MySQL', { skip: !MYSQL_HOST && 'SKIPPED locally: MySQL is required in CI' }, () => {
  let db; let zoneId; let kept; let final; let buyer; let sequence = 0;
  const actor = { id: null, ip: '203.0.113.5', userAgent: 'test' };
  const one = (sql, params = []) => db.queryOne(sql, params);

  before(async () => {
    const pool = getPool(); db = createQueryClient(pool); await resetDisposableMysqlDatabase(pool);
    const product = async (sku, returnable) => (await db.execute("INSERT INTO products(sku,name_bn,name_en,slug,sale_price_paisa,regular_price_paisa,stock_on_hand,status,approval_status,is_returnable) VALUES(?,'পণ্য','Item',?,50000,50000,40,1,'approved',?)", [sku, sku.toLowerCase(), returnable])).insertId;
    kept = await product('TERM-YES', 1);
    final = await product('TERM-NO', 0);
    zoneId = (await db.execute("INSERT INTO delivery_locations(division,district,upazila,delivery_charge_paisa,status) VALUES('Dhaka','Terms','Test',6000,1)")).insertId;
    await db.execute("UPDATE payment_gateways SET status=1,is_active=1 WHERE code='cod'");
    buyer = (await db.execute("INSERT INTO customers (name,phone,password_hash,status) VALUES ('Buyer','01712345601','x',1)")).insertId;
  });
  after(async () => { if (MYSQL_HOST) await closePool(); });

  const place = (productId, extra = {}) => { sequence += 1; return checkout.createOrder({ customer_name: 'Buyer', phone: '01712345601', address: 'House 1, Test Road', delivery_location_id: zoneId, payment_method: 'cod' }, { locale: 'en', requestKey: `terms-order-${sequence}-key`, cart: [{ product_id: productId, qty: 1 }], sessionCustomer: { id: buyer }, ...extra }); };
  async function delivered(productId) {
    const order = await place(productId);
    for (const to of ['confirmed', 'processing', 'shipped', 'delivered']) {
      const now = (await one('SELECT order_status AS s FROM orders WHERE id=?', [order.id])).s;
      if (to === 'confirmed' && now !== 'pending') continue;
      await phase08.transitionOrder(order.id, to, `test ${to}`, actor, `terms-${order.id}-${to}`);
    }
    const item = await one('SELECT id,is_returnable FROM order_items WHERE order_id=?', [order.id]);
    return { id: order.id, itemId: Number(item.id), snapshot: Number(item.is_returnable) };
  }
  const ask = (order, claimType) => d7.requestReturn(buyer, order.id, { claimType, reason: 'Please take it back', items: [{ orderItemId: order.itemId, qty: 1 }] });

  test('a change-of-mind return follows the product choice made at order time', async () => {
    const no = await delivered(final);
    assert.equal(no.snapshot, 0);
    // Switching the product on later does not change what the buyer was shown.
    await db.execute('UPDATE products SET is_returnable=1 WHERE id=?', [final]);
    // Goods without a return are checked at delivery, whatever the complaint.
    await assert.rejects(() => ask(no, 'standard'), /মত বদলের রিটার্ন এখন নেওয়া হয় না/);
    await assert.rejects(() => ask(no, 'damaged'), /রিটার্ন নেই/);
    await assert.rejects(() => ask(no, 'refusal'), /প্রত্যাখ্যান করা যায় না/);
    await db.execute('UPDATE products SET is_returnable=0 WHERE id=?', [final]);

    const yes = await delivered(kept);
    assert.equal(yes.snapshot, 1);
    await assert.rejects(() => ask(yes, 'standard'), /মত বদলের রিটার্ন এখন নেওয়া হয় না/);
    await ask(yes, 'damaged');
  });

  test('a refund paid by hand is recorded without adding wallet money', async () => {
    const order = await delivered(kept);
    await db.execute("UPDATE orders SET payment_status='paid',paid_paisa=total_paisa WHERE id=?", [order.id]);
    const wallet = async () => Number((await one('SELECT COALESCE(SUM(balance_paisa),0) AS n FROM customer_wallets WHERE customer_id=?', [buyer])).n);
    const start = await wallet();
    const refund = await phase08.requestRefund(order.id, 10000, 'Price difference', `terms-refund-${order.id}`, actor);
    const result = await phase08.transitionRefund(refund.id, 'approved', 'Sent by bKash', actor, `terms-hand-${order.id}`, { paidByHand: true });
    assert.equal(result.paidByHand, true);
    assert.equal(await wallet(), start);
    const row = await one('SELECT status,method FROM refunds WHERE id=?', [refund.id]);
    assert.deepEqual([row.status, row.method], ['succeeded', 'manual']);
    await assert.rejects(() => phase08.transitionRefund(refund.id, 'approved', 'Again', actor, `terms-again-${order.id}`));
    assert.equal(await wallet(), start);
  });

  test('only the chosen campaign gets free delivery', async () => {
    const campaign = async (slug, free) => db.execute("INSERT INTO campaigns(title,slug,product_id,offer_price_paisa,benefits_json,publish_state,status,free_delivery) VALUES(?,?,?,40000,'[]','published',1,?)", [slug, slug, kept, free]);
    await campaign('terms-free', 1);
    await campaign('terms-paid', 0);
    const money = async (slug) => {
      const order = await place(kept, { campaignSlug: slug });
      const row = await one('SELECT subtotal_paisa,shipping_paisa,total_paisa FROM orders WHERE id=?', [order.id]);
      return [Number(row.subtotal_paisa), Number(row.shipping_paisa), Number(row.total_paisa)];
    };
    assert.deepEqual(await money('terms-free'), [40000, 0, 40000]);
    assert.deepEqual(await money('terms-paid'), [40000, 6000, 46000]);
    const page = await storefront.getCampaignBySlug('terms-free', 'bn', getPool(), { db: { client: 'mysql' } });
    assert.equal(Number(page.campaign.free_delivery), 1);
  });

  test('at the door a complaint is taken on any product, after delivery only a fault within 24 hours', async () => {
    // A parcel that is out for delivery, however old the order is, can be complained about with the delivery person present.
    const door = await place(final);
    for (const to of ['confirmed', 'processing', 'shipped']) {
      await phase08.transitionOrder(door.id, to, `door ${to}`, actor, `door-${door.id}-${to}`);
    }
    await db.execute("UPDATE orders SET created_at=DATE_SUB(created_at,INTERVAL 10 DAY) WHERE id=?", [door.id]);
    const doorItem = await one('SELECT id FROM order_items WHERE order_id=?', [door.id]);
    const askDoor = (claimType) => d7.requestReturn(buyer, door.id, { claimType, reason: 'Delivery person is here', items: [{ orderItemId: Number(doorItem.id), qty: 1 }] });
    await assert.rejects(() => askDoor('standard'), /এখন নেওয়া হয় না/);
    const first = await askDoor('reasonable');
    assert.equal(first.status, 'requested');
    // The admin list names the seller the complaint is against, or the own-product label when there is none.
    const row = (await d7.listReturns()).find((r) => Number(r.id) === first.id);
    assert.equal(row.hours_after_delivery, null);
    assert.ok('vendor_names' in row);

    // After delivery: a fault is taken inside 24 hours, a reasonable-cause complaint is not, and the clock runs from delivery.
    const late = await delivered(kept);
    await assert.rejects(() => ask(late, 'reasonable'), /ডেলিভারি ম্যানের সামনেই/);
    await db.execute("UPDATE order_status_history SET created_at=DATE_SUB(created_at,INTERVAL 2 DAY) WHERE order_id=? AND to_status='delivered'", [late.id]);
    await assert.rejects(() => ask(late, 'damaged'), /২৪ ঘণ্টা/);
    const fresh = await delivered(kept);
    await ask(fresh, 'damaged');
  });
});
