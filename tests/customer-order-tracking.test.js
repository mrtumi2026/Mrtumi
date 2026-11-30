'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { reachedStep } = require('../src/services/customerOrderTracking');

const parcel = (status) => ({ kind: 'vendor', status });

test('parcels move the tracker forward only when every one of them has moved', () => {
  assert.strictEqual(reachedStep('processing', [parcel('shipped'), parcel('packed')]), 2);
  assert.strictEqual(reachedStep('confirmed', [parcel('shipped')]), 3);
  assert.strictEqual(reachedStep('confirmed', [parcel('cancelled')]), 1);
});

test('the tracker says delivered only when the whole order is delivered', () => {
  assert.strictEqual(reachedStep('processing', [parcel('delivered')]), 3);
  assert.strictEqual(reachedStep('delivered', [parcel('delivered')]), 4);
});
