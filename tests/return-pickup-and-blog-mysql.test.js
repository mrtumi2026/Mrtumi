'use strict';

/** Return collection and fees, vendor hand-back, and vendor blog posts with review. */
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
const { getPool, createQueryClient, closePool } = require('../src/db/mysqlPool');
const { resetDisposableMysqlDatabase } = require('../scripts/qa/mysql-test-database');
const phase08 = require('../src/repositories/phase08Repository');
const d7 = require('../src/repositories/d7Repository');
const logistics = require('../src/repositories/returnLogisticsRepository');
const blogs = require('../src/repositories/adminBlogRepository');
const storefront = require('../src/repositories/storefrontRepository');

describe('Return collection, vendor hand-back and vendor blog — MySQL', { skip: !MYSQL_HOST && 'SKIPPED locally: MySQL is required in CI' }, () => {
  let db;
  const ids = {};
  let sequence = 0;
  const actor = { id: null, ip: '203.0.113.9', userAgent: 'test' };
  const config = { db: { client: 'mysql' } };
  const one = (sql, params = []) => db.queryOne(sql, params);
  const num = async (sql, params = []) => Number(Object.values((await one(sql, params)) || { v: 0 })[0]);
  const vendorAvailable = () => num('SELECT COALESCE(MAX(available_balance),0) FROM vendor_wallets WHERE vendor_id=?', [ids.vendor]);
  const vendorStock = () => num('SELECT vendor_stock_on_hand FROM products WHERE id=?', [ids.vendorProduct]);
  const warehouseStock = () => num('SELECT stock_on_hand FROM products WHERE id=?', [ids.ownProduct]);

  // A delivered, fully paid order: two units at 500 taka and 60 taka delivery.
  async function makeOrder({ vendor = false } = {}) {
    sequence += 1;
    const order = await db.execute(`INSERT INTO orders (invoice_no,customer_id,customer_name,customer_phone,shipping_address,subtotal_paisa,shipping_paisa,total_paisa,order_status,payment_method)
      VALUES (?,?,'Buyer','01712345602','Dhaka',100000,6000,106000,'shipped','cod')`, [`PICK-${sequence}`, ids.buyer]);
    const item = await db.execute("INSERT INTO order_items (order_id,product_id,vendor_id,product_name,unit_price_paisa,qty,line_total_paisa) VALUES (?,?,?,'Product',50000,2,100000)",
      [order.insertId, vendor ? ids.vendorProduct : ids.ownProduct, vendor ? ids.vendor : null]);
    await db.execute('INSERT INTO order_price_snapshots(order_item_id,vendor_id,reseller_id,quantity,customer_unit_price_paisa,vendor_entitlement_unit_paisa,reseller_margin_unit_paisa,marketplace_revenue_unit_paisa) VALUES(?,?,NULL,2,50000,?,0,?)',
      [item.insertId, vendor ? ids.vendor : null, vendor ? 40000 : 0, vendor ? 10000 : 0]);
    await phase08.transitionOrder(order.insertId, 'delivered', 'Delivered in test', actor, `pick-deliver-${sequence}-key`);
    await db.execute("UPDATE orders SET payment_status='paid',paid_paisa=total_paisa WHERE id=?", [order.insertId]);
    return { id: Number(order.insertId), itemId: Number(item.insertId) };
  }
  const ask = (order, claimType, qty = 2) => fileReturn(ids.buyer, order.id, { claimType, reason: 'Please take it back', items: [{ orderItemId: order.itemId, qty }] });
  const askLive = (order, claimType, qty = 2) => d7.requestReturn(ids.buyer, order.id, { claimType, reason: 'Please take it back', items: [{ orderItemId: order.itemId, qty }] });
  const approve = (request, plan) => d7.decideReturn(request.id, 'approved', 'Accepted', actor, plan);
  async function inspect(request, disposition) {
    const [line] = await d7.listReturnItems(request.id);
    await d7.inspectReturnItem(request.id, line.id, disposition, actor);
    return Number(line.id);
  }
  const refund = (order, paisa, tag) => phase08.requestRefund(order.id, paisa, 'Return refund', `pick-${tag}-${order.id}`, actor);

  before(async () => {
    await resetDisposableMysqlDatabase(getPool());
    db = createQueryClient(getPool());
    ids.buyer = (await db.execute("INSERT INTO customers(name,phone,password_hash,status) VALUES('Buyer','01712345602','x',1)")).insertId;
    const vendor = async (n) => (await db.execute("INSERT INTO vendors(shop_name,owner_name,phone,email,password_hash,status,lifecycle_status,slug) VALUES(?,'Owner',?,?,'x',1,'active',?)", [`Shop ${n}`, `0181234560${n}`, `v${n}@example.test`, `shop-${n}`])).insertId;
    ids.vendor = await vendor(1);
    ids.otherVendor = await vendor(2);
    const category = await db.execute("INSERT INTO categories(name_bn,name_en,slug,status) VALUES('ক','C','pick-cat',1)");
    const product = async (sku, vendorId) => (await db.execute("INSERT INTO products (sku,slug,name_bn,name_en,category_id,vendor_id,regular_price_paisa,sale_price_paisa,stock_on_hand,vendor_stock_on_hand,approval_status,status,is_returnable) VALUES (?,?,'পণ্য','Product',?,?,50000,50000,50,50,'approved',1,1)", [sku, sku.toLowerCase(), category.insertId, vendorId])).insertId;
    ids.ownProduct = await product('PICK-OWN', null);
    ids.vendorProduct = await product('PICK-VEN', ids.vendor);
  });
  after(async () => { await closePool(); });

  test('change of mind: the customer fee and first delivery charge are not refunded', async () => {
    const order = await makeOrder();
    // New change-of-mind requests are no longer accepted, but an older one can still be in the queue.
    await assert.rejects(() => askLive(order, 'standard'), /এখন নেওয়া হয় না/);
    await assert.rejects(() => askLive(order, 'damaged'), /ডেলিভারি নেওয়ার পর রিটার্ন বা অভিযোগ নেওয়া হয় না/);
    const request = await ask(order, 'damaged');
    await db.execute("UPDATE customer_return_requests SET claim_type='standard' WHERE id=?", [request.id]);
    await assert.rejects(() => approve(request, { pickupMethod: 'courier', feePayer: 'vendor', costTaka: '80' }), /ভেন্ডর/);
    await assert.rejects(() => approve(request, { pickupMethod: 'courier', costTaka: '' }), /কুরিয়ার খরচ/);
    await approve(request, { pickupMethod: 'courier', courier: 'Pathao', tracking: 'T-1', costTaka: '80' });
    const row = await one('SELECT fee_payer,pickup_cost_paisa,pickup_tracking FROM customer_return_requests WHERE id=?', [request.id]);
    assert.deepEqual([row.fee_payer, Number(row.pickup_cost_paisa), row.pickup_tracking], ['customer', 8000, 'T-1']);
    // The fee told to the customer may go down but not up.
    await assert.rejects(() => logistics.updatePickup(request.id, { pickupMethod: 'courier', feePayer: 'customer', costTaka: '90' }, actor), /বাড়ানো যাবে না/);
    const stock = await warehouseStock();
    await inspect(request, 'restock');
    assert.equal(await warehouseStock(), stock + 2);
    // Paid 1060: 60 delivery and 80 return fee stay.
    await assert.rejects(() => refund(order, 92001, 'over'), /not refunded/);
    await refund(order, 92000, 'exact');
    assert.equal((await phase08.listWalletRefundDue()).some((r) => Number(r.id) === order.id), false);
  });

  test('justified complaint on vendor goods: vendor pays, and stock returns only when collected', async () => {
    const order = await makeOrder({ vendor: true });
    const request = await ask(order, 'damaged');
    await assert.rejects(() => approve(request, { pickupMethod: 'courier', feePayer: 'customer', costTaka: '80' }), /মত বদল/);
    await approve(request, { pickupMethod: 'courier' });
    await logistics.updatePickup(request.id, { pickupMethod: 'courier', feePayer: 'vendor', costTaka: '75.50', courier: 'Steadfast' }, actor);
    const before = await vendorAvailable();
    const stock = await vendorStock();
    const lineId = await inspect(request, 'restock');
    assert.equal(await vendorStock(), stock, 'not yet in the vendor stock');
    const charge = await one("SELECT amount_paisa FROM vendor_transactions WHERE vendor_id=? AND idempotency_key=?", [ids.vendor, `return-charge:${request.id}`]);
    assert.equal(Number(charge.amount_paisa), -7550);
    assert.ok(await vendorAvailable() <= before - 7550);
    assert.equal(await logistics.vendorWaitingCount(ids.vendor), 1);
    await assert.rejects(() => logistics.recordHandback(lineId, 'collected', { by: 'vendor', vendorId: ids.otherVendor }), /not found/);
    assert.equal((await logistics.listVendorReturns(ids.otherVendor)).length, 0);
    await logistics.recordHandback(lineId, 'problem', { by: 'vendor', vendorId: ids.vendor, note: 'Box is open' });
    assert.equal((await logistics.adminAttentionCounts()).problems, 1);
    const results = await Promise.allSettled([
      logistics.recordHandback(lineId, 'collected', { by: 'vendor', vendorId: ids.vendor }),
      logistics.recordHandback(lineId, 'collected', { by: 'admin', actor }),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(await vendorStock(), stock + 2, 'added exactly once');
    // A justified complaint: the customer keeps the delivery charge too, so the whole order comes back.
    await assert.rejects(() => refund(order, 106001, 'over'), /exceeds the remaining/);
    await refund(order, 106000, 'exact');
  });

  test('a customer who sends a faulty item is paid the courier cost once', async () => {
    const order = await makeOrder();
    const request = await ask(order, 'wrong', 1);
    await approve(request, { pickupMethod: 'customer_send', costTaka: '100' });
    const wallet = () => num('SELECT COALESCE(MAX(balance_paisa),0) FROM customer_wallets WHERE customer_id=?', [ids.buyer]);
    const start = await wallet();
    await inspect(request, 'damaged');
    assert.equal(await wallet(), start + 10000);
    assert.equal(await num("SELECT COUNT(*) FROM customer_wallet_transactions WHERE tx_type='return_cost'"), 1);
  });

  test('a missing item cannot be put back into stock', async () => {
    const order = await makeOrder({ vendor: true });
    const request = await ask(order, 'missing', 1);
    await approve(request, {});
    await assert.rejects(() => inspect(request, 'restock'), /স্টকে/);
    await inspect(request, 'disposal');
    assert.equal(await num('SELECT COUNT(*) FROM customer_return_items WHERE return_request_id=? AND handback_status<>?', [request.id, '']), 0);
  });

  test('vendor posts wait for approval, keep their link on edit, and publish directly when approval is off', async () => {
    const post = { title: 'Eid offer', content: 'Ten percent off', product_id: String(ids.vendorProduct), image: 'https://evil.example/x.png' };
    const first = await blogs.saveVendorBlog(ids.vendor, post);
    assert.equal(first.reviewRequired, true);
    assert.equal(await storefront.getBlogBySlug(first.slug, {}, getPool(), config), null);
    assert.equal(await blogs.pendingBlogCount(), 1);
    assert.equal((await one('SELECT image_url FROM blogs WHERE id=?', [first.id])).image_url, '/uploads/banner/banner-1.jpg');
    await assert.rejects(() => blogs.saveVendorBlog(ids.otherVendor, post, { id: first.id }), /not found/);
    await assert.rejects(() => blogs.getVendorBlog(ids.otherVendor, first.id), /not found/);
    await assert.rejects(() => blogs.saveVendorBlog(ids.otherVendor, post), /নিজের অনুমোদিত পণ্য/);
    await blogs.reviewBlog(first.id, 'approve', '', actor);
    const live = await storefront.getBlogBySlug(first.slug, {}, getPool(), config);
    assert.equal(live.blog.author, 'Shop 1');
    assert.equal(live.blog.storeUrl, '/shop-1');
    // An edit with approval on is checked again, on the same link.
    const edited = await blogs.saveVendorBlog(ids.vendor, { ...post, title: 'Eid offer changed' }, { id: first.id });
    assert.deepEqual([edited.slug, edited.reviewRequired], [first.slug, true]);
    assert.equal(await storefront.getBlogBySlug(first.slug, {}, getPool(), config), null);
    await blogs.setVendorApproval(false, actor);
    const direct = await blogs.saveVendorBlog(ids.vendor, { ...post, title: 'New arrival' });
    assert.equal(direct.reviewRequired, false);
    assert.ok(await storefront.getBlogBySlug(direct.slug, {}, getPool(), config));
    // A hidden post does not come back just because the vendor edits it.
    await blogs.reviewBlog(direct.id, 'hide', 'Wrong price', actor);
    assert.equal((await blogs.saveVendorBlog(ids.vendor, post, { id: direct.id })).reviewRequired, true);
    await blogs.reviewBlog(direct.id, 'approve', '', actor);
    // A stopped shop's posts leave the site.
    await db.execute("UPDATE vendors SET lifecycle_status='suspended' WHERE id=?", [ids.vendor]);
    assert.equal(await storefront.getBlogBySlug(direct.slug, {}, getPool(), config), null);
    assert.equal((await storefront.listBlogs({}, getPool(), config)).total, 0);
    await db.execute("UPDATE vendors SET lifecycle_status='active' WHERE id=?", [ids.vendor]);
  });

  test('the admin edits a post without changing its link', async () => {
    const created = await blogs.createBlog({ title: 'Buying guide', content: 'Old text' }, actor);
    const updated = await blogs.updateBlog(created.id, { title: 'Buying guide 2', content: 'New text', image: '/uploads/custom/a.png' }, actor);
    assert.equal(updated.slug, created.slug);
    assert.equal((await storefront.getBlogBySlug(created.slug, {}, getPool(), config)).blog.title, 'Buying guide 2');
    await assert.rejects(() => blogs.updateBlog(created.id, { title: 'x', content: 'y', image: 'javascript:alert(1)' }, actor), /ছবির/);
  });
});
