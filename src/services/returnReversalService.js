'use strict';

// Takes back what was earned on returned units. It runs inside the transaction that finishes the
// inspection of a return request, so the money and the return are saved together.
//
// - Vendor and reseller: their share of the returned units. The administrator may waive this for a
//   line (for example courier damage); the waiver is stored on the return's event history.
// - Affiliate: the commission of the returned units (older orders: in proportion to their value).
// - Referral reward: taken back when the whole order is returned, or when the value kept falls
//   below the referral minimum order.
//
// Money already paid out can leave a balance below zero. That negative balance is the amount due.

const { reverseOrderItemTx } = require('../repositories/financialReversalRepository');
const { shareOf } = require('./commissionRules');

const WAIVED_EVENT = 'partner_waived';
const waiverNote = (lineId, reason) => `line:${Number(lineId)} ${reason}`.slice(0, 500);

async function waivedLineIds(tx, requestId) {
  const rows = await tx.queryAll('SELECT note FROM customer_return_events WHERE return_request_id=? AND to_status=?', [requestId, WAIVED_EVENT]);
  return new Set(rows.map((row) => Number(/^line:(\d+) /.exec(row.note)?.[1] || 0)));
}

async function returnedTotals(tx, orderId) {
  const items = await tx.queryOne('SELECT COALESCE(SUM(qty),0) AS units,COALESCE(SUM(line_total_paisa),0) AS value FROM order_items WHERE order_id=?', [orderId]);
  const back = await tx.queryOne(`SELECT COALESCE(SUM(fr.quantity),0) AS units,COALESCE(SUM(fr.quantity*oi.unit_price_paisa),0) AS value
    FROM financial_reversals fr JOIN order_items oi ON oi.id=fr.order_item_id WHERE oi.order_id=?`, [orderId]);
  const subtotal = Number(items?.value || 0);
  return {
    subtotal,
    returnedValue: Math.min(subtotal, Number(back?.value || 0)),
    allReturned: Number(items?.units || 0) > 0 && Number(back?.units || 0) >= Number(items.units),
  };
}

// What the affiliate lines of an order earned, and how much of that belongs to returned units.
// Null for an order without line records.
async function lineCommissionTotals(tx, orderId) {
  const row = await tx.queryOne(`SELECT COUNT(*) AS line_count,COALESCE(SUM(s.commission_unit_paisa*s.quantity),0) AS earned,
      COALESCE(SUM(s.commission_unit_paisa*(SELECT COALESCE(SUM(fr.quantity),0) FROM financial_reversals fr WHERE fr.order_item_id=s.order_item_id)),0) AS returned
    FROM order_item_affiliate_shares s WHERE s.order_id=?`, [orderId]);
  if (!Number(row?.line_count || 0)) return null;
  return { earned: Number(row.earned), returned: Math.min(Number(row.earned), Number(row.returned)) };
}

// A pending or on-hold (delivered) commission is simply reduced. An approved one gets a negative "reversed" row, so the
// affiliate can see what was taken back.
async function reverseAffiliateTx(tx, orderId, totals) {
  const rows = await tx.queryAll('SELECT * FROM affiliate_commissions WHERE order_id=? ORDER BY id FOR UPDATE', [orderId]);
  const lines = await lineCommissionTotals(tx, orderId);
  let taken = 0;
  for (const base of rows.filter((row) => ['pending', 'delivered', 'approved'].includes(row.status))) {
    const affiliateId = Number(base.affiliate_id);
    // Orders from before per-product rates have one rate for the whole order.
    let original;
    if (!lines) original = Math.round((Number(base.sale_amount_paisa) * Number(base.rate_bps)) / 10000);
    else if (Number(base.tier) === 1) original = lines.earned;
    else original = shareOf(Number(base.sale_amount_paisa), Number(base.rate_bps));
    const earlier = rows.filter((row) => row.status === 'reversed' && Number(row.affiliate_id) === affiliateId && Number(row.tier) === Number(base.tier))
      .reduce((sum, row) => sum + Number(row.commission_paisa), 0);
    const current = Number(base.commission_paisa) + earlier;
    let keep = 0;
    if (!totals.allReturned && lines && lines.earned > 0) {
      // Each line has its own commission. The team bonus shrinks in the same proportion.
      keep = Number(base.tier) === 1 ? lines.earned - lines.returned
        : original - Number((BigInt(original) * BigInt(lines.returned)) / BigInt(lines.earned));
    } else if (!totals.allReturned && totals.subtotal > 0) {
      keep = original - Number((BigInt(original) * BigInt(totals.returnedValue)) / BigInt(totals.subtotal));
    }
    const delta = current - Math.max(0, keep);
    if (delta <= 0) continue;
    await tx.queryOne('SELECT id FROM affiliates WHERE id=? FOR UPDATE', [affiliateId]);
    if (base.status === 'pending' || base.status === 'delivered') {
      const left = Number(base.commission_paisa) - delta;
      await tx.execute('UPDATE affiliate_commissions SET commission_paisa=?,status=? WHERE id=?', [left, left > 0 ? base.status : 'rejected', base.id]);
      await tx.execute('UPDATE affiliates SET pending_balance_paisa=GREATEST(0,pending_balance_paisa-?) WHERE id=?', [delta, affiliateId]);
    } else {
      await tx.execute(`INSERT INTO affiliate_commissions(affiliate_id,order_id,tier,sale_amount_paisa,rate_bps,commission_paisa,status,approved_at)
        VALUES(?,?,?,0,?,?,'reversed',UTC_TIMESTAMP())`, [affiliateId, orderId, base.tier, base.rate_bps, -delta]);
      await tx.execute('UPDATE affiliates SET balance_paisa=balance_paisa-?,lifetime_earnings_paisa=lifetime_earnings_paisa-? WHERE id=?', [delta, delta, affiliateId]);
    }
    taken += delta;
  }
  return taken;
}

const PARTNER_REFERRERS = {
  vendor: { table: 'vendors', wallet: 'vendor_wallets', ledger: 'vendor_transactions', key: 'vendor_id' },
  reseller: { table: 'resellers', wallet: 'partner_wallets', ledger: 'partner_transactions', key: 'reseller_id' },
};

async function reverseReferralTx(tx, orderId, totals) {
  const reward = await tx.queryOne("SELECT * FROM referral_rewards WHERE order_id=? AND status IN ('pending','credited') ORDER BY id LIMIT 1 FOR UPDATE", [orderId]);
  if (!reward) return 0;
  const amount = Number(reward.reward_paisa || 0);
  const points = Number(reward.reward_points || 0);
  if (amount <= 0 && points <= 0) return 0;
  const { minOrderPaisa } = await require('./referralService').getReferralSettings(tx);
  if (!totals.allReturned && Number(reward.order_amount_paisa) - totals.returnedValue >= minOrderPaisa) return 0;
  if (reward.status === 'pending') {
    await tx.execute("UPDATE referral_rewards SET status='cancelled' WHERE id=?", [reward.id]);
    return 0;
  }
  const referrerId = Number(reward.referrer_id);
  const note = `রিটার্নের কারণে রেফারেল বোনাস ফেরত (অর্ডার #${orderId})`;
  const partner = PARTNER_REFERRERS[reward.referrer_type];
  if (reward.referrer_type === 'customer') {
    await tx.execute('INSERT IGNORE INTO customer_wallets(customer_id) VALUES(?)', [referrerId]);
    const wallet = await tx.queryOne('SELECT balance_paisa,points_balance FROM customer_wallets WHERE customer_id=? FOR UPDATE', [referrerId]);
    const balance = Number(wallet.balance_paisa) - amount;
    // Points cannot go below zero, so only the points still held are taken back.
    const pointsTaken = Math.min(points, Number(wallet.points_balance || 0));
    const pointsAfter = Number(wallet.points_balance || 0) - pointsTaken;
    await tx.execute(`UPDATE customer_wallets SET balance_paisa=?,points_balance=?,lifetime_earned_paisa=GREATEST(0,CAST(lifetime_earned_paisa AS SIGNED)-?),
      lifetime_points_earned=GREATEST(0,CAST(lifetime_points_earned AS SIGNED)-?) WHERE customer_id=?`, [balance, pointsAfter, amount, pointsTaken, referrerId]);
    await tx.execute(`INSERT INTO customer_wallet_transactions(customer_id,tx_type,amount_paisa,points,balance_after_paisa,points_after,reference_id,note)
      VALUES(?,'referral_reversal',?,?,?,?,?,?)`, [referrerId, -amount, -pointsTaken, balance, pointsAfter, `order:${orderId}`, note]);
  } else if (partner && amount > 0) {
    await tx.execute(`INSERT IGNORE INTO ${partner.wallet}(${partner.key}) VALUES(?)`, [referrerId]);
    await tx.queryOne(`SELECT available_balance FROM ${partner.wallet} WHERE ${partner.key}=? FOR UPDATE`, [referrerId]);
    await tx.execute(`UPDATE ${partner.wallet} SET available_balance=available_balance-? WHERE ${partner.key}=?`, [amount, referrerId]);
    await tx.execute(`UPDATE ${partner.table} SET balance_paisa=balance_paisa-? WHERE id=?`, [amount, referrerId]);
    await tx.execute(`INSERT INTO ${partner.ledger}(${partner.key},sub_order_id,idempotency_key,transaction_type,amount_paisa,balance_bucket,metadata_json)
      VALUES(?,NULL,?,'referral_reversal',?,'available',?)`, [referrerId, `referral-reversal:${reward.id}`, -amount, JSON.stringify({ orderId })]);
  }
  await tx.execute("UPDATE referral_rewards SET status='reversed' WHERE id=?", [reward.id]);
  return amount;
}

async function applyReturnReversalTx(tx, { requestId, orderId, claimType = '', actor = {} }) {
  const lines = await tx.queryAll('SELECT id,order_item_id,qty FROM customer_return_items WHERE return_request_id=? ORDER BY order_item_id', [requestId]);
  const waived = await waivedLineIds(tx, requestId);
  const rp = await tx.queryOne('SELECT refund_percent FROM customer_return_requests WHERE id=?', [requestId]);
  const percent = rp && rp.refund_percent != null ? Number(rp.refund_percent) : 100;
  const summary = { requestId, refundPercent: percent, vendorPaisa: 0, resellerPaisa: 0, affiliatePaisa: 0, referralPaisa: 0, waivedLines: waived.size };
  for (const line of lines) {
    const result = await reverseOrderItemTx(tx, {
      itemId: Number(line.order_item_id), qty: Number(line.qty), type: claimType === 'refusal' ? 'return_to_origin' : 'item_refund',
      key: `return-rev:${requestId}:${Number(line.order_item_id)}`, actorId: actor.id || null,
      waivePartner: waived.has(Number(line.id)), requireSnapshot: false, percent,
    });
    if (result.replayed) continue;
    summary.vendorPaisa += result.vendorAmountPaisa;
    summary.resellerPaisa += result.resellerAmountPaisa;
  }
  const totals = await returnedTotals(tx, orderId);
  summary.affiliatePaisa = await reverseAffiliateTx(tx, orderId, totals);
  summary.referralPaisa = await reverseReferralTx(tx, orderId, totals);
  await tx.execute("INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,after_json,ip_address,user_agent) VALUES('admin',?,'return.partner_reversal','order',?,?,?,?)",
    [actor.id || null, String(orderId), JSON.stringify(summary), String(actor.ip || '').slice(0, 64), String(actor.userAgent || '').slice(0, 255)]);
  return summary;
}

module.exports = { applyReturnReversalTx, WAIVED_EVENT, waiverNote };
