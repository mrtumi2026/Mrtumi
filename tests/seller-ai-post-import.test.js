'use strict';
// Products from a seller's Facebook posts: drafts only, the seller submits, MR.TUMI admin approves.
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MYSQL_HOST = String(process.env.MYSQL_TEST_HOST || '').trim();
const REQUIRED = process.env.MYSQL_TEST_REQUIRED === 'true';
const SKIP_REASON = 'SKIPPED locally: no disposable MySQL/MariaDB service; required in exact database CI.';
if (REQUIRED && !MYSQL_HOST) throw new Error('MYSQL_TEST_REQUIRED=true, but MYSQL_TEST_HOST was not provided.');
process.env.NODE_ENV = 'test'; process.env.LOG_SILENT = 'true';
if (MYSQL_HOST) { process.env.DB_CLIENT = 'mysql'; process.env.DB_HOST = MYSQL_HOST; process.env.DB_PORT = String(process.env.MYSQL_TEST_PORT || 3306); process.env.DB_NAME = process.env.MYSQL_TEST_DB || 'mrtumi_test'; process.env.DB_USER = process.env.MYSQL_TEST_USER || 'mrtumi_test'; process.env.DB_PASSWORD = process.env.MYSQL_TEST_PASSWORD || 'mrtumi_test_pw'; }

const postImport = require('../src/services/sellerBot/postImport');
const graph = require('../src/services/sellerBot/graph');

const PANJABI = `ঈদ স্পেশাল পাঞ্জাবি
দাম: ১২৫০ টাকা (আগের দাম ১৫০০)
সাইজ: M, L, XL, XXL
কালার: সাদা, কালো, নেভি ব্লু
অর্ডার করতে ইনবক্স করুন 01712345678
ডেলিভারি চার্জ ঢাকার ভিতরে ৮০ টাকা`;

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60, 1)]);
const photoResponse = (body, type = 'image/jpeg', extra = {}) => ({
  ok: true, headers: { get: (h) => ({ 'content-type': type, ...extra })[h.toLowerCase()] || null },
  body: (async function* stream() { yield body; })(),
});

describe('reading a post', () => {
  test('price, old price, sizes and colours; contact details and delivery charge left out', () => {
    const r = postImport.readPost(PANJABI);
    assert.equal(r.price, 1250);
    assert.equal(r.oldPrice, 1500);
    assert.deepEqual(r.sizes, ['M', 'L', 'XL', 'XXL']);
    assert.deepEqual(r.colours, ['সাদা', 'কালো', 'নেভি ব্লু']);
    assert.equal(r.name, 'ঈদ স্পেশাল পাঞ্জাবি');
    assert.doesNotMatch(r.description, /01712345678|ইনবক্স/);
  });
  test('a greeting without a price is not a product', () => {
    assert.equal(postImport.readPost('সবাইকে ঈদ মোবারক! ভালো থাকবেন।').price, null);
  });
  test('the delivery charge alone is never taken as the price', () => {
    assert.equal(postImport.readPost('নতুন কালেকশন আসছে\nডেলিভারি চার্জ ১২০ টাকা').price, null);
  });
  test('AI answers are kept only where the post says the same thing', () => {
    const rules = postImport.readPost('Cotton saree\nPrice 990 tk');
    const merged = postImport.mergeAi(rules, { is_product: true, name: 'Cotton Saree', price: 450, old_price: 2000, sizes: ['XL'], colours: ['Red'] }, 'Cotton saree\nPrice 990 tk');
    assert.equal(merged.price, 990);
    assert.equal(merged.oldPrice, null);
    assert.deepEqual(merged.sizes, []);
    assert.deepEqual(merged.colours, []);
    assert.equal(merged.readBy, 'ai');
  });
  test('AI JSON may come inside a code fence; anything else is ignored', () => {
    assert.deepEqual(postImport.parseAiJson('```json\n{"is_product":true,"price":5}\n```'), { is_product: true, price: 5 });
    assert.equal(postImport.parseAiJson('sorry, no'), null);
  });
  test('the form opens with every size and colour, stock and category empty', () => {
    const draft = postImport.formDraft({ draft: { name: 'Gown', price: 990, sizes: ['32', '34'], colours: ['Red', 'Maroon'] } });
    assert.equal(draft.sell_mode, 'options');
    assert.deepEqual(draft.variant_size, ['32', '32', '34', '34']);
    assert.deepEqual(draft.variant_color, ['Red', 'Maroon', 'Red', 'Maroon']);
    assert.deepEqual([draft.stock, draft.category_id, draft.new_price], ['', '', '990']);
    assert.ok(draft.variant_stock.every((s) => s === ''));
    assert.equal(postImport.formDraft({ draft: { name: 'Mug', price: 300 } }).sell_mode, 'single');
  });
});

describe('Facebook posts and photos', () => {
  test('only https pictures on Facebook\'s own picture servers are fetched', () => {
    assert.ok(graph.photoUrl('https://scontent.xx.fbcdn.net/v/t1/a.jpg?x=1'));
    assert.equal(graph.photoUrl('http://scontent.xx.fbcdn.net/a.jpg'), '');
    assert.equal(graph.photoUrl('https://fbcdn.net.evil.example/a.jpg'), '');
    assert.equal(graph.photoUrl('https://127.0.0.1/a.jpg'), '');
  });
  test('posts are read with the photos of their albums (videos left out)', async () => {
    let asked = '';
    const fetchImpl = async (url) => { asked = String(url); return { ok: true, status: 200, json: async () => ({ data: [{ id: '1_2', message: 'x', created_time: '2026-12-01T10:00:00+0000', permalink_url: 'https://www.facebook.com/1/posts/2',
      attachments: { data: [{ type: 'album', subattachments: { data: [{ media_type: 'photo', media: { image: { src: 'https://scontent.fbcdn.net/a.jpg' } } }, { media_type: 'photo', media: { image: { src: 'https://evil.example/b.jpg' } } }, { media_type: 'video', media: { image: { src: 'https://scontent.fbcdn.net/v.jpg' } } }] } }] } }] }) }; };
    const posts = await graph.productPosts({ pageId: '1', token: 't', appSecret: 's', fetchImpl });
    assert.match(asked, /^https:\/\/graph\.facebook\.com\//);
    assert.equal(posts.length, 1);
    assert.deepEqual(posts[0].photos, ['https://scontent.fbcdn.net/a.jpg']);
  });
  test('a photo is saved only when it really is an image of the allowed size', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbimport-'));
    const deps = (response) => ({ graph, fetchImpl: async () => response, uploadDir: () => dir, optimize: () => {} });
    const url = 'https://scontent.fbcdn.net/a.jpg';
    assert.equal(await postImport.savePhoto(url, deps(photoResponse(Buffer.from('<svg/>'), 'image/svg+xml'))), '');
    assert.equal(await postImport.savePhoto(url, deps(photoResponse(Buffer.from('not an image'), 'image/jpeg'))), '');
    assert.equal(await postImport.savePhoto(url, deps(photoResponse(JPEG, 'image/jpeg', { 'content-length': String(9 * 1024 * 1024) }))), '');
    assert.equal(await postImport.savePhoto('https://evil.example/a.jpg', deps(photoResponse(JPEG))), '');
    const saved = await postImport.savePhoto(url, deps(photoResponse(JPEG)));
    assert.match(saved, /^\/uploads\/custom\/\d+-fb[0-9a-f]+\.jpg$/);
    assert.ok(fs.existsSync(path.join(dir, path.basename(saved))));
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('one import run', () => {
  const photo = 'https://scontent.fbcdn.net/p.jpg';
  const fakeRepo = (overrides = {}) => {
    const saved = [];
    const repo = {
      saved, finished: null,
      getWorkingEmployee: async () => ({ connection_status: 'connected', token: 'tok', page_id: '1', connect_method: 'login' }),
      startImport: async () => true,
      botPostIds: async () => new Set(['bot']),
      importedPostIds: async () => new Set(['old']),
      saveImport: async (_v, row) => { saved.push(row); return saved.length; },
      finishImport: async (_v, status, summary) => { repo.finished = { status, summary }; },
      markBroken: async () => {},
      ...overrides,
    };
    return repo;
  };
  const run = (posts, repo, extra = {}) => postImport.importFromPage(7, {
    repo, graph: { ...graph, productPosts: async () => posts }, ai: null, meta: { appSecret: 's' }, origin: 'https://mrtumi.com',
    fetchImpl: async () => photoResponse(JPEG), uploadDir: () => extra.dir, optimize: () => {}, getSettings: async () => ({}), ...extra.deps,
  }, extra.opts);
  const post = (id, message, photos = [photo]) => ({ id, message, created_time: '2026-12-01T10:00:00+0000', permalink_url: '', photos });

  test('skips bot posts, posts read before, posts without a price or photo; saves the rest as drafts', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbimport-'));
    const repo = fakeRepo();
    const result = await run([
      post('bot', PANJABI), post('ours', 'নতুন পণ্য দেখুন https://mrtumi.com/product/abc দাম ৫০০ টাকা'), post('old', PANJABI),
      post('nophoto', PANJABI, []), post('greet', 'ঈদ মোবারক'), post('new', PANJABI),
    ], repo, { dir });
    assert.equal(result.made, 1);
    assert.deepEqual(result.skipped, { mine: 2, before: 1, noPrice: 1, noPhoto: 1, notProduct: 0, older: 0 });
    assert.equal(result.auto, false);
    assert.equal(repo.saved[0].fbPostId, 'new');
    assert.equal(repo.saved[0].draft.price, 1250);
    assert.doesNotMatch(repo.saved[0].postText, /01712345678/);
    assert.equal(repo.saved[0].photos.length, 1);
    assert.equal(repo.finished.status, 'done');
    fs.rmSync(dir, { recursive: true, force: true });
  });
  test('at most ten new drafts in one run', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbimport-'));
    const repo = fakeRepo();
    const posts = Array.from({ length: 12 }, (_, i) => post(`p${i}`, `Shirt ${i}\nPrice ${500 + i} tk`));
    const result = await run(posts, repo, { dir });
    assert.equal(result.made, postImport.MAX_NEW_PER_RUN);
    assert.equal(result.more, true);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  test('a second run while one is running does nothing', async () => {
    const repo = fakeRepo({ startImport: async () => false });
    const result = await run([post('new', PANJABI)], repo, { dir: os.tmpdir() });
    assert.equal(result.problem, 'busy');
    assert.equal(repo.saved.length, 0);
  });
  test('the automatic run reads only posts made after it was switched on', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbimport-'));
    const repo = fakeRepo();
    const at = (id, time) => ({ ...post(id, PANJABI), created_time: time });
    const result = await run([at('before', '2026-12-14T09:59:00+0000'), at('same', '2026-12-14T10:00:00+0000'), at('after', '2026-12-14T10:05:00+0000'), at('notime', '')], repo, { dir, opts: { since: new Date('2026-12-14T10:00:00Z') } });
    assert.equal(result.auto, true);
    assert.equal(result.made, 1);
    assert.equal(result.skipped.older, 3);
    assert.deepEqual(repo.saved.map((r) => r.fbPostId), ['after']);
    assert.equal(repo.finished.summary.made, 1);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  test('an automatic run that finds nothing new keeps the seller\'s last result', async () => {
    const repo = fakeRepo();
    await run([{ ...post('x', PANJABI), created_time: '2026-12-01T10:00:00+0000' }], repo, { dir: os.tmpdir(), opts: { since: new Date('2026-12-14T10:00:00Z') } });
    assert.equal(repo.finished.status, 'done');
    assert.equal(repo.finished.summary, undefined);
  });
  test('a seller without a connected Page gets nothing', async () => {
    const repo = fakeRepo({ getWorkingEmployee: async () => null });
    assert.equal((await run([post('new', PANJABI)], repo, { dir: os.tmpdir() })).problem, 'not-connected');
  });
});

describe('new posts read by themselves', () => {
  const employee = require('../src/services/sellerBot/employee');
  const calls = [];
  const deps = (rows, meta = { appId: 'a', appSecret: 's' }) => ({
    meta, repo: { dueForAutoImport: async (limit, every) => { calls.push(['due', limit, every]); return rows; } },
    importFromPage: async (vendorId, _d, opts) => { calls.push(['import', vendorId, opts.since.toISOString()]); return { made: 0 }; },
  });
  test('each due seller is read from the time it was switched on', async () => {
    calls.length = 0;
    const ran = await employee.autoImportDue(deps([
      { vendor_id: 4, auto_import_since: '2026-12-14 10:00:00', connect_method: 'own_app' },
      { vendor_id: 5, auto_import_since: null, connect_method: 'own_app' },
    ]));
    assert.equal(ran, 1);
    assert.deepEqual(calls, [['due', 3, 5], ['import', 4, '2026-12-14T10:00:00.000Z']]);
  });
  test('a seller on MR.TUMI\'s app is skipped while that app is not set up', async () => {
    calls.length = 0;
    const ran = await employee.autoImportDue(deps([{ vendor_id: 6, auto_import_since: '2026-12-14 10:00:00', connect_method: 'login' }], { appId: '', appSecret: '' }));
    assert.equal(ran, 0);
  });
  test('the regular Page check also runs it, and the admin switch for all sellers stops it', () => {
    const src = fs.readFileSync(path.join(__dirname, '../src/services/sellerBot/employee.js'), 'utf8');
    const body = src.slice(src.indexOf('async function pollDue'), src.indexOf('async function autoImportDue'));
    assert.ok(body.indexOf('allOff(') < body.indexOf('autoImportDue('));
  });
});

describe('page wiring', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/routes/sellerAiEmployee.js'), 'utf8');
  test('every import route is for the signed-in seller, and changes need the form token', () => {
    for (const line of src.split('\n').filter((l) => l.includes("'/vendor/ai-employee/imports"))) {
      if (line.startsWith('router.post(')) assert.match(line, /gate, requireCsrf, notStopped, writeLimiter,/);
      else assert.match(line, /gate,/);
    }
  });
  test('an imported product always waits for MR.TUMI admin approval', () => {
    assert.match(src, /saveProduct\(vendorId, input, \{ forceReview: true \}\)/);
  });
});

describe('import records in the database', () => {
  let db = null; let repo = null; let portal = null; let vendor = 0; let trusted = 0; let category = 0;
  const suffix = String(Date.now()).slice(-6);
  before(async () => {
    if (!MYSQL_HOST) return;
    const { getPool, createQueryClient } = require('../src/db/mysqlPool');
    const { resetDisposableMysqlDatabase } = require('../scripts/qa/mysql-test-database');
    const pool = getPool(); db = createQueryClient(pool); await resetDisposableMysqlDatabase(pool);
    repo = require('../src/repositories/sellerAiRepository');
    portal = require('../src/repositories/vendorPortalRepository');
    const makeVendor = async (prefix, trust) => Number((await db.execute("INSERT INTO vendors(shop_name,owner_name,phone,email,password_hash,verified,status,lifecycle_status,trust_level) VALUES(?,'Owner',?,?,'x',1,1,'active',?)", [`Import shop ${prefix} ${suffix}`, `${prefix}${suffix}333`, `import-${prefix}-${suffix}@example.invalid`, trust])).insertId);
    vendor = await makeVendor('015', 'standard'); trusted = await makeVendor('016', 'trusted');
    await db.execute("INSERT INTO vendor_trust_subscriptions(vendor_id,price_paisa,duration_days,payment_method,sender_number,trx_id,status,starts_at,ends_at) VALUES(?,100,30,'bkash','01712345678',?,'approved',UTC_TIMESTAMP()-INTERVAL 1 DAY,UTC_TIMESTAMP()+INTERVAL 29 DAY)", [trusted, `IM${suffix}`]);
    category = Number((await db.execute('INSERT INTO categories(name_bn,name_en,slug,status) VALUES(?,?,?,1)', ['ইমপোর্ট', 'Import', `import-${suffix}`])).insertId);
    for (const v of [vendor, trusted]) await db.execute('INSERT INTO seller_ai_employees(vendor_id) VALUES(?)', [v]);
  });
  after(async () => { if (MYSQL_HOST) await require('../src/db/mysqlPool').closePool(); });
  const skip = !MYSQL_HOST ? SKIP_REASON : false;

  test('one import at a time; a stuck one is taken over', { skip }, async () => {
    assert.equal(await repo.startImport(vendor), true);
    assert.equal(await repo.startImport(vendor), false);
    await db.execute("UPDATE seller_ai_employees SET import_started_at=NOW() - INTERVAL 20 MINUTE WHERE vendor_id=?", [vendor]);
    assert.equal(await repo.startImport(vendor, 15), true);
    await repo.finishImport(vendor, 'done', { made: 2 });
    const me = await repo.getEmployee(vendor);
    assert.equal(me.import_status, 'done');
    assert.equal(me.import_result.made, 2);
  });

  test('a post is saved once; a removed draft is not brought back', { skip }, async () => {
    const row = { fbPostId: `${suffix}_1`, postText: 'x', postedAt: '2026-12-01T10:00:00+0000', draft: { name: 'Shirt', price: 500 }, photos: ['/uploads/custom/a.jpg', '/etc/passwd'] };
    const id = await repo.saveImport(vendor, row);
    assert.ok(id > 0);
    assert.equal(await repo.saveImport(vendor, row), 0);
    assert.deepEqual((await repo.getImport(vendor, id)).photos, ['/uploads/custom/a.jpg']);
    assert.equal(await repo.getImport(trusted, id), null);
    assert.equal(await repo.dismissImport(vendor, id), true);
    assert.deepEqual([...await repo.importedPostIds(vendor, [`${suffix}_1`, 'other'])], [`${suffix}_1`]);
    assert.equal((await repo.listImports(vendor)).length, 0);
  });

  test('a draft submits once, and a Trusted seller\'s product still waits for admin approval', { skip }, async () => {
    const id = await repo.saveImport(trusted, { fbPostId: `${suffix}_2`, draft: { name: 'Panjabi', price: 1250 }, photos: ['/uploads/custom/a.jpg', '/uploads/custom/b.jpg'] });
    assert.equal(await repo.claimImport(trusted, id), true);
    assert.equal(await repo.claimImport(trusted, id), false);
    const productId = await portal.saveProduct(trusted, { name: `Panjabi ${suffix}`, new_price: '1250', category_id: String(category), stock: '5', image_url: '/uploads/custom/a.jpg' }, { forceReview: true });
    await repo.setImportGallery(trusted, productId, ['/uploads/custom/b.jpg']);
    await repo.finishSubmit(trusted, id, productId);
    const product = await db.queryOne('SELECT approval_status, gallery_json, vendor_id FROM products WHERE id=?', [productId]);
    assert.equal(product.approval_status, 'pending');
    assert.deepEqual(JSON.parse(product.gallery_json), ['/uploads/custom/b.jpg']);
    const listed = await repo.listImports(trusted);
    assert.deepEqual([listed[0].status, listed[0].approval_status], ['submitted', 'pending']);
    // Without the flag, the same Trusted seller still publishes straight away.
    const direct = await portal.saveProduct(trusted, { name: `Direct ${suffix}`, new_price: '900', category_id: String(category), stock: '2' });
    assert.equal((await db.queryOne('SELECT approval_status FROM products WHERE id=?', [direct])).approval_status, 'approved');
  });

  test('the seller pages: list, review form, missing stock refused, submit waits for approval, other sellers kept out', { skip }, async () => {
    const crypto = require('node:crypto');
    const { upsertSession } = require('../src/repositories/sessionRepository');
    const { deriveCsrfToken } = require('../src/middleware/csrf');
    const { startServer } = require('../server');
    const server = startServer(0, '127.0.0.1'); await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const login = async (vendorId) => {
        const sid = crypto.randomBytes(20).toString('hex'); const nonce = crypto.randomBytes(16).toString('hex');
        await upsertSession({ sid, dataJson: JSON.stringify({ _csrfNonce: nonce, vendorUser: { id: vendorId, shop_name: 'Shop' } }), expiresAtMs: Date.now() + 3600000 });
        return { cookie: `mrtumi_sid=${sid}`, token: deriveCsrfToken(sid, nonce) };
      };
      const get = (url, who) => fetch(`${base}${url}`, { headers: { cookie: who.cookie, accept: 'text/html' }, redirect: 'manual' });
      const post = (url, who, fields) => fetch(`${base}${url}`, { method: 'POST', redirect: 'manual', headers: { cookie: who.cookie, accept: 'text/html', 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: who.token, ...fields }).toString() });
      const id = await repo.saveImport(vendor, { fbPostId: `${suffix}_web`, draft: { name: 'Web Panjabi', price: 1250, old_price: 1500, sizes: ['M', 'L'], colours: [] }, photos: ['/uploads/custom/w1.jpg', '/uploads/custom/w2.jpg'] });
      const me = await login(vendor); const other = await login(trusted);

      const page = await get('/vendor/ai-employee', me);
      assert.equal(page.status, 200);
      const pageHtml = await page.text();
      assert.match(pageHtml, /id="imports"/);
      assert.match(pageHtml, new RegExp(`/vendor/ai-employee/imports/${id}`));
      assert.equal((await post('/vendor/ai-employee/imports/auto', me, { auto_import: '0' })).headers.get('location'), '/vendor/ai-employee#imports');
      assert.equal(Number((await repo.getEmployee(vendor)).auto_import), 0);
      await post('/vendor/ai-employee/imports/auto', me, { auto_import: '1' });
      assert.equal(Number((await repo.getEmployee(vendor)).auto_import), 1);
      assert.equal(Number((await repo.getEmployee(trusted)).auto_import), 1);
      assert.equal((await post('/vendor/ai-employee/imports/auto', { ...me, token: 'bad' }, { auto_import: '0' })).status, 403);

      const form = await get(`/vendor/ai-employee/imports/${id}`, me);
      assert.equal(form.status, 200);
      const formHtml = await form.text();
      assert.match(formHtml, /value="Web Panjabi"/);
      assert.match(formHtml, /name="main_photo"[^>]*value="\/uploads\/custom\/w1\.jpg"/);
      assert.match(formHtml, new RegExp(`action="/vendor/ai-employee/imports/${id}/submit"`));
      assert.equal((await get(`/vendor/ai-employee/imports/${id}`, other)).headers.get('location'), '/vendor/ai-employee#imports');

      const fields = { name: 'Web Panjabi', name_en: 'Web Panjabi', new_price: '1250', old_price: '1500', category_id: String(category), sell_mode: 'options', main_photo: '/uploads/custom/w2.jpg' };
      const variants = (stocks) => { const b = new URLSearchParams({ _csrf: me.token, ...fields }); for (const [i, size] of ['M', 'L'].entries()) { b.append('variant_size', size); b.append('variant_color', ''); b.append('variant_price', ''); b.append('variant_stock', stocks[i]); } return b.toString(); };
      const send = (body) => fetch(`${base}/vendor/ai-employee/imports/${id}/submit`, { method: 'POST', redirect: 'manual', headers: { cookie: me.cookie, accept: 'text/html', 'content-type': 'application/x-www-form-urlencoded' }, body });
      assert.equal((await send(variants(['3', '']))).status, 400);
      assert.equal((await post(`/vendor/ai-employee/imports/${id}/submit`, other, { ...fields, stock: '1', sell_mode: 'single' })).status, 302);
      assert.equal((await repo.getImport(vendor, id)).status, 'draft');

      const done = await send(variants(['3', '4']));
      { const html = await done.text(); assert.equal(done.status, 302, (html.match(/alert-danger[^>]*>[\s\S]{0,300}/) || [html.slice(0, 200)])[0]); }
      assert.equal(done.headers.get('location'), '/vendor/products');
      const item = await repo.getImport(vendor, id);
      assert.equal(item.status, 'submitted');
      const product = await db.queryOne('SELECT approval_status, image_url, gallery_json, vendor_id FROM products WHERE id=?', [item.product_id]);
      assert.deepEqual([product.approval_status, product.image_url, Number(product.vendor_id)], ['pending', '/uploads/custom/w2.jpg', vendor]);
      assert.deepEqual(JSON.parse(product.gallery_json), ['/uploads/custom/w1.jpg']);
      assert.equal(Number((await db.queryOne('SELECT COUNT(*) AS n FROM product_variants WHERE product_id=?', [item.product_id])).n), 2);
      assert.equal((await send(variants(['3', '4']))).headers.get('location'), '/vendor/ai-employee#imports');
    } finally {
      await require('../scripts/qa/demo-e2e-cleanup').closeHttpServer(server);
    }
  });

  test('new posts: due once every few minutes, switched off and back on from now', { skip }, async () => {
    await db.execute("UPDATE seller_ai_employees SET connection_status='connected', page_id=?, auto_import=1, auto_import_since='2026-01-01 00:00:00', import_status='idle', import_started_at=NULL WHERE vendor_id=?", [`p${suffix}`, vendor]);
    const dueIds = async () => (await repo.dueForAutoImport(20, 5)).map((r) => Number(r.vendor_id));
    assert.ok((await dueIds()).includes(vendor));
    assert.equal(await repo.startImport(vendor), true);
    await repo.finishImport(vendor, 'done', undefined);
    assert.equal((await repo.getEmployee(vendor)).import_status, 'done');
    assert.ok(!(await dueIds()).includes(vendor), 'not again within 5 minutes');
    await db.execute('UPDATE seller_ai_employees SET import_started_at=NOW() - INTERVAL 6 MINUTE WHERE vendor_id=?', [vendor]);
    assert.ok((await dueIds()).includes(vendor));
    await repo.setAutoImport(vendor, false);
    assert.ok(!(await dueIds()).includes(vendor));
    await repo.setAutoImport(vendor, true);
    const age = async () => Number((await db.queryOne('SELECT TIMESTAMPDIFF(SECOND, auto_import_since, NOW()) AS age FROM seller_ai_employees WHERE vendor_id=?', [vendor])).age);
    assert.equal(Number((await repo.getEmployee(vendor)).auto_import), 1);
    assert.ok(await age() < 60, 'switched back on: starts from now');
    await db.execute("UPDATE seller_ai_employees SET auto_import_since='2026-02-02 00:00:00' WHERE vendor_id=?", [vendor]);
    await repo.setAutoImport(vendor, true);
    assert.ok(await age() > 86400, 'already on: unchanged');
    await db.execute('UPDATE vendors SET status=0 WHERE id=?', [vendor]);
    assert.ok(!(await dueIds()).includes(vendor));
    await db.execute('UPDATE vendors SET status=1 WHERE id=?', [vendor]);
    await db.execute("UPDATE seller_ai_employees SET connection_status='not_connected', page_id=NULL WHERE vendor_id=?", [vendor]);
  });

  test('a failed submit frees the draft for another try', { skip }, async () => {
    const id = await repo.saveImport(vendor, { fbPostId: `${suffix}_3`, draft: { name: 'Mug', price: 300 }, photos: ['/uploads/custom/c.jpg'] });
    assert.equal(await repo.claimImport(vendor, id), true);
    await repo.releaseImport(vendor, id);
    assert.equal((await repo.getImport(vendor, id)).status, 'draft');
    assert.equal(await repo.claimImport(vendor, id), true);
  });
});
