'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

const deals = require('../src/repositories/adminDealsRepository');
const { parsePromoWindow } = require('../src/repositories/storefrontRepository');
const { policyForAdminRoute } = require('../src/middleware/legacyAdminRbac');

test('an offer end time typed by the admin is Bangladesh time', () => {
  assert.equal(deals.dhakaInputToIso('2026-12-01T21:30'), '2026-12-01T21:30:00+06:00');
  assert.equal(deals.isoToDhakaInput('2026-12-01T15:30:00.000Z'), '2026-12-01T21:30');
  assert.equal(deals.dhakaInputToIso(''), '');
  assert.equal(deals.isoToDhakaInput(''), '');
  assert.throws(() => deals.dhakaInputToIso('tomorrow'));
});

test('an offer stops at its end time and when switched off', () => {
  const end = deals.dhakaInputToIso('2026-12-01T21:30');
  assert.equal(parsePromoWindow('1', end, Date.parse('2026-12-01T15:29:59Z')).active, true);
  assert.equal(parsePromoWindow('1', end, Date.parse('2026-12-01T15:30:00Z')).active, false);
  assert.equal(parsePromoWindow('0', end, 0).active, false);
});

test('the offers page needs catalogue permission and a CSRF token', () => {
  assert.ok(policyForAdminRoute('GET', '/admin/deals').key);
  assert.deepEqual(policyForAdminRoute('POST', '/admin/deals'), policyForAdminRoute('POST', '/admin/products/create'));
  assert.match(read('src/routes/adminCatalog.js'), /router\.post\('\/admin\/deals', requireCsrf,/);
  assert.match(read('views/admin/deals.ejs'), /name="_csrf"/);
});

test('a submitted vendor onboarding form is not shown again, and one sub-order is one row', () => {
  assert.match(read('views/vendor/onboarding-dashboard.ejs'), /if \(vendor\.onboarding_completed_at\)/);
  assert.match(read('views/vendor/orders.ejs'), /orderGroups\.forEach/);
});
