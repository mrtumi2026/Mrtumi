'use strict';

/** The admin pages for size sets and the easy product form, the colour-then-size picker, and the secrets kept off the shop page. */
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const MYSQL_HOST = String(process.env.MYSQL_TEST_HOST || '').trim();
const SKIP_REASON = 'SKIPPED locally: no disposable MySQL/MariaDB service; required in exact database CI.';
if (process.env.MYSQL_TEST_REQUIRED === 'true' && !MYSQL_HOST) throw new Error('MYSQL_TEST_REQUIRED=true, but MYSQL_TEST_HOST was not provided.');
process.env.NODE_ENV = 'test'; process.env.LOG_SILENT = 'true';
if (MYSQL_HOST) { process.env.DB_CLIENT = 'mysql'; process.env.DB_HOST = MYSQL_HOST; process.env.DB_PORT = String(process.env.MYSQL_TEST_PORT || 3306); process.env.DB_NAME = process.env.MYSQL_TEST_DB || 'mrtumi_test'; process.env.DB_USER = process.env.MYSQL_TEST_USER || 'mrtumi_test'; process.env.DB_PASSWORD = process.env.MYSQL_TEST_PASSWORD || 'mrtumi_test_pw'; }
const { getPool, createQueryClient, closePool } = require('../src/db/mysqlPool');
const { resetDisposableMysqlDatabase } = require('../scripts/qa/mysql-test-database');
const { closeHttpServer } = require('../scripts/qa/demo-e2e-cleanup');
const phase06 = require('../src/repositories/phase06Repository');

describe('Size set pages and the colour-then-size picker', { skip: !MYSQL_HOST && SKIP_REASON }, () => {
  let db; let server; let base; let cookie; let csrf; let productId; let slug; const suffix = String(Date.now()).slice(-8); const password = 'SizeSetPagesPassword!2026';
  const call = async (path, { method = 'GET', body = null, form = null } = {}) => {
    const headers = { accept: 'text/html', cookie };
    if (csrf) headers['x-csrf-token'] = csrf;
    let payload;
    if (form) { headers['content-type'] = 'application/x-www-form-urlencoded'; payload = new URLSearchParams(form).toString(); }
    const res = await fetch(`${base}${path}`, { method, headers, body: payload, redirect: 'manual' });
    return { status: res.status, text: await res.text(), location: res.headers.get('location') };
  };
  before(async () => {
    const pool = getPool(); db = createQueryClient(pool); await resetDisposableMysqlDatabase(pool);
    let role = await db.queryOne("SELECT id FROM roles WHERE slug='super_admin' LIMIT 1");
    if (!role) role = { id: (await db.execute("INSERT INTO roles(name,slug,status) VALUES('Super Admin','super_admin',1)")).insertId };
    const email = `sizeset-${suffix}@example.invalid`;
    await db.execute('INSERT INTO users(role_id,name,email,phone,password_hash,role_label,status) VALUES(?,?,?,?,?,?,1)', [role.id, 'Size admin', email, '01711119999', bcrypt.hashSync(password, 8), 'Staff']);
    const made = await phase06.createProduct({ sku: `PG-${suffix}`, name_bn: 'টি-শার্ট', name_en: 'Page Tee', regular_price_bdt: '500', sale_price_bdt: '500', cost_price_bdt: '300', is_returnable: '1',
      sell_mode: 'options', variant_size: ['M', 'L', 'M', 'L'], variant_color: ['Pink (33873)', 'Pink (33873)', 'Blue', 'Blue'], variant_price: ['', '', '', ''], variant_stock: ['5', '0', '4', '4'],
      variant_supplier_sku: ['', '', 'SUP-SECRET-77', ''], size_chart: 'M | Chest 38 in\nL | Chest 40 in' }, { id: null });
    productId = made.id; slug = (await db.queryOne('SELECT slug FROM products WHERE id=?', [productId])).slug;
    const { startServer } = require('../server');
    server = startServer(0, '127.0.0.1'); await new Promise((resolve) => server.once('listening', resolve)); base = `http://127.0.0.1:${server.address().port}`;
    const loginPage = await fetch(`${base}/admin/login`, { headers: { accept: 'text/html' }, redirect: 'manual' });
    const loginCookie = (loginPage.headers.get('set-cookie') || '').split(';')[0];
    const token = (await (await fetch(`${base}/api/v1/csrf-token`, { headers: { cookie: loginCookie, accept: 'application/json' } })).json()).data.csrfToken;
    const res = await fetch(`${base}/admin/login`, { method: 'POST', headers: { accept: 'text/html', 'content-type': 'application/x-www-form-urlencoded', cookie: loginCookie, 'x-csrf-token': token }, body: new URLSearchParams({ email, password }).toString(), redirect: 'manual' });
    assert.equal(res.status, 302);
    cookie = (res.headers.get('set-cookie') || '').split(';')[0];
    csrf = (await (await fetch(`${base}/api/v1/csrf-token`, { headers: { cookie, accept: 'application/json' } })).json()).data.csrfToken;
  });
  after(async () => { try { if (server) await closeHttpServer(server); } finally { await closePool(); } });

  test('the size sets page lists the six sets and saves a new one', async () => {
    const page = await call('/admin/phase06/size-sets');
    assert.equal(page.status, 200);
    for (const text of ['বাচ্চাদের', 'সাইজ নেই', 'পাঞ্জাবি']) assert.ok(page.text.includes(text), text);
    const saved = await call('/admin/phase06/size-sets', { method: 'POST', form: { _csrf: csrf, name_bn: 'মোজা', name_en: 'Socks', items: 'S | 5-7\nM | 8-10' } });
    assert.equal(saved.status, 302);
    assert.ok((await call('/admin/phase06/size-sets')).text.includes('মোজা'));
  });

  test('the easy product form opens with the four steps', async () => {
    const page = await call('/admin/phase06/easy-product');
    assert.equal(page.status, 200);
    for (const text of ['epDrop', 'epSetPick', 'epCost', 'save_as_draft', 'আরও অপশন', 'পোশাক']) assert.ok(page.text.includes(text), text);
    const json = await call('/admin/phase06/size-sets/for-category?category_id=999');
    assert.equal(json.status, 200); assert.match(json.text, /"setId":null/);
  });

  test('the edit page offers the size chart and quick add; the chart saves', async () => {
    const page = await call(`/admin/phase06/products/${productId}/edit`);
    assert.equal(page.status, 200);
    assert.ok(page.text.includes('Chest 38 in') && page.text.includes('add-sizes'));
    const saved = await call(`/admin/phase06/products/${productId}/size-chart`, { method: 'POST', form: { _csrf: csrf, size_set_id: '', chart: 'M | Chest 39 in\nL | Chest 41 in' } });
    assert.equal(saved.status, 302);
    assert.ok((await call(`/admin/phase06/products/${productId}/edit`)).text.includes('Chest 41 in'));
    const added = await call(`/admin/phase06/products/${productId}/add-sizes`, { method: 'POST', form: { _csrf: csrf, sizes: 'XL, M' } });
    assert.equal(added.status, 302);
    const rows = await db.queryAll('SELECT size_label,color_label,stock_on_hand FROM product_variants WHERE product_id=? ORDER BY id', [productId]);
    assert.equal(rows.length, 6);
    assert.deepEqual(rows.slice(4).map((r) => [r.size_label, Number(r.stock_on_hand)]).sort(), [['XL', 0], ['XL', 0]]);
  });

  test('the shop page picks colour first, then size, hides the supplier SKU and the code in the old colour name', async () => {
    const page = await fetch(`${base}/product/${slug}`, { headers: { accept: 'text/html' } });
    const html = await page.text();
    assert.equal(page.status, 200);
    assert.ok(html.includes('pv-color') && html.includes('pv-size') && html.includes('pvChartDialog'));
    assert.ok(html.includes('Chest 39 in'));
    assert.equal(html.includes('SUP-SECRET-77'), false);
    assert.equal(html.includes('33873'), false, 'the supplier code written into an old colour name is not shown');
    assert.ok(html.includes('data-color-name="Pink"'));
  });

  test('the inventory list adds up the options of a product', async () => {
    const page = await call(`/admin/phase06?q=PG-${suffix}`);
    assert.equal(page.status, 200);
    assert.match(page.text, /PG-\d+[\s\S]{0,400}?<td>13/);
  });
});
