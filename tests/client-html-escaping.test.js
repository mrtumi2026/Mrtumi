'use strict';

// Pages that build HTML in the browser must escape text that sellers or other users typed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const view = (name) => fs.readFileSync(path.join(__dirname, '..', 'views', name), 'utf8');

test('checkout cart lines escape product name, size, image and key', () => {
  const html = view('store/checkout.ejs');
  assert.doesNotMatch(html, /'\s*\+\s*it\.(name|size|image|key)\s*\+/);
  assert.match(html, /esc\(it\.name\)/);
});

test('counter sale cart escapes product name and image', () => {
  const html = view('admin/pos.ejs');
  assert.doesNotMatch(html, /'\s*\+\s*it\.(name|image)\s*\+/);
  assert.match(html, /esc\(it\.name\)/);
});

test('courier pop-ups escape server data before building HTML', () => {
  assert.match(view('vendor/orders.ejs'), /const d = safe\(res\.data\);/);
  assert.match(view('admin/ambiguous-courier-shipments.ejs'), /const \{ shipment, events \} = safe\(json\.data\);/);
});

test('storefront pop-up messages are shown as plain text', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'frontEnd', 'js', 'storefront.js'), 'utf8');
  const options = js.match(/toastr\.options = \{[^}]*\}/g) || [];
  assert.ok(options.length && options.every((line) => line.includes('escapeHtml: true')));
  assert.match(view('store/partials/footer.ejs'), /window\.toastr\.options\.escapeHtml = true;/);
});
