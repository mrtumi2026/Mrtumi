'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const ejs = require('ejs');

test('open-shop landing page renders with register links and no inline script', async () => {
  const file = path.join(__dirname, '..', 'views', 'store', 'open-shop.ejs');
  const html = await ejs.renderFile(file, { canonicalUrl: 'https://mrtumi.com/open-shop', logoUrl: '/uploads/brand/mt-logo.png', phone: '01973437395', email: 'support@mrtumi.com' });
  assert.match(html, /href="\/vendor\/register"/);
  assert.match(html, /\/shared\/js\/open-shop\.js/);
  assert.doesNotMatch(html, /<script>(?!<)/);
  assert.match(html, /01973437395/);
});

test('open-shop script only builds same-site register links and slug is reserved', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'shared', 'js', 'open-shop.js'), 'utf8');
  assert.match(js, /REGISTER_URL = '\/vendor\/register'/);
  assert.doesNotMatch(js, /https?:\/\/mrtumi/);
  assert.ok(require('../src/utils/vendorSlug').RESERVED_SLUGS?.has?.('open-shop') ?? fs.readFileSync(path.join(__dirname, '..', 'src', 'utils', 'vendorSlug.js'), 'utf8').includes("'open-shop'"));
});
