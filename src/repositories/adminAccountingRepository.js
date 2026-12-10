'use strict';

/**
 * Admin accounting: one cash book and one profit & loss statement.
 *
 * Nothing here writes data. Both statements are calculated from the records that
 * already prove each event (verified payments, courier remittances, payouts,
 * purchases, expenses, salaries, manual fund entries), so the same money cannot
 * be entered twice by the system. All amounts are integer paisa. Dates are
 * calendar days in Asia/Dhaka.
 */

const { env } = require('../config/env');
const { getPool, createQueryClient } = require('../db/mysqlPool');
const { ValidationError } = require('../utils/errors');

function clientFor(pool) {
  if (env.db.client !== 'mysql' && !pool) throw new ValidationError('MySQL accounting requires the MySQL database.');
  return createQueryClient(pool || getPool());
}

// Timestamps are stored in UTC; DATE columns are already local business dates.
const dhakaDay = (column) => `DATE_FORMAT(DATE_ADD(${column}, INTERVAL 6 HOUR), '%Y-%m-%d')`;
const plainDay = (column) => `DATE_FORMAT(${column}, '%Y-%m-%d')`;
const num = (value) => Number(value || 0);
const share = (part, whole, value) => (whole > 0 ? Math.round((value * part) / whole) : 0);

function parseDay(value, label) {
  const text = String(value || '').trim();
  if (!text) return '';
  const parsed = new Date(`${text}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text) {
    throw new ValidationError(`${label}: সঠিক তারিখ দিন।`);
  }
  return text;
}

function parseRange(input = {}) {
  const from = parseDay(input.from, 'শুরুর তারিখ');
  const to = parseDay(input.to, 'শেষের তারিখ');
  if (from && to && to < from) throw new ValidationError('শেষের তারিখ শুরুর তারিখের আগে হতে পারে না।');
  return { from, to };
}

const inRange = (day, { from, to }) => (!from || day >= from) && (!to || day <= to);

// ─── Cash book ───

const CASH_TYPES = Object.freeze({
  online_payment: ['যাচাই করা অনলাইন পেমেন্ট', 'Verified wallet payment'],
  courier_cod: ['কুরিয়ার থেকে পাওয়া COD', 'COD received from courier'],
  order_cash: ['অর্ডারের নগদ টাকা', 'Order cash received'],
  reseller_deposit: ['রিসেলার ডিপোজিট', 'Reseller deposit'],
  reseller_reg_fee: ['রিসেলার রেজিস্ট্রেশন ফি', 'Reseller registration fee'],
  due_recovery: ['বকেয়া আদায়', 'Due recovered'],
  manual: ['হাতে লেখা এন্ট্রি', 'Manual entry'],
  vendor_payout: ['ভেন্ডরকে পরিশোধ', 'Vendor payout'],
  reseller_payout: ['রিসেলারকে পরিশোধ', 'Reseller payout'],
  affiliate_payout: ['অ্যাফিলিয়েটকে পরিশোধ', 'Affiliate payout'],
  rider_payout: ['ডেলিভারি রাইডারকে পরিশোধ', 'Rider payout'],
  purchase: ['মাল কেনার পরিশোধ', 'Purchase payment'],
  refund: ['ক্রেতাকে নগদ ফেরত', 'Cash refund to buyer'],
  salary: ['কর্মচারীর বেতন', 'Salary'],
  bonus: ['কর্মচারীর বোনাস', 'Staff bonus'],
});

const CASH_QUERIES = [
  ['online_payment', 'in', `SELECT ${dhakaDay('COALESCE(op.verified_at,op.created_at)')} AS day, op.amount_paisa AS amount,
      CONCAT(o.invoice_no,' · ',op.gateway_code,' ',op.provider_trx_id) AS ref
    FROM order_payments op JOIN orders o ON o.id=op.order_id WHERE op.status='verified'`],
  ['courier_cod', 'in', `SELECT ${dhakaDay('c.received_at')} AS day,
      c.collected_amount_paisa-c.courier_fee_paisa-c.cod_fee_paisa-c.return_fee_paisa AS amount,
      CONCAT(o.invoice_no,' · ',c.courier_name,' ',c.remittance_reference) AS ref
    FROM courier_cod_collections c JOIN fulfillment_shipments fs ON fs.id=c.shipment_id
    JOIN vendor_sub_orders so ON so.id=fs.vendor_sub_order_id JOIN orders o ON o.id=so.order_id
    WHERE c.reconciliation_status='reconciled'`],
  // Money recorded as paid on an order that neither of the two sources above explains
  // (cash on delivery confirmed by the admin, or a cash counter sale).
  ['order_cash', 'in', `SELECT ${dhakaDay('COALESCE(o.verified_at,o.created_at)')} AS day,
      o.paid_paisa
        - COALESCE((SELECT SUM(op.amount_paisa) FROM order_payments op WHERE op.order_id=o.id AND op.status='verified'),0)
        - COALESCE((SELECT SUM(c.collected_amount_paisa) FROM courier_cod_collections c
            JOIN fulfillment_shipments fs ON fs.id=c.shipment_id JOIN vendor_sub_orders so ON so.id=fs.vendor_sub_order_id
            WHERE so.order_id=o.id AND c.reconciliation_status='reconciled'),0) AS amount,
      o.invoice_no AS ref
    FROM orders o WHERE o.paid_paisa>0`],
  ['reseller_deposit', 'in', `SELECT ${dhakaDay('t.created_at')} AS day, t.amount_paisa AS amount, CONCAT(r.name,' · ',t.trx_id) AS ref
    FROM reseller_transactions t LEFT JOIN resellers r ON r.id=t.reseller_id WHERE t.tx_type='deposit' AND t.status='completed'`],
  ['reseller_reg_fee', 'in', `SELECT ${dhakaDay('t.created_at')} AS day, t.amount_paisa AS amount, CONCAT(r.name,' · ',t.trx_id) AS ref
    FROM reseller_transactions t LEFT JOIN resellers r ON r.id=t.reseller_id WHERE t.tx_type='registration_fee' AND t.status='completed'`],
  ['vendor_payout', 'out', `SELECT ${dhakaDay('COALESCE(vt.created_at,w.updated_at)')} AS day, w.amount_paisa AS amount,
      CONCAT(COALESCE(v.shop_name,''),' · ',w.method) AS ref
    FROM vendor_withdrawals w LEFT JOIN vendors v ON v.id=w.vendor_id
    LEFT JOIN vendor_transactions vt ON vt.idempotency_key=CONCAT('withdrawal:vendor:',w.id) WHERE w.status='paid'`],
  ['reseller_payout', 'out', `SELECT ${dhakaDay('COALESCE(pt.created_at,t.created_at)')} AS day, t.amount_paisa AS amount, CONCAT(r.name,' · ',t.method) AS ref
    FROM reseller_transactions t LEFT JOIN resellers r ON r.id=t.reseller_id
    LEFT JOIN partner_transactions pt ON pt.idempotency_key=CONCAT('withdrawal:reseller:',t.id)
    WHERE t.tx_type='withdrawal' AND t.status='completed'`],
  ['affiliate_payout', 'out', `SELECT ${dhakaDay('COALESCE(w.processed_at,w.created_at)')} AS day, w.amount_paisa AS amount,
      CONCAT(w.payout_method,' · ',COALESCE(w.admin_note,'')) AS ref FROM affiliate_withdrawals w WHERE w.status='paid'`],
  ['rider_payout', 'out', `SELECT ${dhakaDay('w.created_at')} AS day, w.amount_paisa AS amount, CONCAT(COALESCE(d.name,''),' · ',w.method) AS ref
    FROM delivery_withdrawals w LEFT JOIN delivery_boys d ON d.id=w.delivery_boy_id WHERE w.status='paid'`],
  ['purchase', 'out', `SELECT ${plainDay('purchase_date')} AS day, paid_amount_paisa AS amount, reference_no AS ref
    FROM purchases WHERE paid_amount_paisa>0`],
  // Wallet refunds move no cash; only refunds marked as actually paid out do.
  ['refund', 'out', `SELECT ${dhakaDay('created_at')} AS day, amount_paisa AS amount, invoice_no AS ref
    FROM refunds WHERE status IN ('succeeded','completed') AND method<>'wallet'`],
  ['salary', 'out', `SELECT ${plainDay('COALESCE(s.paid_date,DATE(s.created_at))')} AS day, s.net_salary_paisa AS amount,
      CONCAT(COALESCE(e.name,''),' · ',s.salary_month) AS ref FROM salaries s LEFT JOIN employees e ON e.id=s.employee_id WHERE s.status='paid'`],
  ['bonus', 'out', `SELECT ${plainDay('b.bonus_date')} AS day, b.amount_paisa AS amount, CONCAT(COALESCE(e.name,''),' · ',b.title) AS ref
    FROM bonuses b LEFT JOIN employees e ON e.id=b.employee_id WHERE b.title NOT LIKE '[বাতিল] %'`],
];

async function listCashEntries(client) {
  const entries = [];
  const add = (type, direction, row, extra = {}) => {
    const value = num(row.amount);
    if (value <= 0) return;
    entries.push({ type, day: String(row.day || ''), ref: String(row.ref || ''), in_paisa: direction === 'in' ? value : 0,
      out_paisa: direction === 'out' ? value : 0, ...extra });
  };
  for (const [type, direction, sql] of CASH_QUERIES) {
    for (const row of await client.queryAll(sql)) add(type, direction, row);
  }
  const recoveries = await client.queryAll(`SELECT ${dhakaDay('created_at')} AS day, after_json FROM audit_logs WHERE action='partner_due.recovered'`);
  for (const row of recoveries) {
    const data = typeof row.after_json === 'string' ? JSON.parse(row.after_json || '{}') : (row.after_json || {});
    add('due_recovery', 'in', { day: row.day, amount: data.amountPaisa, ref: data.reference });
  }
  const manual = await client.queryAll(`SELECT id, account_name, tx_type, amount_paisa AS amount, note, ${plainDay('tx_date')} AS day FROM fund_transactions`);
  const reversed = new Set(manual.map((row) => /^Reversal of fund entry #(\d+)/.exec(String(row.note || ''))?.[1]).filter(Boolean).map(Number));
  for (const row of manual) {
    const automatic = /^(Expense: |Reversal of |Reversal of deleted expense: )/.test(String(row.note || ''));
    add('manual', row.tx_type === 'credit' ? 'in' : 'out', { day: row.day, amount: row.amount, ref: [row.account_name, row.note].filter(Boolean).join(' · ') },
      { manualId: Number(row.id), reversible: !automatic && !reversed.has(Number(row.id)) });
  }
  return entries.sort((a, b) => (a.day === b.day ? (b.manualId || 0) - (a.manualId || 0) : b.day.localeCompare(a.day)));
}

async function getCashBook(input = {}, { pool = null } = {}) {
  const range = parseRange(input);
  const all = await listCashEntries(clientFor(pool));
  const net = (list) => list.reduce((sum, row) => sum + row.in_paisa - row.out_paisa, 0);
  const entries = all.filter((row) => inRange(row.day, range));
  const openingPaisa = range.from ? net(all.filter((row) => row.day < range.from)) : 0;
  const inPaisa = entries.reduce((sum, row) => sum + row.in_paisa, 0);
  const outPaisa = entries.reduce((sum, row) => sum + row.out_paisa, 0);
  const byType = Object.keys(CASH_TYPES).map((type) => {
    const rows = entries.filter((row) => row.type === type);
    return { type, in_paisa: rows.reduce((s, r) => s + r.in_paisa, 0), out_paisa: rows.reduce((s, r) => s + r.out_paisa, 0), count: rows.length };
  }).filter((row) => row.count);
  return { ...range, entries, byType, openingPaisa, inPaisa, outPaisa,
    closingPaisa: openingPaisa + inPaisa - outPaisa, balancePaisa: net(all) };
}

// ─── Profit & loss ───

// A sale counts once the goods have reached the buyer: delivered, or handed over at the counter for cash.
const SOLD_ORDERS_SQL = `SELECT o.id, o.subtotal_paisa, o.discount_paisa, o.shipping_paisa, o.reseller_margin_paisa, o.order_status,
    ${dhakaDay(`COALESCE(CASE WHEN o.order_channel='pos' AND o.payment_method='Cash' THEN o.created_at END,
      h.delivered_at, CASE WHEN o.order_status IN ('delivered','completed') THEN o.updated_at END)`)} AS sold_day
  FROM orders o LEFT JOIN (SELECT order_id, MIN(created_at) AS delivered_at FROM order_status_history
      WHERE to_status IN ('delivered','completed') AND vendor_sub_order_id IS NULL GROUP BY order_id) h ON h.order_id=o.id
  WHERE o.order_status NOT IN ('cancelled','failed')`;

const WALLET_SPEND_SQL = `SELECT reference_id AS ref, SUM(CASE WHEN tx_type='order_spend' THEN ABS(amount_paisa) ELSE -ABS(amount_paisa) END) AS amount
  FROM customer_wallet_transactions WHERE tx_type IN ('order_spend','order_spend_return') GROUP BY reference_id`;

const ITEMS_SQL = `SELECT oi.id, oi.order_id, oi.vendor_id, oi.qty, oi.unit_price_paisa, oi.line_total_paisa,
    oi.unit_cost_paisa, p.cost_price_paisa AS current_cost_paisa,
    s.vendor_entitlement_unit_paisa AS vendor_unit, s.reseller_margin_unit_paisa AS reseller_unit, s.marketplace_revenue_unit_paisa AS market_unit
  FROM order_items oi LEFT JOIN products p ON p.id=oi.product_id LEFT JOIN order_price_snapshots s ON s.order_item_id=oi.id`;

const groupBy = (rows, key) => rows.reduce((map, row) => {
  const id = Number(row[key]);
  if (!map.has(id)) map.set(id, []);
  map.get(id).push(row);
  return map;
}, new Map());

async function getProfitAndLoss(input = {}, { pool = null } = {}) {
  const range = parseRange(input);
  const client = clientFor(pool);
  const [orderRows, walletRows, itemRows, returnRows, reversalRows, refundRows, affiliateRows, referralRows] = await Promise.all([
    client.queryAll(SOLD_ORDERS_SQL),
    client.queryAll(WALLET_SPEND_SQL),
    client.queryAll(ITEMS_SQL),
    client.queryAll(`SELECT i.order_item_id, i.qty, i.disposition, ${dhakaDay('i.inspected_at')} AS day
      FROM customer_return_items i WHERE i.inspected_at IS NOT NULL`),
    client.queryAll(`SELECT order_item_id, vendor_amount_paisa, reseller_amount_paisa, quantity, ${dhakaDay('created_at')} AS day FROM financial_reversals`),
    client.queryAll(`SELECT order_id, amount_paisa, ${dhakaDay('created_at')} AS day FROM refunds WHERE status IN ('succeeded','completed')`),
    client.queryAll("SELECT order_id, commission_paisa FROM affiliate_commissions WHERE status IN ('pending','delivered','approved','reversed','paid')"),
    client.queryAll("SELECT order_id, reward_paisa FROM referral_rewards WHERE status IN ('pending','credited')"),
  ]);

  const itemsByOrder = groupBy(itemRows, 'order_id');
  const returnsByItem = groupBy(returnRows, 'order_item_id');
  const reversalsByItem = groupBy(reversalRows, 'order_item_id');
  const refundsByOrder = groupBy(refundRows, 'order_id');
  const affiliateByOrder = groupBy(affiliateRows, 'order_id');
  const referralByOrder = groupBy(referralRows, 'order_id');
  const walletByRef = new Map(walletRows.map((row) => [String(row.ref), Math.max(0, num(row.amount))]));

  const t = { orderCount: 0, productSales: 0, coupon: 0, returns: 0, extraRefunds: 0, delivery: 0,
    ownCost: 0, ownCostReturned: 0, vendorShare: 0, vendorShareReturned: 0, resellerShare: 0, resellerShareReturned: 0,
    affiliate: 0, referral: 0, marketplace: 0 };
  const warnings = { estimatedCostLines: 0, missingCostLines: 0, missingVendorShareLines: 0 };

  for (const order of orderRows) {
    const soldDay = String(order.sold_day || '');
    if (!soldDay) continue;
    const orderId = Number(order.id);
    const items = itemsByOrder.get(orderId) || [];
    // Marked "returned" without an inspected return claim: the whole parcel came back, so nothing was sold.
    if (order.order_status === 'returned' && !items.some((item) => returnsByItem.has(Number(item.id)))) continue;

    const subtotal = num(order.subtotal_paisa);
    const walletUsed = walletByRef.get(`order:${orderId}`) || 0;
    const coupon = Math.max(0, num(order.discount_paisa) - walletUsed);
    const soldNow = inRange(soldDay, range);
    if (soldNow) {
      t.orderCount += 1;
      t.productSales += subtotal;
      t.coupon += coupon;
      t.delivery += num(order.shipping_paisa);
      t.affiliate += (affiliateByOrder.get(orderId) || []).reduce((s, r) => s + num(r.commission_paisa), 0);
      t.referral += (referralByOrder.get(orderId) || []).reduce((s, r) => s + num(r.reward_paisa), 0);
      if (!items.some((item) => item.reseller_unit !== null && item.reseller_unit !== undefined)) t.resellerShare += num(order.reseller_margin_paisa);
    }

    // Returned value up to a day, net of the same share of any coupon.
    const returnedUpTo = { before: 0, end: 0 };
    for (const item of items) {
      const qty = num(item.qty);
      const isVendor = item.vendor_id !== null && item.vendor_id !== undefined;
      const recordedCost = item.unit_cost_paisa === null || item.unit_cost_paisa === undefined ? null : num(item.unit_cost_paisa);
      const unitCost = recordedCost === null ? num(item.current_cost_paisa) : recordedCost;
      if (soldNow) {
        if (isVendor) {
          if (item.vendor_unit === null || item.vendor_unit === undefined) {
            warnings.missingVendorShareLines += 1;
            t.vendorShare += num(item.line_total_paisa);
          } else {
            t.vendorShare += num(item.vendor_unit) * qty;
            t.marketplace += num(item.market_unit) * qty;
          }
        } else {
          if (recordedCost === null && unitCost > 0) warnings.estimatedCostLines += 1;
          if (unitCost <= 0) warnings.missingCostLines += 1;
          t.ownCost += unitCost * qty;
        }
        t.resellerShare += num(item.reseller_unit) * qty;
      }
      for (const back of returnsByItem.get(Number(item.id)) || []) {
        const day = String(back.day);
        const gross = num(item.unit_price_paisa) * num(back.qty);
        const net = gross - share(gross, subtotal, coupon);
        if (range.from && day < range.from) returnedUpTo.before += net;
        if (!range.to || day <= range.to) returnedUpTo.end += net;
        if (!inRange(day, range)) continue;
        t.returns += net;
        if (isVendor) t.marketplace -= num(item.market_unit) * num(back.qty);
        // Goods that go back on the shelf are an asset again; damaged goods stay a cost.
        else if (back.disposition === 'restock') t.ownCostReturned += unitCost * num(back.qty);
      }
      for (const reversal of reversalsByItem.get(Number(item.id)) || []) {
        if (!inRange(String(reversal.day), range)) continue;
        t.vendorShareReturned += num(reversal.vendor_amount_paisa);
        t.resellerShareReturned += num(reversal.reseller_amount_paisa);
      }
    }

    // Refunds beyond the value of the returned goods (for example goodwill or delivery charge).
    const refunds = refundsByOrder.get(orderId) || [];
    if (refunds.length) {
      const total = (test) => refunds.filter((r) => test(String(r.day))).reduce((s, r) => s + num(r.amount_paisa), 0);
      const extraEnd = Math.max(0, total((day) => !range.to || day <= range.to) - returnedUpTo.end);
      const extraBefore = range.from ? Math.max(0, total((day) => day < range.from) - returnedUpTo.before) : 0;
      t.extraRefunds += extraEnd - extraBefore;
    }
  }

  const dated = async (sql) => (await client.queryAll(sql)).filter((row) => inRange(String(row.day), range))
    .reduce((sum, row) => sum + num(row.amount), 0);
  const courierFees = await dated(`SELECT ${dhakaDay('received_at')} AS day, courier_fee_paisa+cod_fee_paisa+return_fee_paisa AS amount
    FROM courier_cod_collections WHERE reconciliation_status='reconciled'`);
  const walletGifts = await dated(`SELECT ${dhakaDay('created_at')} AS day, amount_paisa AS amount FROM customer_wallet_transactions
    WHERE tx_type IN ('admin_offer','admin_bonus','admin_compensation') AND amount_paisa>0`);
  const expenses = await dated(`SELECT ${plainDay('expense_date')} AS day, amount_paisa AS amount FROM expenses`);
  const salaries = await dated(`SELECT ${plainDay('COALESCE(paid_date,DATE(created_at))')} AS day, net_salary_paisa AS amount FROM salaries WHERE status='paid'`);
  const bonuses = await dated(`SELECT ${plainDay('bonus_date')} AS day, amount_paisa AS amount FROM bonuses WHERE title NOT LIKE '[বাতিল] %'`);
  const purchases = await dated(`SELECT ${plainDay('purchase_date')} AS day, total_cost_paisa AS amount FROM purchases`);
  const stock = await client.queryOne(`SELECT COALESCE(SUM(stock_on_hand*cost_price_paisa),0) AS cost, COALESCE(SUM(stock_on_hand*sale_price_paisa),0) AS retail
    FROM products WHERE is_archived=0 AND vendor_id IS NULL`);

  const registrationFees = await dated(`SELECT ${dhakaDay('created_at')} AS day, amount_paisa AS amount FROM reseller_transactions
    WHERE tx_type='registration_fee' AND status='completed'`);

  const netSales = t.productSales - t.coupon - t.returns - t.extraRefunds;
  const totalIncome = netSales + t.delivery + registrationFees;
  const goodsCost = t.ownCost - t.ownCostReturned;
  const vendorCost = t.vendorShare - t.vendorShareReturned;
  const resellerCost = t.resellerShare - t.resellerShareReturned;
  const grossProfit = totalIncome - goodsCost - vendorCost - resellerCost;
  const otherCosts = t.affiliate + t.referral + walletGifts + courierFees + expenses + salaries + bonuses;
  const netProfit = grossProfit - otherCosts;

  const line = (section, bn, en, paisa, kind = 'amount') => ({ section, bn, en, paisa, kind });
  const lines = [
    line('income', 'ডেলিভারি হওয়া পণ্যের বিক্রি', 'Delivered product sales', t.productSales),
    line('income', 'বাদ: কুপন ও ছাড়', 'Less: coupons and discounts', -t.coupon),
    line('income', 'বাদ: ফেরত আসা পণ্য', 'Less: returned goods', -t.returns),
    line('income', 'বাদ: অতিরিক্ত রিফান্ড', 'Less: extra refunds', -t.extraRefunds),
    line('income', 'ডেলিভারি চার্জ আয়', 'Delivery charge income', t.delivery),
    line('income', 'রিসেলার রেজিস্ট্রেশন ফি', 'Reseller registration fees', registrationFees),
    line('income', 'মোট আয়', 'Total income', totalIncome, 'subtotal'),
    line('goods', 'নিজের পণ্যের কেনা দাম', 'Cost of own goods sold', goodsCost),
    line('goods', 'ভেন্ডরদের পাওনা', 'Vendor share', vendorCost),
    line('goods', 'রিসেলারের লাভ', 'Reseller margin', resellerCost),
    line('goods', 'পণ্য থেকে মোট লাভ', 'Gross profit', grossProfit, 'subtotal'),
    line('other', 'কুরিয়ারের চার্জ (COD হিসাব মেলানো থেকে)', 'Courier fees (from COD reconciliation)', courierFees),
    line('other', 'অ্যাফিলিয়েট কমিশন', 'Affiliate commission', t.affiliate),
    line('other', 'রেফারেল পুরস্কার', 'Referral rewards', t.referral),
    line('other', 'ক্রেতাকে দেওয়া ওয়ালেট অফার/বোনাস', 'Wallet offers and bonuses given', walletGifts),
    line('other', 'খরচের খাতা (Expenses)', 'Expenses', expenses),
    line('other', 'কর্মচারীর বেতন', 'Salaries', salaries),
    line('other', 'কর্মচারীর বোনাস', 'Staff bonuses', bonuses),
    line('result', 'নিট লাভ / (ক্ষতি)', 'Net profit / (loss)', netProfit, 'total'),
  ];
  return {
    ...range, orderCount: t.orderCount, lines, totalIncomePaisa: totalIncome, grossProfitPaisa: grossProfit, netProfitPaisa: netProfit,
    info: { marketplaceCommissionPaisa: t.marketplace, purchasesPaisa: purchases, stockCostPaisa: num(stock?.cost), stockRetailPaisa: num(stock?.retail) },
    warnings,
  };
}

module.exports = { CASH_TYPES, parseRange, getCashBook, getProfitAndLoss };
