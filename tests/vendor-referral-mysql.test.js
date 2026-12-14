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



describe('Seller referral: first sale', { skip: !MYSQL_HOST }, () => {
  const { getPool, createQueryClient, closePool } = require('../src/db/mysqlPool');
  const { resetDisposableMysqlDatabase } = require('../scripts/qa/mysql-test-database');
  const svc = require('../src/services/vendorReferralService');
  const referralService = require('../src/services/referralService');
  let db; let n = 0;

  before(async () => {
    db = createQueryClient(getPool()); await resetDisposableMysqlDatabase(getPool());
    await db.execute("INSERT INTO settings(setting_key,setting_value) VALUES('d7_default_return_days','7') ON DUPLICATE KEY UPDATE setting_value='7'");
  });
  after(async () => { if (MYSQL_HOST) await closePool(); });

  const vendor = async (ip = '') => {
    n += 1;
    const id = Number((await db.execute("INSERT INTO vendors(shop_name,owner_name,phone,password_hash,status,lifecycle_status) VALUES(?,?,?,'x',1,'active')", [`Shop ${n}`, 'O', `0171700${String(1000 + n)}`])).insertId);
    if (ip) await db.execute("INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,after_json,ip_address) VALUES('vendor',?,'vendor.account.registered','vendor',?,'{}',?)", [id, String(id), ip]);
    return id;
  };
  const codeOf = async (id) => (await referralService.getOrCreateReferralCode('vendor', id, 'https://x.test')).code;
  const sale = async (vendorId, { days = 8, phone = '01911112222', ip = '5.5.5.5', status = 'delivered' } = {}) => {
    n += 1;
    const o = Number((await db.execute("INSERT INTO orders (invoice_no,customer_name,customer_phone,shipping_address,subtotal_paisa,total_paisa,order_status,payment_status,order_channel,client_ip) VALUES (?,?,?,?,5000,5000,'delivered','unpaid','web',?)", [`VR-${n}`, 'B', phone, 'a', ip])).insertId);
    await db.execute("INSERT INTO vendor_sub_orders(order_id,vendor_id,vendor_order_no,status,delivered_at,vendor_entitlement_paisa,marketplace_fee_paisa,net_payable_paisa) VALUES(?,?,?,?,DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? DAY),4000,1000,4000)", [o, vendorId, `VR-${n}-${vendorId}`, status, days]);
    return o;
  };
  const wallet = async (id) => Number((await db.queryOne('SELECT COALESCE(available_balance,0) AS b FROM vendor_wallets WHERE vendor_id=?', [id]))?.b || 0);

  test('only a new seller with a different phone and IP is linked', async () => {
    const a = await vendor('1.1.1.1'); const code = await codeOf(a);
    assert.match((await referralService.getOrCreateReferralCode('vendor', a, 'https://x.test')).referralLink, /\/vendor\/register\?ref=/);
    const b = await vendor(); assert.equal((await svc.attachReferral({ vendorId: b, code, ip: '2.2.2.2' })).attached, true);
    assert.equal((await svc.attachReferral({ vendorId: b, code })).reason, 'already');
    assert.equal((await svc.attachReferral({ vendorId: a, code })).reason, 'self');
    const c = await vendor(); assert.equal((await svc.attachReferral({ vendorId: c, code, ip: '1.1.1.1' })).reason, 'same_ip');
  });

  test('first delivered sale inside 30 days, past the return window, pays 100 to both', async () => {
    const a = await vendor('3.3.3.3'); const b = await vendor(); const code = await codeOf(a);
    await svc.attachReferral({ vendorId: b, code, ip: '4.4.4.4' });
    await svc.refreshForVendor(b); assert.equal(await wallet(b), 0, 'no sale yet');
    await sale(b, { days: 2 });
    await svc.refreshForVendor(b); assert.equal(await wallet(b), 0, 'sale is still inside the return window');
    await sale(b, { days: 8 });
    await svc.refreshForVendor(a);
    assert.equal(await wallet(b), 10000); assert.equal(await wallet(a), 10000);
    await svc.refreshForVendor(a); await svc.refreshForVendor(b);
    assert.equal(await wallet(a), 10000, 'paid once');
    const list = await svc.listForVendor(a); assert.equal(list.invitees[0].status, 'rewarded');
    assert.equal(Number((await db.queryOne('SELECT balance_paisa FROM vendors WHERE id=?', [a])).balance_paisa), 10000);
  });

  test('no sale within 30 days expires the referral and later sales pay nothing', async () => {
    const a = await vendor('6.6.6.6'); const b = await vendor(); const code = await codeOf(a);
    await svc.attachReferral({ vendorId: b, code, ip: '7.7.7.7' });
    await db.execute("UPDATE vendor_referrals SET deadline_at=DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 DAY) WHERE referee_vendor_id=?", [b]);
    await svc.refreshForVendor(b);
    assert.equal((await db.queryOne('SELECT status FROM vendor_referrals WHERE referee_vendor_id=?', [b])).status, 'expired');
    await sale(b, { days: 8 }); await svc.refreshForVendor(b);
    assert.equal(await wallet(b), 0); assert.equal(await wallet(a), 0);
  });

  test('a returned sale, or one bought by the sellers themselves, does not count', async () => {
    const a = await vendor('8.8.1.1'); const b = await vendor('9.9.1.1'); const code = await codeOf(a);
    await svc.attachReferral({ vendorId: b, code, ip: '9.9.1.1x' });
    const o1 = await sale(b, { days: 9 });
    const c = await db.queryOne("SELECT id FROM customers LIMIT 1");
    const cid = c ? c.id : Number((await db.execute("INSERT INTO customers(name,phone,password_hash) VALUES('x','01600000001','x')")).insertId);
    await db.execute("INSERT INTO customer_return_requests(order_id,customer_id,claim_type,reason,status) VALUES(?,?,?,?,'completed')", [o1, cid, 'return', 'bad']);
    await sale(b, { days: 9, ip: '8.8.1.1' });
    await sale(b, { days: 9, phone: (await db.queryOne('SELECT phone FROM vendors WHERE id=?', [a])).phone });
    await svc.refreshForVendor(b);
    assert.equal(await wallet(b), 0); assert.equal(await wallet(a), 0);
    await sale(b, { days: 9 }); await svc.refreshForVendor(b);
    assert.equal(await wallet(b), 10000);
  });

  test('the admin switch stops it, and the per-order reward is gone for every referrer type', async () => {
    const a = await vendor('10.1.1.1'); const b = await vendor(); const code = await codeOf(a);
    await db.execute("INSERT INTO settings(setting_key,setting_value) VALUES('referral_vendor_enabled','off') ON DUPLICATE KEY UPDATE setting_value='off'");
    assert.equal((await svc.attachReferral({ vendorId: b, code, ip: '10.2.2.2' })).reason, 'disabled');
    await db.execute("UPDATE settings SET setting_value='on' WHERE setting_key='referral_vendor_enabled'");
    for (const type of ['vendor', 'reseller', 'customer']) {
      const rc = type === 'vendor' ? code : (await referralService.getOrCreateReferralCode(type, 1, 'https://x.test')).code;
      assert.equal(await referralService.recordReferralOrderPending({ orderId: 1, orderTotalPaisa: 90000, referralCode: rc, refereePhone: '01999999999' }), null);
    }
  });
});
