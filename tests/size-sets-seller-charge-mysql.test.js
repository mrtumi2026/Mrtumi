'use strict';

/** Size sets, the easy product form, per-seller delivery charge, return photos/video and the refund share. */
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const MYSQL_HOST = String(process.env.MYSQL_TEST_HOST || '').trim();
const SKIP_REASON = 'SKIPPED locally: no disposable MySQL/MariaDB service; required in exact database CI.';
if (process.env.MYSQL_TEST_REQUIRED === 'true' && !MYSQL_HOST) throw new Error('MYSQL_TEST_REQUIRED=true, but MYSQL_TEST_HOST was not provided.');
process.env.NODE_ENV = 'test'; process.env.LOG_SILENT = 'true';
if (MYSQL_HOST) { process.env.DB_CLIENT = 'mysql'; process.env.DB_HOST = MYSQL_HOST; process.env.DB_PORT = String(process.env.MYSQL_TEST_PORT || 3306); process.env.DB_NAME = process.env.MYSQL_TEST_DB || 'mrtumi_test'; process.env.DB_USER = process.env.MYSQL_TEST_USER || 'mrtumi_test'; process.env.DB_PASSWORD = process.env.MYSQL_TEST_PASSWORD || 'mrtumi_test_pw'; }
const { getPool, createQueryClient, closePool } = require('../src/db/mysqlPool');
const { resetDisposableMysqlDatabase } = require('../scripts/qa/mysql-test-database');
const checkout = require('../src/repositories/checkoutRepository');
const sizeSets = require('../src/repositories/sizeSetRepository');
const phase06 = require('../src/repositories/phase06Repository');

describe('Size sets, seller delivery charge and return evidence', () => {
  let db = null; const suffix = String(Date.now()).slice(-8); let zoneId; let seq = 0;
  const vendors = []; const vendorProducts = []; let ownProduct;
  before(async () => {
    if (!MYSQL_HOST) return;
    const pool = getPool(); db = createQueryClient(pool); await resetDisposableMysqlDatabase(pool);
    ownProduct = (await db.execute("INSERT INTO products(sku,name_bn,name_en,slug,sale_price_paisa,regular_price_paisa,stock_on_hand,status,approval_status) VALUES(?,'নিজের','Own',?,10000,10000,50,1,'approved')", [`SC-O-${suffix}`, `sc-own-${suffix}`])).insertId;
    for (let n = 1; n <= 2; n += 1) {
      const vid = (await db.execute("INSERT INTO vendors(shop_name,owner_name,phone,password_hash,verified,status,lifecycle_status) VALUES(?,'Owner',?,'x',1,1,'active')", [`Shop ${n}`, `017${suffix}${n}`])).insertId;
      vendors.push(vid);
      vendorProducts.push((await db.execute("INSERT INTO products(sku,name_bn,name_en,slug,vendor_id,sale_price_paisa,regular_price_paisa,vendor_stock_on_hand,status,approval_status) VALUES(?,'ভেন্ডর','Vendor',?,?,20000,20000,50,1,'approved')", [`SC-V${n}-${suffix}`, `sc-v${n}-${suffix}`, vid])).insertId);
    }
    zoneId = (await db.execute("INSERT INTO delivery_locations(division,district,upazila,delivery_charge_paisa,status) VALUES('Dhaka',?,'Test',6000,1)", [`Sc-${suffix}`])).insertId;
    await db.execute("UPDATE payment_gateways SET status=1,is_active=1 WHERE code='cod'");
  });
  after(async () => { if (MYSQL_HOST) await closePool(); });
  const skip = !MYSQL_HOST ? SKIP_REASON : false;
  const place = (cart, phone = '01712345671') => checkout.createOrder({ customer_name: 'Charge Test', phone, address: 'House 1, Test Road', delivery_location_id: zoneId, payment_method: 'cod' }, { locale: 'en', requestKey: `sc-${(seq += 1)}-${suffix}`, cart });

  test('migration seeds the six size sets and the product columns exist', { skip }, async () => {
    const sets = await sizeSets.listSets();
    assert.equal(sets.length, 6);
    const kids = sets.find((s) => s.name_en.startsWith('Kids'));
    assert.deepEqual(kids.items.map((i) => i.label), ['1-2Y', '3-4Y', '5-6Y', '7-8Y', '9-10Y']);
    assert.equal(sets.find((s) => s.name_en === 'No size').items.length, 0);
    await db.queryOne('SELECT size_set_id,size_chart_json FROM products LIMIT 1');
    await db.queryOne('SELECT supplier_sku FROM product_variants LIMIT 1');
  });

  test('a new set can be made, edited and hidden; hiding keeps what products already hold', { skip }, async () => {
    const created = await sizeSets.saveSet({ name_bn: 'জুতা', name_en: 'Shoes', items: '39 | 25 cm\n40 | 25.5 cm\n41' });
    let set = await sizeSets.getSet(created.id);
    assert.deepEqual(set.items.map((i) => [i.label, i.measure]), [['39', '25 cm'], ['40', '25.5 cm'], ['41', '']]);
    await sizeSets.saveSet({ id: created.id, name_bn: 'জুতা', name_en: 'Shoes', items: '39\n40\n41\n42' });
    set = await sizeSets.getSet(created.id);
    assert.equal(set.items.length, 4);
    await assert.rejects(() => sizeSets.saveSet({ name_bn: 'ডুপ', name_en: 'Shoes', items: 'A' }), /আগেই আছে/);
    await assert.rejects(() => sizeSets.saveSet({ name_bn: 'ভুল', name_en: 'Dup size', items: 'M\nm' }), /দুইবার/);
    await sizeSets.archiveSet(created.id);
    assert.equal((await sizeSets.listSets()).some((s) => Number(s.id) === Number(created.id)), false);
  });

  test('a sub-category default wins over the category default', { skip }, async () => {
    const adults = (await sizeSets.listSets()).find((s) => s.name_en.startsWith('Adults'));
    const kids = (await sizeSets.listSets()).find((s) => s.name_en.startsWith('Kids'));
    const cat = (await db.execute("INSERT INTO categories(name_bn,name_en,slug,status) VALUES('পোশাক','Clothes',?,1)", [`clothes-${suffix}`])).insertId;
    const sub = (await db.execute("INSERT INTO subcategories(category_id,name_bn,name_en,slug,status) VALUES(?,'বাচ্চা','Kids',?,1)", [cat, `kids-${suffix}`])).insertId;
    assert.equal(await sizeSets.defaultSetFor(cat, sub), null);
    await sizeSets.setDefault('category', cat, adults.id);
    assert.equal(await sizeSets.defaultSetFor(cat, sub), Number(adults.id));
    await sizeSets.setDefault('subcategory', sub, kids.id);
    assert.equal(await sizeSets.defaultSetFor(cat, sub), Number(kids.id));
    await sizeSets.setDefault('subcategory', sub, '');
    assert.equal(await sizeSets.defaultSetFor(cat, sub), Number(adults.id));
  });

  test('the easy form saves colour x size options with supplier SKU, a chart, and a draft stays hidden until published', { skip }, async () => {
    const input = { sku: `EZ-${suffix}`, name_bn: 'টি-শার্ট', name_en: 'Tee', regular_price_bdt: '500', sale_price_bdt: '500', cost_price_bdt: '300', is_returnable: '1', product_type: 'clothing',
      sell_mode: 'options', variant_size: ['M', 'L', 'M', 'L'], variant_color: ['Pink', 'Pink', 'Blue', 'Blue'], variant_price: ['', '', '', ''], variant_stock: ['5', '5', '5', '2'],
      variant_supplier_sku: ['33873', '', '44001', ''], size_chart: 'M | Chest 38\nL | Chest 40', save_as_draft: '1',
      variant_photos: { 0: '/uploads/custom/pink.jpg', 2: '/uploads/custom/blue.jpg' } };
    const made = await phase06.createProduct(input, { id: null });
    const row = await db.queryOne('SELECT status,approval_status,product_type,size_chart_json FROM products WHERE id=?', [made.id]);
    assert.deepEqual([Number(row.status), row.approval_status, row.product_type], [0, 'draft', 'clothing']);
    assert.equal(JSON.parse(row.size_chart_json).length, 2);
    const variants = await db.queryAll('SELECT size_label,color_label,supplier_sku,image_url,stock_on_hand FROM product_variants WHERE product_id=? ORDER BY id', [made.id]);
    assert.equal(variants.length, 4);
    assert.deepEqual(variants.map((v) => v.supplier_sku), ['33873', '33873', '44001', '44001']);
    assert.deepEqual(variants.map((v) => v.image_url), ['/uploads/custom/pink.jpg', '/uploads/custom/pink.jpg', '/uploads/custom/blue.jpg', '/uploads/custom/blue.jpg']);
    assert.equal((await phase06.listDraftProducts()).some((d) => Number(d.id) === Number(made.id)), true);
    await phase06.publishDraftProduct(made.id, { id: null });
    const after = await db.queryOne('SELECT status,approval_status FROM products WHERE id=?', [made.id]);
    assert.deepEqual([Number(after.status), after.approval_status], [1, 'approved']);
    await assert.rejects(() => phase06.publishDraftProduct(made.id, { id: null }), /ড্রাফট নয়/);
  });

  test('an in-house product with options shows the total of its options as stock (SB- bug)', { skip }, async () => {
    const made = await phase06.createProduct({ sku: `SB-${suffix}`, name_bn: 'বাগ', name_en: 'Bug', regular_price_bdt: '100', sale_price_bdt: '100', cost_price_bdt: '60', is_returnable: '1',
      sell_mode: 'options', variant_size: ['S', 'M'], variant_color: ['', ''], variant_price: ['', ''], variant_stock: ['7', '3'] }, { id: null });
    const page = await phase06.listInventoryPage({ q: `SB-${suffix}` });
    const row = page.rows.find((r) => Number(r.id) === Number(made.id));
    assert.deepEqual([Number(row.stock_on_hand), Number(row.warehouse_available), Number(row.option_count)], [10, 10, 2]);
    const list = (await phase06.listProducts()).find((r) => Number(r.id) === Number(made.id));
    assert.equal(Number(list.stock_on_hand), 10);
    const low = await phase06.listInventoryPage({ q: `SB-${suffix}`, filter: 'low' });
    assert.equal(low.rows.length, 0);
  });

  test('the supplier SKU of the chosen option is kept on the order line', { skip }, async () => {
    const made = await phase06.createProduct({ sku: `SK-${suffix}`, name_bn: 'শার্ট', name_en: 'Shirt', regular_price_bdt: '400', sale_price_bdt: '400', cost_price_bdt: '250', is_returnable: '1',
      sell_mode: 'options', variant_size: ['M'], variant_color: ['Pink (33873)'], variant_price: [''], variant_stock: ['5'], variant_supplier_sku: ['SUP-77'] }, { id: null });
    const v = await db.queryOne('SELECT id FROM product_variants WHERE product_id=?', [made.id]);
    const order = await place([{ product_id: made.id, variant_id: Number(v.id), qty: 1 }], '01712345690');
    const line = await db.queryOne('SELECT supplier_sku,color_label FROM order_items WHERE order_id=?', [order.id]);
    assert.equal(line.supplier_sku, 'SUP-77');
  });

  test('an option can carry its own buying and reseller price; blank keeps the product price', { skip }, async () => {
    const { priceResellerUnit } = require('../src/services/resellerOffer');
    const made = await phase06.createProduct({ sku: `VP-${suffix}`, name_bn: 'প্যান্ট', name_en: 'Pants', regular_price_bdt: '1000', sale_price_bdt: '1000', cost_price_bdt: '600', is_returnable: '1',
      sell_mode: 'options', variant_size: ['M', 'L'], variant_color: ['Red', 'Red'], variant_price: ['', ''], variant_stock: ['5', '5'],
      variant_cost: ['', '700'], variant_reseller_price: ['', '850'] }, { id: null });
    const rows = await db.queryAll('SELECT size_label,cost_price_paisa,reseller_price_paisa FROM product_variants WHERE product_id=? ORDER BY id', [made.id]);
    assert.deepEqual(rows.map((r) => [r.size_label, r.cost_price_paisa === null ? null : Number(r.cost_price_paisa), r.reseller_price_paisa === null ? null : Number(r.reseller_price_paisa)]),
      [['M', null, null], ['L', 70000, 85000]]);
    const settings = { official_price_mode_enabled: 1, reseller_price_mode_enabled: 1, platform_fee_type: 'fixed', platform_fee_paisa: 0, minimum_price_paisa: null, maximum_price_paisa: null };
    const product = { vendor_id: null, regular_price_paisa: 100000, sale_price_paisa: 100000, reseller_mode: 'price', reseller_price_paisa: 80000 };
    const plain = priceResellerUnit({ product, variant: { price_paisa: 100000, reseller_price_paisa: null }, settings, mode: 'reseller_price', quantity: 1, sellingUnitPricePaisa: 100000 });
    const own = priceResellerUnit({ product, variant: { price_paisa: 100000, reseller_price_paisa: 85000 }, settings, mode: 'reseller_price', quantity: 1, sellingUnitPricePaisa: 100000 });
    assert.equal(plain.basePaisa, 80000);
    assert.equal(own.basePaisa, 85000);
    // the cost frozen on an order follows the chosen option
    const costOf = async (variantRow, phone) => {
      const order = await place([{ product_id: made.id, variant_id: Number(variantRow.id), qty: 1 }], phone);
      return Number((await db.queryOne('SELECT unit_cost_paisa FROM order_items WHERE order_id=?', [order.id])).unit_cost_paisa);
    };
    const [m, l] = await db.queryAll('SELECT id FROM product_variants WHERE product_id=? ORDER BY id', [made.id]);
    assert.equal(await costOf(m, '01712345691'), 60000);
    assert.equal(await costOf(l, '01712345692'), 70000);
    await assert.rejects(async () => require('../src/utils/productVariantsInput').readNewVariants({ sell_mode: 'options', variant_size: ['M'], variant_color: [''], variant_price: [''], variant_stock: ['1'], variant_reseller_price: ['2000'] }, 100000), /রিসেলার দাম/);
  });

  test('delivery charge is counted once per seller', { skip }, async () => {
    const one = await place([{ product_id: ownProduct, qty: 1 }], '01712345672');
    const oneRow = await db.queryOne('SELECT shipping_paisa,total_paisa FROM orders WHERE id=?', [one.id]);
    assert.equal(Number(oneRow.shipping_paisa), 6000);
    const sameShop = await place([{ product_id: vendorProducts[0], qty: 2 }], '01712345673');
    assert.equal(Number((await db.queryOne('SELECT shipping_paisa FROM orders WHERE id=?', [sameShop.id])).shipping_paisa), 6000);
    const three = await place([{ product_id: ownProduct, qty: 1 }, { product_id: vendorProducts[0], qty: 1 }, { product_id: vendorProducts[1], qty: 1 }], '01712345674');
    const row = await db.queryOne('SELECT shipping_paisa,total_paisa,subtotal_paisa FROM orders WHERE id=?', [three.id]);
    assert.equal(Number(row.shipping_paisa), 18000);
    assert.equal(Number(row.total_paisa), Number(row.subtotal_paisa) + 18000);
    const subs = await db.queryAll('SELECT vendor_id,cod_due_paisa FROM vendor_sub_orders WHERE order_id=? ORDER BY vendor_id', [three.id]);
    assert.deepEqual(subs.map((s) => Number(s.cod_due_paisa)), [20000 + 6000, 20000 + 6000]);
    const quote = await checkout.quoteCart([{ product_id: ownProduct, qty: 1 }, { product_id: vendorProducts[0], qty: 1 }, { product_id: vendorProducts[1], qty: 1 }]);
    assert.equal(quote.sellerCount, 3);
  });

  test('a return can carry up to 3 photos and 1 video; extra or fake files are refused', { skip }, async () => {
    const evidence = require('../src/middleware/customerReturnEvidence');
    const dir = evidence.resolveEvidenceDir(); fs.mkdirSync(dir, { recursive: true });
    const make = (name, bytes) => { const file = path.join(dir, name); fs.writeFileSync(file, bytes); return file; };
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000001e221bc330000000049454e44ae426082', 'hex');
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypmp42'), Buffer.alloc(40)]);
    const f1 = make(`t1-${suffix}.png`, png); const v = make(`t2-${suffix}.mp4`, mp4);
    const ok = evidence.evidenceKeys({ files: { evidence: [{ fieldname: 'evidence', path: f1, originalname: 'a.png' }], evidence_video: [{ fieldname: 'evidence_video', path: v, originalname: 'a.mp4' }] } });
    assert.match(ok, /^return-evidence\/[A-Za-z0-9-]+\.png,return-evidence\/[A-Za-z0-9-]+\.mp4$/);
    assert.deepEqual(evidence.splitKeys(ok).map(evidence.isVideoKey), [false, true]);
    assert.ok(evidence.resolveEvidencePath(evidence.splitKeys(ok)[1]));
    const fake = make(`t3-${suffix}.mp4`, Buffer.from('this is not a video at all, just text'));
    assert.throws(() => evidence.evidenceKeys({ files: { evidence_video: [{ fieldname: 'evidence_video', path: fake, originalname: 'x.mp4' }] } }), /MP4, WebM or MOV/);
    const big = make(`t4-${suffix}.mp4`, Buffer.concat([mp4, Buffer.alloc(10 * 1024 * 1024)]));
    assert.throws(() => evidence.evidenceKeys({ files: { evidence_video: [{ fieldname: 'evidence_video', path: big, originalname: 'x.mp4' }] } }), /10 MB/);
    for (const f of [f1, v, fake, big]) fs.rmSync(f, { force: true });
  });

  test('the admin sets the refund share (0-100) when approving, and it is stored', { skip }, async () => {
    const d7 = require('../src/repositories/d7Repository');
    const customerId = (await db.execute("INSERT INTO customers(name,phone,password_hash,status) VALUES('Share','01755500001','x',1)")).insertId;
    const orderId = (await db.execute("INSERT INTO orders(invoice_no,customer_id,customer_name,customer_phone,shipping_address,division,district,upazila,shipping_zone,subtotal_paisa,total_paisa,order_status) VALUES(?,?,'Share','01755500001','Addr','Dhaka','Dhaka','X','x',10000,10000,'delivered')", [`RS-${suffix}`, customerId])).insertId;
    const mk = async () => (await db.execute("INSERT INTO customer_return_requests(order_id,customer_id,claim_type,reason,status) VALUES(?,?,'damaged','broken','requested')", [orderId, customerId])).insertId;
    const a = await mk();
    await assert.rejects(() => d7.decideReturn(a, 'approved', 'okay fine', { id: null }, { pickupMethod: 'own_rider', feePayer: 'company', refundPercent: '150' }), /০ থেকে ১০০/);
    await assert.rejects(() => d7.decideReturn(a, 'approved', 'okay fine', { id: null }, { pickupMethod: 'own_rider', feePayer: 'company', refundPercent: '12.5' }), /০ থেকে ১০০/);
    await d7.decideReturn(a, 'approved', 'okay fine', { id: null }, { pickupMethod: 'own_rider', feePayer: 'company', refundPercent: '40' });
    assert.equal(Number((await db.queryOne('SELECT refund_percent AS p FROM customer_return_requests WHERE id=?', [a])).p), 40);
    const b = await mk();
    await d7.decideReturn(b, 'approved', 'okay fine', { id: null }, { pickupMethod: 'own_rider', feePayer: 'company' });
    assert.equal(Number((await db.queryOne('SELECT refund_percent AS p FROM customer_return_requests WHERE id=?', [b])).p), 100);
    const list = (await d7.listReturns('')).find((r) => Number(r.id) === Number(a));
    assert.equal(Number(list.refund_percent), 40);
  });
});
