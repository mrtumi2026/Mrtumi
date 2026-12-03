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
const home = require('../src/repositories/homePageRepository');
const storefront = require('../src/repositories/storefrontRepository');
const skip = { skip: !MYSQL_HOST ? SKIP_REASON : false };

test('the shop row puts the admin\'s shops first, then newest and best-selling by turns', () => {
  const now = Date.parse('2026-12-01T00:00:00Z');
  const shop = (id, daysOld, sold) => ({ id, created_at: new Date(now - daysOld * 86400000), sold_total: sold, product_count: 1 });
  const shops = [shop(1, 400, 900), shop(2, 300, 500), shop(3, 2, 0), shop(4, 100, 1), shop(5, 1, 0), shop(6, 200, 2)];
  assert.deepEqual(home.arrangeShops(shops, [], now).map((s) => s.id), [5, 1, 3, 2, 4, 6]);
  const pinned = home.arrangeShops(shops, [6, 99, 2], now, 4);
  assert.deepEqual(pinned.map((s) => s.id), [6, 2, 5, 1]);
  assert.deepEqual(pinned.map((s) => s.is_new), [false, false, true, false]);
});

test('large sections follow the admin and never pass six', () => {
  const cats = Array.from({ length: 9 }, (_, i) => ({ id: i + 1, front_view: i !== 0, product_count: i === 4 ? 0 : 3 }));
  assert.deepEqual(home.arrangeSections(cats).map((c) => c.id), [2, 3, 4, 6, 7, 8]);
  assert.deepEqual(home.arrangeSections(cats, [9, 1, 5]).map((c) => c.id), [9, 1]);
});

describe('Home page choices with the database', () => {
  let db = null; let pool = null; const vendors = []; let category = 0;
  const makeProduct = async (vendorId, n, stock = 5) => {
    const sku = `HOME-${vendorId || 'own'}-${n}`;
    await db.execute(
      "INSERT INTO products (sku,slug,name_bn,name_en,category_id,vendor_id,sale_price_paisa,regular_price_paisa,stock_on_hand,vendor_stock_on_hand,status,approval_status) VALUES (?,?,?,?,?,?,10000,10000,?,?,1,'approved')",
      [sku, sku.toLowerCase(), sku, sku, category, vendorId, vendorId ? 0 : stock, vendorId ? stock : 0]
    );
  };
  before(async () => {
    if (!MYSQL_HOST) return;
    pool = getPool(); db = createQueryClient(pool); await resetDisposableMysqlDatabase(pool);
    category = Number((await db.execute("INSERT INTO categories (name_bn,name_en,slug,status,front_view) VALUES ('হোম পরীক্ষা','Home test','home-test',1,1)")).insertId);
    for (let v = 0; v < 8; v += 1) {
      const id = Number((await db.execute("INSERT INTO vendors (shop_name,owner_name,phone,password_hash,slug,status,verified,lifecycle_status,store_status,commission_rate_bps) VALUES (?,'O',?,'x',?,1,1,'active',1,1000)", [`Shop ${v}`, `0182000000${v}`, `home-shop-${v}`])).insertId);
      vendors.push(id);
      for (let n = 0; n < (v === 0 ? 30 : 4); n += 1) await makeProduct(id, n);
    }
  });
  after(async () => { if (MYSQL_HOST) await closePool(); });

  const load = async (settings = {}, nowMs = Date.parse('2026-12-01T06:00:00Z')) =>
    storefront.getHomepageData({ locale: 'bn', siteSettings: settings, nowMs }, pool, { db: { client: 'mysql' } });

  test('24 products, one per shop before any second, the same all day and reshuffled next day', skip, async () => {
    const today = await load();
    const ids = today.allProducts.map((p) => p.id);
    assert.equal(ids.length, 24);
    assert.equal(new Set(ids).size, 24);
    const shops = (await db.queryAll('SELECT id,vendor_id FROM products')).reduce((map, row) => map.set(Number(row.id), Number(row.vendor_id || 0)), new Map());
    const firstRound = new Set(ids.slice(0, new Set(ids.map((id) => shops.get(id))).size).map((id) => shops.get(id)));
    assert.ok(vendors.every((id) => firstRound.has(id)), 'every shop appears before any shop repeats');
    const perShop = ids.reduce((map, id) => map.set(shops.get(id), (map.get(shops.get(id)) || 0) + 1), new Map());
    assert.ok(perShop.get(vendors[0]) <= 3, 'the shop with 30 products does not fill the page');
    assert.deepEqual((await load({}, Date.parse('2026-12-01T17:59:00Z'))).allProducts.map((p) => p.id), ids);
    assert.notDeepEqual((await load({}, Date.parse('2026-12-01T18:01:00Z'))).allProducts.map((p) => p.id), ids, 'a new Bangladesh day starts at 18:00 UTC');
    assert.equal(today.shopRow.length, 8);
  });

  test('the admin choices are checked, saved and used', skip, async () => {
    const shown = { shown_shop_ids: vendors.join(','), shown_category_ids: String(category) };
    await assert.rejects(home.saveChoices({ ...shown, pick_mode: 'selected' }), /অন্তত একটি/);
    await assert.rejects(home.saveChoices({ ...shown, pick_mode: 'all', [`shop_position_${vendors[1]}`]: '-2' }), /ক্রমের ঘরে/);
    await home.saveChoices({ ...shown, pick_mode: 'selected', pick_vendor: [String(vendors[1]), String(vendors[2])], [`shop_position_${vendors[4]}`]: '1', [`shop_position_${vendors[3]}`]: '2', [`section_${category}`]: '1' });
    const rows = await db.queryAll("SELECT setting_key,setting_value FROM settings WHERE setting_key LIKE 'home\\_%'");
    const settings = Object.fromEntries(rows.map((r) => [r.setting_key, r.setting_value]));
    const data = await load(settings);
    const allowed = new Set([vendors[1], vendors[2]]);
    const owners = await db.queryAll(`SELECT vendor_id FROM products WHERE id IN (${data.allProducts.map((p) => p.id).join(',')})`);
    assert.equal(data.allProducts.length, 8);
    assert.ok(owners.every((row) => allowed.has(Number(row.vendor_id))));
    assert.deepEqual(data.shopRow.slice(0, 2).map((s) => s.id), [vendors[4], vendors[3]]);
    assert.deepEqual(data.categorySections.map((s) => s.category.id), [category]);
    const admin = await storefront.getHomePageAdminData();
    assert.equal(admin.pickAll, false);
    assert.equal(admin.shops[0].id, vendors[4]);
  });

  test('a stopped shop leaves the home page, and a choice with nothing to sell falls back to everyone', skip, async () => {
    await db.execute('UPDATE vendors SET status=0 WHERE id=?', [vendors[1]]);
    const data = await load({ [home.KEYS.pickVendors]: String(vendors[1]) });
    assert.equal(data.allProducts.length, 24);
    assert.ok(!data.shopRow.some((s) => s.id === vendors[1]));
  });

  test('the middle banner appears only when one is uploaded, and a product always has related products', skip, async () => {
    assert.equal((await load()).middleBanner, null);
    await db.execute("INSERT INTO banners (title,position,image_url,link_url,sort_order,status) VALUES ('Mid','home_mid','/uploads/custom/mid.jpg','/hot-deals',1,1)");
    assert.equal((await load()).middleBanner.link, '/hot-deals');
    assert.equal((await load()).flashBanner, null);
    await db.execute("INSERT INTO banners (title,position,image_url,link_url,sort_order,status) VALUES ('F','after_flash','/uploads/custom/f.jpg','/flash-sales',1,1),('Y','after_foryou','/uploads/custom/y.jpg','/all-products',1,1)");
    const withAll = await load();
    assert.equal(withAll.flashBanner.link, '/flash-sales');
    assert.equal(withAll.forYouBanner.link, '/all-products');
    const lonely = Number((await db.execute("INSERT INTO categories (name_bn,name_en,slug,status) VALUES ('একা','Lonely','lonely-test',1)")).insertId);
    const product = await db.queryOne('SELECT id,vendor_id FROM products WHERE vendor_id=? LIMIT 1', [vendors[2]]);
    await db.execute('UPDATE products SET category_id=? WHERE id=?', [lonely, product.id]);
    const detail = await storefront.getStorefrontProductDetail(String(product.id), { locale: 'bn' }, pool, { db: { client: 'mysql' } });
    assert.equal(detail.relatedProducts.length, 12);
    assert.ok(!detail.relatedProducts.some((p) => p.id === Number(product.id)));
    assert.deepEqual(detail.relatedProducts.slice(0, 3).map((p) => Number(p.vendor_id)), [vendors[2], vendors[2], vendors[2]], 'the same shop comes first when the category has nothing else');
  });
});
