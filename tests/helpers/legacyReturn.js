'use strict';

// Customers can no longer file a return after delivery. The money rules that follow a return (vendor, reseller and
// affiliate take-backs, refunds, pickup) still have to hold for requests filed earlier, so these tests put such a
// request in place directly, the same rows the door complaint writes.
const crypto = require('crypto');
const { withTransaction } = require('../../src/db/mysqlPool');
const orders = require('../../src/repositories/phase08Repository');

async function fileReturn(customerId, orderId, { claimType, reason, items }) {
  return withTransaction(async (tx) => {
    const order = await tx.queryOne('SELECT order_status FROM orders WHERE id=? FOR UPDATE', [orderId]);
    const inserted = await tx.execute('INSERT INTO customer_return_requests(order_id,customer_id,claim_type,reason,evidence_path,status) VALUES(?,?,?,?,?,?)', [orderId, customerId, claimType, reason, '', 'requested']);
    for (const row of items) await tx.execute('INSERT INTO customer_return_items(return_request_id,order_item_id,qty) VALUES(?,?,?)', [inserted.insertId, row.orderItemId, row.qty]);
    await tx.execute('INSERT INTO customer_return_events(return_request_id,from_status,to_status,note) VALUES(?,?,?,?)', [inserted.insertId, '', 'requested', reason]);
    if (order.order_status !== 'return_requested') {
      await orders.transitionOrderTx(tx, orderId, 'return_requested', 'Return request filed in test', { id: null, type: 'customer' }, `return-request:${crypto.randomUUID()}`);
    }
    return { id: Number(inserted.insertId), status: 'requested' };
  });
}

module.exports = { fileReturn };
