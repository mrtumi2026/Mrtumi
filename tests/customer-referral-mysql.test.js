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


test('the referral cookie lasts 10 days', () => {
  const fs = require('node:fs'); const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/routes/storefront.js'), 'utf8');
  assert.match(src.slice(src.indexOf("res.cookie('mrtumi_ref'")).slice(0, 120), /maxAge: 10 \* 24 \* 60 \* 60 \* 1000/);
});

describe('Customer referral milestone', { skip: !MYSQL_HOST }, () => {
  const { getPool, createQueryClient, closePool } = require('../src/db/mysqlPool');
  const { resetDisposableMysqlDatabase } = require('../scripts/qa/mysql-test-database');
  const svc = require('../src/services/customerReferralService');
  const referralService = require('../src/services/referralService');
  let db; let n = 0;

  before(async () => {
    db = createQueryClient(getPool()); await resetDisposableMysqlDatabase(getPool());
    await db.execute("INSERT INTO settings(setting_key,setting_value) VALUES('d7_default_return_days','7') ON DUPLICATE KEY UPDATE setting_value='7'");
  });
  after(async () => { if (MYSQL_HOST) await closePool(); });

  const customer = async (ip = '') => {
    n += 1;
    const id = (await db.execute("INSERT INTO customers(name,phone,password_hash,last_ip) VALUES(?,?, 'x', ?)", [`Cust ${n}`, `0181100${String(1000 + n)}`, ip])).insertId;
    return Number(id);
  };
  const codeOf = async (id) => (await referralService.getOrCreateReferralCode('customer', id, 'https://x.test')).code;
  const order = async (customerId, subtotal, { status = 'delivered', days = 8, phone = null, ip = '' } = {}) => {
    n += 1;
    const c = await db.queryOne('SELECT phone FROM customers WHERE id=?', [customerId]);
    const id = Number((await db.execute("INSERT INTO orders (invoice_no,customer_id,customer_name,customer_phone,shipping_address,subtotal_paisa,total_paisa,order_status,payment_status,order_channel,client_ip) VALUES (?,?,?,?,?,?,?,?,'unpaid','web',?)",
      [`REF-${n}`, customerId, 'B', phone || c.phone, 'addr', subtotal, subtotal, status, ip])).insertId);
    if (status === 'delivered') await db.execute("INSERT INTO order_status_history(order_id,from_status,to_status,created_at) VALUES(?,?,?,DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? DAY))", [id, 'shipped', 'delivered', days]);
    return id;
  };
  const balance = async (id) => Number((await db.queryOne('SELECT COALESCE(balance_paisa,0) AS b FROM customer_wallets WHERE customer_id=?', [id]))?.b || 0);

  test('attach links a new customer; self, same phone, same IP and an old customer are refused', async () => {
    const a = await customer('1.1.1.1'); const code = await codeOf(a);
    const b = await customer('2.2.2.2');
    assert.equal((await svc.attachReferral({ customerId: b, code, ip: '2.2.2.2' })).attached, true);
    assert.equal((await svc.attachReferral({ customerId: b, code })).reason, 'already');
    assert.equal((await svc.attachReferral({ customerId: a, code })).reason, 'self');
    const sameIp = await customer(); assert.equal((await svc.attachReferral({ customerId: sameIp, code, ip: '1.1.1.1' })).reason, 'same_ip');
    const old = await customer(); await order(old, 1000, { status: 'pending' });
    assert.equal((await svc.attachReferral({ customerId: old, code, ip: '9.9.9.9' })).reason, 'not_new');
    const phoneDup = await customer(); await order(a, 1000, { status: 'pending', phone: (await db.queryOne('SELECT phone FROM customers WHERE id=?', [phoneDup])).phone });
    assert.equal((await svc.attachReferral({ customerId: phoneDup, code, ip: '8.8.8.8' })).reason, 'same_phone');
  });

  test('both wallets get 50 only after 2000 of delivered, matured, unreturned shopping', async () => {
    const a = await customer('3.3.3.3'); const b = await customer('4.4.4.4'); const code = await codeOf(a);
    await svc.attachReferral({ customerId: b, code, ip: '4.4.4.4' });
    await order(b, 150000);
    let p = await svc.getRefereeProgress(b);
    assert.equal(p.qualifiedPaisa, 150000); assert.equal(p.remainingPaisa, 50000); assert.equal(await balance(b), 0);
    const list = await svc.listReferrerProgress(a);
    assert.equal(list.length, 1); assert.equal(list[0].remainingPaisa, 50000);
    await order(b, 50000, { days: 2 }); // still inside the return window
    p = await svc.getRefereeProgress(b); assert.equal(p.remainingPaisa, 50000); assert.equal(await balance(b), 0);
    await order(b, 20000, { status: 'cancelled' });
    await order(b, 50000, { days: 9 });
    p = await svc.getRefereeProgress(b);
    assert.equal(p.status, 'rewarded');
    assert.equal(await balance(b), 5000); assert.equal(await balance(a), 5000);
    await svc.refreshForCustomer(b); await svc.refreshForCustomer(a);
    assert.equal(await balance(b), 5000, 'paid once only'); assert.equal(await balance(a), 5000);
  });

  test('an order with a return or refund does not count', async () => {
    const a = await customer('5.5.5.5'); const b = await customer('6.6.6.6'); const code = await codeOf(a);
    await svc.attachReferral({ customerId: b, code, ip: '6.6.6.6' });
    const o1 = await order(b, 200000);
    await db.execute("INSERT INTO customer_return_requests(order_id,customer_id,claim_type,reason,status) VALUES(?,?,?,?,'requested')", [o1, b, 'return', 'bad']);
    let p = await svc.getRefereeProgress(b); assert.equal(p.qualifiedPaisa, 0); assert.equal(await balance(b), 0);
    await order(b, 200000);
    p = await svc.getRefereeProgress(b); assert.equal(p.status, 'rewarded');
  });

  test('an order placed from the referrer\'s own IP or phone does not count', async () => {
    const a = await customer('7.7.7.7'); const b = await customer('8.8.4.4'); const code = await codeOf(a);
    await svc.attachReferral({ customerId: b, code, ip: '8.8.4.4' });
    await order(b, 250000, { ip: '7.7.7.7' });
    let p = await svc.getRefereeProgress(b); assert.equal(p.qualifiedPaisa, 0);
    await order(b, 250000, { phone: (await db.queryOne('SELECT phone FROM customers WHERE id=?', [a])).phone });
    p = await svc.getRefereeProgress(b); assert.equal(p.qualifiedPaisa, 0); assert.equal(await balance(a), 0);
  });

  test('the admin switch turns it all off, and the old per-order reward skips customer referrers', async () => {
    const a = await customer('11.1.1.1'); const b = await customer('12.1.1.1'); const code = await codeOf(a);
    await db.execute("INSERT INTO settings(setting_key,setting_value) VALUES('referral_customer_enabled','off') ON DUPLICATE KEY UPDATE setting_value='off'");
    assert.equal((await svc.attachReferral({ customerId: b, code, ip: '12.1.1.1' })).reason, 'disabled');
    await db.execute("UPDATE settings SET setting_value='on' WHERE setting_key='referral_customer_enabled'");
    await svc.attachReferral({ customerId: b, code, ip: '12.1.1.1' });
    await db.execute("UPDATE settings SET setting_value='off' WHERE setting_key='referral_customer_enabled'");
    await order(b, 300000);
    await svc.refreshForCustomer(b);
    assert.equal(await balance(b), 0, 'nothing is paid while the switch is off');
    await db.execute("UPDATE settings SET setting_value='on' WHERE setting_key='referral_customer_enabled'");
    const o = await order(b, 1000, { status: 'pending' });
    assert.equal(await referralService.recordReferralOrderPending({ orderId: o, orderTotalPaisa: 90000, referralCode: code, refereeCustomerId: b, refereePhone: '01999999999' }), null);
    await svc.refreshForCustomer(b);
    assert.equal(await balance(b), 5000);
  });

  test('referral switches are independent per kind and default to on', async () => {
    const sw = require('../src/services/referralSwitches');
      await db.execute("DELETE FROM settings WHERE setting_key IN ('referral_customer_enabled','referral_vendor_enabled','referral_reseller_enabled')");
    assert.deepEqual(await sw.readAll(db), { customer: true, vendor: true, reseller: true });
    await db.execute("INSERT INTO settings(setting_key,setting_value) VALUES('referral_reseller_enabled','off') ON DUPLICATE KEY UPDATE setting_value='off'");
    assert.deepEqual(await sw.readAll(db), { customer: true, vendor: true, reseller: false });
    await db.execute("DELETE FROM settings WHERE setting_key='referral_reseller_enabled'");
  });

});
