'use strict';

/** Unfinished-order capture rules, order-list courier eligibility and website order limits. */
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
const { assertOrderAllowed } = require('../src/services/orderRestrictionService');
const { isListBookable } = require('../src/services/ownOrderCourierService');

test('order list offers one-click booking only for open parcels of the shop', () => {
  const base = { own_items: 1, status: 'pending', payment_status: 'unpaid', courier_tracking_id: '', tracking_is_vendor: 0 };
  assert.equal(isListBookable(base), true);
  assert.equal(isListBookable({ ...base, own_items: 0 }), false, 'vendor-only order');
  for (const status of ['delivered', 'completed', 'cancelled', 'returned', 'refunded']) assert.equal(isListBookable({ ...base, status }), false, status);
  assert.equal(isListBookable({ ...base, payment_status: 'pending_verification' }), false);
  assert.equal(isListBookable({ ...base, courier_tracking_id: 'T1' }), false, 'already booked');
  assert.equal(isListBookable({ ...base, courier_tracking_id: 'V1', tracking_is_vendor: 1 }), true, 'only the vendor parcel is booked');
});

describe('Unfinished orders and order limits — MySQL', { skip: !MYSQL_HOST && 'SKIPPED locally: MySQL is required in CI' }, () => {
  let db;
  let productId;
  const session = 'incomplete-order-test-session-000001';

  before(async () => {
    const pool = getPool();
    db = createQueryClient(pool);
    await resetDisposableMysqlDatabase(pool);
    const category = await db.execute("INSERT INTO categories (name_bn,name_en,slug,status) VALUES ('পরীক্ষা','Test','incomplete-test',1)");
    const product = await db.execute("INSERT INTO products (sku,slug,name_bn,name_en,category_id,regular_price_paisa,sale_price_paisa,stock_on_hand,approval_status,status) VALUES ('INC-1','incomplete-product','পণ্য','Product',?,50000,50000,10,'approved',1)", [category.insertId]);
    productId = product.insertId;
  });
  after(async () => { if (MYSQL_HOST) await closePool(); });

  test('the default rule saves without a ticked box and records that truthfully', async () => {
    assert.equal(await phase08.getRecoveryCaptureMode(), 'notice');
    await assert.rejects(() => phase08.saveRecoveryCaptureMode('everything'), (err) => err.code === 'VALIDATION_ERROR');
    assert.equal(await phase08.saveRecoveryCaptureMode('consent'), 'consent');
    assert.equal(await phase08.getRecoveryCaptureMode(), 'consent');

    const input = { consent: false, basis: 'notice', sessionSid: session, phone: '01712340001', name: '', estimatedPaisa: 50000, cart: [{ product_id: productId, qty: 1 }] };
    const first = await phase08.recordIncompleteCheckout(input);
    assert.equal(first.recorded, true);
    const second = await phase08.recordIncompleteCheckout({ ...input, name: 'Karim', address: 'Uttara, Dhaka', estimatedPaisa: 100000, cart: [{ product_id: productId, qty: 2 }] });
    assert.equal(second.id, first.id, 'later edits update the same record');
    const third = await phase08.recordIncompleteCheckout({ ...input, estimatedPaisa: 100000, cart: [{ product_id: productId, qty: 2 }] });
    assert.equal(third.id, first.id);
    const row = await db.queryOne('SELECT customer_name,address,estimated_amount_paisa,consent_given,notification_allowed FROM incomplete_orders WHERE id=?', [first.id]);
    assert.deepEqual([row.customer_name, row.address, Number(row.estimated_amount_paisa), Number(row.consent_given), Number(row.notification_allowed)], ['Karim', 'Uttara, Dhaka', 100000, 0, 0]);

    const list = await phase08.listIncompleteCheckouts({});
    assert.equal(list.rows[0].items[0].qty, 2);
    assert.ok(list.rows[0].items[0].name);
    assert.deepEqual([list.summary.openCount, list.summary.openPaisa, list.summary.orderedCount], [1, 100000, 0]);
  });

  test('a stale record id is never linked to an order and withdrawal erases the details', async () => {
    const record = await db.queryOne("SELECT id FROM incomplete_orders WHERE phone='01712340001'");
    assert.equal(await phase08.resolveRecoveryLink(record.id, session, '01712340001'), Number(record.id));
    assert.equal(await phase08.resolveRecoveryLink(record.id, session, '01712340002'), null, 'number changed');
    assert.equal(await phase08.resolveRecoveryLink(record.id, `other-${session}`, '01712340001'), null, 'another session');
    assert.equal(await phase08.resolveRecoveryLink(999999, session, '01712340001'), null, 'deleted record');
    await phase08.withdrawIncompleteCheckout(record.id, session);
    const erased = await db.queryOne('SELECT phone,customer_name,address,cart_json,estimated_amount_paisa FROM incomplete_orders WHERE id=?', [record.id]);
    assert.deepEqual([erased.phone, erased.customer_name, erased.address, erased.cart_json, Number(erased.estimated_amount_paisa)], ['', '', null, null, 0]);
    assert.equal(await phase08.resolveRecoveryLink(record.id, session, '01712340001'), null);
  });

  test('one session cannot create records for endless numbers', async () => {
    const results = [];
    for (let n = 0; n < 7; n += 1) {
      results.push(await phase08.recordIncompleteCheckout({ basis: 'notice', sessionSid: `limit-${session}`, phone: `0181234000${n}`, cart: [{ product_id: productId, qty: 1 }] }));
    }
    assert.equal(results.filter((r) => r.recorded).length, 5);
    assert.equal(results[6].reason, 'session_limit');
  });

  test('order limits apply only when switched on', async () => {
    const order = await db.execute("INSERT INTO orders (invoice_no,customer_name,customer_phone,shipping_address,total_paisa,order_status,client_ip) VALUES ('LIMIT-1','L','01912340001','Dhaka',50000,'pending','203.0.113.9')");
    await db.execute("INSERT INTO order_items (order_id,product_id,product_name,unit_price_paisa,qty,line_total_paisa) VALUES (?,?,'Product',50000,1,50000)", [order.insertId, productId]);
    const same = { phone: '01912340001', ip: '203.0.113.9', locale: 'en', items: [{ productId, variantId: null, qty: 1 }] };
    await assertOrderAllowed(db, same);
    const set = (key, value) => db.execute('INSERT INTO settings(setting_key,setting_value) VALUES(?,?) ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value)', [key, value]);
    await set('order_restriction_enabled', '1');
    await set('max_orders_per_hour', '1');
    await set('duplicate_order_block_minutes', '10');
    await assert.rejects(() => assertOrderAllowed(db, same), /Too many orders/);
    await set('max_orders_per_hour', '5');
    await assert.rejects(() => assertOrderAllowed(db, same), /same order/);
    await assertOrderAllowed(db, { ...same, items: [{ productId, variantId: null, qty: 2 }] });
    await db.execute("UPDATE orders SET order_status='cancelled' WHERE id=?", [order.insertId]);
    await assertOrderAllowed(db, same);
  });
});
