'use strict';

/** A finished return takes back vendor, reseller, affiliate and referral money exactly once. */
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
const { fileReturn } = require('./helpers/legacyReturn');
const { getPool, createQueryClient, closePool, withTransaction } = require('../src/db/mysqlPool');
const { resetDisposableMysqlDatabase } = require('../scripts/qa/mysql-test-database');
const phase08 = require('../src/repositories/phase08Repository');
const d7 = require('../src/repositories/d7Repository');
const settlement = require('../src/repositories/partnerSettlementRepository');
const dues = require('../src/repositories/partnerDuesRepository');
const commerce = require('../src/repositories/adminResellerCommerceRepository');
const affiliateAdmin = require('../src/repositories/adminAffiliateRepository');

describe('Money taken back after returns — MySQL', { skip: !MYSQL_HOST && 'SKIPPED locally: MySQL is required in CI' }, () => {
  let db;
  const ids = {};
  let sequence = 0;
  const actor = { id: null, ip: '203.0.113.5', userAgent: 'test' };

  const one = async (sql, params = []) => db.queryOne(sql, params);
  const num = async (sql, params = []) => Number(Object.values((await one(sql, params)) || { v: 0 })[0]);
  const vendorWallet = async () => {
    const w = await one('SELECT pending_settlement,available_balance FROM vendor_wallets WHERE vendor_id=?', [ids.vendor]);
    return [Number(w?.pending_settlement || 0), Number(w?.available_balance || 0), await num('SELECT balance_paisa FROM vendors WHERE id=?', [ids.vendor])];
  };
  const resellerAvailable = () => num('SELECT COALESCE(MAX(available_balance),0) FROM partner_wallets WHERE reseller_id=?', [ids.reseller]);
  const orderStatus = (id) => one('SELECT order_status FROM orders WHERE id=?', [id]).then((r) => r.order_status);

  // One order of two units at 500 taka each, already shipped.
  async function makeOrder({ vendor = false, reseller = false } = {}) {
    sequence += 1;
    const order = await db.execute(`INSERT INTO orders (invoice_no,customer_id,customer_name,customer_phone,shipping_address,subtotal_paisa,total_paisa,order_status,payment_method,reseller_id,reseller_margin_paisa)
      VALUES (?,?,'Buyer','01712345601','Dhaka',100000,100000,'shipped','cod',?,?)`, [`RET-${sequence}`, ids.buyer, reseller ? ids.reseller : null, reseller ? 20000 : 0]);
    const productId = vendor ? ids.vendorProduct : ids.ownProduct;
    const item = await db.execute("INSERT INTO order_items (order_id,product_id,vendor_id,product_name,unit_price_paisa,qty,line_total_paisa) VALUES (?,?,?,'Product',50000,2,100000)", [order.insertId, productId, vendor ? ids.vendor : null]);
    await db.execute('INSERT INTO order_price_snapshots(order_item_id,vendor_id,reseller_id,quantity,customer_unit_price_paisa,vendor_entitlement_unit_paisa,reseller_margin_unit_paisa,marketplace_revenue_unit_paisa) VALUES(?,?,?,2,50000,?,?,?)',
      [item.insertId, vendor ? ids.vendor : null, reseller ? ids.reseller : null, vendor ? 40000 : 0, reseller ? 10000 : 0, vendor ? 10000 : 0]);
    let subOrderId = null;
    if (vendor) {
      const sub = await db.execute("INSERT INTO vendor_sub_orders(order_id,vendor_id,vendor_order_no,status,vendor_entitlement_paisa,marketplace_fee_paisa,net_payable_paisa) VALUES(?,?,?,'in_transit',80000,20000,80000)", [order.insertId, ids.vendor, `RET-${sequence}-V`]);
      subOrderId = sub.insertId;
      await db.execute('INSERT INTO vendor_sub_order_items(vendor_sub_order_id,order_item_id,quantity) VALUES(?,?,2)', [subOrderId, item.insertId]);
    }
    return { id: Number(order.insertId), itemId: Number(item.insertId), subOrderId };
  }

  async function deliver(order) {
    if (order.subOrderId) {
      await db.execute("UPDATE vendor_sub_orders SET status='delivered',delivered_at=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 30 DAY) WHERE id=?", [order.subOrderId]);
      await withTransaction((tx) => settlement.recordPendingSettlementTx(tx, order.subOrderId, actor));
      await db.execute("UPDATE orders SET payment_status='paid' WHERE id=?", [order.id]);
    }
    await phase08.transitionOrder(order.id, 'delivered', 'Delivered in test', actor, `deliver-${order.id}-key`);
  }

  async function askReturn(order, qty) {
    return fileReturn(ids.buyer, order.id, { claimType: 'damaged', reason: 'Broken on arrival', items: [{ orderItemId: order.itemId, qty }] });
  }
  async function finishReturn(request, options = {}) {
    await d7.decideReturn(request.id, 'approved', 'Looks right', actor);
    const [line] = await d7.listReturnItems(request.id);
    await d7.inspectReturnItem(request.id, line.id, 'damaged', actor, options);
    return line;
  }
  const noSaleFee = () => db.execute("INSERT INTO settings(setting_key,setting_value) VALUES('reseller_bonus_config','{\"saleFeeBps\":[0,0,0,0]}') ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value)");
  const release = () => settlement.processMaturedSettlements({ returnWindowDays: 0 });
  // Delivery holds an affiliate commission; this makes the hold pass so the commission reaches the balance.
  const matureAffiliate = async (orderId) => {
    await db.execute('UPDATE affiliate_commissions SET delivered_at=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 30 DAY) WHERE order_id=?', [orderId]);
    await require('../src/services/affiliateService').releaseMaturedCommissions();
  };
  const ageDelivery = (id) => db.execute('UPDATE order_status_history SET created_at=DATE_SUB(created_at,INTERVAL 1 DAY) WHERE order_id=?', [id]);

  before(async () => {
    const pool = getPool();
    db = createQueryClient(pool);
    await resetDisposableMysqlDatabase(pool);
    const category = await db.execute("INSERT INTO categories (name_bn,name_en,slug,status) VALUES ('পরীক্ষা','Test','return-test',1)");
    ids.vendor = (await db.execute("INSERT INTO vendors (shop_name,owner_name,phone,password_hash,status,lifecycle_status) VALUES ('Return Vendor','V','01711110001','x',1,'active')")).insertId;
    ids.reseller = (await db.execute("INSERT INTO resellers (name,shop_name,phone,password_hash,status,verified) VALUES ('R','Return Reseller','01711110002','x',1,1)")).insertId;
    ids.buyer = (await db.execute("INSERT INTO customers (name,phone,password_hash,status) VALUES ('Buyer','01712345601','x',1)")).insertId;
    ids.referrer = (await db.execute("INSERT INTO customers (name,phone,password_hash,status) VALUES ('Referrer','01712345602','x',1)")).insertId;
    ids.affiliate = (await db.execute("INSERT INTO affiliates (affiliate_code,name,phone,password_hash) VALUES ('AFFRET','A','01711110003','x')")).insertId;
    const product = async (sku, vendorId) => (await db.execute("INSERT INTO products (sku,slug,name_bn,name_en,category_id,vendor_id,regular_price_paisa,sale_price_paisa,stock_on_hand,approval_status,status,is_returnable) VALUES (?,?,'পণ্য','Product',?,?,50000,50000,50,'approved',1,1)", [sku, sku.toLowerCase(), category.insertId, vendorId])).insertId;
    ids.ownProduct = await product('RET-OWN', null);
    ids.vendorProduct = await product('RET-VEN', ids.vendor);
    await db.execute("INSERT INTO settings(setting_key,setting_value) VALUES('referral_min_order_paisa','80000') ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value)");
  });
  after(async () => { if (MYSQL_HOST) await closePool(); });

  test('vendor money is not released before the return time is over, even when the commerce setting is zero', async () => {
    await db.execute("INSERT INTO settings(setting_key,setting_value) VALUES('d7_default_return_days','1') ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value)");
    const days = await settlement.releaseWaitDays(0);
    assert.equal(days, 1);
    assert.equal(await settlement.releaseWaitDays(5), 5);
    const order = await makeOrder({ vendor: true });
    await deliver(order);
    await db.execute('UPDATE vendor_sub_orders SET delivered_at=UTC_TIMESTAMP() WHERE id=?', [order.subOrderId]);
    const status = () => num("SELECT COUNT(*) FROM vendor_transactions WHERE idempotency_key=?", [`settle:vendor:${order.subOrderId}`]);
    const preview = async () => (await commerce.previewMaturedSettlements(days)).length;
    await settlement.processMaturedSettlements({ returnWindowDays: days });
    assert.equal(await status(), 0, 'just delivered');
    // The parcel is old, but the whole order was delivered only now.
    await db.execute('UPDATE vendor_sub_orders SET delivered_at=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 3 DAY) WHERE id=?', [order.subOrderId]);
    await settlement.processMaturedSettlements({ returnWindowDays: days });
    assert.equal(await status(), 0, 'the buyer can still return');
    assert.equal(await preview(), 0);
    await ageDelivery(order.id);
    assert.equal(await preview(), 1);
    await settlement.processMaturedSettlements({ returnWindowDays: days });
    assert.equal(await status(), 1, 'released once the return time is over');
    // Leave the shared vendor wallet empty for the tests below.
    await db.execute('UPDATE vendor_wallets SET pending_settlement=0,available_balance=0 WHERE vendor_id=?', [ids.vendor]);
    await db.execute('UPDATE vendors SET balance_paisa=0 WHERE id=?', [ids.vendor]);
  });

  test('vendor money waits while a return is open, then only the kept units are released', async () => {
    const order = await makeOrder({ vendor: true });
    await deliver(order);
    assert.deepEqual(await vendorWallet(), [80000, 0, 0]);
    const request = await askReturn(order, 1);
    await release();
    assert.deepEqual(await vendorWallet(), [80000, 0, 0], 'held while the return is open');
    await finishReturn(request);
    assert.deepEqual(await vendorWallet(), [40000, 0, 0]);
    assert.equal(await orderStatus(order.id), 'delivered', 'partly returned order goes back to delivered');
    await release();
    await release();
    assert.deepEqual(await vendorWallet(), [0, 40000, 40000]);

    // 300 taka of it is already paid out, then the second unit comes back.
    await db.execute('UPDATE vendor_wallets SET available_balance=10000 WHERE vendor_id=?', [ids.vendor]);
    await db.execute('UPDATE vendors SET balance_paisa=10000 WHERE id=?', [ids.vendor]);
    const second = await askReturn(order, 1);
    const line = await finishReturn(second);
    assert.equal(await orderStatus(order.id), 'returned');
    assert.deepEqual(await vendorWallet(), [0, -30000, -30000]);
    await assert.rejects(() => d7.inspectReturnItem(second.id, line.id, 'damaged', actor));
    await release();
    assert.deepEqual(await vendorWallet(), [0, -30000, -30000], 'nothing is taken or released twice');

    assert.equal(await dues.getDuePaisa('vendor', ids.vendor), 30000);
    assert.ok((await dues.listDues()).some((row) => row.type === 'vendor' && Number(row.due_paisa) === 30000));
    const paid = { type: 'vendor', id: ids.vendor, amountTaka: '200', reference: 'bKash TRX-1', requestKey: 'due-key-0000001' };
    await assert.rejects(() => dues.recordRecovery({ ...paid, amountTaka: '400' }, actor), /বকেয়ার চেয়ে বেশি/);
    await dues.recordRecovery(paid, actor);
    assert.equal((await dues.recordRecovery(paid, actor)).replayed, true);
    assert.deepEqual(await vendorWallet(), [0, -10000, -10000]);
  });

  test('a return before release leaves later settlement able to finish, even for all units', async () => {
    await db.execute('UPDATE vendor_wallets SET available_balance=0 WHERE vendor_id=?', [ids.vendor]);
    await db.execute('UPDATE vendors SET balance_paisa=0 WHERE id=?', [ids.vendor]);
    const gone = await makeOrder({ vendor: true });
    await deliver(gone);
    await finishReturn(await askReturn(gone, 2));
    const kept = await makeOrder({ vendor: true });
    await deliver(kept);
    await release();
    assert.deepEqual(await vendorWallet(), [0, 80000, 80000]);
  });

  test('affiliate commission and referral reward are taken back', async () => {
    const order = await makeOrder();
    await db.execute("INSERT INTO affiliate_commissions(affiliate_id,order_id,tier,sale_amount_paisa,rate_bps,commission_paisa,status) VALUES(?,?,1,100000,500,5000,'pending')", [ids.affiliate, order.id]);
    await db.execute('UPDATE affiliates SET pending_balance_paisa=5000 WHERE id=?', [ids.affiliate]);
    await db.execute("INSERT INTO referral_rewards(referral_code,referrer_type,referrer_id,order_id,order_amount_paisa,reward_paisa,status) VALUES('MT-RET','customer',?,?,100000,5000,'pending')", [ids.referrer, order.id]);
    await deliver(order);
    await matureAffiliate(order.id);
    const affiliate = () => one('SELECT balance_paisa,lifetime_earnings_paisa FROM affiliates WHERE id=?', [ids.affiliate]).then((r) => [Number(r.balance_paisa), Number(r.lifetime_earnings_paisa)]);
    const referrerBalance = () => num('SELECT balance_paisa FROM customer_wallets WHERE customer_id=?', [ids.referrer]);
    assert.deepEqual(await affiliate(), [5000, 5000]);
    assert.equal(await referrerBalance(), 5000);
    await db.execute('UPDATE customer_wallets SET balance_paisa=1000 WHERE customer_id=?', [ids.referrer]);

    await finishReturn(await askReturn(order, 1));
    assert.deepEqual(await affiliate(), [2500, 2500], 'half of the goods came back');
    assert.equal(await referrerBalance(), -4000, 'kept value is below the referral minimum');
    assert.equal(await dues.getDuePaisa('customer', ids.referrer), 4000);
    await finishReturn(await askReturn(order, 1));
    assert.deepEqual(await affiliate(), [0, 0]);
    assert.equal(await referrerBalance(), -4000, 'the reward is taken once');
    assert.equal((await one('SELECT status FROM referral_rewards WHERE order_id=?', [order.id])).status, 'reversed');

    await dues.recordRecovery({ type: 'customer', id: ids.referrer, amountTaka: '40', reference: 'cash', requestKey: 'due-key-0000002' }, actor);
    assert.equal(await referrerBalance(), 0);
  });

  test('a pending commission is reduced and an affiliate in debt cannot be paid', async () => {
    const order = await makeOrder();
    await db.execute("INSERT INTO affiliate_commissions(affiliate_id,order_id,tier,sale_amount_paisa,rate_bps,commission_paisa,status) VALUES(?,?,1,100000,500,5000,'pending')", [ids.affiliate, order.id]);
    await db.execute('UPDATE affiliates SET pending_balance_paisa=5000,balance_paisa=0 WHERE id=?', [ids.affiliate]);
    await finishReturn(await askReturn(order, 1));
    assert.equal(await orderStatus(order.id), 'shipped');
    assert.equal(await num('SELECT pending_balance_paisa FROM affiliates WHERE id=?', [ids.affiliate]), 2500);
    await phase08.transitionOrder(order.id, 'delivered', 'Delivered in test', actor, `deliver-${order.id}-key`);
    await matureAffiliate(order.id);
    assert.equal(await num('SELECT balance_paisa FROM affiliates WHERE id=?', [ids.affiliate]), 2500);

    await db.execute('UPDATE affiliates SET balance_paisa=-100 WHERE id=?', [ids.affiliate]);
    const withdrawal = await db.execute("INSERT INTO affiliate_withdrawals(affiliate_id,amount_paisa,payout_method,payout_account,status) VALUES(?,50000,'bKash','01700000000','pending')", [ids.affiliate]);
    await assert.rejects(() => affiliateAdmin.decideWithdrawal(withdrawal.insertId, 'approve', 'TRX-9', actor), /বকেয়া/);
  });

  test('reseller earning on our own product follows the units that are kept', async () => {
    await db.execute("INSERT INTO settings(setting_key,setting_value) VALUES('d7_default_return_days','30') ON DUPLICATE KEY UPDATE setting_value='30'");
    await noSaleFee();
    const partly = await makeOrder({ reseller: true });
    await deliver(partly);
    await finishReturn(await askReturn(partly, 1));
    assert.equal(await orderStatus(partly.id), 'delivered');
    await settlement.confirmResellerOrderPayment({ orderId: partly.id, reference: 'COD-1', actor });
    await ageDelivery(partly.id);
    const listed = (await settlement.listOwnProductResellerEarnings({ returnWindowDays: 0 })).find((row) => Number(row.order_id) === partly.id);
    assert.deepEqual([Number(listed.amount_paisa), Number(listed.has_open_claim)], [10000, 0]);
    await release();
    assert.equal(await resellerAvailable(), 10000);

    const paidOut = await makeOrder({ reseller: true });
    await deliver(paidOut);
    await settlement.confirmResellerOrderPayment({ orderId: paidOut.id, reference: 'COD-2', actor });
    await ageDelivery(paidOut.id);
    await release();
    assert.equal(await resellerAvailable(), 30000);
    await finishReturn(await askReturn(paidOut, 2));
    assert.equal(await resellerAvailable(), 10000, 'a released earning is taken from the balance');

    const unpaid = await makeOrder({ reseller: true });
    await deliver(unpaid);
    await finishReturn(await askReturn(unpaid, 2));
    await release();
    assert.equal(await resellerAvailable(), 10000);
    assert.equal((await one('SELECT status FROM reseller_financial_ledger WHERE order_id=?', [unpaid.id])).status, 'cancelled');
  });

  test('the administrator can keep the reseller money, with a reason', async () => {
    await noSaleFee();
    const order = await makeOrder({ reseller: true });
    await deliver(order);
    const request = await askReturn(order, 2);
    await d7.decideReturn(request.id, 'approved', 'Courier broke it', actor);
    const [line] = await d7.listReturnItems(request.id);
    await assert.rejects(() => d7.inspectReturnItem(request.id, line.id, 'damaged', actor, { keepPartnerMoney: true, keepReason: '' }));
    await d7.inspectReturnItem(request.id, line.id, 'damaged', actor, { keepPartnerMoney: true, keepReason: 'Courier damage' });
    const timeline = await require('../src/repositories/customerRepository').getOrderSelfServiceDetails(ids.buyer, order.id);
    assert.ok(timeline.returnEvents.length > 0);
    assert.ok(!timeline.returnEvents.some((event) => event.to_status === 'partner_waived'), 'the buyer must not see the internal waiver');
    await ageDelivery(order.id);
    const before = await resellerAvailable();
    await release();
    assert.equal(await resellerAvailable(), before + 20000);
  });

  test('the sale fee is kept from the reseller profit when it is released', async () => {
    await db.execute("INSERT INTO settings(setting_key,setting_value) VALUES('reseller_bonus_config','{\"saleFeeEnabled\":true}') ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value)");
    const order = await makeOrder({ reseller: true });
    await deliver(order);
    await settlement.confirmResellerOrderPayment({ orderId: order.id, reference: 'COD-FEE', actor });
    await ageDelivery(order.id);
    await release();
    const tx = await one("SELECT amount_paisa,metadata_json FROM partner_transactions WHERE idempotency_key=?", [`settle:reseller-order:${order.id}`]);
    assert.deepEqual([Number(tx.amount_paisa), (typeof tx.metadata_json === 'string' ? JSON.parse(tx.metadata_json) : tx.metadata_json).feePaisa], [17000, 3000], '15% of ৳200 profit is kept');
  });

  test('a rejected return puts the order back and does not block the money', async () => {
    const order = await makeOrder({ vendor: true });
    await deliver(order);
    const request = await askReturn(order, 1);
    assert.equal(await orderStatus(order.id), 'return_requested');
    const preview = async () => (await commerce.previewMaturedSettlements(0)).filter((row) => row.partner_type === 'vendor').reduce((sum, row) => sum + Number(row.amount_paisa), 0);
    assert.equal(await preview(), 0);
    await d7.decideReturn(request.id, 'rejected', 'No damage found', actor);
    assert.equal(await orderStatus(order.id), 'delivered');
    assert.equal(await preview(), 80000);
    const before = (await vendorWallet())[1];
    await release();
    assert.equal((await vendorWallet())[1], before + 80000);
  });
});
