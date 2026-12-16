'use strict';

const crypto = require('crypto');
const { env } = require('../config/env');
const mysql = require('../db/mysqlPool');
const { normalizeBdPhone, requirePaisaInt, requireString, requirePositiveInt } = require('../utils/validator');
const { ValidationError, ConflictError, NotFoundError } = require('../utils/errors');

const TRANSITIONS = Object.freeze({
  pending: ['confirmed', 'cancelled', 'failed'],
  confirmed: ['processing', 'cancelled', 'failed'],
  processing: ['shipped', 'cancelled', 'failed'],
  shipped: ['delivered', 'return_requested'],
  delivered: ['return_requested'],
  // Final return acceptance/restock is intentionally disabled pending owner-approved partial-return, inspection, refund and disposition policy.
  return_requested: ['returned'],
  cancelled: [], failed: [], returned: [],
});
const REFUND_STATES = Object.freeze({
  requested: ['approved', 'rejected'],
  approved: ['rejected'],
  processing: ['failed'],
  succeeded: [], failed: [], rejected: [],
});
const RESERVED_REFUND_STATES = ['requested', 'pending', 'approved', 'processing', 'succeeded', 'completed'];
const REFUNDABLE_ORDER_STATES = Object.freeze(['cancelled', 'failed', 'delivered', 'returned']);
const INCOMPLETE_STATES = Object.freeze({
  abandoned: ['contacted', 'recovery_started', 'recovered', 'withdrawn'],
  contacted: ['recovery_started', 'recovered', 'withdrawn'],
  recovery_started: ['contacted', 'recovered', 'withdrawn'],
  recovered: [], withdrawn: [],
});

function assertMysql() {
  if (env.db.client !== 'mysql') throw new Error('Phase 08 order operations require MySQL/InnoDB.');
}
function client() { assertMysql(); return mysql.createQueryClient(mysql.getPool()); }
function safeHash(value, secret = env.sessionSecret) {
  return crypto.createHmac('sha256', secret).update(String(value)).digest('hex');
}
function validateOtpPolicy(input = {}) {
  const expirySeconds = Number(input.expirySeconds ?? 300);
  const maxAttempts = Number(input.maxAttempts ?? 5);
  const cooldownSeconds = Number(input.cooldownSeconds ?? 60);
  const maxPerHour = Number(input.maxPerHour ?? 5);
  if (!Number.isInteger(expirySeconds) || expirySeconds < 60 || expirySeconds > 900) throw new ValidationError('OTP expiry must be 60–900 seconds.');
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) throw new ValidationError('OTP attempts must be 1–10.');
  if (!Number.isInteger(cooldownSeconds) || cooldownSeconds < 30 || cooldownSeconds > 3600) throw new ValidationError('OTP cooldown must be 30–3600 seconds.');
  if (!Number.isInteger(maxPerHour) || maxPerHour < 1 || maxPerHour > 10) throw new ValidationError('OTP hourly issue limit must be 1–10.');
  return { enabled: input.enabled === true, expirySeconds, maxAttempts, cooldownSeconds, maxPerHour };
}
function validateAdvancePolicy(input = {}) {
  const mode = String(input.mode || 'off');
  if (!['off', 'fixed', 'percent'].includes(mode)) throw new ValidationError('Advance mode must be off, fixed or percent.');
  const value = Number(input.value ?? 0);
  if (!Number.isSafeInteger(value) || value < 0 || (mode === 'percent' && value > 100)) throw new ValidationError('Advance amount must be a non-negative integer (percent 0–100).');
  const minimumPaisa = requirePaisaInt(input.minimumPaisa ?? 0, 'minimum order');
  const maximumPaisa = input.maximumPaisa == null || input.maximumPaisa === '' ? null : requirePaisaInt(input.maximumPaisa, 'maximum order');
  if (maximumPaisa !== null && maximumPaisa < minimumPaisa) throw new ValidationError('Maximum order value cannot be below minimum.');
  return { mode, value, minimumPaisa, maximumPaisa };
}
function calculateAdvance(totalPaisa, policyInput) {
  const total = requirePaisaInt(totalPaisa, 'order total');
  const policy = validateAdvancePolicy(policyInput);
  if (policy.mode === 'off' || total < policy.minimumPaisa || (policy.maximumPaisa !== null && total > policy.maximumPaisa)) return 0;
  if (policy.mode === 'fixed') return Math.min(total, policy.value);
  // Percentage rounding is floor in integer paisa; no floating point is used.
  return Number((BigInt(total) * BigInt(policy.value)) / 100n);
}
function computeOrderPayment(totalPaisa, paidPaisa, policyInput) {
  const total = requirePaisaInt(totalPaisa, 'order total');
  const paid = requirePaisaInt(paidPaisa, 'recorded paid amount');
  if (paid > total) throw new ValidationError('Recorded paid amount cannot exceed the order total.');
  const requiredAdvance = calculateAdvance(total, policyInput);
  const dueAdvance = Math.max(0, requiredAdvance - paid);
  return { totalPaisa: total, paidPaisa: paid, requiredAdvancePaisa: requiredAdvance, advanceDuePaisa: dueAdvance, codDuePaisa: total - paid };
}
function otpDigest(phone, code, secret = env.sessionSecret) {
  return crypto.createHmac('sha256', secret).update(`${phone}:${code}`).digest('hex');
}
function makeOtp() { return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0'); }

async function insertAudit(tx, actor, action, entityType, entityId, beforeState, afterState) {
  const { logger } = require('../utils/logger');
  await tx.execute(`INSERT INTO audit_logs (actor_type,actor_id,action,entity_type,entity_id,before_json,after_json,ip_address,user_agent)
    VALUES (?,?,?,?,?,?,?,?,?)`, [actor?.type || (actor?.id ? 'admin' : 'system'), actor?.id || null, action, entityType, String(entityId), JSON.stringify(logger.redactValue(beforeState || {})), JSON.stringify(logger.redactValue(afterState || {})), String(actor?.ip || '').slice(0,64), String(actor?.userAgent || '').slice(0,255)]);
}
function orderReservationKey(orderId) { return `order:${orderId}`; }
function normalizeOrderLines(rawLines) {
  const byLine = new Map();
  for (const line of rawLines) {
    const productId = Number(line.product_id);
    const variantId = line.variant_id == null ? null : Number(line.variant_id);
    const qty = Number(line.qty);
    if (!Number.isSafeInteger(productId) || productId < 1 || (variantId !== null && (!Number.isSafeInteger(variantId) || variantId < 1)) || !Number.isSafeInteger(qty) || qty < 1 || qty > 100_000) throw new ValidationError('Order contains an invalid product, variant or quantity.');
    byLine.set(`${productId}:${variantId || 0}`, { productId, variantId, qty: (byLine.get(`${productId}:${variantId || 0}`)?.qty || 0) + qty });
  }
  return [...byLine.values()].sort((a,b) => a.productId-b.productId || (a.variantId||0)-(b.variantId||0));
}
// A placed order is a commitment: COD and manually verified orders ship hours or days later.
const ORDER_RESERVATION_DAYS = 90;

async function reserveOrderInventoryTx(tx, orderId, actor = {}) {
  const key = orderReservationKey(orderId);
  const order=await tx.queryOne('SELECT id,order_status FROM orders WHERE id=? FOR UPDATE',[orderId]);
  if(!order)throw new NotFoundError('Order not found.');
  if(!['pending','confirmed'].includes(order.order_status))throw new ConflictError(`Cannot reserve inventory for an order in ${order.order_status} state.`);
  const items = await tx.queryAll('SELECT product_id, variant_id, SUM(qty) AS qty FROM order_items WHERE order_id=? GROUP BY product_id, variant_id ORDER BY product_id, variant_id', [orderId]);
  const lines = normalizeOrderLines(items);
  if (!lines.length) throw new ConflictError('Cannot confirm an order without order lines.');
  const hash = crypto.createHash('sha256').update(JSON.stringify(lines)).digest('hex');
  const existing = await tx.queryAll('SELECT product_id, variant_id, qty, request_hash, status FROM stock_reservations WHERE reservation_key=? ORDER BY product_id, variant_id', [key]);
  if (existing.length) {
    if (existing.length !== lines.length || existing.some((row) => row.request_hash !== hash)) throw new ConflictError('Order already has a different inventory reservation.');
    if (existing.every((row) => row.status === 'active' || row.status === 'consumed')) return { replayed: true, rows: existing.length };
    throw new ConflictError('This order reservation was already released and cannot be recreated.');
  }
  const products = await tx.lockRowsById('products', lines.map((l) => l.productId), ['id','vendor_id','stock_on_hand','stock_reserved','vendor_stock_on_hand','vendor_stock_reserved','status','is_archived']);
  const productsById = new Map(products.map((p) => [Number(p.id), p]));
  const vendorIds=[...new Set(products.map(p=>Number(p.vendor_id)).filter(Boolean))];
  const vendors=vendorIds.length?await tx.queryAll(`SELECT id,status,lifecycle_status FROM vendors WHERE id IN (${vendorIds.map(()=>'?').join(',')}) ORDER BY id FOR UPDATE`,vendorIds):[];
  const vendorsById=new Map(vendors.map(v=>[Number(v.id),v]));
  const variantIds = lines.filter((l) => l.variantId).map((l) => l.variantId);
  const variants = variantIds.length ? await tx.queryAll(`SELECT id, product_id, stock_on_hand, stock_reserved, status FROM product_variants WHERE id IN (${variantIds.map(() => '?').join(',')}) ORDER BY id FOR UPDATE`, variantIds) : [];
  const variantsById = new Map(variants.map((v) => [Number(v.id), v]));
  for (const line of lines) {
    const p = productsById.get(line.productId);
    if (!p || Number(p.status) !== 1 || Number(p.is_archived)) throw new ConflictError(`Product ${line.productId} is unavailable.`);
    if(p.vendor_id){const owner=vendorsById.get(Number(p.vendor_id));if(!owner||Number(owner.status)!==1||owner.lifecycle_status!=='active')throw new ConflictError(`Product ${line.productId} is unavailable.`);}
    if (line.variantId && (!variantsById.has(line.variantId) || Number(variantsById.get(line.variantId).product_id) !== line.productId || Number(variantsById.get(line.variantId).status) !== 1)) throw new ConflictError(`Variant ${line.variantId} is unavailable.`);
    const pool = p.vendor_id ? 'vendor' : 'warehouse';
    const onHand = line.variantId ? Number(variantsById.get(line.variantId).stock_on_hand) : Number(p[pool === 'vendor' ? 'vendor_stock_on_hand' : 'stock_on_hand']);
    const reserved = line.variantId ? Number(variantsById.get(line.variantId).stock_reserved) : Number(p[pool === 'vendor' ? 'vendor_stock_reserved' : 'stock_reserved']);
    if (onHand - reserved < line.qty) throw new ConflictError(`Insufficient available stock for product ${line.productId}.`);
  }
  const expiresAt = new Date(Date.now() + ORDER_RESERVATION_DAYS * 24 * 60 * 60 * 1000);
  for (const line of lines) {
    const p = productsById.get(line.productId);
    const pool = p.vendor_id ? 'vendor' : 'warehouse';
    if (line.variantId) await tx.execute('UPDATE product_variants SET stock_reserved=stock_reserved+? WHERE id=?', [line.qty,line.variantId]);
    if (!line.variantId) {
      const reservationColumn = pool === 'vendor' ? 'vendor_stock_reserved' : 'stock_reserved';
      await tx.execute(`UPDATE products SET ${reservationColumn}=${reservationColumn}+? WHERE id=?`, [line.qty,line.productId]);
    }
    await tx.execute('INSERT INTO stock_reservations (product_id,variant_id,stock_pool,qty,reservation_key,request_hash,status,expires_at) VALUES (?,?,?,?,?,?,?,?)', [line.productId,line.variantId,pool,line.qty,key,hash,'active',expiresAt]);
  }
  return { replayed: false, rows: lines.length };
}
async function releaseOrderInventoryTx(tx, orderId, actor = {}, reason = 'Order cancelled') {
  const reservations = await tx.queryAll('SELECT id,product_id,variant_id,stock_pool,qty FROM stock_reservations WHERE reservation_key=? AND status="active" ORDER BY product_id,variant_id FOR UPDATE', [orderReservationKey(orderId)]);
  if (!reservations.length) return { released: 0 };
  const lockedProducts=await tx.lockRowsById('products', reservations.map((r) => Number(r.product_id)), ['id','vendor_id','stock_reserved','vendor_stock_reserved']);
  const productMap=new Map(lockedProducts.map(p=>[Number(p.id),p]));
  for (const r of reservations) {
    const col = r.stock_pool === 'vendor' ? 'vendor_stock_reserved' : 'stock_reserved';
    const product=productMap.get(Number(r.product_id));
    if (!product) throw new ConflictError('Cannot release an inventory reservation whose product no longer exists.');
    if (r.variant_id) { const variant=await tx.queryOne('SELECT stock_reserved FROM product_variants WHERE id=? FOR UPDATE',[r.variant_id]); if(!variant||Number(variant.stock_reserved)<Number(r.qty))throw new ConflictError('Cannot release variant inventory that is not reserved.'); await tx.execute('UPDATE product_variants SET stock_reserved=stock_reserved-? WHERE id=?',[r.qty,r.variant_id]); }
    else { if(Number(product[col])<Number(r.qty))throw new ConflictError('Cannot release an inventory reservation that is not held.'); await tx.execute(`UPDATE products SET ${col}=${col}-? WHERE id=?`,[r.qty,r.product_id]); }
    await tx.execute('UPDATE stock_reservations SET status="released" WHERE id=? AND status="active"', [r.id]);
    await tx.execute('INSERT INTO stock_ledger (product_id,variant_id,stock_pool,vendor_id,movement_type,qty_delta,balance_after,reference_type,reference_id,reason,actor_user_id) SELECT p.id,?,?,p.vendor_id,?,?,CASE WHEN ?="vendor" THEN p.vendor_stock_on_hand ELSE p.stock_on_hand END,"order",?,?,? FROM products p WHERE p.id=?', [r.variant_id,r.stock_pool,'release',0,r.stock_pool,orderId,reason,actor.id||null,r.product_id]);
  }
  return { released: reservations.length };
}
async function expireOrderInventoryTx(tx, orderId) {
  const id = requirePositiveInt(orderId, 'order ID');
  // Serialize against order transitions first, matching transitionOrder's lock order.
  const order = await tx.queryOne('SELECT id,order_status FROM orders WHERE id=? FOR UPDATE', [id]);
  if (!order) throw new NotFoundError('Order not found while expiring its reservation.');
  const key = orderReservationKey(id);
  const reservations = await tx.queryAll('SELECT id,product_id,variant_id,stock_pool,qty FROM stock_reservations WHERE reservation_key=? AND status="active" AND expires_at<=UTC_TIMESTAMP() ORDER BY product_id,variant_id FOR UPDATE', [key]);
  if (!reservations.length) return { expired: 0, orderId: id };
  const lockedProducts = await tx.lockRowsById('products', reservations.map((r) => Number(r.product_id)), ['id','vendor_id','stock_reserved','vendor_stock_reserved']);
  const productMap = new Map(lockedProducts.map((p) => [Number(p.id), p]));
  for (const r of reservations) {
    const col = r.stock_pool === 'vendor' ? 'vendor_stock_reserved' : 'stock_reserved';
    const product = productMap.get(Number(r.product_id));
    if (!product) throw new ConflictError('Cannot expire a reservation whose product no longer exists.');
    if (r.variant_id) { const variant=await tx.queryOne('SELECT stock_reserved FROM product_variants WHERE id=? FOR UPDATE',[r.variant_id]); if(!variant||Number(variant.stock_reserved)<Number(r.qty))throw new ConflictError('Cannot expire variant inventory that is not reserved.'); await tx.execute('UPDATE product_variants SET stock_reserved=stock_reserved-? WHERE id=?',[r.qty,r.variant_id]); }
    else { if(Number(product[col])<Number(r.qty))throw new ConflictError('Cannot expire an inventory reservation that is not held.'); await tx.execute(`UPDATE products SET ${col}=${col}-? WHERE id=?`,[r.qty,r.product_id]); }
    const changed = await tx.execute('UPDATE stock_reservations SET status="expired" WHERE id=? AND status="active" AND expires_at<=UTC_TIMESTAMP()', [r.id]);
    if (Number(changed.affectedRows) !== 1) throw new ConflictError('Reservation changed while it was being expired.');
    await tx.execute('INSERT INTO stock_ledger (product_id,variant_id,stock_pool,vendor_id,movement_type,qty_delta,balance_after,reference_type,reference_id,reason,actor_user_id) SELECT p.id,?,?,p.vendor_id,?,?,CASE WHEN ?="vendor" THEN p.vendor_stock_on_hand ELSE p.stock_on_hand END,"order",?,"Expired order reservation",NULL FROM products p WHERE p.id=?', [r.variant_id,r.stock_pool,'release',0,r.stock_pool,id,r.product_id]);
  }
  await insertAudit(tx, { type: 'system' }, 'inventory.reservation.expired', 'order', id, { activeReservationRows: reservations.length }, { expiredReservationRows: reservations.length, orderStatusUnchanged: order.order_status });
  return { expired: reservations.length, orderId: id };
}

function validateExpiryLimit(limit) {
  const batchSize = Number(limit);
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 1000) throw new ValidationError('Reservation expiry batch limit must be an integer from 1 to 1000.');
  return batchSize;
}
async function listExpiredOrderReservationCandidates({ limit = 100 } = {}) {
  assertMysql();
  const batchSize = validateExpiryLimit(limit);
  return client().queryAll('SELECT reservation_key,COUNT(*) AS reservation_rows,MIN(expires_at) AS earliest_expiry FROM stock_reservations WHERE status="active" AND expires_at<=UTC_TIMESTAMP() AND reservation_key LIKE "order:%" GROUP BY reservation_key ORDER BY MIN(expires_at),reservation_key LIMIT ?', [batchSize]);
}
async function expireExpiredOrderReservations({ limit = 100 } = {}) {
  assertMysql();
  const batchSize = validateExpiryLimit(limit);
  const db = client();
  const candidates = await db.queryAll('SELECT reservation_key FROM stock_reservations WHERE status="active" AND expires_at<=UTC_TIMESTAMP() AND reservation_key LIKE "order:%" GROUP BY reservation_key ORDER BY MIN(expires_at),reservation_key LIMIT ?', [batchSize]);
  const results = [];
  for (const row of candidates) {
    const match = /^order:([1-9][0-9]*)$/.exec(String(row.reservation_key));
    if (!match) continue;
    const orderId = Number(match[1]);
    if (!Number.isSafeInteger(orderId)) continue;
    results.push(await mysql.withTransaction((tx) => expireOrderInventoryTx(tx, orderId)));
  }
  return { examined: candidates.length, expiredOrders: results.filter((result) => result.expired > 0).length, expiredReservations: results.reduce((sum, result) => sum + result.expired, 0), results };
}

async function consumeOrderInventoryTx(tx, orderId, actor = {}) {
  const rows = await tx.queryAll('SELECT id,product_id,variant_id,stock_pool,qty,expires_at FROM stock_reservations WHERE reservation_key=? AND status="active" ORDER BY product_id,variant_id FOR UPDATE', [orderReservationKey(orderId)]);
  if (!rows.length) throw new ConflictError('Order has no active inventory reservation; stock was not decremented.');
  // A row that is still "active" still holds its stock, so it can be shipped even if its date has passed.
  await tx.lockRowsById('products', rows.map((r) => Number(r.product_id)), ['id','vendor_id','stock_on_hand','stock_reserved','vendor_stock_on_hand','vendor_stock_reserved']);
  for (const r of rows) {
    const pool = r.stock_pool === 'vendor' ? 'vendor' : 'warehouse';
    const onHandCol = pool === 'vendor' ? 'vendor_stock_on_hand' : 'stock_on_hand';
    const reservedCol = pool === 'vendor' ? 'vendor_stock_reserved' : 'stock_reserved';
    const variant = r.variant_id ? await tx.queryOne('SELECT stock_on_hand,stock_reserved FROM product_variants WHERE id=? FOR UPDATE', [r.variant_id]) : null;
    if (r.variant_id && (!variant || Number(variant.stock_on_hand) < Number(r.qty) || Number(variant.stock_reserved) < Number(r.qty))) throw new ConflictError('Reserved variant stock is no longer consistent.');
    const product = await tx.queryOne(`SELECT ${onHandCol} AS hand,${reservedCol} AS reserved,vendor_id FROM products WHERE id=? FOR UPDATE`, [r.product_id]);
    if (!product) throw new ConflictError('Reserved product no longer exists.');
    let balance;
    if (r.variant_id) {
      if (!variant || Number(variant.stock_on_hand) < Number(r.qty) || Number(variant.stock_reserved) < Number(r.qty)) throw new ConflictError('Reserved variant stock is no longer consistent.');
      await tx.execute('UPDATE product_variants SET stock_on_hand=stock_on_hand-?,stock_reserved=stock_reserved-? WHERE id=?', [r.qty,r.qty,r.variant_id]);
      await tx.execute('UPDATE products SET sold_count=sold_count+? WHERE id=?', [r.qty,r.product_id]);
      balance = Number(variant.stock_on_hand) - Number(r.qty);
    } else {
      if (Number(product.hand) < Number(r.qty) || Number(product.reserved) < Number(r.qty)) throw new ConflictError('Reserved product stock is no longer consistent.');
      await tx.execute(`UPDATE products SET ${onHandCol}=${onHandCol}-?,${reservedCol}=${reservedCol}-?,sold_count=sold_count+? WHERE id=?`, [r.qty,r.qty,r.qty,r.product_id]);
      balance = Number(product.hand) - Number(r.qty);
    }
    await tx.execute('UPDATE stock_reservations SET status="consumed" WHERE id=? AND status="active"', [r.id]);
    await tx.execute('INSERT INTO stock_ledger (product_id,variant_id,stock_pool,vendor_id,movement_type,qty_delta,balance_after,reference_type,reference_id,reason,actor_user_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)', [r.product_id,r.variant_id,pool,product.vendor_id,'sale',-Number(r.qty),balance,'order',orderId,'Order fulfilled',actor.id||null]);
  }
  return { consumed: rows.length };
}

async function restoreReturnedInventoryTx(tx, orderId, actor = {}, reason = 'Returned order') {
  const rows=await tx.queryAll('SELECT id,product_id,variant_id,stock_pool,qty FROM stock_reservations WHERE reservation_key=? AND status=\"consumed\" ORDER BY product_id,variant_id FOR UPDATE',[orderReservationKey(orderId)]);
  if(!rows.length)return {restored:0};
  const products=await tx.lockRowsById('products',rows.map(r=>Number(r.product_id)),['id','vendor_id','stock_on_hand','vendor_stock_on_hand']);
  const byId=new Map(products.map(p=>[Number(p.id),p]));
  for(const r of rows){
    const product=byId.get(Number(r.product_id));
    if(!product)throw new ConflictError('Cannot restore returned inventory because its product no longer exists.');
    const pool=r.stock_pool==='vendor'?'vendor':'warehouse';
    const onHandCol=pool==='vendor'?'vendor_stock_on_hand':'stock_on_hand';
    if(r.variant_id){
      const variant=await tx.queryOne('SELECT stock_on_hand FROM product_variants WHERE id=? FOR UPDATE',[r.variant_id]);
      if(!variant)throw new ConflictError('Cannot restore returned inventory because its variant no longer exists.');
      await tx.execute('UPDATE product_variants SET stock_on_hand=stock_on_hand+? WHERE id=?',[r.qty,r.variant_id]);
    }
    const balance=r.variant_id
      ? Number((await tx.queryOne('SELECT stock_on_hand FROM product_variants WHERE id=?',[r.variant_id])).stock_on_hand)
      : Number(product[onHandCol])+Number(r.qty);
    if(!r.variant_id) await tx.execute(`UPDATE products SET ${onHandCol}=${onHandCol}+? WHERE id=?`,[r.qty,r.product_id]);
    await tx.execute('UPDATE stock_reservations SET status=\"returned\" WHERE id=? AND status=\"consumed\"',[r.id]);
    await tx.execute('INSERT INTO stock_ledger (product_id,variant_id,stock_pool,vendor_id,movement_type,qty_delta,balance_after,reference_type,reference_id,reason,actor_user_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)',[r.product_id,r.variant_id,pool,product.vendor_id,'return',Number(r.qty),balance,'order',orderId,reason,actor.id||null]);
  }
  return {restored:rows.length};
}

async function transitionOrderTx(tx, orderIdInput, toStatus, note, actor = {}, requestKeyInput) {
  const id = requirePositiveInt(orderIdInput, 'order ID');
  const target = String(toStatus || '').trim();
  const reason = requireString(note, 'transition reason', { min: 3, max: 255 });
  const key = requireString(requestKeyInput, 'transition request key', { min: 8, max: 128 });
  if (!Object.hasOwn(TRANSITIONS, target)) throw new ValidationError('Invalid target order status.');
  let prior = await tx.queryOne('SELECT order_id,to_status FROM order_status_history WHERE request_key=?', [key]);
  if (prior) {
    if (Number(prior.order_id) !== id || prior.to_status !== target) throw new ConflictError('Status request key was already used for a different transition.');
    return { id, to: target, replayed: true };
  }
  const order = await tx.queryOne('SELECT id,order_status,reseller_id,reseller_margin_paisa,invoice_no,fulfilment_type FROM orders WHERE id=? FOR UPDATE', [id]);
  if (!order) throw new NotFoundError('Order not found.');
  // Recheck after locking the parent order so a concurrent retry observes the committed key.
  prior = await tx.queryOne('SELECT order_id,to_status FROM order_status_history WHERE request_key=? FOR UPDATE', [key]);
  if (prior) {
    if (Number(prior.order_id) !== id || prior.to_status !== target) throw new ConflictError('Status request key was already used for a different transition.');
    return { id, to: target, replayed: true };
  }
  const from = String(order.order_status);
  if (!TRANSITIONS[from]?.includes(target)) throw new ConflictError(`Order cannot move from ${from} to ${target}.`);
  if(target==='returned'){
    const incomplete=await tx.queryOne(`SELECT COUNT(*) AS n FROM order_items oi LEFT JOIN (SELECT ri.order_item_id,SUM(ri.qty) AS inspected_qty FROM customer_return_items ri JOIN customer_return_requests rr ON rr.id=ri.return_request_id WHERE rr.order_id=? AND rr.status='inspected' AND ri.disposition<>'pending_inspection' GROUP BY ri.order_item_id) returned ON returned.order_item_id=oi.id WHERE oi.order_id=? AND COALESCE(returned.inspected_qty,0)<oi.qty`,[id,id]);
    if(!incomplete||Number(incomplete.n)>0)throw new ConflictError('An order can be marked returned only after every ordered unit is approved and inspected with a recorded disposition.');
  }
  if (target === 'delivered') {
    const open = await tx.queryOne("SELECT COUNT(*) AS n FROM vendor_sub_orders WHERE order_id=? AND status IN ('order_placed','vendor_accepted','processing','packed','ready_for_pickup','in_transit','failed_delivery')", [id]);
    if (Number(open?.n || 0) > 0) throw new ConflictError('আগে সব ভেন্ডর পার্সেলের ডেলিভারি নিশ্চিত করুন, তারপর পুরো অর্ডার ডেলিভারড করুন।');
  }
  // Digital goods have no stock to hold or ship.
  const isDigital = order.fulfilment_type === 'digital';
  if (target === 'confirmed' && !isDigital) await reserveOrderInventoryTx(tx, id, actor);
  if (target === 'cancelled' || target === 'failed') {
    // A seller parcel that is already with the courier or delivered cannot be cancelled
    // (that would refund the buyer while the goods arrive); it goes through a return instead.
    const sent = await tx.queryOne("SELECT COUNT(*) AS n FROM vendor_sub_orders WHERE order_id=? AND status IN ('in_transit','delivered','return_requested','returned')", [id]);
    if (Number(sent?.n || 0) > 0) throw new ConflictError(target === 'cancelled'
      ? 'এই অর্ডারের একটি পার্সেল কুরিয়ারে চলে গেছে বা ডেলিভারি হয়েছে, তাই বাতিল করা যাবে না। রিটার্নের অনুরোধ করুন।'
      : 'A seller parcel of this order is already with the courier or delivered, so the order cannot be marked failed.');
    await releaseOrderInventoryTx(tx, id, actor, reason);
    // A cancelled order must also disappear from the vendor's to-ship list.
    await tx.execute("UPDATE vendor_sub_orders SET status='cancelled',cancelled_at=UTC_TIMESTAMP() WHERE order_id=? AND status IN ('order_placed','vendor_accepted','processing','packed','ready_for_pickup')", [id]);
  }
  if (target === 'shipped' && !isDigital) await consumeOrderInventoryTx(tx, id, actor);
  await tx.execute('UPDATE orders SET order_status=?,is_seen=1 WHERE id=?', [target,id]);
  if (target === 'delivered' && order.reseller_id && Number(order.reseller_margin_paisa || 0) > 0) {
    const margin = Number(order.reseller_margin_paisa);
    if (!Number.isSafeInteger(margin) || margin < 1) throw new ValidationError('Recorded reseller margin is invalid.');
    const reseller = await tx.queryOne('SELECT id,status FROM resellers WHERE id=? FOR UPDATE', [order.reseller_id]);
    if (!reseller || Number(reseller.status) !== 1) throw new ConflictError('The reseller account is unavailable; order delivery was not recorded.');
    const idempotencyKey = `reseller-earning:order:${id}`;
    const pending = await tx.queryOne('SELECT id,amount_paisa,status FROM reseller_financial_ledger WHERE idempotency_key=? FOR UPDATE', [idempotencyKey]);
    if (pending && Number(pending.amount_paisa) !== margin) throw new ConflictError('Existing reseller earning snapshot does not match; delivery was not recorded.');
    if (!pending) {
      await tx.execute("INSERT INTO reseller_financial_ledger(reseller_id,order_id,idempotency_key,entry_type,amount_paisa,status) VALUES(?,?,?,'earning',?,'pending')", [reseller.id,id,idempotencyKey,margin]);
      await insertAudit(tx, actor, 'reseller.order.earning.held', 'order', id, null, { resellerId:Number(reseller.id), amountPaisa:margin, reason:'Awaiting payment/COD reconciliation and return-window eligibility.' });
    }
  }
  if (['cancelled', 'failed'].includes(target)) {
    await tx.execute("UPDATE reseller_financial_ledger SET status='cancelled' WHERE order_id=? AND entry_type='earning' AND status='pending'", [id]);
  }
  if (target === 'returned') {
    // What is left after the return reversals stays pending (the administrator waived it).
    await tx.execute(`UPDATE reseller_financial_ledger l SET l.status='cancelled' WHERE l.order_id=? AND l.entry_type='earning' AND l.status='pending' AND (
      NOT EXISTS (SELECT 1 FROM financial_reversals fr JOIN order_items oi ON oi.id=fr.order_item_id WHERE oi.order_id=l.order_id)
      OR l.amount_paisa<=(SELECT COALESCE(SUM(fr.reseller_amount_paisa),0) FROM financial_reversals fr JOIN order_items oi ON oi.id=fr.order_item_id WHERE oi.order_id=l.order_id))`, [id]);
  }
  await require('../services/orderRewardService').applyOrderOutcomeTx(tx, id, target);
  try {
    const pushService = require('../services/pushNotificationService');
    pushService.notifyCustomerOrderStatus({
      orderId: id,
      invoiceNo: order.invoice_no,
      status: target
    });
  } catch (_pushStatusErr) {}
  await tx.execute('INSERT INTO order_status_history (order_id,from_status,to_status,note,request_key,changed_by_user_id) VALUES (?,?,?,?,?,?)', [id,from,target,reason,key,actor.id||null]);
  await insertAudit(tx, actor, `order.status.${target}`, 'order', id, { status:from }, { status:target, reason, requestKey:key });
  return { id, from, to:target, replayed:false };
}
// When no return is open any more and the order was not returned in full (the request was
// rejected, or only some units came back), the order goes back to where it was.
async function restoreAfterReturnTx(tx, orderId, actor = {}, note = 'Return request closed') {
  const order = await tx.queryOne('SELECT order_status FROM orders WHERE id=? FOR UPDATE', [orderId]);
  if (order?.order_status !== 'return_requested') return null;
  if (await tx.queryOne("SELECT id FROM customer_return_requests WHERE order_id=? AND status IN ('requested','approved','escalated') LIMIT 1", [orderId])) return null;
  const entry = await tx.queryOne("SELECT from_status FROM order_status_history WHERE order_id=? AND to_status='return_requested' AND vendor_sub_order_id IS NULL ORDER BY id DESC LIMIT 1", [orderId]);
  const previous = String(entry?.from_status || '');
  if (!['shipped', 'delivered'].includes(previous)) return null;
  await tx.execute('UPDATE orders SET order_status=? WHERE id=?', [previous, orderId]);
  await tx.execute('INSERT INTO order_status_history (order_id,from_status,to_status,note,request_key,changed_by_user_id) VALUES (?,?,?,?,?,?)', [orderId, 'return_requested', previous, note, `return-closed:${crypto.randomUUID()}`, actor.id || null]);
  await insertAudit(tx, actor, `order.status.${previous}`, 'order', orderId, { status: 'return_requested' }, { status: previous, reason: note });
  return previous;
}
async function transitionOrder(orderId, toStatus, note, actor = {}, requestKey) {
  assertMysql();
  const id = requirePositiveInt(orderId, 'order ID');
  const target = String(toStatus || '').trim();
  const reason = requireString(note, 'transition reason', { min: 3, max: 255 });
  const key = requireString(requestKey, 'transition request key', { min: 8, max: 128 });
  if (!Object.hasOwn(TRANSITIONS, target)) throw new ValidationError('Invalid target order status.');
  try {
    return await mysql.withTransaction((tx) => transitionOrderTx(tx,id,target,reason,actor,key));
  } catch(err) {
    if(err.code==='DB_DUPLICATE_ENTRY'){
      const prior=await client().queryOne('SELECT order_id,to_status FROM order_status_history WHERE request_key=?',[key]);
      if(prior){if(Number(prior.order_id)!==id||prior.to_status!==target)throw new ConflictError('Status request key was already used for a different transition.');return{id,to:target,replayed:true};}
    }
    throw err;
  }
}

async function payRefundToWalletTx(tx, order, refund, actor = {}) {
  const wallet = require('../services/customerWalletService');
  const customerId = await wallet.ensureOrderCustomerTx(tx, order);
  await wallet.creditTx(tx, { customerId, type:wallet.REFUND_CREDIT, amountPaisa:refund.amountPaisa, reference:`refund:${refund.id}`, note:`Refund for order ${order.invoice_no}` });
  await tx.execute("UPDATE refunds SET status='succeeded',method='wallet' WHERE id=?", [refund.id]);
  await tx.execute("INSERT INTO refund_status_history (refund_id,from_status,to_status,reason,request_key,actor_user_id) VALUES (?,'approved','succeeded','Added to the customer wallet',?,?)", [refund.id, `wallet:${refund.id}`, actor.id||null]);
  await insertAudit(tx, actor, 'refund.paid_to_wallet', 'refund', refund.id, { status:'approved' }, { status:'succeeded', method:'wallet', amountPaisa:refund.amountPaisa, customerId });
}

// Cash already received for a cancelled or failed order goes straight to the wallet.
// Amounts already covered by another refund request are left to that request.
async function refundCancelledOrderToWalletTx(tx, orderId, actor = {}) {
  const order = await tx.queryOne('SELECT id,invoice_no,paid_paisa,reseller_id,customer_id,customer_name,customer_phone FROM orders WHERE id=? FOR UPDATE', [orderId]);
  if (!order || order.reseller_id) return 0;
  const key = `auto-cancel:${order.id}`;
  if (await tx.queryOne('SELECT id FROM refunds WHERE request_key=? FOR UPDATE', [key])) return 0;
  const rows = await tx.queryAll(`SELECT id,amount_paisa FROM refunds WHERE order_id=? AND status IN (${RESERVED_REFUND_STATES.map(()=>'?').join(',')}) ORDER BY id FOR UPDATE`, [order.id, ...RESERVED_REFUND_STATES]);
  const amount = Number(order.paid_paisa||0) - rows.reduce((sum,row)=>sum+Number(row.amount_paisa),0);
  if (!Number.isSafeInteger(amount) || amount < 1) return 0;
  const inserted = await tx.execute("INSERT INTO refunds (order_id,invoice_no,amount_paisa,reason,request_key,method,status,processed_by_user_id) VALUES (?,?,?,'Order cancelled: paid amount returned',?,'wallet','approved',?)", [order.id, order.invoice_no, amount, key, actor.id||null]);
  await payRefundToWalletTx(tx, order, { id:inserted.insertId, amountPaisa:amount }, actor);
  return amount;
}

// Orders whose received cash has not been returned yet, for the one-click wallet refund.
async function listWalletRefundDue(limit = 50, { resellerOrders = false } = {}) {
  assertMysql();
  const marks = RESERVED_REFUND_STATES.map(()=>'?').join(',');
  // For a returned order the first delivery charge and the customer's return fee stay with the company.
  const holdback = `CASE WHEN o.order_status='returned' AND EXISTS (SELECT 1 FROM customer_return_requests q WHERE q.order_id=o.id AND q.status<>'rejected')
      THEN CAST(o.shipping_paisa AS SIGNED)+COALESCE((SELECT SUM(q.pickup_cost_paisa) FROM customer_return_requests q WHERE q.order_id=o.id AND q.status<>'rejected' AND q.fee_payer='customer' AND q.pickup_method IN ('courier','own_rider')),0) ELSE 0 END`;
  return client().queryAll(`SELECT o.id,o.invoice_no,o.customer_name,o.customer_phone,o.order_status,o.paid_paisa,o.shipping_paisa,
      CAST(o.paid_paisa AS SIGNED)-(${holdback})-COALESCE((SELECT SUM(r.amount_paisa) FROM refunds r WHERE r.order_id=o.id AND r.status IN (${marks})),0) AS due_paisa
    FROM orders o WHERE o.order_status IN ('returned','cancelled','failed') AND o.reseller_id IS ${resellerOrders ? 'NOT NULL' : 'NULL'} AND o.paid_paisa>0
    HAVING due_paisa>0 ORDER BY o.id DESC LIMIT ${Math.min(Number(limit)||50,200)}`, [...RESERVED_REFUND_STATES]);
}

async function requestRefund(orderId, amountPaisa, reason, requestKey, actor = {}) {
  assertMysql();
  const id = requirePositiveInt(orderId, 'order ID');
  const amount = requirePaisaInt(amountPaisa, 'refund amount');
  const note = requireString(reason, 'refund reason', { min:3, max:255 });
  const key = requireString(requestKey, 'refund request key', { min:8, max:128 });
  const lookupReplay = async () => {
    const existing = await client().queryOne('SELECT id,order_id,amount_paisa,status FROM refunds WHERE request_key=?', [key]);
    if (!existing) return null;
    if (Number(existing.order_id)!==id || Number(existing.amount_paisa)!==amount) throw new ConflictError('Refund idempotency key was already used with another request.');
    return { id:Number(existing.id), replayed:true, status:existing.status };
  };
  try {
    return await mysql.withTransaction(async (tx) => {
      let existing = await tx.queryOne('SELECT id,order_id,amount_paisa,status FROM refunds WHERE request_key=?', [key]);
      if (existing) {
        if (Number(existing.order_id)!==id || Number(existing.amount_paisa)!==amount) throw new ConflictError('Refund idempotency key was already used with another request.');
        return { id:Number(existing.id), replayed:true, status:existing.status };
      }
      const order = await tx.queryOne('SELECT id,invoice_no,paid_paisa,shipping_paisa,order_status FROM orders WHERE id=? FOR UPDATE', [id]);
      if (!order) throw new NotFoundError('Order not found.');
      existing = await tx.queryOne('SELECT id,order_id,amount_paisa,status FROM refunds WHERE request_key=? FOR UPDATE', [key]);
      if (existing) {
        if (Number(existing.order_id)!==id || Number(existing.amount_paisa)!==amount) throw new ConflictError('Refund idempotency key was already used with another request.');
        return { id:Number(existing.id), replayed:true, status:existing.status };
      }
      if (!REFUNDABLE_ORDER_STATES.includes(order.order_status)) throw new ConflictError('Refund requests are permitted only for cancelled, delivered or returned orders.');
      const reservedRows=await tx.queryAll(`SELECT id,amount_paisa FROM refunds WHERE order_id=? AND status IN (${RESERVED_REFUND_STATES.map(()=>'?').join(',')}) ORDER BY id FOR UPDATE`,[id,...RESERVED_REFUND_STATES]);
      const paid = Number(order.paid_paisa || 0);
      if (!Number.isSafeInteger(paid) || paid<0 || amount < 1) throw new ValidationError('Recorded paid balance is invalid.');
      const reserved=reservedRows.reduce((sum,row)=>sum+BigInt(row.amount_paisa),0n);
      const holdback = await require('./returnLogisticsRepository').refundHoldbackTx(tx, order);
      if(BigInt(amount)>BigInt(paid)-reserved-BigInt(holdback.totalPaisa))throw new ValidationError(holdback.totalPaisa
        ? 'Refund amount exceeds what can be returned: the delivery charge and any return fee are not refunded.'
        : 'Refund amount exceeds the remaining recorded paid balance.');
      const inserted = await tx.execute('INSERT INTO refunds (order_id,invoice_no,amount_paisa,reason,request_key,method,status,processed_by_user_id) VALUES (?,?,?,?,?,?,?,?)', [id,order.invoice_no,amount,note,key,'manual','requested',actor.id||null]);
      await tx.execute('INSERT INTO refund_status_history (refund_id,from_status,to_status,reason,request_key,actor_user_id) VALUES (?,\'\',\'requested\',?,?,?)', [inserted.insertId,note,`req:${crypto.createHash('sha256').update(key).digest('hex')}`,actor.id||null]);
      await insertAudit(tx, actor, 'refund.requested', 'refund', inserted.insertId, null, { orderId:id, amountPaisa:amount, status:'requested', requestKey:key });
      return { id:inserted.insertId, replayed:false, status:'requested' };
    });
  } catch (err) {
    if (err.code === 'DB_DUPLICATE_ENTRY') {
      const replay = await lookupReplay();
      if (replay) return replay;
    }
    throw err;
  }
}
// The admin already sent the money by bKash, Nagad or cash: record it and leave the wallet alone.
async function markRefundPaidByHandTx(tx, order, refund, note, actor = {}) {
  await tx.execute("UPDATE refunds SET status='succeeded',method='manual' WHERE id=?", [refund.id]);
  await tx.execute("INSERT INTO refund_status_history (refund_id,from_status,to_status,reason,request_key,actor_user_id) VALUES (?,'approved','succeeded',?,?,?)", [refund.id, note, `hand:${refund.id}`, actor.id||null]);
  await insertAudit(tx, actor, 'refund.paid_by_hand', 'refund', refund.id, { status:'approved' }, { status:'succeeded', method:'manual', amountPaisa:refund.amountPaisa, orderId:Number(order.id), note });
}

async function transitionRefund(refundId, targetStatus, reason, actor = {}, requestKey, { paidByHand = false } = {}) {
  assertMysql();
  const id = requirePositiveInt(refundId, 'refund ID');
  const target = String(targetStatus || '').trim();
  const note = requireString(reason, 'refund decision reason', { min:3, max:255 });
  const key = requireString(requestKey, 'refund decision request key', { min:8, max:128 });
  if (!['approved','rejected'].includes(target)) throw new ValidationError('Admins may approve or reject requests; provider processing is not available here.');
  try {
    return await mysql.withTransaction(async (tx) => {
    const replay = await tx.queryOne('SELECT refund_id,to_status FROM refund_status_history WHERE request_key=?', [key]);
    if (replay) {
      if (Number(replay.refund_id)!==id || replay.to_status!==target) throw new ConflictError('Refund decision key was used for a different request.');
      return { id, status:target, replayed:true };
    }
    const candidate=await tx.queryOne('SELECT id,order_id FROM refunds WHERE id=?',[id]);
    if(!candidate)throw new NotFoundError('Refund request not found.');
    const order=await tx.queryOne('SELECT id,invoice_no,paid_paisa,shipping_paisa,order_status,reseller_id,customer_id,customer_name,customer_phone FROM orders WHERE id=? FOR UPDATE',[candidate.order_id]);
    const refund = await tx.queryOne('SELECT id,order_id,amount_paisa,status FROM refunds WHERE id=? FOR UPDATE', [id]);
    if (!refund) throw new NotFoundError('Refund request not found.');
    const concurrentReplay=await tx.queryOne('SELECT refund_id,to_status FROM refund_status_history WHERE request_key=? FOR UPDATE',[key]);
    if(concurrentReplay){if(Number(concurrentReplay.refund_id)!==id||concurrentReplay.to_status!==target)throw new ConflictError('Refund decision key was used for a different request.');return{id,status:target,replayed:true};}
    const allowedFrom=refund.status==='pending'?'requested':refund.status;
    if (!['requested','pending'].includes(refund.status) || !REFUND_STATES[allowedFrom]?.includes(target)) throw new ConflictError(`Refund cannot transition from ${refund.status} to ${target}.`);
    if (target === 'approved') {
      const configuredLimit=await tx.queryOne("SELECT setting_value FROM settings WHERE setting_key='d7_refund_approval_limit_paisa'");
      const approvalLimit=Number(configuredLimit?.setting_value||0);
      if(approvalLimit>0&&Number(refund.amount_paisa)>approvalLimit&&!(Array.isArray(actor.permissions)&&actor.permissions.includes('refunds.approve_high'))&&!['super_admin','superadmin'].includes(actor.roleSlug))throw new ConflictError('Refund exceeds the configured standard approval limit; a separate refunds.approve_high grant is required.');
      const reservedRows=await tx.queryAll(`SELECT id,amount_paisa FROM refunds WHERE order_id=? AND status IN (${RESERVED_REFUND_STATES.map(()=>'?').join(',')}) ORDER BY id FOR UPDATE`,[refund.order_id,...RESERVED_REFUND_STATES]);
      const reserved=reservedRows.reduce((sum,row)=>sum+BigInt(row.amount_paisa),0n);
      const holdback=order?await require('./returnLogisticsRepository').refundHoldbackTx(tx,order):{totalPaisa:0};
      if(!order || reserved>BigInt(order.paid_paisa||0)-BigInt(holdback.totalPaisa))throw new ConflictError('Approved refund requests exceed recorded payments (the delivery charge and any return fee are not refunded).');
    }
    await tx.execute('UPDATE refunds SET status=?,processed_by_user_id=? WHERE id=?', [target,actor.id||null,id]);
    await tx.execute('INSERT INTO refund_status_history (refund_id,from_status,to_status,reason,request_key,actor_user_id) VALUES (?,?,?,?,?,?)', [id,refund.status,target,note,key,actor.id||null]);
    await insertAudit(tx, actor, `refund.${target}`, 'refund', id, { status:refund.status }, { status:target, reason:note });
    // A buyer's refund is paid into the buyer's wallet in the same transaction. Reseller
    // orders are settled with the reseller outside this wallet, so they stay "approved".
    if (target === 'approved' && paidByHand && !order.reseller_id) {
      await markRefundPaidByHandTx(tx, order, { id, amountPaisa:Number(refund.amount_paisa) }, note, actor);
      return { id, status:target, paidByHand:true, replayed:false };
    }
    if (target === 'approved' && !order.reseller_id) {
      await payRefundToWalletTx(tx, order, { id, amountPaisa:Number(refund.amount_paisa) }, actor);
      return { id, status:target, paidToWallet:true, replayed:false };
    }
    return { id, status:target, replayed:false };
    });
  } catch(err) {
    if(err.code==='DB_DUPLICATE_ENTRY'){
      const replay=await client().queryOne('SELECT refund_id,to_status FROM refund_status_history WHERE request_key=?',[key]);
      if(replay){if(Number(replay.refund_id)!==id||replay.to_status!==target)throw new ConflictError('Refund decision key was used for a different request.');return{id,status:target,replayed:true};}
    }
    throw err;
  }
}
function normalizeCaptureCart(input) {
  if (!Array.isArray(input) || input.length > 100) throw new ValidationError('Cart contains too many items.');
  return input.map((row) => ({ product_id:requirePositiveInt(row.product_id ?? row.id,'product ID'), variant_id:row.variant_id ? requirePositiveInt(row.variant_id,'variant ID') : null, qty:requirePositiveInt(row.qty ?? row.quantity,'quantity',{max:99}) })).sort((a,b)=>a.product_id-b.product_id || (a.variant_id||0)-(b.variant_id||0));
}
// How an unfinished checkout may be saved: 'notice' (the default: saved once a mobile number is
// typed, no tick needed, with a visible notice and an opt-out), 'consent' (only after the shopper
// ticks a box) or 'off'.
const RECOVERY_CAPTURE_MODES = Object.freeze(['notice', 'consent', 'off']);
const OPEN_RECOVERY_STATES = Object.freeze(['abandoned', 'contacted', 'recovery_started']);
async function getRecoveryCaptureMode() {
  assertMysql();
  const row = await client().queryOne("SELECT setting_value FROM settings WHERE setting_key='recovery_capture_mode'");
  return RECOVERY_CAPTURE_MODES.includes(row?.setting_value) ? row.setting_value : 'notice';
}
async function saveRecoveryCaptureMode(modeInput, actor = {}) {
  assertMysql();
  const mode = String(modeInput || '');
  if (!RECOVERY_CAPTURE_MODES.includes(mode)) throw new ValidationError('Choose a valid incomplete-order saving rule.');
  await mysql.withTransaction(async (tx) => {
    await tx.execute("INSERT INTO settings(setting_key,setting_value) VALUES('recovery_capture_mode',?) ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value)", [mode]);
    await insertAudit(tx, actor, 'checkout.recovery.mode_updated', 'settings', 'recovery_capture_mode', null, { mode });
  });
  return mode;
}
// basis 'consent' means the shopper ticked the box; 'notice' means the on-page notice was shown.
// consent_given is only ever set for a ticked box.
async function recordIncompleteCheckout(input = {}) {
  const consented = input.consent === true;
  if (!consented && input.basis !== 'notice') return { recorded:false, reason:'consent_required' };
  assertMysql();
  const phone = normalizeBdPhone(input.phone);
  const sessionSid = requireString(input.sessionSid,'session',{min:24,max:128});
  const name = String(input.name || '').trim().slice(0,191);
  const address = String(input.address || '').trim().slice(0,2000);
  const amount = Number.isSafeInteger(input.estimatedPaisa) && input.estimatedPaisa > 0 ? input.estimatedPaisa : 0;
  const cart = normalizeCaptureCart(input.cart || []);
  if (!cart.length) throw new ValidationError('A non-empty cart is required for recovery capture.');
  const payload = JSON.stringify(cart);
  const sessionHash = safeHash(sessionSid);
  const dedupeKey = safeHash(`${sessionHash}|${phone}|${payload}`);
  try {
    return await mysql.withTransaction(async (tx) => {
    const existing = await tx.queryOne('SELECT id,status,consent_withdrawn_at FROM incomplete_orders WHERE dedupe_key=? FOR UPDATE', [dedupeKey]);
    if (existing && (existing.consent_withdrawn_at || existing.status === 'withdrawn')) return { recorded:false, reason:'consent_withdrawn' };
    // One open record per shopper session and number: later edits update it.
    const open = await tx.queryOne(`SELECT id FROM incomplete_orders WHERE phone=? AND session_sid=? AND status IN ('${OPEN_RECOVERY_STATES.join("','")}') ORDER BY id DESC LIMIT 1 FOR UPDATE`, [phone, sessionHash]);
    if (open) {
      const keepKey = existing && Number(existing.id) !== Number(open.id);
      await tx.execute(
        `UPDATE incomplete_orders SET customer_name=IF(?='',customer_name,?),address=IF(?='',address,?),cart_json=?,estimated_amount_paisa=?,consent_given=GREATEST(consent_given,?),${keepKey ? '' : 'dedupe_key=?,'}updated_at=UTC_TIMESTAMP() WHERE id=?`,
        [name, name, address, address, payload, amount, consented ? 1 : 0, ...(keepKey ? [] : [dedupeKey]), open.id],
      );
      return { recorded:true, id:Number(open.id), duplicate:true };
    }
    const recent = await tx.queryOne('SELECT COUNT(*) AS n FROM incomplete_orders WHERE session_sid=? AND created_at>DATE_SUB(CURRENT_TIMESTAMP(),INTERVAL 1 HOUR)', [sessionHash]);
    if (Number(recent?.n || 0) >= 5) return { recorded:false, reason:'session_limit' };
    // The same cart ordered before in this session starts a new record instead of reopening it.
    const insertKey = existing ? safeHash(`${dedupeKey}|${crypto.randomUUID()}`) : dedupeKey;
    const result = await tx.execute('INSERT INTO incomplete_orders (session_sid,dedupe_key,customer_name,phone,address,cart_json,estimated_amount_paisa,consent_given,notification_allowed,status) VALUES (?,?,?,?,?,?,?,?,?,?)', [sessionHash,insertKey,name,phone,address,payload,amount,consented ? 1 : 0,input.notificationConsent === true ? 1 : 0,'abandoned']);
    await tx.execute('INSERT INTO incomplete_order_history (incomplete_order_id,from_status,to_status,reason) VALUES (?,\'\',\'abandoned\',?)', [result.insertId, consented ? 'Consent-recorded checkout abandonment' : 'Unfinished checkout saved after the on-page notice']);
    await insertAudit(tx,{type:'system'},consented ? 'checkout.recovery.consent_captured' : 'checkout.recovery.notice_captured','incomplete_order',result.insertId,null,{notificationAllowed:input.notificationConsent===true});
    return { recorded:true, id:result.insertId, duplicate:false };
    });
  } catch (err) {
    if(err.code==='DB_DUPLICATE_ENTRY'){
      const existing=await client().queryOne('SELECT id,status,consent_withdrawn_at FROM incomplete_orders WHERE dedupe_key=?',[dedupeKey]);
      if(existing?.consent_withdrawn_at||existing?.status==='withdrawn')return {recorded:false,reason:'consent_withdrawn'};
      if(existing&&OPEN_RECOVERY_STATES.includes(existing.status))return {recorded:true,id:Number(existing.id),duplicate:true};
    }
    throw err;
  }
}
// Returns the record id only when it can still be linked to an order from this session and number.
// A stale id (number changed, record deleted or closed) must never block checkout.
async function resolveRecoveryLink(recordId, sessionSid, phoneInput) {
  assertMysql();
  const id = Number(recordId);
  if (!Number.isSafeInteger(id) || id < 1) return null;
  const row = await client().queryOne('SELECT status,phone,session_sid,consent_withdrawn_at FROM incomplete_orders WHERE id=?', [id]);
  if (!row || row.consent_withdrawn_at || !OPEN_RECOVERY_STATES.includes(row.status)) return null;
  if (row.session_sid !== safeHash(String(sessionSid || '')) || row.phone !== normalizeBdPhone(phoneInput)) return null;
  return id;
}
async function withdrawIncompleteCheckout(recordId, sessionSid) {
  assertMysql();
  const id=requirePositiveInt(recordId,'incomplete order ID');
  const sessionHash=safeHash(requireString(sessionSid,'session',{min:24,max:128}));
  return mysql.withTransaction(async tx=>{
    const row=await tx.queryOne('SELECT id,status,session_sid FROM incomplete_orders WHERE id=? FOR UPDATE',[id]);
    if(!row || row.session_sid!==sessionHash) throw new NotFoundError('Recovery consent record not found for this session.');
    if(row.status==='withdrawn') return {id,status:'withdrawn',replayed:true};
    if(!INCOMPLETE_STATES[row.status]?.includes('withdrawn')) throw new ConflictError(`Recovery consent cannot be withdrawn from ${row.status}.`);
    await tx.execute("UPDATE incomplete_orders SET status='withdrawn',consent_withdrawn_at=UTC_TIMESTAMP(),notification_allowed=0,phone='',customer_name='',session_sid='',address=NULL,estimated_amount_paisa=0,cart_json=NULL WHERE id=?",[id]);
    await tx.execute("INSERT INTO incomplete_order_history (incomplete_order_id,from_status,to_status,reason) VALUES (?,?,'withdrawn','Customer withdrew recovery consent')",[id,row.status]);
    await insertAudit(tx,{type:'customer'},'checkout.recovery.consent_withdrawn','incomplete_order',id,{status:row.status},{status:'withdrawn'});
    return {id,status:'withdrawn',replayed:false};
  });
}
async function listIncompleteCheckouts({ search='',status='',page=1,limit=25 } = {}) {
  assertMysql();
  const q = String(search || '').trim().slice(0,100);
  const allowed = ['abandoned','contacted','recovery_started','recovered','withdrawn'];
  const filterStatus = allowed.includes(status) ? status : '';
  const pg = Math.max(1,Math.min(10000,Number(page)||1));
  const take = Math.max(1,Math.min(100,Number(limit)||25));
  const where = ['1=1']; const params=[];
  if (q) { where.push('(i.phone LIKE ? OR i.customer_name LIKE ?)'); params.push(`%${q}%`,`%${q}%`); }
  if (filterStatus) { where.push('i.status=?'); params.push(filterStatus); }
  const db=client();
  // A later order from the same number (any route) is shown as a hint; the status is not changed.
  const laterOrder = "(SELECT MAX(o.id) FROM orders o WHERE i.phone<>'' AND o.customer_phone=i.phone AND o.created_at>=i.created_at)";
  const found=await db.queryAll(`SELECT i.id,i.customer_name,i.phone,i.address,i.cart_json,i.estimated_amount_paisa,i.consent_given,i.status,i.notification_allowed,i.consent_withdrawn_at,i.recovered_order_id,i.created_at,i.updated_at,${laterOrder} AS later_order_id FROM incomplete_orders i WHERE ${where.join(' AND ')} ORDER BY i.updated_at DESC,i.id DESC LIMIT ? OFFSET ?`,[...params,take,(pg-1)*take]);
  const total=await db.queryOne(`SELECT COUNT(*) AS total FROM incomplete_orders i WHERE ${where.join(' AND ')}`,params);
  const open = `i.status IN ('${OPEN_RECOVERY_STATES.join("','")}') AND ${laterOrder} IS NULL`;
  const summary=await db.queryOne(`SELECT COALESCE(SUM(${open}),0) AS open_count,COALESCE(SUM(IF(${open},i.estimated_amount_paisa,0)),0) AS open_paisa,COALESCE(SUM(i.status='recovered' OR ${laterOrder} IS NOT NULL),0) AS ordered_count FROM incomplete_orders i`);
  const parsed=found.map((row)=>{ let cart=[]; try { const value=JSON.parse(row.cart_json||'[]'); if(Array.isArray(value)) cart=value; } catch (_) { cart=[]; } return { row, cart }; });
  const productIds=[...new Set(parsed.flatMap((p)=>p.cart.map((c)=>Number(c.product_id))).filter((n)=>Number.isSafeInteger(n)&&n>0))];
  const variantIds=[...new Set(parsed.flatMap((p)=>p.cart.map((c)=>Number(c.variant_id))).filter((n)=>Number.isSafeInteger(n)&&n>0))];
  const marks=(list)=>list.map(()=>'?').join(',');
  const products=productIds.length?await db.queryAll(`SELECT id,name_bn,name_en FROM products WHERE id IN (${marks(productIds)})`,productIds):[];
  const variants=variantIds.length?await db.queryAll(`SELECT id,size_label,color_label FROM product_variants WHERE id IN (${marks(variantIds)})`,variantIds):[];
  const productNames=new Map(products.map((p)=>[Number(p.id),p.name_bn||p.name_en]));
  const variantNames=new Map(variants.map((v)=>[Number(v.id),[v.size_label,v.color_label].filter(Boolean).join(' / ')]));
  const rows=parsed.map(({row,cart})=>({ ...row, cartCount:cart.length, items:cart.map((c)=>({ name:productNames.get(Number(c.product_id))||`#${Number(c.product_id)}`, variant:c.variant_id?(variantNames.get(Number(c.variant_id))||''):'', qty:Number(c.qty)||1 })) }));
  return { rows,total:Number(total?.total||0),page:pg,limit:take,totalPages:Math.ceil(Number(total?.total||0)/take),
    summary:{ openCount:Number(summary?.open_count||0), openPaisa:Number(summary?.open_paisa||0), orderedCount:Number(summary?.ordered_count||0) } };
}
async function transitionIncompleteCheckout(recordId, targetStatus, reason, actor = {}, orderId = null) {
  assertMysql();
  const id=requirePositiveInt(recordId,'incomplete order ID'); const target=String(targetStatus||'').trim();
  const note=requireString(reason || target,'recovery status reason',{min:3,max:255});
  if (!Object.hasOwn(INCOMPLETE_STATES,target)) throw new ValidationError('Invalid recovery status.');
  return mysql.withTransaction(async(tx)=>{
    const row=await tx.queryOne('SELECT id,status,phone,dedupe_key,consent_withdrawn_at FROM incomplete_orders WHERE id=? FOR UPDATE',[id]);
    if(!row) throw new NotFoundError('Incomplete checkout record not found.');
    if(!INCOMPLETE_STATES[row.status]?.includes(target)) throw new ConflictError(`Recovery record cannot move from ${row.status} to ${target}.`);
    let linkedOrder=null;
    if(target==='recovered'){
      const oid=requirePositiveInt(orderId,'recovered order ID');
      linkedOrder=await tx.queryOne('SELECT id,customer_phone,idempotency_key FROM orders WHERE id=? FOR UPDATE',[oid]);
      if(!linkedOrder || linkedOrder.idempotency_key!==`incomplete:${id}` || normalizeBdPhone(linkedOrder.customer_phone)!==row.phone) throw new ConflictError('Recovered order must use this record’s idempotency key and verified phone.');
    }
    if(target==='withdrawn') await tx.execute('UPDATE incomplete_orders SET status=?,consent_withdrawn_at=UTC_TIMESTAMP(),notification_allowed=0,phone=\'\',customer_name=\'\',session_sid=\'\',address=NULL,estimated_amount_paisa=0,cart_json=NULL WHERE id=?',[target,id]);
    else await tx.execute('UPDATE incomplete_orders SET status=?,recovered_order_id=? WHERE id=?',[target,linkedOrder?.id||null,id]);
    await tx.execute('INSERT INTO incomplete_order_history (incomplete_order_id,from_status,to_status,reason,actor_user_id) VALUES (?,?,?,?,?)',[id,row.status,target,note,actor.id||null]);
    await insertAudit(tx,actor,`checkout.recovery.${target}`,'incomplete_order',id,{status:row.status},{status:target,orderId:linkedOrder?.id||null});
    return { id,status:target,recoveredOrderId:linkedOrder?.id||null };
  });
}
async function createOrderOtp(phoneInput, { orderId=null,sessionSid='',customerId=null,policy={} } = {}) {
  assertMysql(); const phone=normalizeBdPhone(phoneInput); const cfg=validateOtpPolicy(policy);
  if(!cfg.enabled) throw new ConflictError('Order OTP is disabled by configuration.');
  const bindingCount=Number(Boolean(orderId))+Number(Boolean(sessionSid))+Number(Boolean(customerId));
  if(bindingCount!==1) throw new ValidationError('OTP must bind to exactly one order, customer account or checkout session.');
  const db=client(); let sidHash=''; let order=null;
  if(orderId){order=await db.queryOne('SELECT id,customer_id,customer_phone FROM orders WHERE id=?',[requirePositiveInt(orderId,'order ID')]); if(!order || normalizeBdPhone(order.customer_phone)!==phone) throw new NotFoundError('Order not found for this phone.');}
  if(customerId){const cust=await db.queryOne('SELECT id,phone FROM customers WHERE id=? AND status=1 AND is_blocked=0',[requirePositiveInt(customerId,'customer ID')]);if(!cust||normalizeBdPhone(cust.phone)!==phone)throw new NotFoundError('Customer account not found for this phone.');}
  if(sessionSid){sidHash=safeHash(requireString(sessionSid,'session',{min:24,max:128}));}
  const binding=safeHash(`${phone}|${order?.id||''}|${customerId||''}|${sidHash}`);
  const issueKey=`p08otp:issue:${safeHash(phone).slice(0,48)}`;
  const cooldownKey=`p08otp:cool:${binding.slice(0,48)}`;
  async function incrementBucket(key,seconds){
    await db.execute('INSERT INTO rate_limits (bucket_key,hit_count,reset_at) VALUES (?,1,DATE_ADD(UTC_TIMESTAMP(),INTERVAL ? SECOND)) ON DUPLICATE KEY UPDATE hit_count=IF(reset_at<=UTC_TIMESTAMP(),1,hit_count+1),reset_at=IF(reset_at<=UTC_TIMESTAMP(),DATE_ADD(UTC_TIMESTAMP(),INTERVAL ? SECOND),reset_at)',[key,seconds,seconds]);
    return Number((await db.queryOne('SELECT hit_count FROM rate_limits WHERE bucket_key=?',[key]))?.hit_count||0);
  }
  const issued=await incrementBucket(issueKey,3600); if(issued>cfg.maxPerHour) throw new ConflictError('OTP issue limit reached.');
  const cooldown=await incrementBucket(cooldownKey,cfg.cooldownSeconds); if(cooldown>1) throw new ConflictError('Please wait before requesting another code.');
  const code=makeOtp(); const expiresAt=new Date(Date.now()+cfg.expirySeconds*1000);
  await db.execute('INSERT INTO order_otps (phone,session_hash,order_id,customer_id,otp_hash,attempts,max_attempts,expires_at) VALUES (?,?,?,?,?,0,?,?)',[phone,sidHash,order?.id||null,customerId||null,otpDigest(phone,code),cfg.maxAttempts,expiresAt]);
  // Internal handoff only. An authorized SMS adapter must deliver; this method does not send/log plaintext.
  return { phone,code,expiresAt,deliveryRequired:true,bindingHash:binding };
}
async function verifyOrderOtp(phoneInput,code,{orderId=null,sessionSid='',customerId=null}={}) {
  assertMysql();const phone=normalizeBdPhone(phoneInput);const candidate=String(code||'').trim();
  if(!/^\d{6}$/.test(candidate)) throw new ValidationError('Enter the six-digit verification code.');
  const conditions=['phone=?','verified_at IS NULL','expires_at>UTC_TIMESTAMP()','attempts<max_attempts'];const params=[phone];
  if(orderId){conditions.push('order_id=?');params.push(requirePositiveInt(orderId,'order ID'));}
  else if(customerId){conditions.push('customer_id=?');params.push(requirePositiveInt(customerId,'customer ID'));}
  else if(sessionSid){conditions.push('session_hash=?');params.push(safeHash(requireString(sessionSid,'session',{min:24,max:128})));}
  else throw new ValidationError('OTP verification requires the original order, account or session binding.');
  return mysql.withTransaction(async(tx)=>{
    const row=await tx.queryOne(`SELECT id,otp_hash,attempts,max_attempts,order_id FROM order_otps WHERE ${conditions.join(' AND ')} ORDER BY id DESC LIMIT 1 FOR UPDATE`,params);
    if(!row)return false;
    const expected=Buffer.from(String(row.otp_hash),'hex');const actual=Buffer.from(otpDigest(phone,candidate),'hex');
    const valid=expected.length===actual.length&&crypto.timingSafeEqual(expected,actual);
    if(!valid){await tx.execute('UPDATE order_otps SET attempts=attempts+1 WHERE id=?',[row.id]);return false;}
    await tx.execute('UPDATE order_otps SET verified_at=UTC_TIMESTAMP() WHERE id=? AND verified_at IS NULL',[row.id]);
    if(row.order_id) await tx.execute("UPDATE orders SET otp_status='verified' WHERE id=? AND customer_phone=?",[row.order_id,phone]);
    await insertAudit(tx,{id:null},'otp.verified','order_otp',row.id,null,{bindingType:row.order_id?'order':'session'});
    return true;
  });
}
async function getPhase08Settings(){
  const db=client();const keys=['otp_mode','otp_expiry_seconds','otp_max_attempts','otp_cooldown_seconds','otp_max_per_hour','advance_payment_mode','advance_payment_value','advance_min_order_paisa','advance_max_order_paisa'];
  const rows=await db.queryAll(`SELECT setting_key,setting_value FROM settings WHERE setting_key IN (${keys.map(()=>'?').join(',')})`,keys);
  return Object.fromEntries(rows.map(r=>[r.setting_key,r.setting_value]));
}
async function savePhase08Settings(input,actor={}){
  assertMysql();const otp=validateOtpPolicy({enabled:input.otp_mode==='on',expirySeconds:Number(input.otp_expiry_seconds??300),maxAttempts:Number(input.otp_max_attempts??5),cooldownSeconds:Number(input.otp_cooldown_seconds??60),maxPerHour:Number(input.otp_max_per_hour??5)});
  const advance=validateAdvancePolicy({mode:input.advance_payment_mode||'off',value:Number(input.advance_payment_value??0),minimumPaisa:input.advance_min_order_paisa||0,maximumPaisa:input.advance_max_order_paisa||null});
  return mysql.withTransaction(async(tx)=>{
    const settings={otp_mode:otp.enabled?'on':'off',otp_expiry_seconds:String(otp.expirySeconds),otp_max_attempts:String(otp.maxAttempts),otp_cooldown_seconds:String(otp.cooldownSeconds),otp_max_per_hour:String(otp.maxPerHour),advance_payment_mode:advance.mode,advance_payment_value:String(advance.value),advance_min_order_paisa:String(advance.minimumPaisa),advance_max_order_paisa:advance.maximumPaisa===null?'':String(advance.maximumPaisa)};
    for(const [key,value] of Object.entries(settings))await tx.execute('INSERT INTO settings(setting_key,setting_value) VALUES(?,?) ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value)',[key,value]);
    await insertAudit(tx,actor,'checkout.policy.updated','settings','phase08',null,{otpMode:settings.otp_mode,advanceMode:settings.advance_payment_mode});
    return settings;
  });
}
async function listOrders({search='',status='',page=1,limit=25}={}){
  assertMysql();const q=String(search||'').trim().slice(0,100);const pg=Math.max(1,Math.min(10000,Number(page)||1));const take=Math.max(1,Math.min(100,Number(limit)||25));const where=[];const params=[];
  if(status){if(!Object.hasOwn(TRANSITIONS,status))throw new ValidationError('Invalid order status filter.');where.push('o.order_status=?');params.push(status);}
  if(q){where.push('(o.invoice_no LIKE ? OR o.customer_phone LIKE ? OR o.customer_name LIKE ?)');params.push(`%${q}%`,`%${q}%`,`%${q}%`);}
  const clause=where.length?`WHERE ${where.join(' AND ')}`:'';const db=client();const rows=await db.queryAll(`SELECT o.id,o.invoice_no,o.customer_name,o.customer_phone,o.total_paisa,o.paid_paisa,o.cod_due_paisa,o.order_status,o.otp_status,o.created_at FROM orders o ${clause} ORDER BY o.id DESC LIMIT ? OFFSET ?`,[...params,take,(pg-1)*take]);const total=await db.queryOne(`SELECT COUNT(*) AS total FROM orders o ${clause}`,params);return{rows,total:Number(total?.total||0),page:pg,limit:take,totalPages:Math.ceil(Number(total?.total||0)/take)};
}
async function listRefunds({search='',status='',page=1,limit=25}={}){
  assertMysql();const valid=['requested','pending','approved','processing','succeeded','failed','rejected','completed'];if(status&&!valid.includes(status))throw new ValidationError('Invalid refund status filter.');const q=String(search||'').trim().slice(0,100);const pg=Math.max(1,Math.min(10000,Number(page)||1));const take=Math.max(1,Math.min(100,Number(limit)||25));const where=[];const params=[];if(status){where.push('r.status=?');params.push(status);}if(q){where.push('(r.invoice_no LIKE ? OR o.customer_phone LIKE ?)');params.push(`%${q}%`,`%${q}%`);}const clause=where.length?`WHERE ${where.join(' AND ')}`:'';const db=client();const rows=await db.queryAll(`SELECT r.id,r.order_id,r.invoice_no,r.amount_paisa,r.reason,r.status,r.request_key,r.created_at,o.customer_name,o.customer_phone FROM refunds r JOIN orders o ON o.id=r.order_id ${clause} ORDER BY r.id DESC LIMIT ? OFFSET ?`,[...params,take,(pg-1)*take]);const total=await db.queryOne(`SELECT COUNT(*) AS total FROM refunds r JOIN orders o ON o.id=r.order_id ${clause}`,params);return{rows,total:Number(total?.total||0),page:pg,limit:take,totalPages:Math.ceil(Number(total?.total||0)/take)};
}
async function listRefundHistory(refundId){assertMysql();return client().queryAll('SELECT h.*,u.name AS actor_name FROM refund_status_history h LEFT JOIN users u ON u.id=h.actor_user_id WHERE h.refund_id=? ORDER BY h.id',[requirePositiveInt(refundId,'refund ID')]);}
async function getOrderOtpStatus(orderId){
  assertMysql();const id=requirePositiveInt(orderId,'order ID');const db=client();
  const order=await db.queryOne('SELECT id,otp_status FROM orders WHERE id=?',[id]);if(!order)throw new NotFoundError('Order not found.');
  const summary=await db.queryOne('SELECT COUNT(*) AS issued_count,SUM(verified_at IS NOT NULL) AS verified_count,MAX(attempts) AS max_attempts,MAX(expires_at) AS latest_expiry FROM order_otps WHERE order_id=?',[id]);
  return{orderId:id,status:order.otp_status,issuedCount:Number(summary?.issued_count||0),verifiedCount:Number(summary?.verified_count||0),maxAttempts:Number(summary?.max_attempts||0),latestExpiry:summary?.latest_expiry||null};
}
async function listOrderHistory(orderId){assertMysql();return client().queryAll('SELECT h.*,u.name AS actor_name FROM order_status_history h LEFT JOIN users u ON u.id=h.changed_by_user_id WHERE h.order_id=? ORDER BY h.id',[requirePositiveInt(orderId,'order ID')]);}

module.exports={restoreAfterReturnTx,ORDER_RESERVATION_DAYS,consumeOrderInventoryTx,TRANSITIONS,REFUND_STATES,INCOMPLETE_STATES,validateOtpPolicy,validateAdvancePolicy,calculateAdvance,computeOrderPayment,otpDigest,makeOtp,normalizeCaptureCart,normalizeOrderLines,orderReservationKey,transitionOrder,transitionOrderTx,requestRefund,transitionRefund,refundCancelledOrderToWalletTx,listWalletRefundDue,REFUNDABLE_ORDER_STATES,recordIncompleteCheckout,resolveRecoveryLink,getRecoveryCaptureMode,saveRecoveryCaptureMode,RECOVERY_CAPTURE_MODES,withdrawIncompleteCheckout,listIncompleteCheckouts,transitionIncompleteCheckout,createOrderOtp,verifyOrderOtp,getPhase08Settings,savePhase08Settings,listOrders,listRefunds,listRefundHistory,listOrderHistory,getOrderOtpStatus,reserveOrderInventory:async(orderId,actor={})=>mysql.withTransaction(tx=>reserveOrderInventoryTx(tx,requirePositiveInt(orderId,'order ID'),actor)),reserveOrderInventoryTx,releaseOrderInventory:async(orderId,actor={},reason='Order cancelled')=>mysql.withTransaction(tx=>releaseOrderInventoryTx(tx,requirePositiveInt(orderId,'order ID'),actor,reason)),listExpiredOrderReservationCandidates,expireExpiredOrderReservations};
