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
const portal = require('../src/repositories/vendorPortalRepository');
const adminCatalog = require('../src/repositories/adminCatalogRepository');
const review = require('../src/repositories/vendorProductReview');

describe('A changed vendor product goes back to the admin', () => {
  let db = null; let vendor = null; let trusted = null; let category = null;
  const suffix = String(Date.now()).slice(-8);
  const makeVendor = async (prefix, trust) => (await db.execute("INSERT INTO vendors(shop_name,owner_name,phone,email,password_hash,verified,status,lifecycle_status,trust_level) VALUES(?,'Owner',?,?,'x',1,1,'active',?)", [`Review shop ${prefix} ${suffix}`, `${prefix}${suffix}222`, `review-${prefix}-${suffix}@example.invalid`, trust])).insertId;
  const base = () => ({ name: `Honey ${suffix}`, category_id: category, old_price: '120', new_price: '100.50', wholesale_price: '0', description: 'Pure honey\r\nfrom Sundarban', unit_label: '500 g' });
  const row = (id) => db.queryOne('SELECT status,approval_status FROM products WHERE id=?', [id]);
  const state = async (id) => { const r = await row(id); return `${r.approval_status}:${Number(r.status)}`; };
  const approve = (id, options) => adminCatalog.approvePendingVendorProduct(id, {}, options);

  before(async () => {
    if (!MYSQL_HOST) return;
    const pool = getPool(); db = createQueryClient(pool); await resetDisposableMysqlDatabase(pool);
    category = (await db.execute('INSERT INTO categories(name_bn,name_en,slug,status) VALUES(?,?,?,1)', ['রিভিউ', 'Review', `review-${suffix}`])).insertId;
    vendor = await makeVendor('013', 'standard'); trusted = await makeVendor('014', 'trusted');
    await db.execute("INSERT INTO vendor_trust_subscriptions(vendor_id,price_paisa,duration_days,payment_method,sender_number,trx_id,status,starts_at,ends_at) VALUES(?,100,30,'bkash','01712345678',?,'approved',UTC_TIMESTAMP()-INTERVAL 1 DAY,UTC_TIMESTAMP()+INTERVAL 29 DAY)", [trusted, `RV${suffix}`]);
  });
  after(async () => { if (MYSQL_HOST) await closePool(); });

  test('saving without a real change keeps the product live; each content change holds it', { skip: !MYSQL_HOST ? SKIP_REASON : false }, async () => {
    const id = await portal.saveProduct(vendor, { ...base(), stock: 5 });
    assert.equal((await review.listReviewChanges([id])).size, 0, 'a new product is not an edit');
    await approve(id);
    assert.equal(await state(id), 'approved:1');

    const unchanged = await portal.saveProduct(vendor, { ...base(), description: 'Pure honey\nfrom Sundarban' }, { id });
    assert.equal(unchanged.reviewRequired, false);
    await portal.adjustInventory(vendor, id, 9, 'Restock');
    await portal.setProductStatus(vendor, id, 0); await portal.setProductStatus(vendor, id, 1);
    assert.equal(await state(id), 'approved:1');

    for (const change of [{ name: `Honey new ${suffix}` }, { new_price: '99' }, { old_price: '130' }, { wholesale_price: '90' }, { description: 'Different text' }, { unit_label: '1 kg' }, { image_url: '/uploads/custom/new.webp' }, { name_en: 'Honey jar' }]) {
      const saved = await portal.saveProduct(vendor, { ...base(), ...change }, { id });
      assert.equal(saved.reviewRequired, true, JSON.stringify(change));
      assert.equal(await state(id), 'pending:0', JSON.stringify(change));
      const diff = (await review.listReviewChanges([id])).get(id);
      assert.ok(diff.length >= 1, JSON.stringify(change));
      await approve(id);
      assert.equal(await state(id), 'approved:1');
      await portal.saveProduct(vendor, base(), { id });
      // image_url stays when the form sends no new picture
      await approve(id).catch((error) => assert.equal(error.code, 'CONFLICT'));
    }
  });

  test('the admin sees the difference from the last approved version and cannot approve an unseen edit', { skip: !MYSQL_HOST ? SKIP_REASON : false }, async () => {
    const id = await portal.saveProduct(vendor, { ...base(), name: `Ghee ${suffix}`, stock: 2 });
    await approve(id);
    await portal.saveProduct(vendor, { ...base(), name: `Ghee ${suffix}`, new_price: '110' }, { id });
    const seen = (await review.listReviewVersions([id])).get(id);
    await portal.saveProduct(vendor, { ...base(), name: `Ghee ${suffix}`, new_price: '115' }, { id });
    const [change, ...rest] = (await review.listReviewChanges([id])).get(id);
    assert.deepEqual([change.key, change.from, change.to, rest.length], ['sale_price_paisa', '৳100.50', '৳115', 0]);
    await assert.rejects(() => approve(id, { reviewVersion: seen }), { code: 'CONFLICT' });
    assert.equal(await state(id), 'pending:0');

    const summary = await review.pendingSummary();
    assert.ok(summary.edits >= 1 && summary.latest.some((item) => item.id === id && item.isEdit));

    await adminCatalog.rejectPendingVendorProduct(id, 'Price is too high', {});
    await portal.saveProduct(vendor, { ...base(), name: `Ghee ${suffix}`, new_price: '105' }, { id });
    assert.equal((await review.listReviewChanges([id])).get(id)[0].from, '৳100.50', 'still compared with the approved version');
    await approve(id, { reviewVersion: (await review.listReviewVersions([id])).get(id) });
    assert.equal((await review.listReviewChanges([id])).size, 0);
  });

  test('variant changes need approval, variant stock does not, and trusted vendors follow the same rule', { skip: !MYSQL_HOST ? SKIP_REASON : false }, async () => {
    const id = await portal.saveProduct(trusted, { ...base(), name: `Dates ${suffix}`, stock: 2 });
    assert.equal(await state(id), 'approved:1');
    const variant = { variant_sku: `RV-${suffix}`, size_label: '250 g', color_label: '', price_bdt: '60', stock_on_hand: 4 };
    const variantId = await portal.saveVariant(trusted, id, variant);
    assert.equal(await state(id), 'pending:0');
    assert.equal((await review.listReviewChanges([id])).get(id)[0].en, 'New variant');
    await approve(id);
    await portal.saveVariant(trusted, id, { ...variant, stock_on_hand: 12 }, { variantId });
    await portal.saveVariant(trusted, id, { ...variant, stock_on_hand: 12, status: '0' }, { variantId });
    assert.equal(await state(id), 'approved:1');
    await portal.saveVariant(trusted, id, { ...variant, price_bdt: '75', stock_on_hand: 12 }, { variantId });
    assert.equal(await state(id), 'pending:0');
    assert.match((await review.listReviewChanges([id])).get(id)[0].to, /৳75/);
    await approve(id);
    await portal.saveProduct(trusted, { ...base(), name: `Dates ${suffix}`, new_price: '90' }, { id });
    assert.equal(await state(id), 'pending:0');
  });
});
