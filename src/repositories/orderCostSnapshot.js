'use strict';

/**
 * Freeze the cost of the shop's own products on a new order, so a later price
 * change never rewrites the profit of a past sale. Vendor items are not touched:
 * their cost is the vendor's share stored in order_price_snapshots.
 * The same step records whether each item could be returned when it was bought.
 */
async function recordOrderCostsTx(tx, orderId) {
  await tx.execute(
    `UPDATE order_items oi JOIN products p ON p.id=oi.product_id
     LEFT JOIN product_variants v ON v.id=oi.variant_id
     SET oi.unit_cost_paisa=COALESCE(NULLIF(v.cost_price_paisa,0),p.cost_price_paisa)
     WHERE oi.order_id=? AND oi.unit_cost_paisa IS NULL AND oi.vendor_id IS NULL
       AND COALESCE(NULLIF(v.cost_price_paisa,0),p.cost_price_paisa)>0`,
    [orderId]
  );
  await tx.execute(
    `UPDATE order_items oi JOIN products p ON p.id=oi.product_id
     SET oi.is_returnable=p.is_returnable
     WHERE oi.order_id=? AND oi.is_returnable IS NULL`,
    [orderId]
  );
}

module.exports = { recordOrderCostsTx };
