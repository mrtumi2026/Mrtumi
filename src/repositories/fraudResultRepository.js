'use strict';

// BD Courier answers kept for SAVE_DAYS. BD Courier's terms do not allow building a permanent
// database from its data, so a saved answer expires and is then removed.
const mysql = require('../db/mysqlPool');
const { hashPhone } = require('./vendorFraudCheckRepository');

const SAVE_DAYS = 7;

async function find(phone) {
  const db = mysql.createQueryClient(mysql.getPool());
  const row = await db.queryOne(
    `SELECT result_json, UNIX_TIMESTAMP(fetched_at) AS fetched FROM fraud_check_results WHERE phone_hash = ? AND fetched_at > (NOW() - INTERVAL ${SAVE_DAYS} DAY)`,
    [hashPhone(phone)]
  );
  return row ? { live: JSON.parse(row.result_json), fetchedAt: new Date(Number(row.fetched) * 1000) } : null;
}

async function save(phone, live) {
  const db = mysql.createQueryClient(mysql.getPool());
  await db.execute(`DELETE FROM fraud_check_results WHERE fetched_at <= (NOW() - INTERVAL ${SAVE_DAYS} DAY)`);
  await db.execute(
    'INSERT INTO fraud_check_results (phone_hash, result_json) VALUES (?,?) ON DUPLICATE KEY UPDATE result_json = VALUES(result_json), fetched_at = CURRENT_TIMESTAMP',
    [hashPhone(phone), JSON.stringify(live)]
  );
}

module.exports = { SAVE_DAYS, find, save };
