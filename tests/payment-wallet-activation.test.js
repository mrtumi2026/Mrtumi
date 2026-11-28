'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { evaluateCheckoutMethod, normalizeWalletNumber } = require('../src/services/paymentMethodEligibility');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const row = (code, account) => ({ code, mode: 'manual', gateway_type: 'manual', account_number: account, instructions: 'Send Money.', status: 1, is_active: 1 });

test('a 12-digit Rocket account number is shown at checkout', () => {
  assert.equal(evaluateCheckoutMethod(row('rocket_manual', '019123456785')).eligible, true);
  assert.equal(evaluateCheckoutMethod(row('rocket_manual', '01912345678')).eligible, true);
});

test('bKash and Nagad still require exactly 11 digits and no sample number is accepted', () => {
  assert.equal(evaluateCheckoutMethod(row('bkash_manual', '019123456785')).eligible, false);
  assert.equal(evaluateCheckoutMethod(row('nagad_manual', '019123456785')).eligible, false);
  assert.equal(normalizeWalletNumber('01711-000000', 'rocket'), '');
  assert.equal(normalizeWalletNumber('017110000001', 'rocket'), '');
});

test('the old gateway page cannot delete or re-code a checkout payment method', () => {
  const routes = read('src/routes/adminSettings.js');
  assert.match(routes, /CHECKOUT_GATEWAY_CODES\.has\(String\(gw\.code\)/);
  assert.match(routes, /CHECKOUT_GATEWAY_CODES\.has\(String\(current\.code\)/);
});

test('the admin page says why a channel is hidden from checkout', () => {
  assert.match(read('views/admin/payment-gateways.ejs'), /gateway\.checkout\.reason === 'missing_wallet'/);
});
