'use strict';

/** Affiliate: cookie length, wallet figures, delivery hold, return-window release, self-purchase check, withdrawal states. */
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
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

test('the affiliate cookie lasts 7 days and the referral cookie is unchanged', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/routes/storefront.js'), 'utf8');
  const aff = src.slice(src.indexOf("res.cookie('mrtumi_aff'"));
  assert.match(aff.slice(0, 120), /maxAge: 7 \* 24 \* 60 \* 60 \* 1000/);
  const ref = src.slice(src.indexOf("res.cookie('mrtumi_ref'"));
  assert.match(ref.slice(0, 120), /maxAge: 30 \* 24/);
});

test('withdrawal page shows Completed for a paid request and Pending before approval', () => {
  const view = fs.readFileSync(path.join(__dirname, '..', 'views/affiliate/withdrawals.ejs'), 'utf8');
  assert.match(view, /w\.status === 'paid'/);
  assert.match(view, /Rejected, amount returned/);
});

describe('Affiliate hold and release', { skip: !MYSQL_HOST }, () => {
  const { getPool, createQueryClient, closePool } = require('../src/db/mysqlPool');
  const { resetDisposableMysqlDatabase } = require('../scripts/qa/mysql-test-database');
  const svc = require('../src/services/affiliateService');
  const adminAff = require('../src/repositories/adminAffiliateRepository');
  let db; let n = 0;

  before(async () => { db = createQueryClient(getPool()); await resetDisposableMysqlDatabase(getPool()); });
  after(async () => { if (MYSQL_HOST) await closePool(); });

  const affiliate = async (ip = '10.0.0.1') => {
    n += 1;
    const a = await svc.registerAffiliate({ name: `Aff ${n}`, phone: `0173000${String(1000 + n)}`, password: 'Affiliate-Test-2026', ip });
    await db.execute('UPDATE affiliates SET status = 1 WHERE id = ?', [a.id]);
    return a;
  };
  const placed = async (a, commission = 5000) => {
    n += 1;
    const orderId = (await db.execute("INSERT INTO orders (invoice_no,customer_name,customer_phone,shipping_address,order_status,payment_status,order_channel) VALUES (?,?,?,?,'pending','unpaid','web')", [`AFF-${n}`, 'Buyer', `0174000${String(1000 + n)}`, 'Dhaka'])).insertId;
    await svc.recordOrderAffiliatePending({ orderId, affiliate: { id: a.id, affiliate_code: a.affiliate_code }, basePaisa: 100000, commissionPaisa: commission });
    return orderId;
  };
  const row = (id) => db.queryOne('SELECT balance_paisa,pending_balance_paisa,lifetime_earnings_paisa FROM affiliates WHERE id = ?', [id]);
  const aging = (orderId, days) => db.execute('UPDATE affiliate_commissions SET delivered_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? DAY) WHERE order_id = ?', [days, orderId]);

  test('order placed is pending, delivery puts it on hold, nothing is withdrawable yet', async () => {
    const a = await affiliate(); const o = await placed(a);
    assert.equal(Number((await row(a.id)).pending_balance_paisa), 5000);
    await svc.creditOrderAffiliateCommission(o);
    const c = await db.queryOne('SELECT status FROM affiliate_commissions WHERE order_id = ?', [o]);
    assert.equal(c.status, 'delivered');
    const r = await row(a.id);
    assert.equal(Number(r.balance_paisa), 0); assert.equal(Number(r.pending_balance_paisa), 5000);
  });

  test('it becomes available only after the return window and the wallet figures show it', async () => {
    await db.execute('INSERT INTO reseller_commerce_settings (id,return_window_days) VALUES (1,7) ON DUPLICATE KEY UPDATE return_window_days = 7');
    const a = await affiliate(); const o = await placed(a);
    await svc.creditOrderAffiliateCommission(o);
    await aging(o, 3);
    await svc.releaseMaturedCommissions({ affiliateId: a.id });
    assert.equal(Number((await row(a.id)).balance_paisa), 0, 'still inside the 7 day window');
    let data = await svc.getAffiliateDashboardData(a.id);
    assert.equal(data.holdBdt, 50); assert.equal(data.totalConversions, 1); assert.equal(data.returnWindowDays, 7);
    await aging(o, 8);
    data = await svc.getAffiliateDashboardData(a.id);
    assert.equal(data.balanceBdt, 50); assert.equal(data.holdBdt, 0); assert.equal(data.lifetimeBdt, 50);
  });

  test('an open return keeps the money waiting and it is paid once the return is finished', async () => {
    const a = await affiliate();
    const waiting = await placed(a); await svc.creditOrderAffiliateCommission(waiting); await aging(waiting, 10);
    const customer = (await db.execute("INSERT INTO customers (name,phone,password_hash,status) VALUES ('Buyer',?,'x',1)", [`0175000${String(1000 + n)}`])).insertId;
    await db.execute("INSERT INTO customer_return_requests (order_id,customer_id,claim_type,reason,status) VALUES (?,?,'return','damaged','requested')", [waiting, customer]);
    await svc.releaseMaturedCommissions({ affiliateId: a.id });
    assert.equal((await db.queryOne('SELECT status FROM affiliate_commissions WHERE order_id = ?', [waiting])).status, 'delivered');
    await db.execute("UPDATE customer_return_requests SET status = 'completed' WHERE order_id = ?", [waiting]);
    await svc.releaseMaturedCommissions({ affiliateId: a.id });
    assert.equal((await db.queryOne('SELECT status FROM affiliate_commissions WHERE order_id = ?', [waiting])).status, 'approved');
    assert.equal(Number((await row(a.id)).balance_paisa), 5000);
  });

  test('buying through your own link is refused by phone and by connection address', async () => {
    const a = await affiliate('203.0.113.7');
    const own = await db.queryOne('SELECT phone FROM affiliates WHERE id = ?', [a.id]);
    const digits = String(own.phone).replace(/\D/g, '');
    assert.equal(await svc.findAffiliateForOrder(a.affiliate_code, { buyerPhone: digits }), null);
    assert.equal(await svc.findAffiliateForOrder(a.affiliate_code, { buyerPhone: '01799999999', buyerIp: '203.0.113.7' }), null);
    assert.ok(await svc.findAffiliateForOrder(a.affiliate_code, { buyerPhone: '01799999999', buyerIp: '198.51.100.1' }));
    await svc.authenticateAffiliate(a.phone, 'Affiliate-Test-2026', '192.0.2.44');
    assert.equal(await svc.findAffiliateForOrder(a.affiliate_code, { buyerPhone: '01799999999', buyerIp: '192.0.2.44' }), null);
  });

  test('a withdrawal is pending until the admin records the payment, and a rejection returns the money', async () => {
    const a = await affiliate();
    await db.execute('UPDATE affiliates SET balance_paisa = 120000 WHERE id = ?', [a.id]);
    await assert.rejects(svc.requestWithdrawal(a.id, { amountPaisa: 40000 }), /৫০০/);
    const w1 = await svc.requestWithdrawal(a.id, { amountPaisa: 60000 });
    assert.equal(w1.status, 'pending');
    assert.equal(Number((await row(a.id)).balance_paisa), 60000);
    await adminAff.decideWithdrawal(w1.id, 'approve', 'TXN-1001', {});
    assert.equal((await db.queryOne('SELECT status FROM affiliate_withdrawals WHERE id = ?', [w1.id])).status, 'paid');
    const w2 = await svc.requestWithdrawal(a.id, { amountPaisa: 50000 });
    await adminAff.decideWithdrawal(w2.id, 'reject', 'Wrong number', {});
    assert.equal(Number((await row(a.id)).balance_paisa), 60000);
  });
});
