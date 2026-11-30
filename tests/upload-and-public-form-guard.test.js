'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const upload = require('../src/middleware/upload');
const { sameOriginOnly } = require('../src/middleware/publicSubmitGuard');

const run = (middleware, req) => new Promise((resolve) => middleware(req, {}, resolve));

test('a text file renamed to .jpg is refused and removed', async () => {
  const file = path.join(os.tmpdir(), `fake-${process.pid}.jpg`);
  fs.writeFileSync(file, '<?php echo 1; ?>');
  const error = await run(upload.requireRealImage, { file: { path: file, originalname: 'photo.jpg' } });
  assert.strictEqual(error.code, 'VALIDATION_ERROR');
  assert.strictEqual(fs.existsSync(file), false);
});

test('a real image and a request without a file pass', async () => {
  const file = path.join(os.tmpdir(), `real-${process.pid}.png`);
  fs.writeFileSync(file, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  assert.strictEqual(await run(upload.requireRealImage, { file: { path: file, originalname: 'a.png' } }), undefined);
  assert.strictEqual(await run(upload.requireRealImage, {}), undefined);
  fs.unlinkSync(file);
});

test('vendor image routes and the logo setting check file contents', () => {
  const vendor = fs.readFileSync(path.join(__dirname, '../src/routes/vendorPanel.js'), 'utf8');
  assert.strictEqual(vendor.match(/requireCsrfAndCleanupUploadedFile, upload\.requireRealImage/g).length, 3);
  // The new-product and option routes take several photos; productPhotos checks every one of them.
  assert.strictEqual(vendor.match(/productPhotos\('(image|variant_photo)'\), requireCsrfAndCleanupUploadedFile,/g).length, 3);
  const photos = fs.readFileSync(path.join(__dirname, '../src/middleware/productPhotos.js'), 'utf8');
  assert.match(photos, /upload\.validateUploadedImageFile\(file\)/);
  const settings = fs.readFileSync(path.join(__dirname, '../src/routes/adminSettings.js'), 'utf8');
  assert.match(settings, /upload\.single\('logo_file'\), requireCsrfAndCleanupBannerFile, upload\.requireRealImage/);
});

test('public forms refuse posts coming from another website', async () => {
  const request = (origin) => ({ get: (name) => (name === 'host' ? 'mrtumi.com' : origin) });
  assert.strictEqual(await run(sameOriginOnly, request(undefined)), undefined);
  assert.strictEqual(await run(sameOriginOnly, request('https://mrtumi.com')), undefined);
  for (const origin of ['https://evil.example', 'https://mrtumi.com.evil.example', 'null']) {
    assert.ok(await run(sameOriginOnly, request(origin)), origin);
  }
});

test('admin option forms with a photo reach their route, which checks CSRF after reading them', () => {
  const { legacyAdminCsrf } = require('../src/middleware/legacyAdminRbac');
  const post = (url) => {
    let result = 'not called';
    legacyAdminCsrf({ path: url, method: 'POST', adminUser: { id: 1 }, headers: { 'content-type': 'multipart/form-data; boundary=x' }, session: {}, body: {} }, {}, (error) => { result = error ? 'refused' : 'passed on'; });
    return result;
  };
  assert.strictEqual(post('/admin/phase06/products/5/variants'), 'passed on');
  assert.strictEqual(post('/admin/phase06/products/5/variants/7'), 'passed on');
  // The stock form sends no file, so the early check still covers it.
  assert.strictEqual(post('/admin/phase06/products/5/variants/7/stock'), 'refused');
  const routes = fs.readFileSync(path.join(__dirname, '../src/routes/phase06.js'), 'utf8');
  assert.strictEqual(routes.match(/withProductPhotos\('(image_file|variant_photo)'\), asyncRoute/g).length, 3);
});
