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
const quota = require('../src/repositories/vendorFraudCheckRepository');
const service = require('../src/services/bdCourierFraudService');
const settings = require('../src/repositories/settingsRepository');

describe('Vendor fraud check limit', () => {
  let db = null; const suffix = String(Date.now()).slice(-6); let counter = 0;
  before(async () => {
    if (!MYSQL_HOST) return;
    const pool = getPool(); db = createQueryClient(pool); await resetDisposableMysqlDatabase(pool);
  });
  after(async () => { if (MYSQL_HOST) await closePool(); });
  const newVendor = async () => { counter += 1; return Number((await db.execute("INSERT INTO vendors (shop_name,owner_name,phone,password_hash,status,lifecycle_status,commission_rate_bps) VALUES (?,'V',?,'x',1,'active',1000)", [`Quota ${suffix} ${counter}`, `0171${suffix}${counter}`])).insertId); };
  const newOrder = async (vendorId) => {
    counter += 1;
    const orderId = Number((await db.execute("INSERT INTO orders (invoice_no,customer_name,customer_phone,shipping_address,order_status,total_paisa) VALUES (?,'B','01700000000','Road 1','pending',10000)", [`Q-${suffix}-${counter}`])).insertId);
    const subOrderId = Number((await db.execute('INSERT INTO vendor_sub_orders (order_id,vendor_id,vendor_order_no) VALUES (?,?,?)', [orderId, vendorId, `Q-${suffix}-${counter}-V`])).insertId);
    return { orderId, subOrderId };
  };
  let serial = 0;
  const nextPhone = () => { serial += 1; return `0180000${String(serial).padStart(4, '0')}`; };
  const spend = async (vendorId) => {
    const hold = await quota.reserveCheck(vendorId, nextPhone());
    return { ...hold, balance: await quota.getBalance(vendorId) };
  };

  test('five free checks, then nothing until an order arrives', { skip: !MYSQL_HOST ? SKIP_REASON : false }, async () => {
    const vendor = await newVendor();
    assert.deepEqual(await quota.getBalance(vendor), { free: 5, fromOrders: 0, total: 5 });
    for (let i = 0; i < 5; i += 1) assert.equal((await spend(vendor)).allowed, true);
    const refused = await spend(vendor);
    assert.deepEqual([refused.allowed, refused.balance.total], [false, 0]);

    await newOrder(vendor);
    assert.deepEqual(await quota.getBalance(vendor), { free: 0, fromOrders: 2, total: 2 });
    assert.equal((await spend(vendor)).allowed, true);
    assert.equal((await spend(vendor)).allowed, true);
    assert.equal((await spend(vendor)).allowed, false);
  });

  test('unused order checks end when the order is finished, and the free ones stay', { skip: !MYSQL_HOST ? SKIP_REASON : false }, async () => {
    const vendor = await newVendor();
    const first = await newOrder(vendor);
    const second = await newOrder(vendor);
    const third = await newOrder(vendor);
    assert.deepEqual(await quota.getBalance(vendor), { free: 5, fromOrders: 6, total: 11 });
    // Order checks go first, because they expire.
    assert.deepEqual((await spend(vendor)).balance, { free: 5, fromOrders: 5, total: 10 });
    await db.execute("UPDATE vendor_sub_orders SET status='delivered' WHERE id=?", [first.subOrderId]);
    assert.deepEqual(await quota.getBalance(vendor), { free: 5, fromOrders: 4, total: 9 });
    await db.execute("UPDATE vendor_sub_orders SET status='cancelled' WHERE id=?", [second.subOrderId]);
    await db.execute("UPDATE orders SET order_status='delivered' WHERE id=?", [third.orderId]);
    assert.deepEqual(await quota.getBalance(vendor), { free: 5, fromOrders: 0, total: 5 });
  });

  test('a released check comes back, and another vendor cannot release it', { skip: !MYSQL_HOST ? SKIP_REASON : false }, async () => {
    const vendor = await newVendor();
    const other = await newVendor();
    const hold = await spend(vendor);
    assert.equal(hold.balance.total, 4);
    await quota.releaseCheck(other, hold.id);
    assert.equal((await quota.getBalance(vendor)).total, 4);
    await quota.releaseCheck(vendor, hold.id);
    assert.equal((await quota.getBalance(vendor)).total, 5);
    await spend(vendor);
    const stored = await db.queryAll('SELECT phone_hash FROM vendor_fraud_check_usage WHERE vendor_id=?', [vendor]);
    assert.ok(stored.every((row) => /^[0-9a-f]{64}$/.test(row.phone_hash)));
  });

  const creditsFor = (vendorId, phone) => ({
    hasCredit: async () => (await quota.getBalance(vendorId)).total > 0,
    reserve: async () => { const hold = await quota.reserveCheck(vendorId, phone); return { allowed: hold.allowed, release: () => quota.releaseCheck(vendorId, hold.id) }; }
  });

  async function withBdCourier(fetchImpl, run) {
    const saved = { fetch: globalThis.fetch, all: settings.getAllSettings };
    settings.getAllSettings = async () => ({ bdcourier_api_key: 'test-key', bdcourier_enabled: '1' });
    globalThis.fetch = fetchImpl;
    try { return await run(); } finally { globalThis.fetch = saved.fetch; settings.getAllSettings = saved.all; }
  }
  const summary = { total_parcel: 4, success_parcel: 3, cancelled_parcel: 1 };
  const working = (log) => async () => { log.push(1); return { ok: true, json: async () => ({ status: 'success', data: { summary } }) }; };
  const broken = async () => ({ ok: false, status: 500, json: async () => ({}) });
  const check = (vendorId, phone) => service.checkPhoneFraud(phone, { forVendor: true, credits: creditsFor(vendorId, phone) });

  test('a check is used only when BD Courier answers', { skip: !MYSQL_HOST ? SKIP_REASON : false }, async () => {
    const vendor = await newVendor();
    const phone = nextPhone();
    const failed = await withBdCourier(broken, () => check(vendor, phone));
    assert.deepEqual([failed.externalState, failed.checkUsed], ['failed', false]);
    assert.equal((await quota.getBalance(vendor)).total, 5);
    const calls = [];
    const answered = await withBdCourier(working(calls), () => check(vendor, phone));
    assert.deepEqual([answered.externalState, answered.checkUsed, calls.length], ['ok', true, 1]);
    assert.equal((await quota.getBalance(vendor)).total, 4);
  });

  test('a saved answer asks BD Courier no more and uses no check, for any vendor, until it expires', { skip: !MYSQL_HOST ? SKIP_REASON : false }, async () => {
    const vendor = await newVendor();
    const other = await newVendor();
    const phone = nextPhone();
    const calls = [];
    await withBdCourier(working(calls), async () => {
      await check(vendor, phone);
      for (const who of [vendor, other]) {
        const again = await check(who, phone);
        assert.deepEqual([again.externalState, again.checkUsed, again.successRate], ['saved', false, 75]);
        assert.ok(Math.abs(Date.now() - again.savedAt.getTime()) < 120000);
      }
      assert.equal((await service.checkPhoneFraud(phone)).externalState, 'saved');
      assert.equal(calls.length, 1);
      assert.equal((await quota.getBalance(vendor)).total, 4);
      assert.equal((await quota.getBalance(other)).total, 5);
      const row = await db.queryOne('SELECT phone_hash, result_json FROM fraud_check_results WHERE phone_hash=?', [quota.hashPhone(phone)]);
      assert.ok(row && !row.result_json.includes(phone));
      await db.execute('UPDATE fraud_check_results SET fetched_at = fetched_at - INTERVAL 8 DAY WHERE phone_hash=?', [quota.hashPhone(phone)]);
      const fresh = await check(vendor, phone);
      assert.deepEqual([fresh.externalState, fresh.checkUsed, calls.length], ['ok', true, 2]);
    });
  });

  test('with no check left BD Courier is not asked, but a saved answer can still be opened', { skip: !MYSQL_HOST ? SKIP_REASON : false }, async () => {
    const vendor = await newVendor();
    const calls = [];
    await withBdCourier(working(calls), async () => {
      const first = nextPhone();
      await check(vendor, first);
      for (let i = 0; i < 4; i += 1) await check(vendor, nextPhone());
      const refused = await check(vendor, nextPhone());
      assert.deepEqual([refused.limitReached, refused.couriers, calls.length], [true, undefined, 5]);
      assert.equal((await check(vendor, first)).externalState, 'saved');
    });
  });

  test('requests that fail at the same moment use nothing', { skip: !MYSQL_HOST ? SKIP_REASON : false }, async () => {
    const vendor = await newVendor();
    await withBdCourier(broken, () => Promise.all(Array.from({ length: 8 }, () => check(vendor, nextPhone()))));
    assert.equal((await quota.getBalance(vendor)).total, 5);
  });

  test('requests sent at the same moment cannot spend more than what is left', { skip: !MYSQL_HOST ? SKIP_REASON : false }, async () => {
    const vendor = await newVendor();
    const results = await Promise.all(Array.from({ length: 12 }, () => spend(vendor)));
    assert.equal(results.filter((result) => result.allowed).length, 5);
    assert.equal(Number((await db.queryOne('SELECT COUNT(*) AS n FROM vendor_fraud_check_usage WHERE vendor_id=?', [vendor])).n), 5);
  });
});
