'use strict';

/**
 * The "track my order" page of a signed-in customer: the customer's own orders only, each with
 * the step it has reached and the dated parcel news.
 */
const mysql = require('../db/mysqlPool');
const { orderStatusLabel } = require('../utils/orderLabels');
const tracking = require('./courierTrackingService');

// 0 received, 1 confirmed, 2 being prepared, 3 on the way, 4 delivered.
const STEP_OF = Object.freeze({
  pending: 0, order_placed: 0, confirmed: 1, vendor_accepted: 2, processing: 2, packed: 2, ready_for_pickup: 2,
  shipped: 3, in_transit: 3, failed_delivery: 3, delivered: 4, completed: 4, return_requested: 4,
});
const STOPPED = new Set(['cancelled', 'failed', 'returned']);

/**
 * A parcel can be further ahead than the order record, but only when every parcel is. "Delivered"
 * comes from the order record alone: an order can also hold shop items that have no vendor parcel.
 */
function reachedStep(orderStatus, parcels = []) {
  const own = STEP_OF[orderStatus] ?? 0;
  const moving = parcels.filter((parcel) => parcel.kind === 'vendor' && !STOPPED.has(parcel.status));
  if (!moving.length) return own;
  return Math.max(own, Math.min(3, ...moving.map((parcel) => STEP_OF[parcel.status] ?? 0)));
}

const likeText = (value) => `%${value.replace(/[\\%_]/g, '\\$&')}%`;

async function listTrackedOrders(customerId, { query = '', locale = 'bn', limit = 5 } = {}) {
  const owner = Number(customerId);
  if (!Number.isSafeInteger(owner) || owner < 1) return [];
  const db = mysql.createQueryClient(mysql.getPool());
  const params = [owner];
  let filter = '';
  if (query) {
    // The end of an invoice number is enough, so the whole long number need not be typed.
    filter = ` AND (o.invoice_no = ? OR o.courier_tracking_id = ?${query.length >= 4 ? ' OR o.invoice_no LIKE ?' : ''}
      OR EXISTS (SELECT 1 FROM vendor_sub_orders so JOIN fulfillment_shipments fs ON fs.vendor_sub_order_id = so.id
        WHERE so.order_id = o.id AND fs.tracking_id = ?))`;
    params.push(query, query, ...(query.length >= 4 ? [likeText(query)] : []), query);
  }
  const rows = await db.queryAll(
    `SELECT o.id, o.invoice_no, o.order_status, o.total_paisa, o.created_at
       FROM orders o WHERE o.customer_id = ?${filter} ORDER BY o.id DESC LIMIT ${limit === 1 ? 1 : 5}`, params);
  const english = locale === 'en';
  const orders = [];
  for (const row of rows) {
    const status = String(row.order_status || '');
    const parcels = await tracking.safeOrderParcels(row.id, { locale });
    const items = await db.queryAll('SELECT product_name, qty FROM order_items WHERE order_id = ? ORDER BY id', [row.id]);
    orders.push({
      id: Number(row.id), invoiceNo: row.invoice_no, status, statusLabel: orderStatusLabel(status, english),
      total: Number(row.total_paisa || 0) / 100, createdAt: row.created_at,
      stopped: STOPPED.has(status), step: reachedStep(status, parcels), parcels, items,
    });
  }
  return orders;
}

module.exports = { listTrackedOrders, reachedStep };
