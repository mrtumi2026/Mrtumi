'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../public/js/admin-labels-bn.js'), 'utf8');

function translate(lang, text) {
  const node = { nodeType: 3, textContent: text };
  const document = {
    documentElement: { lang },
    querySelectorAll: (selector) => (selector.startsWith('h1') ? [{ childNodes: [node] }] : []),
  };
  vm.runInNewContext(source, { document });
  return node.textContent;
}

test('Bangla admin pages get Bangla interface labels', () => {
  assert.strictEqual(translate('bn', ' Save Changes '), ' পরিবর্তন সংরক্ষণ ');
  assert.strictEqual(translate('bn', 'Pending Orders (71)'), 'অপেক্ষমাণ অর্ডার (৭১)');
  assert.strictEqual(translate('bn', 'Add New — Brands'), 'নতুন যোগ — ব্র্যান্ড');
});

test('English pages and unknown text stay as they are', () => {
  assert.strictEqual(translate('en', 'Save Changes'), 'Save Changes');
  assert.strictEqual(translate('bn', 'Rahim Store'), 'Rahim Store');
  assert.strictEqual(translate('bn', 'constructor'), 'constructor');
});

test('data cells and submitted values are never translated', () => {
  const selector = source.match(/var SELECTOR = '([^']+)'/)[1].split(',');
  assert.ok(!selector.includes('td'));
  assert.ok(!selector.includes('option'), 'an option without a value attribute submits its text');
  assert.ok(selector.includes('option[value]'));
  assert.doesNotMatch(source, /\.value\s*=/);
});
