'use strict';

// Quality of resellers and sellers, counted from returns at the door (the only returns that are taken).
//
// - A reseller with RETURN_LIMIT or more door returns in one month gets a flag. The administrator sees it in
//   "Today", and that month's bonuses of the reseller are held until the administrator decides.
// - Everyone gets a plain score: orders, delivered, returned, return rate and a badge, shown to the reseller so
//   fewer returns pays off, and to the administrator for resellers and sellers alike.

const RETURN_LIMIT = 3;
const DOOR_CLAIMS = ['wrong', 'damaged', 'expired', 'missing', 'reasonable', 'refusal'];
const HELD_STATUSES = ['open', 'forfeited'];

// A door return: asked before the order was delivered, not rejected.
const DOOR_RETURN_SQL = `rr.status<>'rejected' AND rr.claim_type IN (${DOOR_CLAIMS.map((c) => `'${c}'`).join(',')})
  AND NOT EXISTS (SELECT 1 FROM order_status_history h WHERE h.order_id=rr.order_id AND h.to_status='delivered' AND h.created_at<=rr.created_at)`;

async function returnsPerResellerMonth(db, { resellerId = null, period = null } = {}) {
  const rows = await db.queryAll(
    `SELECT o.reseller_id, DATE_FORMAT(rr.created_at,'%Y-%m') AS period, COUNT(DISTINCT rr.order_id) AS returns
       FROM customer_return_requests rr JOIN orders o ON o.id=rr.order_id
      WHERE o.reseller_id IS NOT NULL AND ${DOOR_RETURN_SQL}
        AND (? IS NULL OR o.reseller_id=?) AND (? IS NULL OR DATE_FORMAT(rr.created_at,'%Y-%m')=?)
      GROUP BY o.reseller_id, period`,
    [resellerId, resellerId, period, period]
  );
  return rows.map((r) => ({ resellerId: Number(r.reseller_id), period: r.period, returns: Number(r.returns) }));
}

// Opens a flag for every reseller-month at the limit, and clears an open one that has fallen below it
// (for example after the administrator rejected a return). A decision the administrator made is kept.
async function refreshFlags(db, { resellerId = null, period = null } = {}) {
  const rows = await returnsPerResellerMonth(db, { resellerId, period });
  for (const row of rows) {
    if (row.returns >= RETURN_LIMIT) {
      await db.execute(
        `INSERT INTO partner_quality_flags(reseller_id,period,return_count,status) VALUES(?,?,?,'open')
         ON DUPLICATE KEY UPDATE return_count=VALUES(return_count), status=IF(status='cleared','open',status)`,
        [row.resellerId, row.period, row.returns]
      );
    } else {
      await db.execute("UPDATE partner_quality_flags SET return_count=?, status='cleared' WHERE reseller_id=? AND period=? AND status='open'", [row.returns, row.resellerId, row.period]);
    }
  }
  // A month with no door return left at all.
  await db.execute(
    `UPDATE partner_quality_flags f SET f.return_count=0, f.status='cleared'
      WHERE f.status='open' AND (? IS NULL OR f.reseller_id=?) AND (? IS NULL OR f.period=?)
        AND NOT EXISTS (SELECT 1 FROM customer_return_requests rr JOIN orders o ON o.id=rr.order_id
                         WHERE o.reseller_id=f.reseller_id AND DATE_FORMAT(rr.created_at,'%Y-%m')=f.period AND ${DOOR_RETURN_SQL})`,
    [resellerId, resellerId, period, period]
  );
}

// Reseller-months whose bonuses are held: "reseller|YYYY-MM".
async function heldPeriods(db) {
  const rows = await db.queryAll(`SELECT reseller_id, period FROM partner_quality_flags WHERE status IN (${HELD_STATUSES.map(() => '?').join(',')})`, HELD_STATUSES);
  return new Set(rows.map((r) => `${Number(r.reseller_id)}|${r.period}`));
}

async function openFlagCount(db) {
  const row = await db.queryOne("SELECT COUNT(*) AS n FROM partner_quality_flags WHERE status='open'");
  return Number(row?.n || 0);
}

async function decideFlag(db, flagId, decision, note, adminId) {
  const status = decision === 'release' ? 'released' : decision === 'forfeit' ? 'forfeited' : null;
  if (!status) throw new Error('Choose release or forfeit.');
  const result = await db.execute(
    "UPDATE partner_quality_flags SET status=?, admin_note=?, decided_by=?, decided_at=UTC_TIMESTAMP() WHERE id=? AND status IN ('open','released','forfeited')",
    [status, String(note || '').slice(0, 300), adminId || null, Number(flagId)]
  );
  return Number(result.affectedRows || 0) > 0;
}

// Badge from the return rate of orders that were decided (delivered or returned at the door).
function badgeOf(delivered, returned) {
  const decided = delivered + returned;
  if (decided < 5) return { key: 'new', icon: '🌱', bn: 'নতুন', en: 'New', rate: decided ? returned / decided : 0 };
  const rate = returned / decided;
  if (rate <= 0.03) return { key: 'gold', icon: '🏆', bn: 'সেরা মান', en: 'Top quality', rate };
  if (rate <= 0.08) return { key: 'silver', icon: '⭐', bn: 'ভালো মান', en: 'Good quality', rate };
  if (rate <= 0.15) return { key: 'bronze', icon: '👍', bn: 'মাঝারি', en: 'Fair', rate };
  return { key: 'watch', icon: '⚠️', bn: 'নজরে আছে', en: 'Needs care', rate };
}

const periodNow = () => new Date().toISOString().slice(0, 7);

// One reseller: the last 90 days and the current month.
async function resellerQuality(db, resellerId) {
  const id = Number(resellerId);
  const orders = await db.queryOne(
    `SELECT COUNT(*) AS total, COALESCE(SUM(order_status='delivered'),0) AS delivered
       FROM orders WHERE reseller_id=? AND created_at>=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 90 DAY) AND order_status<>'cancelled'`,
    [id]
  );
  const ret = await db.queryOne(
    `SELECT COUNT(DISTINCT rr.order_id) AS n FROM customer_return_requests rr JOIN orders o ON o.id=rr.order_id
      WHERE o.reseller_id=? AND rr.created_at>=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 90 DAY) AND ${DOOR_RETURN_SQL}`,
    [id]
  );
  const month = (await returnsPerResellerMonth(db, { resellerId: id, period: periodNow() }))[0];
  const delivered = Number(orders?.delivered || 0);
  const returned = Number(ret?.n || 0);
  const monthReturns = month ? month.returns : 0;
  return {
    total: Number(orders?.total || 0), delivered, returned, badge: badgeOf(delivered, returned),
    monthReturns, limit: RETURN_LIMIT, leftBeforeHold: Math.max(0, RETURN_LIMIT - monthReturns), held: monthReturns >= RETURN_LIMIT,
  };
}

// Admin table: every reseller and every seller with orders in the last 90 days.
async function allQuality(db) {
  const resellers = await db.queryAll(
    `SELECT r.id, r.shop_name AS name, COUNT(o.id) AS total, COALESCE(SUM(o.order_status='delivered'),0) AS delivered,
            (SELECT COUNT(DISTINCT rr.order_id) FROM customer_return_requests rr JOIN orders o2 ON o2.id=rr.order_id
              WHERE o2.reseller_id=r.id AND rr.created_at>=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 90 DAY) AND ${DOOR_RETURN_SQL}) AS returned
       FROM resellers r JOIN orders o ON o.reseller_id=r.id AND o.created_at>=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 90 DAY) AND o.order_status<>'cancelled'
      GROUP BY r.id, r.shop_name ORDER BY total DESC LIMIT 300`
  );
  const vendors = await db.queryAll(
    `SELECT v.id, v.shop_name AS name, COUNT(so.id) AS total, COALESCE(SUM(so.status='delivered'),0) AS delivered,
            (SELECT COUNT(DISTINCT rr.order_id) FROM customer_return_requests rr
               JOIN customer_return_items ri ON ri.return_request_id=rr.id
               JOIN vendor_sub_order_items si ON si.order_item_id=ri.order_item_id
               JOIN vendor_sub_orders so2 ON so2.id=si.vendor_sub_order_id
              WHERE so2.vendor_id=v.id AND rr.created_at>=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 90 DAY) AND ${DOOR_RETURN_SQL}) AS returned
       FROM vendors v JOIN vendor_sub_orders so ON so.vendor_id=v.id AND so.created_at>=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 90 DAY) AND so.status<>'cancelled'
      GROUP BY v.id, v.shop_name ORDER BY total DESC LIMIT 300`
  );
  const shape = (row) => {
    const delivered = Number(row.delivered); const returned = Number(row.returned);
    return { id: Number(row.id), name: row.name, total: Number(row.total), delivered, returned, badge: badgeOf(delivered, returned) };
  };
  return { resellers: resellers.map(shape), vendors: vendors.map(shape) };
}

async function listFlags(db, status = '') {
  return db.queryAll(
    `SELECT f.*, r.shop_name, r.phone FROM partner_quality_flags f JOIN resellers r ON r.id=f.reseller_id
      WHERE (?='' OR f.status=?) ORDER BY FIELD(f.status,'open','forfeited','released','cleared'), f.id DESC LIMIT 200`,
    [status, status]
  );
}

module.exports = { RETURN_LIMIT, refreshFlags, heldPeriods, openFlagCount, decideFlag, resellerQuality, allQuality, listFlags, badgeOf };
