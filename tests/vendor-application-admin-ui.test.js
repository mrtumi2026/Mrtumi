'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const ejs = require('ejs');

// The page without its layout wrapper, so only the review panels are rendered.
const source = fs.readFileSync(path.join(__dirname, '../views/admin/vendor-application-detail.ejs'), 'utf8').replace(/^<%- include\(.*%>\s*$/gm, '');
const render = (payouts, trust = 'verified') => ejs.render(source, {
  csrfToken: 't', history: [], locale: 'en', fmt: { dateTime: () => 'date', date: () => 'date', money: () => '0' },
  vendor: { documents: {}, id: 5, shop_name: 'S', owner_name: 'O', commission_rate_bps: 1250, trust_level: trust, lifecycle_status: 'active', phone_verified_at: new Date() },
  payouts,
}).replace(/<script[\s\S]*?<\/script>/g, '');

const account = (id, method, status, extra = {}) => ({ id, method, masked_account: `****${id}`, verification_status: status, details: { holder_name: 'H', account_number: String(id) }, ...extra });

test('a saved commission is locked until the admin presses Change commission', () => {
  const html = render([]);
  assert.match(html, /id="commission"[^>]*readonly/);
  assert.match(html, /Commission is set to <strong>12\.50%<\/strong> and saved/);
  assert.match(html, /data-commission-change/);
});

test('the trust level shows as set and is only changed on request', () => {
  const html = render([], 'verified');
  assert.match(html, /✓ Set<\/span> Current level: <strong>verified/);
  assert.match(html, /data-trust-change/);
  assert.doesNotMatch(render([], 'trusted'), /data-trust-change/);
});

test('verified payout accounts are listed without buttons; only a new one asks for a decision', () => {
  const html = render([account(1, 'bkash', 'verified', { verified_at: new Date() }), account(2, 'bank', 'pending'), account(3, 'nagad', 'rejected', { verification_reason: 'wrong number' })]);
  assert.match(html, /✓ Verified:<\/span> bkash \*\*\*\*1/);
  assert.equal((html.match(/name="status" value="verified"/g) || []).length, 1, 'only the pending account has a Verify button');
  assert.equal((html.match(/name="status" value="rejected"/g) || []).length, 1);
  assert.match(html, /Reason<\/dt><dd class="col-8">wrong number/);
  assert.doesNotMatch(render([account(1, 'bkash', 'verified')]), /name="status" value="verified"/);
});
