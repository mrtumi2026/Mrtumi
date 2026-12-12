'use strict';

/**
 * Digital goods: one fixed category ("digital-goods", categories.is_digital = 1).
 * Products in it are bought without a cart or address, paid in advance, delivered through the
 * order chat, covered by one warranty/guarantee period, and their partner money waits 72 hours.
 */
const mysql = require('../db/mysqlPool');
const { encryptVendorPii, decryptVendorPii } = require('../utils/vendorPii');
const { ValidationError, ConflictError, NotFoundError } = require('../utils/errors');

const HOLD_HOURS = 72;
const DEFAULT_REPLACE_HOURS = 48;
const MESSAGE_MAX = 2000;
const PAYLOAD_MAX = 4000;
const MESSAGES_PER_HOUR = 40;
const OPEN_REPLACEMENT = ['requested', 'overdue'];

const client = (tx) => tx || mysql.createQueryClient(mysql.getPool());
const num = (v) => Number(v);

async function replaceHours(tx) {
  const row = await client(tx).queryOne("SELECT setting_value FROM settings WHERE setting_key='digital_replace_hours'").catch(() => null);
  const hours = Number(row?.setting_value);
  return Number.isInteger(hours) && hours >= 1 && hours <= 720 ? hours : DEFAULT_REPLACE_HOURS;
}

/** True for each product id that sits in the Digital Goods category. */
async function digitalProductIds(tx, productIds) {
  const ids = [...new Set((productIds || []).map(num).filter((n) => Number.isSafeInteger(n) && n > 0))];
  if (!ids.length) return new Set();
  const rows = await client(tx).queryAll(
    `SELECT p.id FROM products p JOIN categories c ON c.id=p.category_id WHERE c.is_digital=1 AND p.id IN (${ids.map(() => '?').join(',')})`, ids);
  return new Set(rows.map((r) => num(r.id)));
}

async function loadOrder(tx, orderId) {
  const order = await client(tx).queryOne(
    `SELECT o.id,o.invoice_no,o.customer_id,o.customer_name,o.customer_phone,o.order_status,o.payment_status,o.fulfilment_type,o.total_paisa,o.reseller_id
       FROM orders o WHERE o.id=?`, [num(orderId)]);
  if (!order) throw new NotFoundError('Order not found.');
  if (order.fulfilment_type !== 'digital') throw new ConflictError('This is not a digital goods order.');
  return order;
}

/** The product line of a digital order and who has to fulfil it (a seller's shop, or the store itself). */
async function orderSeller(tx, orderId) {
  const row = await client(tx).queryOne(
    `SELECT oi.product_id,p.vendor_id,COALESCE(o.warranty_days_snapshot,p.warranty_days) AS warranty_days,COALESCE(o.warranty_note_snapshot,p.warranty_note) AS warranty_note
      FROM order_items oi JOIN products p ON p.id=oi.product_id JOIN orders o ON o.id=oi.order_id
      WHERE oi.order_id=? ORDER BY oi.id LIMIT 1`, [num(orderId)]);
  if (!row) throw new NotFoundError('Order line not found.');
  return {
    productId: num(row.product_id),
    warrantyDays: num(row.warranty_days || 0),
    warrantyNote: row.warranty_note || '',
    actorType: row.vendor_id ? 'vendor' : 'admin',
    actorId: row.vendor_id ? num(row.vendor_id) : null,
  };
}

/**
 * Limits against fake, duplicate and repeated orders for digital goods. Digital orders cost the shop
 * nothing to place, so a bot or a prankster can fill the admin queue; these limits keep that small.
 */
const LIMITS = Object.freeze({ openPerPhone: 3, openPerIp: 6, rejectedPerPhone24h: 3, rejectedPerIp24h: 6 });
async function assertDigitalOrderAllowed(tx, { phone, ip = '', productId }) {
  const db = client(tx);
  const openSql = "o.fulfilment_type='digital' AND o.order_status NOT IN ('cancelled','failed','returned') AND o.payment_status IN ('unpaid','pending_verification')";
  const byPhone = await db.queryOne(`SELECT COUNT(*) AS n, SUM(EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id=o.id AND oi.product_id=?)) AS same
    FROM orders o WHERE o.customer_phone=? AND ${openSql}`, [num(productId), String(phone)]);
  if (num(byPhone?.same) > 0) throw new ConflictError('You already have an order for this item waiting for payment confirmation. Please wait for it to be checked.');
  if (num(byPhone?.n) >= LIMITS.openPerPhone) throw new ConflictError('You have several digital orders waiting for payment confirmation. Please wait until they are checked.');
  const clean = String(ip || '').slice(0, 64);
  if (clean) {
    const byIp = await db.queryOne(`SELECT COUNT(*) AS n FROM orders o WHERE o.client_ip=? AND ${openSql}`, [clean]);
    if (num(byIp?.n) >= LIMITS.openPerIp) throw new ConflictError('Too many digital orders are waiting from this connection. Please try again later.');
  }
  // Payments the admin rejected (wrong or made-up TrxID) count against the phone and the connection for a day.
  const rejPhone = await db.queryOne(`SELECT COUNT(*) AS n FROM order_payments p JOIN orders o ON o.id=p.order_id
    WHERE o.customer_phone=? AND o.fulfilment_type='digital' AND p.status IN ('rejected','failed') AND p.created_at>DATE_SUB(UTC_TIMESTAMP(),INTERVAL 24 HOUR)`, [String(phone)]);
  if (num(rejPhone?.n) >= LIMITS.rejectedPerPhone24h) throw new ConflictError('Too many payments could not be verified. Please contact support.');
  if (clean) {
    const rejIp = await db.queryOne(`SELECT COUNT(*) AS n FROM order_payments p JOIN orders o ON o.id=p.order_id
      WHERE o.client_ip=? AND o.fulfilment_type='digital' AND p.status IN ('rejected','failed') AND p.created_at>DATE_SUB(UTC_TIMESTAMP(),INTERVAL 24 HOUR)`, [clean]);
    if (num(rejIp?.n) >= LIMITS.rejectedPerIp24h) throw new ConflictError('Too many payments could not be verified from this connection. Please contact support.');
  }
}

/** Remembers the guarantee shown to the buyer when the order was placed. */
async function stampWarranty(tx, orderId) {
  await tx.execute(`UPDATE orders o JOIN order_items oi ON oi.id=(SELECT MIN(id) FROM order_items WHERE order_id=o.id) JOIN products p ON p.id=oi.product_id
    SET o.warranty_days_snapshot=p.warranty_days,o.warranty_note_snapshot=p.warranty_note WHERE o.id=? AND o.fulfilment_type='digital'`, [num(orderId)]);
}

const paid = (order) => order.payment_status === 'paid';

// ── Red flags ────────────────────────────────────────────────────────────────

/** An open red flag stops the seller from selling anything until the problem is solved. */
async function openRedFlag(tx, actorType, actorId) {
  if (!actorId) return null;
  return client(tx).queryOne('SELECT id,reason FROM seller_red_flags WHERE actor_type=? AND actor_id=? AND resolved_at IS NULL ORDER BY id LIMIT 1', [actorType, num(actorId)]);
}

async function assertSellerCanSell(tx, actorType, actorId) {
  const flag = await openRedFlag(tx, actorType, actorId);
  if (flag) throw new ConflictError('This seller has an unresolved problem and cannot sell right now.');
}

async function resolveFlagsForReplacement(tx, replacementId) {
  await tx.execute('UPDATE seller_red_flags SET resolved_at=UTC_TIMESTAMP() WHERE replacement_id=? AND resolved_at IS NULL', [num(replacementId)]);
}

// ── Chat ─────────────────────────────────────────────────────────────────────

function cleanText(value, label, max) {
  const text = String(value ?? '').replace(/\u0000/g, '').trim();
  if (!text) throw new ValidationError(`${label} is required.`);
  if (text.length > max) throw new ValidationError(`${label} must be at most ${max} characters.`);
  return text;
}

/** A message from the customer or the seller side. Only after the payment is confirmed. */
async function postMessage({ orderId, senderType, senderId = null, body, imagePath = '' }) {
  if (!['customer', 'staff', 'vendor'].includes(senderType)) throw new ValidationError('Unsupported sender.');
  const text = cleanText(body, 'Message', MESSAGE_MAX);
  return mysql.withTransaction(async (tx) => {
    const order = await loadOrder(tx, orderId);
    if (!paid(order)) throw new ConflictError('Chat opens after the payment is confirmed.');
    const recent = await tx.queryOne(
      "SELECT COUNT(*) AS n FROM digital_order_messages WHERE order_id=? AND sender_type=? AND created_at>DATE_SUB(UTC_TIMESTAMP(),INTERVAL 1 HOUR)", [order.id, senderType]);
    if (num(recent?.n) >= MESSAGES_PER_HOUR) throw new ConflictError('Too many messages. Please wait a little.');
    const last = await tx.queryOne('SELECT body,sender_type FROM digital_order_messages WHERE order_id=? ORDER BY id DESC LIMIT 1', [order.id]);
    if (last && last.sender_type === senderType && last.body === text) throw new ConflictError('This message was just sent.');
    const res = await tx.execute(
      'INSERT INTO digital_order_messages (order_id,sender_type,sender_id,body,image_path) VALUES (?,?,?,?,?)',
      [order.id, senderType, senderId ? num(senderId) : null, text, String(imagePath || '').slice(0, 500)]);
    return { id: num(res.insertId) };
  });
}

/** Messages of one order. The viewer's side is marked read. */
async function listMessages(orderId, viewer) {
  const db = client();
  const rows = await db.queryAll('SELECT id,sender_type,sender_id,body,image_path,read_at,created_at FROM digital_order_messages WHERE order_id=? ORDER BY id LIMIT 500', [num(orderId)]);
  const fromOther = viewer === 'customer' ? "sender_type<>'customer'" : "sender_type='customer'";
  await db.execute(`UPDATE digital_order_messages SET read_at=UTC_TIMESTAMP() WHERE order_id=? AND ${fromOther} AND read_at IS NULL`, [num(orderId)]);
  return rows;
}

async function unreadCount(orderId, viewer) {
  const fromOther = viewer === 'customer' ? "sender_type<>'customer'" : "sender_type='customer'";
  const row = await client().queryOne(`SELECT COUNT(*) AS n FROM digital_order_messages WHERE order_id=? AND ${fromOther} AND read_at IS NULL`, [num(orderId)]);
  return num(row?.n);
}

// ── Delivery ─────────────────────────────────────────────────────────────────

async function writeDelivery(tx, order, { payload, kind, actor }) {
  const text = cleanText(payload, 'Delivery details', PAYLOAD_MAX);
  await tx.execute(
    'INSERT INTO digital_order_deliveries (order_id,kind,payload_enc,delivered_by_type,delivered_by_id) VALUES (?,?,?,?,?)',
    [order.id, kind, encryptVendorPii(text), actor?.type || 'admin', actor?.id ? num(actor.id) : null]);
}

/**
 * Finishes the order the same way a delivered parcel does, so stock, partner earnings, rewards and
 * affiliate commissions follow the ordinary rules (their money then waits 72 hours, see the settlement code).
 */
async function completeOrderTx(tx, order, actor) {
  const userId = actor?.type === 'admin' && actor.id ? num(actor.id) : null;
  const subs = await tx.queryAll("SELECT id,order_id,vendor_id,status FROM vendor_sub_orders WHERE order_id=? AND status<>'cancelled' ORDER BY id FOR UPDATE", [order.id]);
  const settlement = require('../repositories/partnerSettlementRepository');
  for (const so of subs) {
    if (so.status !== 'delivered') {
      await tx.execute("UPDATE vendor_sub_orders SET status='delivered',delivered_at=UTC_TIMESTAMP() WHERE id=?", [so.id]);
      await tx.execute('INSERT INTO vendor_order_status_history(order_id,vendor_id,vendor_sub_order_id,from_status,to_status) VALUES(?,?,?,?,?)', [so.order_id, so.vendor_id, so.id, so.status, 'delivered']);
      await tx.execute('INSERT INTO order_status_history(order_id,vendor_sub_order_id,from_status,to_status,note,changed_by_user_id) VALUES(?,?,?,?,?,?)', [so.order_id, so.id, so.status, 'delivered', 'Digital delivery', userId]);
    }
    await settlement.recordPendingSettlementTx(tx, so.id, { id: userId });
  }
  const phase08 = require('../repositories/phase08Repository');
  const chain = { pending: ['confirmed', 'processing', 'shipped', 'delivered'], confirmed: ['processing', 'shipped', 'delivered'], processing: ['shipped', 'delivered'], shipped: ['delivered'] };
  for (const step of chain[order.order_status] || []) {
    await phase08.transitionOrderTx(tx, order.id, step, 'Digital delivery', { id: userId, type: actor?.type || 'admin' }, `digital:${order.id}:${step}`);
  }
}

/** The seller side hands over the service (login, code, instructions) and completes the order. */
async function deliver({ orderId, payload, actor = {} }) {
  return mysql.withTransaction(async (tx) => {
    const order = await loadOrder(tx, orderId);
    if (!paid(order)) throw new ConflictError('Confirm the payment before delivering.');
    if (['delivered', 'cancelled', 'returned', 'failed'].includes(order.order_status)) throw new ConflictError('This order is already closed.');
    await writeDelivery(tx, order, { payload, kind: 'delivery', actor });
    await completeOrderTx(tx, order, actor);
    return { orderId: order.id };
  });
}

/** What the customer (or the seller side) may read. Never written to logs. */
async function listDeliveries(orderId) {
  const rows = await client().queryAll('SELECT id,kind,payload_enc,created_at FROM digital_order_deliveries WHERE order_id=? ORDER BY id', [num(orderId)]);
  return rows.map((r) => ({ id: num(r.id), kind: r.kind, text: decryptVendorPii(r.payload_enc), createdAt: r.created_at }));
}

// ── Warranty and replacement ────────────────────────────────────────────────

async function deliveredAt(tx, orderId) {
  const row = await tx.queryOne('SELECT MIN(created_at) AS at FROM digital_order_deliveries WHERE order_id=? AND kind=\'delivery\'', [num(orderId)]);
  return row?.at || null;
}

/** What the order page shows about the guarantee, and whether the customer may still ask for a replacement. */
async function warrantyState(orderId) {
  const db = client();
  const seller = await orderSeller(db, orderId);
  let canRequest = false;
  if (seller.warrantyDays > 0) {
    const at = await deliveredAt(db, orderId);
    if (at) {
      const within = await db.queryOne('SELECT (? >= DATE_SUB(UTC_TIMESTAMP(),INTERVAL ? DAY)) AS ok', [at, seller.warrantyDays]);
      canRequest = Boolean(num(within?.ok));
    }
  }
  return { days: seller.warrantyDays, note: seller.warrantyNote, canRequest, sellerType: seller.actorType, sellerId: seller.actorId, productId: seller.productId };
}

async function requestReplacement({ orderId, customerId = null, resellerId = null, reason }) {
  const text = cleanText(reason, 'Reason', 500);
  return mysql.withTransaction(async (tx) => {
    const order = await loadOrder(tx, orderId);
    // The buyer is the customer, or the reseller when the order was placed from the reseller panel.
    const buyerOk = resellerId ? (order.reseller_id && num(order.reseller_id) === num(resellerId)) : (order.customer_id && num(order.customer_id) === num(customerId));
    if (!buyerOk) throw new NotFoundError('Order not found.');
    const seller = await orderSeller(tx, order.id);
    if (!seller.warrantyDays) throw new ConflictError('This product has no replacement guarantee.');
    const at = await deliveredAt(tx, order.id);
    if (!at) throw new ConflictError('The service has not been delivered yet.');
    const within = await tx.queryOne('SELECT (? >= DATE_SUB(UTC_TIMESTAMP(),INTERVAL ? DAY)) AS ok', [at, seller.warrantyDays]);
    if (!num(within?.ok)) throw new ConflictError('The guarantee period for this order is over.');
    const open = await tx.queryOne(`SELECT id FROM digital_replacements WHERE order_id=? AND status IN ('requested','overdue') LIMIT 1`, [order.id]);
    if (open) throw new ConflictError('A replacement request is already open for this order.');
    const hours = await replaceHours(tx);
    const res = await tx.execute(
      'INSERT INTO digital_replacements (order_id,customer_id,reason,status,due_at) VALUES (?,?,?,\'requested\',DATE_ADD(UTC_TIMESTAMP(),INTERVAL ? HOUR))',
      [order.id, order.customer_id ? num(order.customer_id) : null, text, hours]);
    return { id: num(res.insertId), dueHours: hours };
  });
}

/** The seller replaces the service. Closes the request and lifts the red flag it caused. */
async function resolveReplacement({ replacementId, payload, actor = {} }) {
  return mysql.withTransaction(async (tx) => {
    const rep = await tx.queryOne('SELECT id,order_id,status FROM digital_replacements WHERE id=? FOR UPDATE', [num(replacementId)]);
    if (!rep) throw new NotFoundError('Replacement request not found.');
    if (!OPEN_REPLACEMENT.includes(rep.status)) throw new ConflictError('This request is already closed.');
    const order = await loadOrder(tx, rep.order_id);
    await writeDelivery(tx, order, { payload, kind: 'replacement', actor });
    await tx.execute("UPDATE digital_replacements SET status='replaced',resolved_at=UTC_TIMESTAMP(),resolved_by_type=?,resolved_by_id=? WHERE id=?",
      [actor?.type || 'admin', actor?.id ? num(actor.id) : null, rep.id]);
    await resolveFlagsForReplacement(tx, rep.id);
    return { id: num(rep.id), orderId: num(order.id) };
  });
}

/**
 * Requests nobody answered in time become "overdue": the seller gets a red flag (and cannot sell)
 * and the order's partner money stays held until the service is replaced. Safe to run often.
 */
async function sweepOverdueReplacements(limit = 100) {
  return mysql.withTransaction(async (tx) => {
    const rows = await tx.queryAll(
      "SELECT id,order_id FROM digital_replacements WHERE status='requested' AND due_at<=UTC_TIMESTAMP() ORDER BY id LIMIT ? FOR UPDATE", [Math.max(1, Math.min(500, num(limit) || 100))]);
    let flagged = 0;
    for (const rep of rows) {
      await tx.execute("UPDATE digital_replacements SET status='overdue' WHERE id=? AND status='requested'", [rep.id]);
      const seller = await orderSeller(tx, rep.order_id);
      if (seller.actorType === 'vendor') {
        await tx.execute(
          'INSERT IGNORE INTO seller_red_flags (actor_type,actor_id,order_id,replacement_id,reason) VALUES (?,?,?,?,?)',
          ['vendor', seller.actorId, num(rep.order_id), num(rep.id), 'Replacement not given in time']);
        flagged += 1;
      }
    }
    return { overdue: rows.length, flagged };
  });
}

/** True while a replacement request for the order is unanswered: the order's partner money must wait. */
async function hasOpenReplacement(tx, orderId) {
  const row = await client(tx).queryOne("SELECT 1 AS x FROM digital_replacements WHERE order_id=? AND status IN ('requested','overdue') LIMIT 1", [num(orderId)]);
  return Boolean(row);
}

module.exports = {
  stampWarranty, assertDigitalOrderAllowed, LIMITS,
  HOLD_HOURS, DEFAULT_REPLACE_HOURS, replaceHours, digitalProductIds, loadOrder, orderSeller,
  openRedFlag, assertSellerCanSell,
  postMessage, listMessages, unreadCount,
  deliver, listDeliveries,
  warrantyState, requestReplacement, resolveReplacement, sweepOverdueReplacements, hasOpenReplacement,
};
