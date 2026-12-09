'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

test('admin invoice query exposes the approved reseller brand snapshot', () => {
  const repo = read('src/repositories/adminOrderReadRepository.js');
  assert.match(repo, /reseller_store_name_snapshot AS reseller_shop_name/);
  assert.match(repo, /reseller_logo_snapshot AS reseller_logo/);
});

test('invoice shows the reseller shop name and logo when present and the Mr. Tumi logo otherwise', () => {
  const view = read('views/admin/order-invoice.ejs');
  assert.match(view, /order\.reseller_shop_name \|\| order\.reseller_logo/);
  assert.match(view, /order\.reseller_logo %>"/);
  assert.match(view, /siteSettings\.logo_dark/);
  assert.doesNotThrow(() => require('ejs').compile(view, { filename: 'order-invoice.ejs' }));
});
