'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ejs = require('ejs');
const { NAV, buildEarnPage } = require('../src/content/earnPages');
const { validateVendorSlug } = require('../src/utils/vendorSlug');

const facts = { referral: { enabled: true, rewardType: 'cashback', rewardLabel: '৳50', minLabel: '৳300', rewardPoints: 0 } };
const KEYS = ['earn', 'sell', 'reseller', 'affiliate', 'refer'];

test('earn pages have matching Bangla and English structure', () => {
  for (const key of KEYS) {
    const bn = buildEarnPage(key, false, facts);
    const en = buildEarnPage(key, true, facts);
    assert.deepEqual(bn.sections.map((s) => [s.id, (s.steps || []).length, (s.list || []).length]), en.sections.map((s) => [s.id, (s.steps || []).length, (s.list || []).length]), key);
    assert.doesNotMatch(JSON.stringify(en).replace(/৳/g, ''), /[ঀ-৿]/, key);
  }
});

test('the referral page follows the admin setting', () => {
  assert.match(JSON.stringify(buildEarnPage('refer', true, facts)), /৳50/);
  const off = buildEarnPage('refer', true, { referral: { ...facts.referral, enabled: false } });
  assert.match(off.lead, /paused/);
  assert.equal(off.highlights.length, 0);
});

test('earn pages render with their links, and no shop can take their addresses', () => {
  const file = path.join(__dirname, '../views/store/help.ejs');
  const source = fs.readFileSync(file, 'utf8').replace(/<%- include\('partials\/(header|footer)'[^%]*%>/g, '');
  for (const key of KEYS) {
    const help = buildEarnPage(key, false, facts);
    const html = ejs.render(source, { help, helpNav: NAV, helpNavLabel: 'আয় করুন', locale: 'bn' }, { filename: file });
    for (const action of help.actions || []) assert.ok(html.includes(`href="${action.url}"`), action.url);
  }
  for (const item of NAV) assert.equal(validateVendorSlug(item.url.slice(1)).valid, false, item.url);
  assert.equal(validateVendorSlug('earn').valid, false);
});
