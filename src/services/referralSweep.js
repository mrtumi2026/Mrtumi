'use strict';

// There is no scheduler on this host, so waiting rewards (customer ৳2000 milestone, seller first
// sale, affiliate commissions past the return window) are settled opportunistically: at most once
// every few minutes, in the background, when the site is visited. Every step is idempotent.

const INTERVAL_MS = 10 * 60 * 1000;
let lastRun = 0;
let running = false;

async function runSweep() {
  const mysql = require('../db/mysqlPool');
  const client = mysql.createQueryClient(mysql.getPool());
  const customer = require('./customerReferralService');
  const ids = await client.queryAll("SELECT id FROM customer_referrals WHERE status='active' ORDER BY updated_at,id LIMIT 200");
  for (const row of ids) await mysql.withTransaction((tx) => customer.evaluateReferralTx(tx, row.id));
  await require('./vendorReferralService').sweep(200);
  await require('./affiliateService').releaseMaturedCommissions({});
  // Tell Meta which orders turned out to be real sales (delivered, return window over, no return).
  await require('./facebookCapiService').sendConfirmedBuyerEvents(40);
  // Digital goods: replacements nobody answered become overdue (red flag), and partner money waits 72 hours.
  const digital = require('./digitalGoodsService');
  await digital.sweepOverdueReplacements(100);
  const settlements = require('../repositories/partnerSettlementRepository');
  const commerce = await client.queryOne('SELECT return_window_days FROM reseller_commerce_settings WHERE id = 1 LIMIT 1').catch(() => null);
  await settlements.processMaturedSettlements({ returnWindowDays: await settlements.releaseWaitDays(commerce ? commerce.return_window_days : 0), actor: {}, digitalOnly: true });
}

function maybeSweep() {
  const { env } = require('../config/env');
  if (env.db.client !== 'mysql' || env.isTest || process.env.NODE_ENV === 'test') return;
  const now = Date.now();
  if (running || now - lastRun < INTERVAL_MS) return;
  lastRun = now; running = true;
  setImmediate(() => {
    runSweep().catch(() => {}).finally(() => { running = false; });
  });
}

module.exports = { maybeSweep, runSweep };
