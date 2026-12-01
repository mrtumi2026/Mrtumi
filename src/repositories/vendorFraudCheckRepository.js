'use strict';

// How many fraud checks a vendor may still use.
// Every vendor starts with FREE_CHECKS. Each order of the vendor adds CHECKS_PER_ORDER,
// which can be used only while that order is open. Order checks are used first, because they expire.
const crypto = require('node:crypto');
const mysql = require('../db/mysqlPool');

const FREE_CHECKS = 5;
const CHECKS_PER_ORDER = 2;
const REPEAT_FREE_HOURS = 24;
const FINISHED_SUB_ORDER = ['delivered', 'cancelled', 'returned', 'return_requested'];
const FINISHED_ORDER = ['delivered', 'completed', 'cancelled', 'failed', 'returned', 'return_requested'];
const marks = (list) => list.map(() => '?').join(',');

const hashPhone = (phone) => crypto.createHash('sha256').update(`fraud-check:${phone}`).digest('hex');

async function openOrderCredits(db, vendorId) {
  return db.queryAll(
    `SELECT so.id, ${CHECKS_PER_ORDER} - COUNT(u.id) AS remaining
       FROM vendor_sub_orders so
       JOIN orders o ON o.id = so.order_id
       LEFT JOIN vendor_fraud_check_usage u ON u.vendor_sub_order_id = so.id AND u.vendor_id = so.vendor_id
      WHERE so.vendor_id = ? AND so.status NOT IN (${marks(FINISHED_SUB_ORDER)}) AND o.order_status NOT IN (${marks(FINISHED_ORDER)})
      GROUP BY so.id
     HAVING remaining > 0
      ORDER BY so.id`,
    [vendorId, ...FINISHED_SUB_ORDER, ...FINISHED_ORDER]
  );
}

async function balanceFrom(db, vendorId) {
  const used = await db.queryOne("SELECT COUNT(*) AS n FROM vendor_fraud_check_usage WHERE vendor_id = ? AND source = 'free'", [vendorId]);
  const orders = await openOrderCredits(db, vendorId);
  const free = Math.max(0, FREE_CHECKS - Number(used?.n || 0));
  const fromOrders = orders.reduce((sum, row) => sum + Number(row.remaining), 0);
  return { free, fromOrders, total: free + fromOrders, nextSubOrderId: orders.length ? Number(orders[0].id) : null };
}

const publicBalance = ({ free, fromOrders, total }) => ({ free, fromOrders, total });

async function getBalance(vendorId) {
  return publicBalance(await balanceFrom(mysql.createQueryClient(mysql.getPool()), vendorId));
}

/**
 * Use one check. The same number can be opened again for REPEAT_FREE_HOURS without using another one.
 * The vendor row is locked so two requests at the same moment cannot spend the same check.
 */
async function useCheck(vendorId, phone) {
  const phoneHash = hashPhone(phone);
  return mysql.withTransaction(async (tx) => {
    await tx.queryOne('SELECT id FROM vendors WHERE id = ? FOR UPDATE', [vendorId]);
    const before = await balanceFrom(tx, vendorId);
    const repeat = await tx.queryOne(
      `SELECT id FROM vendor_fraud_check_usage WHERE vendor_id = ? AND phone_hash = ? AND created_at > (NOW() - INTERVAL ${REPEAT_FREE_HOURS} HOUR) LIMIT 1`,
      [vendorId, phoneHash]
    );
    if (repeat) return { allowed: true, charged: false, balance: publicBalance(before) };
    if (!before.total) return { allowed: false, charged: false, balance: publicBalance(before) };
    const source = before.nextSubOrderId ? 'order' : 'free';
    await tx.execute('INSERT INTO vendor_fraud_check_usage (vendor_id, phone_hash, source, vendor_sub_order_id) VALUES (?,?,?,?)', [vendorId, phoneHash, source, before.nextSubOrderId]);
    return { allowed: true, charged: true, balance: publicBalance(await balanceFrom(tx, vendorId)) };
  });
}

module.exports = { FREE_CHECKS, CHECKS_PER_ORDER, REPEAT_FREE_HOURS, getBalance, useCheck };
