'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setStaticCacheHeaders } = require('../src/utils/staticCache');
const storefront = require('../src/repositories/storefrontRepository');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

function cacheFor(file, query = {}) {
  let value;
  setStaticCacheHeaders({ req: { query }, setHeader: (_name, v) => { value = v; } }, file);
  return value;
}

test('public files get a browser cache lifetime', () => {
  assert.equal(cacheFor('a.css', { v: 'abc' }), 'public, max-age=31536000, immutable');
  assert.equal(cacheFor('photo.JPG'), 'public, max-age=604800');
  assert.equal(cacheFor('manifest.json'), 'public, max-age=3600');
});

test('newsletter refuses empty and meaningless values without touching the database', async () => {
  const pool = { execute: async () => { throw new Error('must not write'); }, query: async () => { throw new Error('must not write'); } };
  for (const value of ['', '   ', 'abc', '12345', 'a@b', '<b>@x.com']) {
    const result = await storefront.subscribeNewsletter(value, pool, { db: { client: 'mysql' } });
    assert.equal(result.ok, false, JSON.stringify(value));
  }
});

test('every partner sign-up form asks for at least 10 password characters', () => {
  for (const file of ['views/affiliate/auth.ejs', 'views/reseller/auth.ejs', 'views/vendor/auth.ejs']) {
    assert.doesNotMatch(read(file), /minlength="6"/, file);
    assert.match(read(file), /minlength="10"/, file);
  }
  assert.match(read('src/services/affiliateService.js'), /password\.length < 10/);
});

test('the phone-size hero lets the box grow with its heading', () => {
  assert.match(read('public/frontEnd/css/storefront.css'), /\.store-hero-main > section \{ min-height:260px;height:auto; \}/);
});

test('front-end libraries are served from this site with their files present', () => {
  const views = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full); else if (full.endsWith('.ejs')) views.push(full);
    }
  })(path.join(root, 'views'));
  let references = 0;
  for (const file of views) {
    const text = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /toastr\.js\/latest|code\.jquery\.com|npm\/bootstrap@|ajax\/libs\/font-awesome/, file);
    for (const match of text.matchAll(/["'](\/lib\/[^"'?]+)/g)) {
      references += 1;
      assert.ok(fs.existsSync(path.join(root, 'public', match[1])), `${match[1]} used by ${file}`);
    }
  }
  assert.ok(references > 20);
});

test('the draft-copy notice hides only after the owner approves in settings', () => {
  assert.match(read('views/store/page.ejs'), /siteSettings\.policy_copy_approved !== '1'/);
  assert.match(read('views/admin/settings.ejs'), /name="policy_copy_approved"/);
});

test('templates never print whole HTML attributes through an escaping tag', () => {
  // <%= escapes the quotes, so the browser receives attribute values wrapped in literal quote characters.
  const walk = (dir) => require('node:fs').readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => e.isDirectory() ? walk(`${dir}/${e.name}`) : [`${dir}/${e.name}`]);
  const broken = [];
  for (const file of walk(require('node:path').join(__dirname, '..', 'views')).filter((f) => f.endsWith('.ejs'))) {
    require('node:fs').readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      if (/<%=(?:(?!%>).)*(?:'[a-z-]+="[^']*"'|`[a-z-]+="[^`]*`)(?:(?!%>).)*%>/.test(line)) broken.push(`${file}:${i + 1}`);
    });
  }
  assert.deepEqual(broken, []);
});

test('customers see readable order, payment and delivery names in their language', () => {
  const labels = require('../src/utils/orderLabels');
  assert.equal(labels.orderStatusLabel('vendor_accepted', false), 'বিক্রেতা গ্রহণ করেছেন');
  assert.equal(labels.orderStatusLabel('order_placed', true), 'Order placed');
  assert.equal(labels.paymentMethodLabel('cod', true), 'Cash on delivery');
  assert.equal(labels.paymentStatusLabel('pending_verification', false), 'যাচাইয়ের অপেক্ষায়');
  assert.equal(labels.orderStatusLabel('something_new', true), 'something_new');
});
