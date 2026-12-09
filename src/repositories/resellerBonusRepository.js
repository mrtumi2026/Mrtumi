'use strict';

// Reseller bonuses: referral, monthly level (per order), monthly target and team bonuses.
//
// Safety rules, all enforced here:
//  1. A bonus counts only orders that were delivered, paid, past the return window and never
//     returned or refunded.
//  2. All bonuses of a month together stay under a set share of the platform's income from the
//     reseller orders of that month. An order with no platform income earns no bonus.
//  3. Bonuses are paid by the platform; the vendor's money and the reseller's own earning are not touched.
//  4. A reseller's own phone as customer is not counted, and one customer phone counts at most
//     three orders a month per reseller.
//  5. The administrator can switch all bonuses off (they are off until switched on).

const crypto = require('node:crypto');
const { getPool, createQueryClient, withTransaction } = require('../db/mysqlPool');
const { recordAuditLog } = require('./auditLogRepository');
const { ValidationError, ConflictError } = require('../utils/errors');
const { bdtToPaisa } = require('../utils/money');

const KEY = 'reseller_bonus_config';
const MAX_PAISA = 100000000;
const MAX_PER_PHONE_MONTH = 3;

const DEFAULTS = Object.freeze({
  enabled: false,
  budgetPct: 40,
  referralBonusPaisa: 5000,
  levels: [
    { slug: 'silver', orders: 10, bonusPaisa: 0, cashbackBps: 0 },
    { slug: 'gold', orders: 50, bonusPaisa: 0, cashbackBps: 0 },
    { slug: 'diamond', orders: 100, bonusPaisa: 0, cashbackBps: 0 },
  ],
  targetOrders: 30,
  targetBonusPaisa: 30000,
  teamOrderBonusPaisa: 200,
  teamTargetOrders: 100,
  teamTargetBonusPaisa: 50000,
  // Withdrawal fee in basis points, by level: no level, silver, gold, diamond.
  withdrawFeeBps: [0, 0, 0, 0],
  // Fee kept from the reseller's profit when the earning is released: no level, silver, gold, diamond.
  saleFeeBps: [1500, 1200, 1100, 1000],
  // Sale fee is taken in steps, like income-tax slabs: the first part of the month's profit is charged at
  // saleFeeBps[0], the part above limit 1 at [1], above limit 2 at [2], above limit 3 at [3].
  saleSlabLimitsPaisa: [300000, 800000, 2000000],
});

const LEVEL_NAMES = { silver: ['Silver', 'সিলভার'], gold: ['Gold', 'গোল্ড'], diamond: ['Diamond', 'ডায়মন্ড'] };

const dbOf = (tx) => tx || createQueryClient(getPool());
const int = (v, d = 0) => (Number.isSafeInteger(Number(v)) ? Number(v) : d);

function normalizeLimits(value) {
  const base = DEFAULTS.saleSlabLimitsPaisa;
  if (!Array.isArray(value) || value.length !== base.length) return [...base];
  const limits = value.map((v, i) => int(v, base[i]));
  return limits.every((v, i) => v > 0 && v <= MAX_PAISA && (i === 0 || v > limits[i - 1])) ? limits : [...base];
}

function normalizeConfig(raw = {}) {
  const levels = DEFAULTS.levels.map((base, i) => {
    const src = Array.isArray(raw.levels) ? raw.levels[i] || {} : {};
    return { slug: base.slug, orders: int(src.orders, base.orders), bonusPaisa: int(src.bonusPaisa, base.bonusPaisa), cashbackBps: Math.min(10000, Math.max(0, int(src.cashbackBps, base.cashbackBps))) };
  });
  return {
    enabled: raw.enabled === true,
    budgetPct: int(raw.budgetPct, DEFAULTS.budgetPct),
    referralBonusPaisa: int(raw.referralBonusPaisa, DEFAULTS.referralBonusPaisa),
    levels,
    targetOrders: int(raw.targetOrders, DEFAULTS.targetOrders),
    targetBonusPaisa: int(raw.targetBonusPaisa, DEFAULTS.targetBonusPaisa),
    teamOrderBonusPaisa: int(raw.teamOrderBonusPaisa, DEFAULTS.teamOrderBonusPaisa),
    teamTargetOrders: int(raw.teamTargetOrders, DEFAULTS.teamTargetOrders),
    teamTargetBonusPaisa: int(raw.teamTargetBonusPaisa, DEFAULTS.teamTargetBonusPaisa),
    saleFeeBps: DEFAULTS.saleFeeBps.map((base, i) => { const v = Array.isArray(raw.saleFeeBps) ? int(raw.saleFeeBps[i], base) : base; return Math.min(5000, Math.max(0, v)); }),
    saleSlabLimitsPaisa: normalizeLimits(raw.saleSlabLimitsPaisa),
    withdrawFeeBps: DEFAULTS.withdrawFeeBps.map((base, i) => { const v = Array.isArray(raw.withdrawFeeBps) ? int(raw.withdrawFeeBps[i], base) : base; return Math.min(2000, Math.max(0, v)); }),
  };
}

async function getConfig(tx = null) {
  const row = await dbOf(tx).queryOne('SELECT setting_value FROM settings WHERE setting_key=?', [KEY]);
  let raw = {};
  try { raw = row ? JSON.parse(row.setting_value) : {}; } catch (_e) { raw = {}; }
  return normalizeConfig(raw);
}

function paisaField(value, label) {
  const text = String(value ?? '').trim();
  if (!text) return 0;
  let paisa;
  try { paisa = bdtToPaisa(text); } catch (_e) { throw new ValidationError(`${label}: সঠিক টাকা লিখুন।`); }
  if (!Number.isSafeInteger(paisa) || paisa < 0 || paisa > MAX_PAISA) throw new ValidationError(`${label}: ৳০ থেকে ৳১০,০০,০০০ এর মধ্যে হতে হবে।`);
  return paisa;
}
function percentField(value, max = 20) {
  const n = Number(String(value ?? '').trim());
  if (!Number.isFinite(n) || n < 0 || n > max) throw new ValidationError(`ফি ০ থেকে ${String(max).replace(/\d/g, (d) => "০১২৩৪৫৬৭৮৯"[d])} শতাংশের মধ্যে হতে হবে।`);
  return Math.round(n * 100);
}
function countField(value, label) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 100000) throw new ValidationError(`${label}: ১ থেকে ১,০০,০০০ এর মধ্যে সংখ্যা দিন।`);
  return n;
}

// Reads the admin form (BDT amounts) and stores the configuration.
async function saveConfig(input = {}, actor = {}) {
  const enabled = String([].concat(input.enabled ?? '0').pop()) === '1';
  const pct = Number(input.budget_pct);
  if (!Number.isInteger(pct) || pct < 0 || pct > 100) throw new ValidationError('বোনাস বাজেট ০ থেকে ১০০ শতাংশের মধ্যে হতে হবে।');
  const levels = DEFAULTS.levels.map((base) => ({ slug: base.slug, orders: countField(input[`lv_${base.slug}_orders`], `${LEVEL_NAMES[base.slug][1]} লেভেলের অর্ডার`), bonusPaisa: paisaField(input[`lv_${base.slug}_bonus`] ?? '0', `${LEVEL_NAMES[base.slug][1]} বোনাস`), cashbackBps: input[`lv_${base.slug}_cashback`] === undefined ? base.cashbackBps : percentField(input[`lv_${base.slug}_cashback`], 100) }));
  if (!(levels[0].orders < levels[1].orders && levels[1].orders < levels[2].orders)) throw new ValidationError('লেভেলের অর্ডার সংখ্যা সিলভার < গোল্ড < ডায়মন্ড হতে হবে।');
  const config = {
    enabled, budgetPct: pct, levels,
    referralBonusPaisa: paisaField(input.referral_bonus, 'রেফারেল বোনাস'),
    targetOrders: countField(input.target_orders, 'মাসিক টার্গেট'),
    targetBonusPaisa: paisaField(input.target_bonus, 'টার্গেট বোনাস'),
    teamOrderBonusPaisa: paisaField(input.team_order_bonus, 'টিম অর্ডার বোনাস'),
    teamTargetOrders: countField(input.team_target_orders, 'টিম টার্গেট'),
    teamTargetBonusPaisa: paisaField(input.team_target_bonus, 'টিম টার্গেট বোনাস'),
    saleFeeBps: ['sf_base', 'sf_silver', 'sf_gold', 'sf_diamond'].map((k) => percentField(input[k], 50)),
    saleSlabLimitsPaisa: ['sf_limit_1', 'sf_limit_2', 'sf_limit_3'].map((k, i) => paisaField(input[k] ?? String(DEFAULTS.saleSlabLimitsPaisa[i] / 100), `বিক্রির ফি ধাপ ${i + 1} এর সীমা`)),
    withdrawFeeBps: ['wf_base', 'wf_silver', 'wf_gold', 'wf_diamond'].map((k) => percentField(input[k])),
  };
  if (!(config.saleFeeBps[0] >= config.saleFeeBps[1] && config.saleFeeBps[1] >= config.saleFeeBps[2] && config.saleFeeBps[2] >= config.saleFeeBps[3])) throw new ValidationError('বিক্রির ফি উপরের লেভেলে কমতে হবে: শুরু ≥ সিলভার ≥ গোল্ড ≥ ডায়মন্ড।');
  if (!config.saleSlabLimitsPaisa.every((v, i) => v > 0 && (i === 0 || v > config.saleSlabLimitsPaisa[i - 1]))) throw new ValidationError('বিক্রির ফির ধাপের সীমা ছোট থেকে বড় ক্রমে হতে হবে (যেমন ৩,০০০ < ৮,০০০ < ২০,০০০)।');
  if (!(config.withdrawFeeBps[0] >= config.withdrawFeeBps[1] && config.withdrawFeeBps[1] >= config.withdrawFeeBps[2] && config.withdrawFeeBps[2] >= config.withdrawFeeBps[3])) throw new ValidationError('উইথড্র ফি উপরের লেভেলে কমতে হবে: শুরু ≥ সিলভার ≥ গোল্ড ≥ ডায়মন্ড।');
  return withTransaction(async (tx) => {
    const before = await getConfig(tx);
    await tx.execute('INSERT INTO settings(setting_key,setting_value) VALUES(?,?) ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value)', [KEY, JSON.stringify(config)]);
    await recordAuditLog({ actorType: 'admin', actorId: actor.id || null, action: 'reseller.bonus.settings', entityType: 'settings', entityId: KEY,
      beforeState: before, afterState: config, ipAddress: actor.ip || '', userAgent: actor.userAgent || '' }, tx);
    return config;
  });
}

function levelOf(config, monthCount) {
  let found = null;
  for (const level of config.levels) if (monthCount >= level.orders) found = level;
  return found;
}

// Orders that count: delivered, paid, past the return window, never returned or refunded, and not
// placed for the reseller's own phone. At most three per customer phone per reseller and month.
async function qualifiedOrders(tx, days, { resellerId = null, sinceDays = 400 } = {}) {
  const rows = await dbOf(tx).queryAll(
    `SELECT o.id AS order_id, o.reseller_id, o.customer_phone, DATE_FORMAT(dv.at,'%Y-%m') AS period, dv.at AS delivered_at, r.team_id, r.phone AS reseller_phone,
            COALESCE((SELECT SUM(CAST(JSON_VALUE(t.metadata_json,'$.feePaisa') AS SIGNED)) FROM partner_transactions t WHERE t.transaction_type='settlement_release' AND CAST(JSON_VALUE(t.metadata_json,'$.orderId') AS SIGNED)=o.id),0) AS fee_paisa,
            COALESCE((SELECT SUM(s.platform_revenue_paisa) FROM reseller_order_price_snapshots s JOIN order_items oi ON oi.id=s.order_item_id WHERE oi.order_id=o.id),0) AS revenue_paisa
       FROM orders o
       JOIN resellers r ON r.id=o.reseller_id
       JOIN (SELECT order_id, MIN(created_at) AS at FROM order_status_history WHERE to_status='delivered' AND vendor_sub_order_id IS NULL GROUP BY order_id) dv ON dv.order_id=o.id
      WHERE o.order_status='delivered' AND o.payment_status='paid'
        AND dv.at<=DATE_SUB(UTC_TIMESTAMP(),INTERVAL ? DAY)
        AND dv.at>=DATE_SUB(UTC_TIMESTAMP(),INTERVAL ? DAY)
        AND (? IS NULL OR o.reseller_id=?)
        AND NOT EXISTS (SELECT 1 FROM customer_return_requests rr WHERE rr.order_id=o.id)
        AND NOT EXISTS (SELECT 1 FROM refunds rf WHERE rf.order_id=o.id)
      ORDER BY o.id LIMIT 20000`,
    [days, sinceDays, resellerId, resellerId]
  );
  const seen = new Map();
  const out = [];
  for (const row of rows) {
    const phone = String(row.customer_phone || '').replace(/\D+/g, '').slice(-10);
    const own = String(row.reseller_phone || '').replace(/\D+/g, '').slice(-10);
    if (phone && phone === own) continue;
    const key = `${row.reseller_id}|${phone}|${row.period}`;
    const n = (seen.get(key) || 0) + 1;
    seen.set(key, n);
    if (phone && n > MAX_PER_PHONE_MONTH) continue;
    out.push({ ...row, order_id: Number(row.order_id), reseller_id: Number(row.reseller_id), team_id: row.team_id ? Number(row.team_id) : null, revenue_paisa: Number(row.revenue_paisa), fee_paisa: Number(row.fee_paisa) });
  }
  return out;
}

const currentPeriod = () => new Date().toISOString().slice(0, 7);

async function returnWindowDays(tx) {
  const settlement = require('./partnerSettlementRepository');
  const commerce = await dbOf(tx).queryOne('SELECT return_window_days FROM reseller_commerce_settings WHERE id=1').catch(() => null);
  return settlement.releaseWaitDays(commerce ? commerce.return_window_days : 0);
}

async function creditTx(tx, { resellerId, kind, key, orderId = null, refereeId = null, period, amountPaisa, note = '' }) {
  const inserted = await tx.execute(
    "INSERT IGNORE INTO reseller_bonuses(reseller_id,kind,idem_key,order_id,referee_id,period,amount_paisa,status,note) VALUES(?,?,?,?,?,?,?,'paid',?)",
    [resellerId, kind, key, orderId, refereeId, period, amountPaisa, note.slice(0, 200)]
  );
  if (!inserted.affectedRows) return false;
  await tx.execute('INSERT IGNORE INTO partner_wallets(reseller_id) VALUES(?)', [resellerId]);
  await tx.queryOne('SELECT reseller_id FROM partner_wallets WHERE reseller_id=? FOR UPDATE', [resellerId]);
  // Kept in its own bucket: it is not part of the withdrawable earning balance.
  await tx.execute(
    "INSERT INTO partner_transactions(reseller_id,sub_order_id,idempotency_key,transaction_type,amount_paisa,balance_bucket,metadata_json) VALUES(?,NULL,?,?,?,'bonus',?)",
    [resellerId, `bonus:${key}`, `bonus_${kind}`, amountPaisa, JSON.stringify({ kind, period, orderId, refereeId })]
  );
  await tx.execute('UPDATE partner_wallets SET bonus_balance=bonus_balance+? WHERE reseller_id=?', [amountPaisa, resellerId]);
  return true;
}

// Pays every bonus that is due. Safe to run again and again: a bonus is paid once.
async function runCycle({ actor = {} } = {}) {
  return withTransaction(async (tx) => {
    const config = await getConfig(tx);
    if (!config.enabled) return { skipped: true, paid: 0, paidPaisa: 0, reversed: 0 };
    const days = await returnWindowDays(tx);
    const orders = await qualifiedOrders(tx, days);

    const revenue = new Map();
    const perResellerMonth = new Map();
    const perTeamMonth = new Map();
    for (const o of orders) {
      revenue.set(o.period, (revenue.get(o.period) || 0) + o.revenue_paisa);
      const rk = `${o.reseller_id}|${o.period}`;
      perResellerMonth.set(rk, (perResellerMonth.get(rk) || 0) + 1);
      if (o.team_id) { const tk = `${o.team_id}|${o.period}`; perTeamMonth.set(tk, (perTeamMonth.get(tk) || 0) + 1); }
    }
    // Fees kept on approved withdrawals count as platform income of the month they were requested.
    const feeRows = await tx.queryAll("SELECT DATE_FORMAT(created_at,'%Y-%m') AS period, COALESCE(SUM(fee_paisa),0) AS s FROM reseller_transactions WHERE tx_type='withdrawal' AND status IN ('approved','paid','completed') GROUP BY period");
    for (const row of feeRows) revenue.set(row.period, (revenue.get(row.period) || 0) + Number(row.s));
    // Fees kept from reseller profit at release count as platform income too.
    const saleRows = await tx.queryAll("SELECT DATE_FORMAT(created_at,'%Y-%m') AS period, COALESCE(SUM(CAST(JSON_VALUE(metadata_json,'$.feePaisa') AS SIGNED)),0) AS s FROM partner_transactions WHERE transaction_type='settlement_release' AND JSON_VALUE(metadata_json,'$.feePaisa') IS NOT NULL GROUP BY period");
    for (const row of saleRows) revenue.set(row.period, (revenue.get(row.period) || 0) + Number(row.s));
    const paidRows = await tx.queryAll("SELECT period, COALESCE(SUM(amount_paisa),0) AS s FROM reseller_bonuses WHERE status='paid' GROUP BY period");
    const budget = new Map();
    for (const period of revenue.keys()) budget.set(period, Math.floor((revenue.get(period) * config.budgetPct) / 100));
    for (const row of paidRows) budget.set(row.period, (budget.get(row.period) ?? 0) - Number(row.s));
    const keyRows = await tx.queryAll('SELECT idem_key FROM reseller_bonuses');
    const done = new Set(keyRows.map((r) => r.idem_key));

    let paid = 0;
    let paidPaisa = 0;
    const pay = async (spec) => {
      if (spec.amountPaisa < 1 || done.has(spec.key)) return;
      if ((budget.get(spec.period) ?? 0) < spec.amountPaisa) return;
      if (!(await creditTx(tx, spec))) return;
      budget.set(spec.period, budget.get(spec.period) - spec.amountPaisa);
      done.add(spec.key); paid += 1; paidPaisa += spec.amountPaisa;
    };

    const active = new Set((await tx.queryAll('SELECT id FROM resellers WHERE status=1')).map((r) => Number(r.id)));
    const teams = new Map((await tx.queryAll('SELECT id,leader_id FROM reseller_teams WHERE is_active=1')).map((t) => [Number(t.id), Number(t.leader_id)]));

    // 1. Level bonus per order, by the reseller's order count in that month.
    for (const o of orders) {
      if (!active.has(o.reseller_id)) continue;
      const level = levelOf(config, perResellerMonth.get(`${o.reseller_id}|${o.period}`) || 0);
      if (level) await pay({ resellerId: o.reseller_id, kind: 'level', key: `lvl:order:${o.order_id}`, orderId: o.order_id, period: o.period, amountPaisa: level.bonusPaisa + Math.floor((o.fee_paisa * level.cashbackBps) / 10000), note: level.slug });
    }
    // 2. Team bonus per order of a member, paid to the team leader.
    for (const o of orders) {
      const leader = o.team_id ? teams.get(o.team_id) : null;
      if (!leader || leader === o.reseller_id || !active.has(leader)) continue;
      await pay({ resellerId: leader, kind: 'team_order', key: `tm:order:${o.order_id}`, orderId: o.order_id, period: o.period, amountPaisa: config.teamOrderBonusPaisa, note: `team ${o.team_id}` });
    }
    // 3. Referral bonus when the invited reseller has a first qualifying order.
    const referred = await tx.queryAll('SELECT r.id, r.referred_by_reseller_id AS referrer, r.phone, p.phone AS referrer_phone FROM resellers r JOIN resellers p ON p.id=r.referred_by_reseller_id WHERE r.referred_by_reseller_id IS NOT NULL');
    const firstOrder = new Map();
    for (const o of orders) if (!firstOrder.has(o.reseller_id)) firstOrder.set(o.reseller_id, o);
    for (const r of referred) {
      const first = firstOrder.get(Number(r.id));
      const referrer = Number(r.referrer);
      if (!first || !active.has(referrer) || referrer === Number(r.id) || String(r.phone) === String(r.referrer_phone)) continue;
      await pay({ resellerId: referrer, kind: 'referral', key: `ref:referee:${r.id}`, refereeId: Number(r.id), period: first.period, amountPaisa: config.referralBonusPaisa, note: 'first order' });
    }
    // 4. Monthly target, once the month is over.
    const now = currentPeriod();
    for (const [rk, count] of perResellerMonth) {
      const [rid, period] = rk.split('|');
      if (period >= now || count < config.targetOrders || !active.has(Number(rid))) continue;
      await pay({ resellerId: Number(rid), kind: 'target', key: `tgt:${rid}:${period}`, period, amountPaisa: config.targetBonusPaisa, note: `${count} orders` });
    }
    for (const [tk, count] of perTeamMonth) {
      const [tid, period] = tk.split('|');
      const leader = teams.get(Number(tid));
      if (!leader || period >= now || count < config.teamTargetOrders || !active.has(leader)) continue;
      await pay({ resellerId: leader, kind: 'team_target', key: `tmt:${tid}:${period}`, period, amountPaisa: config.teamTargetBonusPaisa, note: `${count} team orders` });
    }

    // 5. Take back an order bonus when its order is returned or refunded after the payment.
    const reversible = await tx.queryAll(
      `SELECT b.id,b.reseller_id,b.amount_paisa,b.idem_key FROM reseller_bonuses b
        WHERE b.status='paid' AND b.kind IN ('level','team_order') AND b.order_id IS NOT NULL
          AND (EXISTS (SELECT 1 FROM customer_return_requests rr WHERE rr.order_id=b.order_id) OR EXISTS (SELECT 1 FROM refunds rf WHERE rf.order_id=b.order_id)) LIMIT 500 FOR UPDATE`);
    let reversed = 0;
    for (const b of reversible) {
      await tx.queryOne('SELECT reseller_id FROM partner_wallets WHERE reseller_id=? FOR UPDATE', [b.reseller_id]);
      const wallet = await tx.queryOne('SELECT bonus_balance FROM partner_wallets WHERE reseller_id=?', [b.reseller_id]);
      const take = Math.min(Number(b.amount_paisa), Math.max(0, Number(wallet?.bonus_balance || 0)));
      await tx.execute("UPDATE reseller_bonuses SET status='reversed',note=CONCAT(note,' | reversed') WHERE id=? AND status='paid'", [b.id]);
      if (take > 0) {
        await tx.execute("INSERT IGNORE INTO partner_transactions(reseller_id,sub_order_id,idempotency_key,transaction_type,amount_paisa,balance_bucket,metadata_json) VALUES(?,NULL,?,'bonus_reversal',?,'bonus',?)",
          [b.reseller_id, `bonus-reversal:${b.idem_key}`, -take, JSON.stringify({ bonusId: Number(b.id) })]);
        await tx.execute('UPDATE partner_wallets SET bonus_balance=bonus_balance-? WHERE reseller_id=?', [take, b.reseller_id]);
      }
      reversed += 1;
    }
    if (paid || reversed) {
      await recordAuditLog({ actorType: actor.id ? 'admin' : 'system', actorId: actor.id || null, action: 'reseller.bonus.cycle', entityType: 'reseller_bonus', entityId: 'cycle',
        beforeState: {}, afterState: { paid, paidPaisa, reversed }, ipAddress: actor.ip || '', userAgent: actor.userAgent || '' }, tx);
    }
    return { skipped: false, paid, paidPaisa, reversed };
  });
}

// What one reseller sees on the dashboard.
async function getResellerSummary(resellerId) {
  const db = createQueryClient(getPool());
  const config = await getConfig();
  const days = await returnWindowDays(null);
  const period = currentPeriod();
  const orders = await qualifiedOrders(null, days, { resellerId: Number(resellerId), sinceDays: 70 });
  const monthCount = orders.filter((o) => o.period === period).length;
  const level = levelOf(config, monthCount);
  const next = config.levels.find((l) => monthCount < l.orders) || null;
  const totals = await db.queryOne("SELECT COALESCE(SUM(amount_paisa),0) AS total FROM reseller_bonuses WHERE reseller_id=? AND status='paid'", [resellerId]);
  const recent = await db.queryAll("SELECT kind,amount_paisa,period,status,created_at FROM reseller_bonuses WHERE reseller_id=? ORDER BY id DESC LIMIT 8", [resellerId]);
  const team = await getTeamView(resellerId, { config, orders: null });
  const incomePaisa = await monthIncomeReleased(resellerId);
  const limits = config.saleSlabLimitsPaisa;
  const step = limits.filter((l) => incomePaisa >= l).length;
  const slab = { step, key: ['start', 'silver', 'gold', 'diamond'][step], incomePaisa, bps: config.saleFeeBps[step], nextLimitPaisa: step < limits.length ? limits[step] : null, nextBps: step < limits.length ? config.saleFeeBps[step + 1] : null };
  return { config, slab, monthCount, level, next, targetOrders: config.targetOrders, targetBonusPaisa: config.targetBonusPaisa, totalPaisa: Number(totals.total), recent, team, period };
}

// The withdrawal fee (basis points) for this reseller, by this month's level.
async function withdrawFeeFor(resellerId, tx = null) {
  const config = await getConfig(tx);
  const days = await returnWindowDays(tx);
  const orders = await qualifiedOrders(tx, days, { resellerId: Number(resellerId), sinceDays: 70 });
  const month = orders.filter((o) => o.period === currentPeriod()).length;
  const level = levelOf(config, month);
  const idx = level ? config.levels.indexOf(level) + 1 : 0;
  return { bps: config.withdrawFeeBps[idx], rates: config.withdrawFeeBps, levelSlug: level ? level.slug : null };
}

// Fee (paisa) on one release, charged in steps on the reseller's profit of the month (like income-tax slabs).
// `priorPaisa` is the profit already released this month; only the part of this release that falls in each
// step is charged at that step's rate. A fresh month starts again from zero.
function slabFee(priorPaisa, grossPaisa, limitsPaisa, ratesBps) {
  const prior = Math.max(0, Number(priorPaisa) || 0);
  const gross = Math.max(0, Number(grossPaisa) || 0);
  const bounds = [0, ...limitsPaisa, Infinity];
  let weighted = 0;
  for (let i = 0; i < ratesBps.length; i += 1) {
    const portion = Math.max(0, Math.min(prior + gross, bounds[i + 1]) - Math.max(prior, bounds[i]));
    weighted += portion * ratesBps[i];
  }
  const feePaisa = Math.floor(weighted / 10000);
  return { feePaisa, bps: gross > 0 ? Math.round((feePaisa * 10000) / gross) : ratesBps[0] };
}

// Profit already released to this reseller in the current month (UTC), before fees.
async function monthIncomeReleased(resellerId, tx = null) {
  const row = await dbOf(tx).queryOne(
    `SELECT COALESCE(SUM(CAST(JSON_VALUE(metadata_json,'$.grossPaisa') AS SIGNED)),0) AS gross
       FROM partner_transactions
      WHERE reseller_id=? AND transaction_type='settlement_release'
        AND DATE_FORMAT(created_at,'%Y-%m')=DATE_FORMAT(UTC_TIMESTAMP(),'%Y-%m')`,
    [Number(resellerId)]
  );
  return Number(row && row.gross) || 0;
}

async function saleFeeFor(resellerId, grossPaisa, tx = null) {
  const config = await getConfig(tx);
  const prior = await monthIncomeReleased(resellerId, tx);
  return slabFee(prior, grossPaisa, config.saleSlabLimitsPaisa, config.saleFeeBps);
}

const makeTeamCode = () => `T${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

async function createTeam(resellerId, name) {
  const clean = String(name || '').trim().replace(/\s+/g, ' ').slice(0, 80);
  if (clean.length < 3) throw new ValidationError('টিমের নাম কমপক্ষে ৩ অক্ষরের দিন।');
  return withTransaction(async (tx) => {
    const me = await tx.queryOne('SELECT id,status,verified,team_id FROM resellers WHERE id=? FOR UPDATE', [resellerId]);
    if (!me || Number(me.status) !== 1) throw new ConflictError('অ্যাকাউন্ট চালু নেই।');
    if (!Number(me.verified)) throw new ConflictError('অ্যাকাউন্ট যাচাই হওয়ার পর টিম খুলতে পারবেন।');
    if (me.team_id) throw new ConflictError('আপনি আগে থেকেই একটা টিমের সদস্য।');
    if (await tx.queryOne('SELECT id FROM reseller_teams WHERE leader_id=?', [resellerId])) throw new ConflictError('আপনার টিম আগে থেকেই আছে।');
    for (let i = 0; i < 5; i += 1) {
      const code = makeTeamCode();
      try {
        const made = await tx.execute('INSERT INTO reseller_teams(leader_id,name,code) VALUES(?,?,?)', [resellerId, clean, code]);
        await tx.execute('UPDATE resellers SET team_id=? WHERE id=?', [made.insertId, resellerId]);
        return { id: Number(made.insertId), code };
      } catch (e) { if (e.code !== 'DB_DUPLICATE_ENTRY' || i === 4) throw e; }
    }
    return null;
  });
}

async function findTeamByCode(tx, rawCode) {
  const code = String(rawCode || '').trim().toUpperCase();
  if (code.length < 4 || code.length > 16) return null;
  const row = await dbOf(tx).queryOne('SELECT t.id,t.name,t.leader_id FROM reseller_teams t JOIN resellers r ON r.id=t.leader_id AND r.status=1 WHERE t.code=? AND t.is_active=1 LIMIT 1', [code]);
  return row ? { id: Number(row.id), name: row.name, leaderId: Number(row.leader_id) } : null;
}

// For the leader: the team, its members and their qualified orders this month.
async function getTeamView(resellerId, { config = null } = {}) {
  const db = createQueryClient(getPool());
  const me = await db.queryOne('SELECT team_id FROM resellers WHERE id=?', [resellerId]);
  if (!me || !me.team_id) return null;
  const team = await db.queryOne('SELECT id,name,code,leader_id FROM reseller_teams WHERE id=?', [me.team_id]);
  if (!team) return null;
  const isLeader = Number(team.leader_id) === Number(resellerId);
  const cfg = config || await getConfig();
  let members = [];
  let teamCount = 0;
  if (isLeader) {
    const days = await returnWindowDays(null);
    const period = currentPeriod();
    const orders = (await qualifiedOrders(null, days, { sinceDays: 70 })).filter((o) => o.team_id === Number(team.id) && o.period === period);
    teamCount = orders.length;
    const list = await db.queryAll('SELECT id,name,shop_name,created_at FROM resellers WHERE team_id=? ORDER BY id LIMIT 200', [team.id]);
    members = list.map((m) => ({ id: Number(m.id), name: m.shop_name || m.name, isLeader: Number(m.id) === Number(resellerId), orders: orders.filter((o) => o.reseller_id === Number(m.id)).length }));
  }
  return { id: Number(team.id), name: team.name, code: team.code, isLeader, members, teamCount, teamTargetOrders: cfg.teamTargetOrders, teamTargetBonusPaisa: cfg.teamTargetBonusPaisa, teamOrderBonusPaisa: cfg.teamOrderBonusPaisa };
}

async function adminOverview() {
  const db = createQueryClient(getPool());
  const config = await getConfig();
  const byPeriod = await db.queryAll("SELECT period, kind, COUNT(*) AS n, COALESCE(SUM(amount_paisa),0) AS total FROM reseller_bonuses WHERE status='paid' GROUP BY period, kind ORDER BY period DESC, kind LIMIT 60");
  const recent = await db.queryAll("SELECT b.id,b.kind,b.amount_paisa,b.period,b.status,b.created_at,r.shop_name,r.name FROM reseller_bonuses b JOIN resellers r ON r.id=b.reseller_id ORDER BY b.id DESC LIMIT 40");
  const teams = await db.queryAll("SELECT t.id,t.name,t.code,t.is_active,r.shop_name,r.name AS leader_name,(SELECT COUNT(*) FROM resellers m WHERE m.team_id=t.id) AS members FROM reseller_teams t JOIN resellers r ON r.id=t.leader_id ORDER BY t.id DESC LIMIT 100");
  return { config, byPeriod, recent, teams };
}

module.exports = { withdrawFeeFor, saleFeeFor, slabFee, monthIncomeReleased, DEFAULTS, LEVEL_NAMES, getConfig, saveConfig, runCycle, getResellerSummary, createTeam, findTeamByCode, getTeamView, adminOverview, qualifiedOrders, levelOf };
