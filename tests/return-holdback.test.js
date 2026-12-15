'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const logistics = require('../src/repositories/returnLogisticsRepository');

const dbWith = (row) => ({ async queryOne() { return row; } });
const order = { id: 5, order_status: 'returned', shipping_paisa: 12000 };

test('a justified complaint keeps no delivery charge from the refund', async () => {
  const result = await logistics.refundHoldbackTx(dbWith({ n: 1, other_reason: 0, fee: 0 }), order);
  assert.deepEqual(result, { deliveryPaisa: 0, feePaisa: 0, totalPaisa: 0 });
});

test('a return for another reason keeps the delivery charge', async () => {
  const result = await logistics.refundHoldbackTx(dbWith({ n: 1, other_reason: 1, fee: 0 }), order);
  assert.deepEqual(result, { deliveryPaisa: 12000, feePaisa: 0, totalPaisa: 12000 });
});

test('the agreed return fee is kept in either case, and the delivery charge only with another reason', async () => {
  const fault = await logistics.refundHoldbackTx(dbWith({ n: 1, other_reason: 0, fee: 5000 }), order);
  assert.equal(fault.totalPaisa, 5000);
  const other = await logistics.refundHoldbackTx(dbWith({ n: 2, other_reason: 1, fee: 5000 }), order);
  assert.equal(other.totalPaisa, 17000);
});

test('orders with no return, or not yet delivered or returned, keep nothing', async () => {
  assert.equal((await logistics.refundHoldbackTx(dbWith({ n: 0, other_reason: 0, fee: 0 }), order)).totalPaisa, 0);
  assert.equal((await logistics.refundHoldbackTx(dbWith({ n: 1, other_reason: 1, fee: 0 }), { ...order, order_status: 'shipped' })).totalPaisa, 0);
});
