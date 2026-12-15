'use strict';

/** Reseller referral, team, target, fee-step status and bonus withdrawal rules. */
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

describe('Reseller bonuses', { skip: !MYSQL_HOST }, () => {
  const { getPool, createQueryClient, closePool } = require('../src/db/mysqlPool');
  const { resetDisposableMysqlDatabase } = require('../scripts/qa/mysql-test-database');
  const bonus = require('../src/repositories/resellerBonusRepository');
  const portal = require('../src/repositories/resellerPortalRepository');
  const regFee = require('../src/repositories/resellerRegFeeRepository');
  const withdrawals = require('../src/repositories/partnerWithdrawalRepository');
  const admin = require('../src/repositories/adminResellerCommerceRepository');
  const actor = { id: null, ip: '127.0.0.1', userAgent: 'test' };
  const password = 'Reseller-Test-2026';
  let db; let category; let product; let seq = 0;

  before(async () => {
    db = createQueryClient(getPool()); await resetDisposableMysqlDatabase(getPool());
    category = (await db.execute("INSERT INTO categories (name_bn,name_en,slug,status) VALUES ('পরীক্ষা','Test','bonus-test',1)")).insertId;
    product = (await db.execute("INSERT INTO products (sku,slug,name_bn,name_en,category_id,regular_price_paisa,sale_price_paisa,stock_on_hand,approval_status,status) VALUES ('BON-1','bon-1','পণ্য','Product',?,100000,100000,500,'approved',1)", [category])).insertId;
  });
  after(async () => { if (MYSQL_HOST) await closePool(); });

  // A delivered, paid reseller order whose delivery was `daysAgo` days ago; platform earns `revenue`.
  async function order(resellerId, { phone, daysAgo = 30, revenue = 10000, paid = true, status = 'delivered' } = {}) {
    seq += 1;
    const customerPhone = phone || `0172000${String(1000 + seq)}`;
    const id = (await db.execute("INSERT INTO orders (invoice_no,reseller_id,customer_name,customer_phone,shipping_address,order_status,payment_status,order_channel) VALUES (?,?,?,?,?,?,?,'reseller')", [`INV-B${seq}`, resellerId, 'Buyer', customerPhone, 'Dhaka', status, paid ? 'paid' : 'unpaid'])).insertId;
    const item = (await db.execute('INSERT INTO order_items (order_id,product_id,product_name,qty,unit_price_paisa,line_total_paisa) VALUES (?,?,?,?,?,?)', [id, product, 'Product', 1, 100000, 100000])).insertId;
    await db.execute("INSERT INTO reseller_order_price_snapshots (order_item_id,pricing_mode,quantity,official_unit_price_paisa,customer_unit_price_paisa,vendor_entitlement_unit_paisa,platform_revenue_paisa,snapshot_json) VALUES (?,'reseller',1,100000,100000,80000,?,'{}')", [item, revenue]);
    await db.execute("INSERT INTO order_status_history (order_id,to_status,created_at) VALUES (?,'delivered',DATE_SUB(UTC_TIMESTAMP(),INTERVAL ? DAY))", [id, daysAgo]);
    return id;
  }
  const reseller = async (n, extra = {}) => portal.register({ name: `R${n}`, phone: `0171100${String(n).padStart(4, '0')}`, password, ...extra });
  // A team leader plus a member: the member's qualified orders earn the leader a team-order bonus.
  const teamOf = async (n) => {
    const leader = await reseller(n);
    await db.execute('UPDATE resellers SET verified=1 WHERE id=?', [leader.id]);
    const team = await bonus.createTeam(leader.id, `Team ${n}`);
    const member = await reseller(n + 1, { team: team.code });
    return { leader, member };
  };
  const settingsForm = (over = {}) => ({ enabled: '1', budget_pct: '50', referral_bonus: '50', target_orders: '3', target_bonus: '30', team_order_bonus: '2', team_target_orders: '3', team_target_bonus: '20', wf_base: '5', wf_silver: '4.5', wf_gold: '4', wf_diamond: '3', ...over });
  let buyerId = null;
  const claim = async (orderId) => {
    if (!buyerId) buyerId = (await db.execute("INSERT INTO customers (name,phone,password_hash,status) VALUES ('Buyer','01712345699','x',1)")).insertId;
    await db.execute("INSERT INTO customer_return_requests (order_id,customer_id,claim_type,reason,status) VALUES (?,?,'return','test','requested')", [orderId, buyerId]);
  };
  const wallet = (id) => db.queryOne('SELECT available_balance,bonus_balance FROM partner_wallets WHERE reseller_id=?', [id]);

  test('bonuses are off until switched on, and the settings are validated', async () => {
    const a = await reseller(1);
    await order(a.id);
    const off = await bonus.runCycle({ actor });
    assert.equal(off.skipped, true);
    await assert.rejects(() => bonus.saveConfig(settingsForm({ budget_pct: '120' }), actor), /বাজেট/);
    await assert.rejects(() => bonus.saveConfig(settingsForm({ wf_gold: '6' }), actor), /স্টেটাসে কমতে/);
    await assert.rejects(() => bonus.saveConfig(settingsForm({ wf_base: '25' }), actor), /২০ শতাংশ/);
    await bonus.saveConfig(settingsForm(), actor);
    assert.equal((await bonus.getConfig()).enabled, true);
  });

  test('a referral link or team link waives the fee; a plain sign-up pays ৳1000', async () => {
    await regFee.saveRegFeeSettings({ enabled: '1', amount_bdt: '1000' }, actor);
    const leader = await reseller(10);
    await db.execute('UPDATE resellers SET verified=1 WHERE id=?', [leader.id]);
    assert.equal(leader.registration_fee_paisa, 100000);
    const { code } = await require('../src/services/referralService').getOrCreateReferralCode('reseller', leader.id);
    const invited = await reseller(11, { ref: code });
    assert.equal(invited.registration_fee_paisa, 0);
    const team = await bonus.createTeam(leader.id, 'Dhaka Stars');
    const member = await reseller(12, { team: team.code });
    assert.equal(member.registration_fee_paisa, 0);
    assert.equal((await db.queryOne('SELECT team_id FROM resellers WHERE id=?', [member.id])).team_id, team.id);
    const plain = await reseller(13, { ref: 'MT-RNOPE-0000', team: 'TNOPE' });
    assert.equal(plain.registration_fee_paisa, 100000);
    await db.execute('UPDATE resellers SET verified=1 WHERE id=?', [member.id]);
    await assert.rejects(() => bonus.createTeam(member.id, 'Second Team'), /সদস্য/);
    await regFee.saveRegFeeSettings({ enabled: '0', amount_bdt: '' }, actor);
  });

  test('only delivered, paid, past-window, never-returned orders earn a bonus', async () => {
    const { leader, member } = await teamOf(20);
    const early = await order(member.id, { daysAgo: 0 });
    const unpaid = await order(member.id, { paid: false });
    const returned = await order(member.id);
    await claim(returned);
    const good1 = await order(member.id);
    const good2 = await order(member.id);
    await bonus.runCycle({ actor });
    const rows = await db.queryAll("SELECT order_id FROM reseller_bonuses WHERE reseller_id=? AND kind='team_order'", [leader.id]);
    const ids = rows.map((x) => Number(x.order_id));
    assert.ok(ids.includes(good1) && ids.includes(good2));
    assert.ok(!ids.includes(early) && !ids.includes(unpaid) && !ids.includes(returned));
  });

  test('a held month earns no bonus until the administrator releases it', async () => {
    const { leader, member } = await teamOf(100);
    const period = (await db.queryOne("SELECT DATE_FORMAT(DATE_SUB(UTC_TIMESTAMP(),INTERVAL 30 DAY),'%Y-%m') AS p")).p;
    await db.execute("INSERT INTO partner_quality_flags (reseller_id,period,return_count,status) VALUES (?,?,3,'forfeited')", [leader.id, period]);
    await order(member.id);
    const paid = async () => Number((await db.queryOne("SELECT COUNT(*) AS n FROM reseller_bonuses WHERE reseller_id=? AND kind='team_order'", [leader.id])).n);
    await bonus.runCycle({ actor });
    assert.equal(await paid(), 0, 'held');
    await db.execute("UPDATE partner_quality_flags SET status='released' WHERE reseller_id=?", [leader.id]);
    await bonus.runCycle({ actor });
    assert.equal(await paid(), 1, 'released');
  });

  test('the monthly budget caps every bonus and an order with no platform income earns nothing', async () => {
    const { leader, member } = await teamOf(30);
    await bonus.saveConfig(settingsForm({ budget_pct: '10', team_order_bonus: '50' }), actor);
    await order(member.id, { revenue: 0 });
    await bonus.runCycle({ actor });
    assert.equal((await db.queryOne('SELECT COUNT(*) AS n FROM reseller_bonuses WHERE reseller_id=?', [leader.id])).n, 0);
    // revenue ৳100 -> 10% = ৳10 budget this month; a ৳50 bonus does not fit.
    await order(member.id, { revenue: 10000 });
    await bonus.runCycle({ actor });
    assert.equal((await db.queryOne('SELECT COUNT(*) AS n FROM reseller_bonuses WHERE reseller_id=?', [leader.id])).n, 0);
    await bonus.saveConfig(settingsForm(), actor);
  });

  test('the referral bonus is paid on the invited reseller\'s first qualified order', async () => {
    const inviter = await reseller(40);
    const invited = await reseller(41, { ref: (await require('../src/services/referralService').getOrCreateReferralCode('reseller', inviter.id)).code });
    await bonus.runCycle({ actor });
    assert.equal((await db.queryOne("SELECT COUNT(*) AS n FROM reseller_bonuses WHERE kind='referral' AND referee_id=?", [invited.id])).n, 0, 'no bonus before an order');
    await order(invited.id, { revenue: 100000 });
    await bonus.runCycle({ actor });
    await bonus.runCycle({ actor });
    const rows = await db.queryAll("SELECT reseller_id,amount_paisa FROM reseller_bonuses WHERE kind='referral' AND referee_id=?", [invited.id]);
    assert.equal(rows.length, 1);
    assert.equal(Number(rows[0].reseller_id), inviter.id);
    assert.equal(Number(rows[0].amount_paisa), 5000);
  });

  test('a team leader earns on member orders; own phone and a fourth order from one phone do not count', async () => {
    const leader = await reseller(50);
    await db.execute('UPDATE resellers SET verified=1 WHERE id=?', [leader.id]);
    const team = await bonus.createTeam(leader.id, 'Team Fifty');
    const member = await reseller(51, { team: team.code });
    const own = await order(member.id, { phone: member.phone });
    const same = [];
    for (let i = 0; i < 4; i += 1) same.push(await order(member.id, { phone: '01733333333', revenue: 100000 }));
    await bonus.runCycle({ actor });
    const lead = await db.queryAll("SELECT order_id FROM reseller_bonuses WHERE reseller_id=? AND kind='team_order'", [leader.id]);
    const ids = lead.map((x) => Number(x.order_id));
    assert.ok(!ids.includes(own), 'own phone is not counted');
    assert.equal(ids.length, 3, 'only three orders per customer phone per month');
  });

  test('bonus money stays apart and cannot be withdrawn alone; with ৳500 earning the bonus comes too', async () => {
    const r = await reseller(60);
    await db.execute('INSERT IGNORE INTO partner_wallets(reseller_id,available_balance,bonus_balance) VALUES(?,?,?)', [r.id, 20000, 15000]);
    await assert.rejects(() => withdrawals.requestResellerWithdrawal(r.id, { amount: '500', accountNumber: '01711111111' }), /৫০০/);
    await db.execute('UPDATE partner_wallets SET available_balance=50000 WHERE reseller_id=?', [r.id]);
    await db.execute('UPDATE resellers SET balance_paisa=50000 WHERE id=?', [r.id]);
    await assert.rejects(() => withdrawals.requestResellerWithdrawal(r.id, { amount: '100', accountNumber: '01711111111' }), /minimum/i);
    await assert.rejects(() => withdrawals.requestResellerWithdrawal(r.id, { amount: '700', accountNumber: '01711111111' }), /মিলিয়েও/);
    const req = await withdrawals.requestResellerWithdrawal(r.id, { amount: '600', accountNumber: '01711111111' });
    const row = await db.queryOne('SELECT amount_paisa,bonus_paisa FROM reseller_transactions WHERE id=?', [req.id]);
    assert.equal(Number(row.amount_paisa), 60000);
    assert.equal(Number(row.bonus_paisa), 10000, 'the part above the earning comes from the bonus');
    const fee = await db.queryOne('SELECT fee_paisa FROM reseller_transactions WHERE id=?', [req.id]);
    assert.equal(Number(fee.fee_paisa), 3000, '5% of ৳600 for a reseller on the Start status');
    await admin.decideWithdrawal({ partnerType: 'reseller', requestId: req.id, decision: 'approve' }, actor);
    const after = await wallet(r.id);
    assert.equal(Number(after.available_balance), 0);
    assert.equal(Number(after.bonus_balance), 5000);
  });

  test('the withdrawal fee falls as the status (profit of the month) rises', async () => {
    const r = await reseller(80);
    assert.equal((await bonus.withdrawFeeFor(r.id)).bps, 500);
    const config = await bonus.getConfig();
    assert.deepEqual(config.withdrawFeeBps, [500, 450, 400, 300]);
    const rel = (key, gross) => db.execute("INSERT INTO partner_transactions(reseller_id,idempotency_key,transaction_type,amount_paisa,balance_bucket,metadata_json) VALUES(?,?,'settlement_release',?,'available',?)", [r.id, key, gross, JSON.stringify({ orderId: 1, grossPaisa: gross, feePaisa: 0, feeBps: 0 })]);
    await rel('wf:1', 299999);
    assert.deepEqual([(await bonus.withdrawFeeFor(r.id)).bps, (await bonus.withdrawFeeFor(r.id)).statusKey], [500, 'start']);
    await rel('wf:2', 1);
    assert.deepEqual([(await bonus.withdrawFeeFor(r.id)).bps, (await bonus.withdrawFeeFor(r.id)).statusKey], [450, 'silver']);
    await rel('wf:3', 500000);
    assert.equal((await bonus.withdrawFeeFor(r.id)).statusKey, 'gold');
    await rel('wf:4', 1200000);
    assert.deepEqual([(await bonus.withdrawFeeFor(r.id)).bps, (await bonus.withdrawFeeFor(r.id)).statusKey], [300, 'diamond']);
  });

  test('a bonus is taken back from the bonus balance when its order is returned later', async () => {
    const { leader, member } = await teamOf(70);
    await bonus.saveConfig(settingsForm({ team_order_bonus: '3' }), actor);
    const id = await order(member.id, { revenue: 100000 });
    await bonus.runCycle({ actor });
    const before = Number((await wallet(leader.id)).bonus_balance);
    assert.equal(before, 300);
    await claim(id);
    const result = await bonus.runCycle({ actor });
    assert.equal(result.reversed >= 1, true);
    assert.equal(Number((await wallet(leader.id)).bonus_balance), 0);
  });

  test('defaults: sale fee steps 15/12/11/10, withdrawal fee 0, no level bonus or cashback', async () => {
    const d = bonus.DEFAULTS;
    assert.deepEqual(d.saleFeeBps, [1500, 1200, 1100, 1000]);
    assert.deepEqual(d.saleSlabLimitsPaisa, [300000, 800000, 2000000]);
    assert.deepEqual(d.withdrawFeeBps, [0, 0, 0, 0]);
    assert.equal(d.levels, undefined);
    await assert.rejects(() => bonus.saveConfig(settingsForm({ sf_base: '10', sf_silver: '12', sf_gold: '10', sf_diamond: '10' }), actor), /বিক্রির ফি/);
    const r = await reseller(90);
    await bonus.saveConfig(settingsForm({ sale_fee_enabled: '1', sf_base: '15', sf_silver: '12', sf_gold: '10', sf_diamond: '10', budget_pct: '100' }), actor);
    assert.deepEqual(await bonus.saleFeeFor(r.id, 20000), { bps: 1500, feePaisa: 3000 });
    // The sale-fee switch is separate from the bonus switch: off means no fee at all.
    await bonus.saveConfig(settingsForm({ enabled: '1', sale_fee_enabled: '0', sf_base: '15', sf_silver: '12', sf_gold: '10', sf_diamond: '10' }), actor);
    assert.deepEqual(await bonus.saleFeeFor(r.id, 20000), { bps: 0, feePaisa: 0 });
    await bonus.saveConfig(settingsForm({ enabled: '0', sale_fee_enabled: '1', sf_base: '15', sf_silver: '12', sf_gold: '10', sf_diamond: '10' }), actor);
    assert.deepEqual(await bonus.saleFeeFor(r.id, 20000), { bps: 1500, feePaisa: 3000 });
  });

  test('sale fee is charged in steps on the month\'s released profit and restarts every month', async () => {
    const L = [300000, 800000, 2000000]; const R = [1500, 1200, 1100, 1000];
    assert.deepEqual(bonus.slabFee(0, 1000000, L, R), { feePaisa: 127000, bps: 1270 });
    assert.deepEqual(bonus.slabFee(0, 2000000, L, R), { feePaisa: 237000, bps: 1185 });
    assert.deepEqual(bonus.slabFee(0, 2500000, L, R), { feePaisa: 287000, bps: 1148 });
    assert.deepEqual(bonus.slabFee(290000, 12000, L, R), { feePaisa: 1740, bps: 1450 });
    assert.deepEqual(bonus.slabFee(0, 0, L, R), { feePaisa: 0, bps: 1500 });
    await bonus.saveConfig(settingsForm({ sale_fee_enabled: '1', sf_base: '15', sf_silver: '12', sf_gold: '11', sf_diamond: '10', sf_limit_1: '3000', sf_limit_2: '8000', sf_limit_3: '20000' }), actor);
    await assert.rejects(() => bonus.saveConfig(settingsForm({ sf_limit_1: '8000', sf_limit_2: '3000', sf_limit_3: '20000' }), actor), /ছোট থেকে বড়/);
    const r = await reseller(91);
    const rel = (key, gross, when) => db.execute("INSERT INTO partner_transactions(reseller_id,idempotency_key,transaction_type,amount_paisa,balance_bucket,metadata_json,created_at) VALUES(?,?,'settlement_release',?,'available',?,"+when+")", [r.id, key, gross, JSON.stringify({ orderId: 1, grossPaisa: gross, feePaisa: 0, feeBps: 0 })]);
    await rel('slab:old', 5000000, "DATE_SUB(UTC_TIMESTAMP(), INTERVAL 40 DAY)");
    assert.deepEqual(await bonus.saleFeeFor(r.id, 20000), { bps: 1500, feePaisa: 3000 });
    await rel('slab:now', 290000, 'UTC_TIMESTAMP()');
    assert.equal(await bonus.monthIncomeReleased(r.id), 290000);
    assert.deepEqual(await bonus.saleFeeFor(r.id, 12000), { bps: 1450, feePaisa: 1740 });
  });
});
