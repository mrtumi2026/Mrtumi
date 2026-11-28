'use strict';

/**
 * Freeze the cost of the shop's own products on a new order, so a later price
 * change never rewrites the profit of a past sale. Vendor items are not touched:
 * their cost is the vendor's share stored in order_price_snapshots.
 */
async function recordOrderCostsTx(tx, orderId) {
  await tx.execute(
    `UPDATE order_items oi JOIN products p ON p.id=oi.product_id
     SET oi.unit_cost_paisa=p.cost_price_paisa
     WHERE oi.order_id=? AND oi.unit_cost_paisa IS NULL AND oi.vendor_id IS NULL AND p.cost_price_paisa>0`,
    [orderId]
  );
}

module.exports = { recordOrderCostsTx };
