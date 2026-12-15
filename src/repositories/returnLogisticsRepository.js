'use strict';

// How a returned parcel is collected, who pays for it, and how a vendor takes the goods back.
// The goods always come to the company first. A vendor collects them later.

const mysql = require('../db/mysqlPool');
const { requirePositiveInt } = require('../utils/validator');
const { ValidationError, ConflictError, NotFoundError } = require('../utils/errors');
const customerWalletService = require('../services/customerWalletService');

const PICKUP_METHODS = Object.freeze(['courier', 'own_rider', 'customer_send', 'none']);
const FEE_PAYERS = Object.freeze(['customer', 'vendor', 'company']);
const FAULT_CLAIMS = Object.freeze(['wrong', 'damaged', 'expired', 'missing', 'reasonable']);

const client = () => mysql.createQueryClient(mysql.getPool());

function takaToPaisa(value) {
  const text = String(value ?? '').trim();
  if (!text) return 0;
  if (!/^\d{1,5}(\.\d{1,2})?$/.test(text)) throw new ValidationError('রিটার্নের খরচ টাকায় লিখুন (যেমন 80)।');
  return Math.round(Number(text) * 100);
}

async function requestVendorIdsTx(tx, requestId) {
  const rows = await tx.queryAll('SELECT DISTINCT oi.vendor_id FROM customer_return_items ri JOIN order_items oi ON oi.id=ri.order_item_id WHERE ri.return_request_id=?', [requestId]);
  return rows.map((row) => (row.vendor_id == null ? null : Number(row.vendor_id)));
}

// A change of mind is paid by the customer. A justified complaint is paid by the vendor
// for the vendor's goods, otherwise by the company.
function defaultFeePayer(claimType, vendorIds) {
  if (claimType === 'standard') return 'customer';
  if (FAULT_CLAIMS.includes(claimType) && vendorIds.length === 1 && vendorIds[0]) return 'vendor';
  return 'company';
}

async function checkPlanTx(tx, requestId, claimType, input) {
  const vendorIds = await requestVendorIdsTx(tx, requestId);
  const method = String(input.pickupMethod || (claimType === 'missing' ? 'none' : 'own_rider'));
  if (!PICKUP_METHODS.includes(method)) throw new ValidationError('পণ্য আনার উপায় বেছে নিন।');
  const payer = String(input.feePayer || defaultFeePayer(claimType, vendorIds));
  if (!FEE_PAYERS.includes(payer)) throw new ValidationError('রিটার্নের খরচ কে দেবে তা বেছে নিন।');
  if (payer === 'customer' && claimType !== 'standard') throw new ValidationError('শুধু মত বদলের রিটার্নে গ্রাহক খরচ দেন।');
  if (payer === 'vendor') {
    if (claimType === 'standard') throw new ValidationError('মত বদলের রিটার্নের খরচ ভেন্ডরের কাছ থেকে কাটা যায় না।');
    if (vendorIds.length !== 1 || !vendorIds[0]) throw new ValidationError('ভেন্ডর খরচ দেবেন কেবল তখনই, যখন অনুরোধের সব পণ্য একই ভেন্ডরের।');
  }
  const costPaisa = method === 'none' ? 0 : takaToPaisa(input.costTaka);
  return {
    method, payer, costPaisa,
    courier: String(input.courier || '').trim().slice(0, 80),
    tracking: String(input.tracking || '').trim().slice(0, 100),
  };
}

async function savePlanTx(tx, requestId, claimType, input) {
  const plan = await checkPlanTx(tx, requestId, claimType, input);
  if (plan.payer === 'customer' && plan.method === 'courier' && plan.costPaisa < 1) {
    throw new ValidationError('গ্রাহক খরচ দিলে কুরিয়ার খরচ লিখুন; অনুমোদনের সময়ই গ্রাহক তা দেখতে পাবেন।');
  }
  await tx.execute('UPDATE customer_return_requests SET pickup_method=?,pickup_courier=?,pickup_tracking=?,fee_payer=?,pickup_cost_paisa=? WHERE id=?',
    [plan.method, plan.courier, plan.tracking, plan.payer, plan.costPaisa, requestId]);
  return plan;
}

// Courier name, tracking number and cost are often known only after approval.
async function updatePickup(returnId, input = {}, actor = {}) {
  const id = requirePositiveInt(returnId, 'return ID');
  return mysql.withTransaction(async (tx) => {
    const row = await tx.queryOne('SELECT id,claim_type,status,fee_payer,pickup_method,pickup_cost_paisa FROM customer_return_requests WHERE id=? FOR UPDATE', [id]);
    if (!row) throw new NotFoundError('Return request not found.');
    if (row.status !== 'approved') throw new ConflictError('অনুমোদিত ও চলমান রিটার্নের তথ্যই বদলানো যায়।');
    const plan = await checkPlanTx(tx, id, row.claim_type, input);
    // The customer was told the fee when the return was approved, so it may only go down.
    if (plan.payer === 'customer' && ['courier', 'own_rider'].includes(plan.method)) {
      const told = row.fee_payer === 'customer' ? Number(row.pickup_cost_paisa) : 0;
      if (plan.costPaisa > told) throw new ConflictError('গ্রাহককে জানানো রিটার্ন ফি বাড়ানো যাবে না।');
    }
    await tx.execute('UPDATE customer_return_requests SET pickup_method=?,pickup_courier=?,pickup_tracking=?,fee_payer=?,pickup_cost_paisa=? WHERE id=?',
      [plan.method, plan.courier, plan.tracking, plan.payer, plan.costPaisa, id]);
    await tx.execute("INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,before_json,after_json,ip_address,user_agent) VALUES('admin',?,'return.pickup_updated','customer_return',?,?,?,?,?)",
      [actor.id || null, String(id), JSON.stringify({ payer: row.fee_payer, method: row.pickup_method, costPaisa: Number(row.pickup_cost_paisa) }), JSON.stringify({ payer: plan.payer, method: plan.method, costPaisa: plan.costPaisa }), String(actor.ip || '').slice(0, 64), String(actor.userAgent || '').slice(0, 255)]);
    return plan;
  });
}

// Runs once, inside the transaction that finishes the inspection.
async function settlePickupCostTx(tx, requestId) {
  const row = await tx.queryOne('SELECT r.id,r.order_id,r.customer_id,r.fee_payer,r.pickup_method,r.pickup_cost_paisa,r.cost_settled_at,o.invoice_no FROM customer_return_requests r JOIN orders o ON o.id=r.order_id WHERE r.id=? FOR UPDATE', [requestId]);
  if (!row || row.cost_settled_at) return;
  const cost = Number(row.pickup_cost_paisa || 0);
  if (cost > 0 && row.fee_payer === 'vendor') {
    const [vendorId] = await requestVendorIdsTx(tx, requestId);
    if (!vendorId) throw new ConflictError('The vendor of this return was not found.');
    await tx.execute('INSERT IGNORE INTO vendor_wallets(vendor_id) VALUES(?)', [vendorId]);
    await tx.queryOne('SELECT available_balance FROM vendor_wallets WHERE vendor_id=? FOR UPDATE', [vendorId]);
    // A balance below zero is the amount the vendor owes.
    await tx.execute('UPDATE vendor_wallets SET available_balance=available_balance-? WHERE vendor_id=?', [cost, vendorId]);
    await tx.execute('UPDATE vendors SET balance_paisa=balance_paisa-? WHERE id=?', [cost, vendorId]);
    await tx.execute("INSERT INTO vendor_transactions(vendor_id,sub_order_id,idempotency_key,transaction_type,amount_paisa,balance_bucket,metadata_json) VALUES(?,NULL,?,'return_charge',?,'available',?)",
      [vendorId, `return-charge:${requestId}`, -cost, JSON.stringify({ returnRequestId: Number(requestId), orderId: Number(row.order_id) })]);
  }
  // The customer sent the parcel for a justified complaint, so the courier cost is paid back.
  if (cost > 0 && row.pickup_method === 'customer_send' && row.fee_payer !== 'customer') {
    await customerWalletService.creditTx(tx, { customerId: Number(row.customer_id), type: 'return_cost', amountPaisa: cost, reference: `return:${requestId}`, note: `রিটার্নের কুরিয়ার খরচ ফেরত (${row.invoice_no})` });
  }
  await tx.execute('UPDATE customer_return_requests SET cost_settled_at=UTC_TIMESTAMP() WHERE id=?', [requestId]);
}

// What stays with the company when an order with a return is refunded.
// The delivery charge is kept only when the customer sent the parcel back for another reason
// ('refusal', or an older change-of-mind request); a mismatch, a fault or another reasonable complaint costs the customer no delivery charge.
// The return fee the customer agreed to pay is kept in every case.
async function refundHoldbackTx(db, order) {
  if (!['delivered', 'returned'].includes(order.order_status)) return { deliveryPaisa: 0, feePaisa: 0, totalPaisa: 0 };
  const row = await db.queryOne(`SELECT COUNT(*) AS n,
      COALESCE(SUM(CASE WHEN claim_type IN ('refusal','standard') THEN 1 ELSE 0 END),0) AS other_reason,
      COALESCE(SUM(CASE WHEN fee_payer='customer' AND pickup_method IN ('courier','own_rider') THEN pickup_cost_paisa ELSE 0 END),0) AS fee
    FROM customer_return_requests WHERE order_id=? AND status<>'rejected'`, [order.id]);
  if (!Number(row?.n || 0)) return { deliveryPaisa: 0, feePaisa: 0, totalPaisa: 0 };
  const deliveryPaisa = Number(row.other_reason || 0) > 0 ? Number(order.shipping_paisa || 0) : 0;
  const feePaisa = Number(row.fee || 0);
  return { deliveryPaisa, feePaisa, totalPaisa: deliveryPaisa + feePaisa };
}

// Adds the goods to the vendor's own stock. Used when the vendor has them in hand.
async function restockLineTx(tx, line, requestId, actorId, reason) {
  const product = await tx.queryOne('SELECT id,vendor_id,stock_on_hand,vendor_stock_on_hand FROM products WHERE id=? FOR UPDATE', [line.product_id]);
  if (!product || Number(product.vendor_id || 0) !== Number(line.vendor_id || 0)) throw new ConflictError('Returned item vendor ownership no longer matches the order.');
  const pool = line.vendor_id ? 'vendor' : 'warehouse';
  const column = line.vendor_id ? 'vendor_stock_on_hand' : 'stock_on_hand';
  if (line.variant_id) {
    const variant = await tx.queryOne('SELECT id,product_id FROM product_variants WHERE id=? FOR UPDATE', [line.variant_id]);
    if (!variant || Number(variant.product_id) !== Number(line.product_id)) throw new ConflictError('Variant does not belong to returned product.');
    await tx.execute('UPDATE product_variants SET stock_on_hand=stock_on_hand+? WHERE id=?', [line.qty, line.variant_id]);
  }
  await tx.execute(`UPDATE products SET ${column}=${column}+? WHERE id=?`, [line.qty, line.product_id]);
  await tx.execute('INSERT INTO stock_ledger(product_id,variant_id,stock_pool,vendor_id,movement_type,qty_delta,balance_after,reference_type,reference_id,reason,actor_user_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    [line.product_id, line.variant_id, pool, line.vendor_id, 'return_restock', line.qty, Number(product[column]) + Number(line.qty), 'return', requestId, reason, actorId]);
}

// by: 'vendor' (the owner of the goods) or 'admin'.
async function recordHandback(itemId, action, { by, vendorId = null, note = '', actor = {} }) {
  const id = requirePositiveInt(itemId, 'return item ID');
  if (!['collected', 'problem'].includes(action) || (action === 'problem' && by !== 'vendor')) throw new ValidationError('Invalid action.');
  const text = String(note || '').trim().slice(0, 500);
  if (action === 'problem' && text.length < 5) throw new ValidationError('সমস্যাটি লিখুন (কমপক্ষে ৫ অক্ষর)।');
  return mysql.withTransaction(async (tx) => {
    const line = await tx.queryOne(`SELECT ri.id,ri.return_request_id,ri.qty,ri.disposition,ri.handback_status,oi.product_id,oi.variant_id,oi.vendor_id
      FROM customer_return_items ri JOIN order_items oi ON oi.id=ri.order_item_id WHERE ri.id=? FOR UPDATE`, [id]);
    // Another vendor's line must look as if it did not exist.
    if (!line || (by === 'vendor' && Number(line.vendor_id || 0) !== Number(vendorId))) throw new NotFoundError('Return item not found.');
    if (!['waiting', 'problem'].includes(line.handback_status)) throw new ConflictError('এই পণ্যের হিসাব আগেই শেষ হয়েছে।');
    if (action === 'problem' && line.handback_status === 'problem') throw new ConflictError('সমস্যাটি আগেই জানানো হয়েছে।');
    if (action === 'collected') {
      if (line.disposition === 'restock') await restockLineTx(tx, line, Number(line.return_request_id), by === 'admin' ? actor.id || null : null, 'Vendor collected a returned item');
      await tx.execute('UPDATE customer_return_items SET handback_status=?,handback_by=?,handback_at=UTC_TIMESTAMP() WHERE id=?', ['collected', by, id]);
    } else {
      await tx.execute('UPDATE customer_return_items SET handback_status=?,handback_note=?,handback_by=?,handback_at=UTC_TIMESTAMP() WHERE id=?', ['problem', text, by, id]);
    }
    await tx.execute('INSERT INTO customer_return_events(return_request_id,from_status,to_status,note,actor_user_id) VALUES(?,?,?,?,?)',
      [line.return_request_id, `handback_${line.handback_status}`, `handback_${action}`, `Item ${id} (${by})${text ? ': ' + text : ''}`.slice(0, 500), by === 'admin' ? actor.id || null : null]);
    return { itemId: id, status: action };
  });
}

async function listVendorReturns(vendorId) {
  const id = requirePositiveInt(vendorId, 'vendor ID');
  return client().queryAll(`SELECT ri.id,ri.return_request_id,ri.qty,ri.disposition,ri.handback_status,ri.handback_note,ri.handback_at,
      oi.product_name,oi.size_label,oi.color_label,r.claim_type,r.reason,r.status,r.fee_payer,r.pickup_cost_paisa,r.cost_settled_at,r.created_at,o.invoice_no
    FROM customer_return_items ri JOIN order_items oi ON oi.id=ri.order_item_id
    JOIN customer_return_requests r ON r.id=ri.return_request_id JOIN orders o ON o.id=r.order_id
    WHERE oi.vendor_id=? AND r.status IN ('approved','inspected','completed') ORDER BY (ri.handback_status='waiting') DESC, ri.id DESC LIMIT 200`, [id]);
}

async function vendorWaitingCount(vendorId) {
  const row = await client().queryOne("SELECT COUNT(*) AS n FROM customer_return_items ri JOIN order_items oi ON oi.id=ri.order_item_id WHERE oi.vendor_id=? AND ri.handback_status='waiting'", [vendorId]);
  return Number(row?.n || 0);
}

async function adminAttentionCounts() {
  const row = await client().queryOne(`SELECT
    (SELECT COUNT(*) FROM customer_return_requests WHERE status IN ('requested','escalated')) AS requests,
    (SELECT COUNT(*) FROM customer_return_items WHERE handback_status='problem') AS problems,
    (SELECT COUNT(*) FROM customer_return_items WHERE handback_status='waiting') AS waiting`);
  return { requests: Number(row.requests || 0), problems: Number(row.problems || 0), waiting: Number(row.waiting || 0) };
}

module.exports = {
  PICKUP_METHODS, FEE_PAYERS, FAULT_CLAIMS, defaultFeePayer, takaToPaisa, savePlanTx, updatePickup, settlePickupCostTx,
  refundHoldbackTx, restockLineTx, recordHandback, listVendorReturns, vendorWaitingCount, adminAttentionCounts,
};
