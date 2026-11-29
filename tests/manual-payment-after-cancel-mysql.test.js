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
const payments = require('../src/repositories/adminManualPaymentRepository');
const phase08 = require('../src/repositories/phase08Repository');

describe('A manual payment on an order that was cancelled before verification', () => {
  let db = null; let counter = 0; const suffix = String(Date.now()).slice(-8);
  before(async () => { if (!MYSQL_HOST) return; const pool = getPool(); db = createQueryClient(pool); await resetDisposableMysqlDatabase(pool); });
  after(async () => { if (MYSQL_HOST) await closePool(); });
  async function cancelledOrder() {
    counter += 1;
    const order = await db.execute("INSERT INTO orders(invoice_no,customer_name,customer_phone,shipping_address,subtotal_paisa,discount_paisa,shipping_paisa,total_paisa,payment_method,payment_status,order_status,order_channel) VALUES(?,'Buyer',?,'Address',50000,0,6000,56000,'bkash_manual','pending_verification','cancelled','storefront')", [`MPC-${suffix}-${counter}`, `0172${suffix.slice(-6)}${counter}`.slice(0, 11)]);
    const payment = await db.execute("INSERT INTO order_payments(order_id,gateway_code,provider_trx_id,sender_number,amount_paisa,payment_purpose,status) VALUES(?,'bkash_manual',?,'01700000000',56000,'full','pending_verification')", [order.insertId, `TRX${suffix}${counter}`]);
    return { orderId: order.insertId, paymentId: payment.insertId };
  }
  const orderRow = (id) => db.queryOne('SELECT payment_status,paid_paisa,order_status FROM orders WHERE id=?', [id]);

  test('money that arrived is recorded and returned to the wallet once', { skip: !MYSQL_HOST ? SKIP_REASON : false }, async () => {
    const { orderId, paymentId } = await cancelledOrder();
    await assert.rejects(() => payments.approveOrderManualPayment(orderId, {}), { code: 'CONFLICT' });
    const result = await payments.decideManualPayment(paymentId, 'approve', {});
    assert.deepEqual([result.status, result.orderClosed, result.walletRefundPaisa], ['verified', true, 56000]);
    const order = await orderRow(orderId);
    assert.deepEqual([order.order_status, order.payment_status, Number(order.paid_paisa)], ['cancelled', 'paid', 56000]);
    const refunds = await db.queryAll('SELECT amount_paisa,status,method FROM refunds WHERE order_id=?', [orderId]);
    assert.deepEqual(refunds.map((r) => [Number(r.amount_paisa), r.status, r.method]), [[56000, 'succeeded', 'wallet']]);
    assert.equal((await payments.decideManualPayment(paymentId, 'approve', {})).replayed, true);
    assert.equal((await db.queryAll('SELECT id FROM refunds WHERE order_id=?', [orderId])).length, 1);
    assert.equal((await phase08.listWalletRefundDue()).some((r) => Number(r.id) === Number(orderId)), false);
  });

  test('money that never arrived can be rejected and nothing is paid out', { skip: !MYSQL_HOST ? SKIP_REASON : false }, async () => {
    const { orderId, paymentId } = await cancelledOrder();
    assert.equal((await payments.decideManualPayment(paymentId, 'reject', {})).status, 'rejected');
    const order = await orderRow(orderId);
    assert.deepEqual([order.payment_status, Number(order.paid_paisa)], ['rejected', 0]);
    assert.equal((await db.queryAll('SELECT id FROM refunds WHERE order_id=?', [orderId])).length, 0);
  });
});
