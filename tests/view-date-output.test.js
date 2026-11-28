'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { renderView, escapeForView } = require('../src/utils/viewEngine');
const { dhakaToday } = require('../src/utils/formatters');

const RAW_DATE = /GMT|\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun) /;

test('a Date printed by a view is a readable Dhaka date', () => {
  assert.strictEqual(escapeForView(new Date('2026-11-28T20:15:00Z')), '29 Nov 2026, 02:15 AM');
  assert.strictEqual(escapeForView(new Date('2026-11-29T00:00:00Z')), '29 Nov 2026');
  assert.strictEqual(escapeForView(new Date('nope')), '—');
});

test('view escaping of ordinary values is unchanged', () => {
  assert.strictEqual(escapeForView('<b a="1">&\'</b>'), '&lt;b a=&#34;1&#34;&gt;&amp;&#39;&lt;/b&gt;');
  assert.strictEqual(escapeForView(null), '');
  assert.strictEqual(escapeForView(undefined), '');
  assert.strictEqual(escapeForView(0), '0');
});

test('the engine applies the rule inside included partials too', (t, done) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'view-'));
  fs.writeFileSync(path.join(dir, 'part.ejs'), '<i><%= when %></i>');
  fs.writeFileSync(path.join(dir, 'page.ejs'), '<%= when %>|<%- include("part") %>|<%= name %>');
  const options = { when: new Date('2026-11-28T20:15:00Z'), name: '<x>', settings: { views: dir } };
  renderView(path.join(dir, 'page.ejs'), options, (error, html) => {
    try {
      assert.ifError(error);
      assert.doesNotMatch(html, RAW_DATE);
      assert.strictEqual(html, '29 Nov 2026, 02:15 AM|<i>29 Nov 2026, 02:15 AM</i>|&lt;x&gt;');
      done();
    } catch (failure) {
      done(failure);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('business "today" follows the Dhaka calendar, not UTC', () => {
  assert.strictEqual(dhakaToday(new Date('2026-11-28T19:00:00Z')), '2026-11-29');
  assert.strictEqual(dhakaToday(new Date('2026-11-28T17:59:00Z')), '2026-11-28');
});
