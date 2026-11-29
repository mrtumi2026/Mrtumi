'use strict';
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const MYSQL_HOST = String(process.env.MYSQL_TEST_HOST || '').trim();
const REQUIRED = process.env.MYSQL_TEST_REQUIRED === 'true';
const SKIP_REASON = 'SKIPPED locally: no disposable MySQL/MariaDB service; required in exact database CI.';
if (REQUIRED && !MYSQL_HOST) throw new Error('MYSQL_TEST_REQUIRED=true, but MYSQL_TEST_HOST was not provided.');
process.env.NODE_ENV = 'test'; process.env.LOG_SILENT = 'true';
if (MYSQL_HOST) { process.env.DB_CLIENT = 'mysql'; process.env.DB_HOST = MYSQL_HOST; process.env.DB_PORT = String(process.env.MYSQL_TEST_PORT || 3306); process.env.DB_NAME = process.env.MYSQL_TEST_DB || 'mrtumi_test'; process.env.DB_USER = process.env.MYSQL_TEST_USER || 'mrtumi_test'; process.env.DB_PASSWORD = process.env.MYSQL_TEST_PASSWORD || 'mrtumi_test_pw'; }
const { getPool, createQueryClient, closePool } = require('../src/db/mysqlPool');
const { resetDisposableMysqlDatabase } = require('../scripts/qa/mysql-test-database');
const phase08 = require('../src/repositories/phase08Repository');
const checkout = require('../src/repositories/checkoutRepository');

describe('One order holding two sizes of the same product', () => {
  let db = null; const suffix = String(Date.now()).slice(-8); let productId; let small; let large; let zoneId;
  before(async () => {
    if (!MYSQL_HOST) return;
    const pool = getPool(); db = createQueryClient(pool); await resetDisposableMysqlDatabase(pool);
    productId = (await db.execute("INSERT INTO products(sku,name_bn,name_en,slug,sale_price_paisa,regular_price_paisa,stock_on_hand,status,approval_status) VALUES(?,'চাল','Rice',?,10000,10000,0,1,'approved')", [`TWO-${suffix}`, `two-sizes-${suffix}`])).insertId;
    const variant = async (label, price) => (await db.execute('INSERT INTO product_variants(product_id,variant_sku,size_label,price_paisa,stock_on_hand,status) VALUES(?,?,?,?,5,1)', [productId, `TWO-${label}-${suffix}`, label, price])).insertId;
    small = await variant('S', 10000); large = await variant('L', 20000);
    zoneId = (await db.execute("INSERT INTO delivery_locations(division,district,upazila,delivery_charge_paisa,status) VALUES('Dhaka',?,'Test',6000,1)", [`Two-${suffix}`])).insertId;
    await db.execute("UPDATE payment_gateways SET status=1,is_active=1 WHERE code='cod'");
  });
  after(async () => { if (MYSQL_HOST) await closePool(); });
  const stock = async () => (await db.queryAll('SELECT stock_on_hand AS h,stock_reserved AS r FROM product_variants WHERE product_id=? ORDER BY id', [productId])).map((v) => [Number(v.h), Number(v.r)]);
  const order = (key) => checkout.createOrder({ customer_name: 'Two Sizes', phone: '01712345679', address: 'House 1, Test Road', delivery_location_id: zoneId, payment_method: 'cod' }, { locale: 'en', requestKey: `two-${key}-${suffix}`, cart: [{ product_id: productId, variant_id: small, qty: 2 }, { product_id: productId, variant_id: large, qty: 1 }] });
  const move = (id, to) => phase08.transitionOrder(id, to, `test ${to}`, {}, `two-${id}-${to}-${suffix}`);
  const status = async (id) => (await db.queryOne('SELECT order_status AS s FROM orders WHERE id=?', [id])).s;

  test('each size is held, released and sold on its own', { skip: !MYSQL_HOST ? SKIP_REASON : false }, async () => {
    const first = await order('cancel');
    if (await status(first.id) === 'pending') await move(first.id, 'confirmed');
    assert.deepEqual(await stock(), [[5, 2], [5, 1]]);
    const held = await db.queryAll('SELECT variant_id,qty,status FROM stock_reservations WHERE reservation_key=? ORDER BY variant_id', [`order:${first.id}`]);
    assert.deepEqual(held.map((r) => [Number(r.variant_id), Number(r.qty), r.status]), [[small, 2, 'active'], [large, 1, 'active']]);
    await move(first.id, 'cancelled');
    assert.deepEqual(await stock(), [[5, 0], [5, 0]]);

    const second = await order('ship');
    if (await status(second.id) === 'pending') await move(second.id, 'confirmed');
    await move(second.id, 'processing');
    await move(second.id, 'shipped');
    assert.deepEqual(await stock(), [[3, 0], [4, 0]]);
    const items = await db.queryAll('SELECT size_label,qty,line_total_paisa FROM order_items WHERE order_id=? ORDER BY variant_id', [second.id]);
    assert.deepEqual(items.map((i) => [i.size_label, Number(i.qty), Number(i.line_total_paisa)]), [['S', 2, 20000], ['L', 1, 20000]]);
  });
});
