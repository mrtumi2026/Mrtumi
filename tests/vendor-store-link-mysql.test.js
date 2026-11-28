'use strict';

/** Every vendor gets a shop link at mrtumi.com/<name>, and may choose the name at signup. */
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
const onboarding = require('../src/repositories/vendorOnboardingRepository');
const storefront = require('../src/repositories/storefrontRepository');
const geo = require('../src/utils/bangladeshGeo');

describe('Vendor shop link — MySQL', { skip: !MYSQL_HOST && 'SKIPPED locally: MySQL is required in CI' }, () => {
  let db;
  let sequence = 0;
  const documents = { nid_front: 'a.jpg', nid_back: 'b.jpg', trade_license: '', shop_logo: '' };
  function application(extra) {
    sequence += 1;
    return {
      shop_name: 'Rahim Fashion House', owner_name: 'Rahim', phone: `0171100${String(2000 + sequence)}`,
      email: `link${sequence}@example.test`, address: 'Dhanmondi, Dhaka', district: 'Dhaka', upazila: geo.getUpazilas('Dhaka')[0].value,
      business_category: 'Fashion', business_type: 'individual', nid_number: String(1987000000 + sequence),
      password: 'Vendor-Link-2026!', terms_accepted: '1', ...extra,
    };
  }
  const register = (extra) => onboarding.register(application(extra), documents, { pool: getPool() });
  const slugOf = async (id) => (await db.queryOne('SELECT slug FROM vendors WHERE id=?', [id])).slug;

  before(async () => {
    await resetDisposableMysqlDatabase(getPool());
    db = createQueryClient(getPool());
  });
  after(async () => { await closePool(); });

  test('the chosen link name is saved; a taken or invalid name is refused without creating a vendor', async () => {
    const first = await register({ shop_name: 'রহিম ফ্যাশন', store_slug: 'Rahim-Fashion' });
    assert.equal(await slugOf(first.id), 'rahim-fashion');
    await assert.rejects(register({ store_slug: 'rahim-fashion' }), { code: 'CONFLICT' });
    for (const bad of ['admin', 'analytics', 'store-9', 'ab', 'নাম', 'a/b']) {
      await assert.rejects(register({ store_slug: bad }), { code: 'VALIDATION_ERROR' }, bad);
    }
    assert.equal(Number((await db.queryOne('SELECT COUNT(*) AS n FROM vendors')).n), 1);
  });

  test('without a chosen name the link comes from an English shop name, otherwise store-<id>', async () => {
    const english = await register({ shop_name: 'Karim Mart' });
    assert.equal(await slugOf(english.id), 'karim-mart');
    const bangla = await register({ shop_name: 'করিম স্টোর' });
    assert.equal(await slugOf(bangla.id), `store-${bangla.id}`);
  });

  test('the shop page opens only for an approved, active vendor', async () => {
    const vendor = await register({ store_slug: 'open-later' });
    assert.equal(await storefront.getStorefrontVendorStore('open-later', {}, getPool()), null);
    await db.execute("UPDATE vendors SET verified=1,status=1,lifecycle_status='active' WHERE id=?", [vendor.id]);
    const store = await storefront.getStorefrontVendorStore('open-later', {}, getPool());
    assert.equal(store.vendor.slug, 'open-later');
  });

  test('a vendor added by the admin is created active, so the shop link opens at once', () => {
    const source = require('node:fs').readFileSync(require.resolve('../src/routes/adminOperations'), 'utf8');
    const route = source.slice(source.indexOf("router.post('/admin/vendors/create'"), source.indexOf("router.post('/admin/vendors/verify/"));
    assert.match(route, /verified,status,lifecycle_status\) VALUES\(\?,\?,\?,\?,\?,\?,\?,1,1,\\'active\\'\)/);
    assert.match(route, /initialStoreSlug\(tx,shop/);
  });
});
