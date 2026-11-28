'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const view = fs.readFileSync(path.join(__dirname, '..', 'views', 'reseller', 'order-create.ejs'), 'utf8');

test('seller-typed unit text is never parsed as HTML on the reseller order form', () => {
  assert.doesNotMatch(view, /szSel\.innerHTML/);
  assert.match(view, /szSel\.replaceChildren\.apply\(szSel, sizes\.map\(function\(s\) \{ return new Option\(s, s\); \}\)\)/);
});
