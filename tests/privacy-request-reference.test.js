const test = require('node:test');
const assert = require('node:assert/strict');
const { privacyRequestReference, privacyRequestIdFrom } = require('../src/utils/privacyReference');

test('each privacy request gets its own readable Request ID', () => {
  assert.equal(privacyRequestReference(12, '2026-11-30T10:00:00Z'), 'PR-2026-000012');
  assert.equal(privacyRequestReference(13, new Date('2027-01-01T00:00:00Z')), 'PR-2027-000013');
  assert.notEqual(privacyRequestReference(12, '2026-01-01'), privacyRequestReference(13, '2026-01-01'));
});

test('a reviewer can look a request up by the Request ID the customer quotes', () => {
  for (const typed of ['PR-2026-000012', ' pr-2026-000012 ', '#12', '12']) assert.equal(privacyRequestIdFrom(typed), 12);
  for (const typed of ['', 'PR-2026-', 'abc', '0', '12 OR 1=1']) assert.equal(privacyRequestIdFrom(typed), null);
});
