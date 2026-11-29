'use strict';

/** The Trusted vendor tag exists only inside a paid and approved subscription period. */
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const MYSQL_HOST = String(process.env.MYSQL_TEST_HOST || '').trim();
const SKIP_REASON = 'SKIPPED locally: no disposable MySQL/MariaDB service; required in exact database CI.';
if (process.env.MYSQL_TEST_REQUIRED === 'true' && !MYSQL_HOST) throw new Error('MYSQL_TEST_REQUIRED=true, but MYSQL_TEST_HOST was not provided.');
process.env.NODE_ENV = 'test'; process.env.LOG_SILENT = 'true';
if (MYSQL_HOST) { process.env.DB_CLIENT = 'mysql'; process.env.DB_HOST = MYSQL_HOST; process.env.DB_PORT = String(process.env.MYSQL_TEST_PORT || 3306); process.env.DB_NAME = process.env.MYSQL_TEST_DB || 'mrtumi_test'; process.env.DB_USER = process.env.MYSQL_TEST_USER || 'mrtumi_test'; process.env.DB_PASSWORD = process.env.MYSQL_TEST_PASSWORD || 'mrtumi_test_pw'; }
const { getPool, createQueryClient, closePool } = require('../src/db/mysqlPool');
const { resetDisposableMysqlDatabase } = require('../scripts/qa/mysql-test-database');
const trust = require('../src/repositories/vendorTrustSubscriptionRepository');
const onboarding = require('../src/repositories/vendorOnboardingRepository');
const portal = require('../src/repositories/vendorPortalRepository');

describe('Trusted vendor subscription', () => {
  let db = null; const suffix = String(Date.now()).slice(-8); let vendor; let other; let category;
  const admin = { type: 'admin', id: null };
  before(async () => {
    if (!MYSQL_HOST) return;
    const pool = getPool(); db = createQueryClient(pool); await resetDisposableMysqlDatabase(pool);
    const make = async (prefix) => Number((await db.execute("INSERT INTO vendors(shop_name,owner_name,phone,password_hash,verified,status,lifecycle_status,trust_level,identity_verified_at) VALUES(?,'Owner',?,'x',1,1,'active','verified',UTC_TIMESTAMP())", [`Trust ${prefix}`, `${prefix}${suffix}`])).insertId);
    vendor = await make('013'); other = await make('014');
    category = (await db.execute("INSERT INTO categories(name_bn,name_en,slug,status) VALUES('বিভাগ','Cat',?,1)", [`trust-${suffix}`])).insertId;
  });
  after(async () => { if (MYSQL_HOST) await closePool(); });

  const level = async (id) => (await db.queryOne('SELECT trust_level FROM vendors WHERE id=?', [id])).trust_level;
  const pay = (id, trx, price = 50000) => trust.submitRequest(id, { payment_method: 'bkash', sender_number: '01712345678', trx_id: trx, price_paisa: price }, { type: 'vendor', id });
  let skuSeq = 0;
  const newProduct = async (id) => {
    const productId = await portal.saveProduct(id, { name: `Item ${(skuSeq += 1)} ${suffix}`, category_id: category, new_price: '100', old_price: '120', wholesale_price: '90', stock: 1 });
    return (await db.queryOne('SELECT approval_status FROM products WHERE id=?', [productId])).approval_status;
  };

  test('nothing can be bought before the admin sets and opens a package', { skip: !MYSQL_HOST ? SKIP_REASON : false }, async () => {
    await assert.rejects(() => pay(vendor, 'TRX100001'), /not open/);
    await trust.savePackage({ price: '500', duration_days: '30' }, admin);
    await assert.rejects(() => pay(vendor, 'TRX100001'), /not open/);
    await trust.savePackage({ price: '500', duration_days: '30', enabled: '1' }, admin);
    assert.deepEqual(await trust.getPackage(), { enabled: true, pricePaisa: 50000, durationDays: 30 });
  });

  test('the tag cannot be given by hand', { skip: !MYSQL_HOST ? SKIP_REASON : false }, async () => {
    await assert.rejects(() => onboarding.setTrustLevel(vendor, 'trusted', admin), /approved subscription/);
    await db.execute("UPDATE vendors SET trust_level='trusted' WHERE id=?", [other]);
    assert.equal(await trust.isTrusted(other), false, 'a stored level alone gives no right');
    assert.equal(await newProduct(other), 'pending');
    await trust.syncExpired();
    assert.equal(await level(other), 'verified');
  });

  test('a payment waits for approval, and one TrxID works once', { skip: !MYSQL_HOST ? SKIP_REASON : false }, async () => {
    await assert.rejects(() => pay(vendor, 'TRX100002', 40000), /price has changed/);
    const request = await pay(vendor, 'trx100002');
    await assert.rejects(() => pay(vendor, 'TRX100003'), /waiting for approval/);
    await assert.rejects(() => pay(other, 'TRX100002'), /already been used/);
    assert.equal(await level(vendor), 'verified');
    assert.equal(await newProduct(vendor), 'pending');
    await assert.rejects(() => trust.reject(request.id, 'no', admin), /at least 5/);
    await trust.reject(request.id, 'Money not received', admin);
    // A rejected TrxID may be sent again after the mistake is corrected.
    const again = await pay(vendor, 'TRX100002');
    await trust.approve(again.id, admin);
    await assert.rejects(() => trust.approve(again.id, admin), /already been decided/);
    assert.equal(await level(vendor), 'trusted');
    assert.equal(await trust.isTrusted(vendor), true);
    assert.equal(await newProduct(vendor), 'approved');
    await assert.rejects(() => onboarding.setTrustLevel(vendor, 'verified', admin), /running Trusted subscription/);
  });

  test('a renewal starts after the running period', { skip: !MYSQL_HOST ? SKIP_REASON : false }, async () => {
    const renewal = await pay(vendor, 'TRX100004');
    await trust.approve(renewal.id, admin);
    const rows = await db.queryAll("SELECT starts_at,ends_at,TIMESTAMPDIFF(DAY,starts_at,ends_at) AS days FROM vendor_trust_subscriptions WHERE vendor_id=? AND status='approved' ORDER BY id", [vendor]);
    assert.equal(String(rows[1].starts_at), String(rows[0].ends_at));
    assert.deepEqual(rows.map((r) => Number(r.days)), [30, 30]);
    const view = await trust.getVendorView(vendor);
    assert.deepEqual([view.trusted, view.eligible, view.pending], [true, true, null]);
    assert.equal(String(view.activeUntil), String(rows[1].ends_at));
  });

  test('the tag ends by itself and the admin can stop it early', { skip: !MYSQL_HOST ? SKIP_REASON : false }, async () => {
    await db.execute("UPDATE vendor_trust_subscriptions SET starts_at=starts_at-INTERVAL 90 DAY, ends_at=ends_at-INTERVAL 90 DAY WHERE vendor_id=? AND status='approved'", [vendor]);
    assert.equal(await trust.isTrusted(vendor), false);
    assert.equal(await newProduct(vendor), 'pending');
    assert.equal(await trust.syncExpired(), 1);
    assert.equal(await level(vendor), 'verified');

    const third = await pay(vendor, 'TRX100005');
    await trust.approve(third.id, admin);
    assert.equal(await level(vendor), 'trusted');
    await trust.revoke(third.id, 'Broke the marketplace rules', admin);
    assert.equal(await level(vendor), 'verified');
    assert.equal(await trust.isTrusted(vendor), false);
    const list = await trust.listForAdmin();
    assert.equal(list.pending.length, 0);
    assert.equal(await trust.pendingCount(), 0);
  });
});
