'use strict';

const { getPool, createQueryClient } = require('../db/mysqlPool');
const bonusRepo = require('./resellerBonusRepository');

const n = (value) => Number(value || 0);

/** Numbers for the admin "Reseller Center" overview: what needs a decision, and how the month is going. */
async function getOverview({ pool = null } = {}) {
  const db = createQueryClient(pool || getPool());
  const [people, branding, deposits, withdrawals, orders, fees, bonuses, feeStatus, config] = await Promise.all([
    db.queryOne(`SELECT COUNT(*) AS total,
        SUM(status=1 AND verified=1) AS active, SUM(status=1 AND verified=0) AS waiting, SUM(status=0) AS suspended
      FROM resellers`),
    db.queryOne("SELECT COUNT(*) AS n FROM resellers WHERE branding_status='pending' AND logo_url<>'' AND status=1"),
    db.queryOne("SELECT COUNT(*) AS n, COALESCE(SUM(amount_paisa),0) AS total FROM reseller_transactions WHERE tx_type='deposit' AND status='pending'"),
    db.queryOne("SELECT COUNT(*) AS n, COALESCE(SUM(amount_paisa),0) AS total FROM reseller_transactions WHERE tx_type='withdrawal' AND status='pending'"),
    db.queryOne(`SELECT COUNT(*) AS month_orders, SUM(order_status='pending') AS pending
      FROM orders WHERE reseller_id IS NOT NULL AND DATE_FORMAT(created_at,'%Y-%m')=DATE_FORMAT(UTC_TIMESTAMP(),'%Y-%m')`),
    db.queryOne(`SELECT COALESCE(SUM(CAST(JSON_VALUE(metadata_json,'$.feePaisa') AS SIGNED)),0) AS fee
      FROM partner_transactions WHERE transaction_type='settlement_release' AND reseller_id IS NOT NULL
        AND DATE_FORMAT(created_at,'%Y-%m')=DATE_FORMAT(UTC_TIMESTAMP(),'%Y-%m')`),
    db.queryOne("SELECT COALESCE(SUM(amount_paisa),0) AS total FROM reseller_bonuses WHERE status='paid' AND period=DATE_FORMAT(UTC_TIMESTAMP(),'%Y-%m')"),
    db.queryOne("SELECT COUNT(*) AS n FROM resellers WHERE status=1 AND verified=0 AND COALESCE(registration_fee_paisa,0)>0"),
    bonusRepo.getConfig(),
  ]);
  return {
    resellers: { total: n(people.total), active: n(people.active), waiting: n(people.waiting), suspended: n(people.suspended) },
    brandingPending: n(branding.n),
    depositsPending: { count: n(deposits.n), paisa: n(deposits.total) },
    withdrawalsPending: { count: n(withdrawals.n), paisa: n(withdrawals.total) },
    regFeeOwing: n(feeStatus.n),
    orders: { month: n(orders.month_orders), pending: n(orders.pending) },
    feeIncomePaisa: n(fees.fee),
    bonusPaidPaisa: n(bonuses.total),
    switches: { saleFee: config.saleFeeEnabled === true, bonus: config.enabled === true },
  };
}

module.exports = { getOverview };
