'use strict';

/** Profit and cash are checked against figures worked out by hand. */
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const MYSQL_HOST = String(process.env.MYSQL_TEST_HOST || '').trim();
if (process.env.MYSQL_TEST_REQUIRED === 'true' && !MYSQL_HOST) throw new Error('MYSQL_TEST_REQUIRED=true, but MYSQL_TEST_HOST was not provided.');
process.env.NODE_ENV = 'test';
process.env.LOG_SILENT = 'true';
if (MYSQL_HOST) {
  process.env.DB_CLIENT = 'mysql';
  process.env.DB_HOST = MYSQL_HOST;
  process.env.DB_PORT = String(process.env.MYSQL_TEST_PORT || 3306);
  process.env.DB_NAME = process.env.MYSQL_TEST_DB || 'mrtumi_test';
  process.env.DB_USER = process.env.MYSQL_TEST_USER || 'mrtumi_test';
  process.env.DB_PASSWORD = process.env.MYSQL_TEST_PASSWORD || 'mrtumi_test_pw';
}
const { getPool, createQueryClient, closePool, withTransaction } = require('../src/db/mysqlPool');
const { resetDisposableMysqlDatabase } = require('../scripts/qa/mysql-test-database');
const accounting = require('../src/repositories/adminAccountingRepository');
const { recordOrderCostsTx } = require('../src/repositories/orderCostSnapshot');

const taka = (paisa) => paisa / 100;

describe('Admin accounting — MySQL', { skip: !MYSQL_HOST && 'SKIPPED locally: MySQL is required in CI' }, () => {
  let db;
  const ids = {};
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka' }).format(new Date());

  async function order(invoice, { subtotal, shipping = 0, discount = 0, status, paid = 0, vendor = false, qty = 2 }) {
    const total = subtotal + shipping - discount;
    const row = await db.execute(`INSERT INTO orders (invoice_no,customer_id,customer_name,customer_phone,shipping_address,subtotal_paisa,discount_paisa,shipping_paisa,total_paisa,paid_paisa,order_status,payment_method)
      VALUES (?,?,'Buyer','01712345601','Dhaka',?,?,?,?,?,?,'cod')`, [invoice, ids.buyer, subtotal, discount, shipping, total, paid, status]);
    const item = await db.execute("INSERT INTO order_items (order_id,product_id,vendor_id,product_name,unit_price_paisa,qty,line_total_paisa) VALUES (?,?,?,'Product',?,?,?)",
      [row.insertId, vendor ? ids.vendorProduct : ids.ownProduct, vendor ? ids.vendor : null, subtotal / qty, qty, subtotal]);
    await db.execute('INSERT INTO order_price_snapshots(order_item_id,vendor_id,quantity,customer_unit_price_paisa,vendor_entitlement_unit_paisa,reseller_margin_unit_paisa,marketplace_revenue_unit_paisa) VALUES(?,?,?,?,?,0,?)',
      [item.insertId, vendor ? ids.vendor : null, qty, subtotal / qty, vendor ? 40000 : 0, vendor ? 10000 : 0]);
    await withTransaction((tx) => recordOrderCostsTx(tx, row.insertId));
    if (status === 'delivered') await db.execute("INSERT INTO order_status_history(order_id,from_status,to_status,note) VALUES(?,'shipped','delivered','test')", [row.insertId]);
    return { id: Number(row.insertId), itemId: Number(item.insertId) };
  }

  before(async () => {
    const pool = getPool();
    db = createQueryClient(pool);
    await resetDisposableMysqlDatabase(pool);
    const category = await db.execute("INSERT INTO categories (name_bn,name_en,slug,status) VALUES ('পরীক্ষা','Test','acct-test',1)");
    ids.vendor = (await db.execute("INSERT INTO vendors (shop_name,owner_name,phone,password_hash,status,lifecycle_status) VALUES ('Acct Vendor','V','01711120001','x',1,'active')")).insertId;
    ids.buyer = (await db.execute("INSERT INTO customers (name,phone,password_hash,status) VALUES ('Buyer','01712345601','x',1)")).insertId;
    const product = async (sku, vendorId, cost) => (await db.execute("INSERT INTO products (sku,slug,name_bn,name_en,category_id,vendor_id,regular_price_paisa,sale_price_paisa,cost_price_paisa,stock_on_hand,approval_status,status) VALUES (?,?,'পণ্য','Product',?,?,50000,50000,?,10,'approved',1)",
      [sku, sku.toLowerCase(), category.insertId, vendorId, cost])).insertId;
    ids.ownProduct = await product('ACC-OWN', null, 30000);
    ids.vendorProduct = await product('ACC-VEN', ids.vendor, 0);

    // A: own goods, 2 x 500, coupon 100, delivery 60, delivered and cash confirmed.
    ids.a = await order('ACC-A', { subtotal: 100000, shipping: 6000, discount: 10000, status: 'delivered', paid: 96000 });
    // B: vendor goods 1000, courier took 60 + 10 and sent the rest.
    ids.b = await order('ACC-B', { subtotal: 100000, status: 'delivered', paid: 100000, vendor: true });
    const sub = await db.execute("INSERT INTO vendor_sub_orders(order_id,vendor_id,vendor_order_no,status,vendor_entitlement_paisa,marketplace_fee_paisa,net_payable_paisa) VALUES(?,?,'ACC-B-1','delivered',80000,20000,80000)", [ids.b.id, ids.vendor]);
    const shipment = await db.execute("INSERT INTO fulfillment_shipments(vendor_sub_order_id,courier_code,tracking_id,cod_due_paisa) VALUES(?,'test','T-1',100000)", [sub.insertId]);
    await db.execute("INSERT INTO courier_cod_collections(shipment_id,courier_name,consignment_id,idempotency_key,collected_amount_paisa,courier_fee_paisa,cod_fee_paisa,net_remitted_paisa,remittance_reference,reconciliation_status,received_at) VALUES(?,'Test','C-1','acc-cod-1',100000,6000,1000,93000,'R-1','reconciled',UTC_TIMESTAMP())", [shipment.insertId]);
    // C: still pending, no money. D: wallet payment verified but not delivered yet.
    await order('ACC-C', { subtotal: 100000, status: 'pending' });
    ids.d = await order('ACC-D', { subtotal: 50000, shipping: 6000, status: 'processing', paid: 56000, qty: 1 });
    await db.execute("INSERT INTO order_payments(order_id,gateway_code,provider_trx_id,sender_number,amount_paisa,payment_purpose,status,verified_at) VALUES(?,'bkash_manual','ACCTRX1','01712345601',56000,'full','verified',UTC_TIMESTAMP())", [ids.d.id]);

    // The cost price changes after the sales; past profit must not move.
    await db.execute('UPDATE products SET cost_price_paisa=45000 WHERE id=?', [ids.ownProduct]);

    await db.execute("INSERT INTO fund_transactions(account_name,tx_type,amount_paisa,note,tx_date) VALUES('Main Business Fund','credit',500000,'Own capital',?)", [today]);
    await db.execute("INSERT INTO expenses(title,category,amount_paisa,expense_date) VALUES('Packing','Ops',10000,?)", [today]);
    await db.execute("INSERT INTO fund_transactions(account_name,tx_type,amount_paisa,note,tx_date) VALUES('Main Business Fund','debit',10000,'Expense: Packing',?)", [today]);
    const employee = await db.execute("INSERT INTO employees(name,designation,phone,join_date) VALUES('Staff','Helper','01711120009','2026-01-01')");
    await db.execute("INSERT INTO salaries(employee_id,salary_month,basic_paisa,net_salary_paisa,status,paid_date) VALUES(?,'2026-11',20000,20000,'paid',?)", [employee.insertId, today]);
    await db.execute("INSERT INTO bonuses(employee_id,title,amount_paisa,bonus_date) VALUES(?,'Eid',5000,?)", [employee.insertId, today]);
    // A cancelled bonus stays in the table but is not an expense.
    await db.execute("INSERT INTO bonuses(employee_id,title,amount_paisa,bonus_date) VALUES(?,'[বাতিল] Eid twice',5000,?)", [employee.insertId, today]);
    await db.execute("INSERT INTO vendor_withdrawals(vendor_id,amount_paisa,method,account_number,status) VALUES(?,30000,'bkash','01711120001','paid')", [ids.vendor]);
    const supplier = await db.execute("INSERT INTO suppliers(name,phone) VALUES('Supplier','01711120008')");
    await db.execute("INSERT INTO purchases(reference_no,supplier_id,total_cost_paisa,paid_amount_paisa,purchase_date) VALUES('ACC-PO',?,200000,150000,?)", [supplier.insertId, today]);
  });
  after(async () => { if (MYSQL_HOST) await closePool(); });

  const value = (report, label) => taka(report.lines.find((row) => row.en === label).paisa);

  test('the cost price is frozen on own items only', async () => {
    const rows = await db.queryAll('SELECT order_id,unit_cost_paisa FROM order_items WHERE order_id IN (?,?) ORDER BY order_id', [ids.a.id, ids.b.id]);
    assert.deepEqual(rows.map((row) => (row.unit_cost_paisa === null ? null : Number(row.unit_cost_paisa))), [30000, null]);
  });

  test('a counter sale cannot be discounted below zero', async () => {
    const { createPosOrder } = require('../src/repositories/adminPosRepository');
    const sale = (discount) => createPosOrder({ customer_name: 'Counter Buyer', phone: '01712345699', payment_method: 'Cash', shipping_charge: '60', discount, items_json: JSON.stringify([{ id: Number(ids.ownProduct), qty: 1 }]) }, {});
    await assert.rejects(sale('560.01'), { code: 'VALIDATION_ERROR' });
    const stock = await db.queryOne('SELECT stock_on_hand FROM products WHERE id=?', [ids.ownProduct]);
    assert.equal(Number(stock.stock_on_hand), 10, 'a refused sale leaves stock alone');
    const exact = await sale('560');
    assert.equal(exact.totalPaisa, 0);
    // Remove the probe so the hand-computed totals below stay as they are.
    for (const table of ['stock_ledger', 'order_status_history']) await db.execute(`DELETE FROM ${table} WHERE ${table === 'stock_ledger' ? "reference_type='order' AND reference_id" : 'order_id'}=?`, [exact.id]);
    await db.execute('DELETE FROM order_items WHERE order_id=?', [exact.id]);
    await db.execute('DELETE FROM orders WHERE id=?', [exact.id]);
    await db.execute('UPDATE products SET stock_on_hand=10,sold_count=0 WHERE id=?', [ids.ownProduct]);
  });

  test('profit counts delivered sales only and uses the cost at the time of sale', async () => {
    const report = await accounting.getProfitAndLoss();
    assert.equal(report.orderCount, 2);
    assert.equal(value(report, 'Delivered product sales'), 2000);
    assert.equal(value(report, 'Less: coupons and discounts'), -100);
    assert.equal(value(report, 'Delivery charge income'), 60);
    assert.equal(value(report, 'Cost of own goods sold'), 600);
    assert.equal(value(report, 'Vendor share'), 800);
    assert.equal(value(report, 'Courier fees (from COD reconciliation)'), 70);
    assert.equal(value(report, 'Salaries'), 200);
    assert.equal(value(report, 'Staff bonuses'), 50);
    // 1960 income - 1400 goods - (70 + 100 + 200 + 50)
    assert.equal(taka(report.netProfitPaisa), 140);
    assert.equal(taka(report.info.marketplaceCommissionPaisa), 200);
    assert.deepEqual(report.warnings, { estimatedCostLines: 0, missingCostLines: 0, missingVendorShareLines: 0 });
  });

  test('the cash book records only money that really moved, once', async () => {
    const book = await accounting.getCashBook();
    // In: 960 own cash + 930 courier + 560 wallet payment + 5000 capital.
    assert.equal(taka(book.inPaisa), 7450);
    // Out: 100 expense + 200 salary + 50 bonus + 300 vendor + 1500 purchase.
    assert.equal(taka(book.outPaisa), 2150);
    assert.equal(taka(book.balancePaisa), 5300);
    assert.equal(book.entries.filter((row) => row.reversible).length, 1, 'only the hand entry can be cancelled');
    const { getDashboardData } = require('../src/repositories/adminDashboardRepository');
    assert.equal((await getDashboardData()).fundBalance, 5300, 'dashboard and fund page agree');
  });

  test('a returned unit takes back its sale, coupon share and restocked cost; a wallet refund moves no cash', async () => {
    const request = await db.execute("INSERT INTO customer_return_requests(order_id,customer_id,claim_type,reason,status) VALUES(?,?,'damaged','test','completed')", [ids.a.id, ids.buyer]);
    await db.execute("INSERT INTO customer_return_items(return_request_id,order_item_id,qty,disposition,inspected_at) VALUES(?,?,1,'restock',UTC_TIMESTAMP())", [request.insertId, ids.a.itemId]);
    await db.execute("INSERT INTO refunds(order_id,invoice_no,amount_paisa,reason,request_key,method,status) VALUES(?,'ACC-A',45000,'return','acc-refund-1','wallet','succeeded')", [ids.a.id]);
    const report = await accounting.getProfitAndLoss();
    assert.equal(value(report, 'Less: returned goods'), -450);
    assert.equal(value(report, 'Less: extra refunds'), -0);
    assert.equal(value(report, 'Cost of own goods sold'), 300);
    assert.equal(taka(report.netProfitPaisa), -10);
    assert.equal(taka((await accounting.getCashBook()).balancePaisa), 5300);
  });

  test('date filters use the delivery day and reject bad dates', async () => {
    await db.execute('UPDATE order_status_history SET created_at=DATE_SUB(created_at,INTERVAL 40 DAY) WHERE order_id=?', [ids.a.id]);
    const report = await accounting.getProfitAndLoss({ from: today, to: today });
    assert.equal(report.orderCount, 1, 'the older delivery is outside the range');
    assert.equal(value(report, 'Less: returned goods'), -450, 'the return belongs to the day it was inspected');
    await assert.rejects(accounting.getProfitAndLoss({ from: '2026-02-31' }), { code: 'VALIDATION_ERROR' });
    await assert.rejects(accounting.getCashBook({ from: today, to: '2000-01-01' }), { code: 'VALIDATION_ERROR' });
    const later = await accounting.getCashBook({ from: '2999-01-01' });
    assert.equal(later.openingPaisa, later.balancePaisa);
  });
});
