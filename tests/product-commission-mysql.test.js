'use strict';

/** Affiliate and reseller offers are set per product, and an order keeps the rate it was placed at. */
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
const { fileReturn } = require('./helpers/legacyReturn');
const { splitSaleUnit, readOfferInput, assertOfferFits, offerFromRow } = require('../src/services/commissionRules');
const { priceResellerUnit } = require('../src/services/resellerOffer');

describe('Commission arithmetic', () => {
  const vendorSplit = (extra) => splitSaleUnit({ unitPricePaisa: 100000, vendorCommissionBps: 1000, isVendor: true, subtotalPaisa: 100000, ...extra });

  test('on a vendor product the affiliate is paid from the vendor share', () => {
    assert.deepEqual(vendorSplit({ affiliateRateBps: 500 }), { feeUnit: 10000, affiliateBaseUnit: 100000, affiliateUnit: 5000, vendorEntitlementUnit: 85000 });
    assert.equal(vendorSplit({}).vendorEntitlementUnit, 90000);
  });

  test('on the shop product the affiliate is paid by the shop and the coupon is left out', () => {
    const own = splitSaleUnit({ unitPricePaisa: 100000, affiliateRateBps: 500, couponPaisa: 20000, subtotalPaisa: 200000, isVendor: false });
    assert.deepEqual(own, { feeUnit: 0, affiliateBaseUnit: 90000, affiliateUnit: 4500, vendorEntitlementUnit: 100000 });
  });

  test('a vendor never goes below zero', () => {
    const split = vendorSplit({ vendorCommissionBps: 9800, affiliateRateBps: 500 });
    assert.equal(split.affiliateUnit, 2000);
    assert.equal(split.vendorEntitlementUnit, 0);
  });

  test('both reseller rules divide the price exactly', () => {
    const settings = { official_price_mode_enabled: 1, reseller_price_mode_enabled: 1, platform_fee_type: 'fixed', platform_fee_paisa: 0, minimum_price_paisa: null, maximum_price_paisa: null };
    const base = { vendor_id: 7, regular_price_paisa: 100000, sale_price_paisa: 100000 };
    const commission = priceResellerUnit({ product: { ...base, reseller_mode: 'commission', reseller_rate_bps: 800 }, settings, vendorCommissionBps: 1000, mode: 'marketplace_official', quantity: 1 });
    assert.deepEqual([commission.vendorUnitPaisa, commission.pricing.resellerEarningPaisa], [82000, 8000]);
    const priced = priceResellerUnit({ product: { ...base, reseller_mode: 'price', reseller_price_paisa: 80000 }, settings, vendorCommissionBps: 1000, mode: 'reseller_price', quantity: 1, sellingUnitPricePaisa: 100000 });
    assert.deepEqual([priced.vendorUnitPaisa, priced.pricing.resellerEarningPaisa], [72000, 20000]);
    assert.throws(() => priceResellerUnit({ product: base, settings, mode: 'marketplace_official', quantity: 1 }));
  });

  test('offers are validated and an unsent field keeps its value', () => {
    const stored = { affiliate_rate_bps: 500, reseller_mode: 'commission', reseller_rate_bps: 800 };
    assert.deepEqual(readOfferInput({}, stored), offerFromRow(stored));
    assert.equal(readOfferInput({ affiliate_percent: '' }, stored).affiliateRateBps, null);
    assert.equal(readOfferInput({ affiliate_percent: '7.5' }, stored).affiliateRateBps, 750);
    assert.equal(readOfferInput({ reseller_mode: '' }, stored).resellerRateBps, null);
    for (const bad of [{ affiliate_percent: '-1' }, { affiliate_percent: '95' }, { reseller_mode: 'commission', reseller_percent: '' }, { reseller_mode: 'price', reseller_price_bdt: 'x' }, { reseller_mode: 'other' }]) {
      assert.throws(() => readOfferInput(bad), undefined, JSON.stringify(bad));
    }
    assert.throws(() => assertOfferFits(readOfferInput({ affiliate_percent: '90' }), { retail: 100000, vendorCommissionBps: 1500 }));
    assert.throws(() => assertOfferFits(readOfferInput({ reseller_mode: 'price', reseller_price_bdt: '1001' }), { retail: 100000 }));
  });
});

describe('Per-product commission — MySQL', { skip: !MYSQL_HOST && 'SKIPPED locally: MySQL is required in CI' }, () => {
  const { getPool, createQueryClient, closePool } = require('../src/db/mysqlPool');
  const { resetDisposableMysqlDatabase } = require('../scripts/qa/mysql-test-database');
  const phase08 = require('../src/repositories/phase08Repository');
  const phase06 = require('../src/repositories/phase06Repository');
  const checkout = require('../src/repositories/checkoutRepository');
  const d7 = require('../src/repositories/d7Repository');
  const vendorPortal = require('../src/repositories/vendorPortalRepository');
  const catalog = require('../src/repositories/adminCatalogRepository');
  const affiliateAdmin = require('../src/repositories/adminAffiliateRepository');
  const affiliateService = require('../src/services/affiliateService');
  const commerce = require('../src/repositories/adminResellerCommerceRepository');
  const portal = require('../src/repositories/resellerPortalRepository');
  const regFee = require('../src/repositories/resellerRegFeeRepository');
  const resellerOrders = require('../src/repositories/resellerOrderRepository');
  const accounting = require('../src/repositories/adminAccountingRepository');

  let db; let zoneId; let buyer; let vendor; let category; let own; let owned; let sequence = 0;
  const actor = { id: null, ip: '203.0.113.5', userAgent: 'test' };
  const one = (sql, params = []) => db.queryOne(sql, params);
  const all = (sql, params = []) => db.queryAll(sql, params);

  before(async () => {
    const pool = getPool(); db = createQueryClient(pool); await resetDisposableMysqlDatabase(pool);
    category = (await db.execute("INSERT INTO categories (name_bn,name_en,slug,status) VALUES ('পরীক্ষা','Test','commission-test',1)")).insertId;
    vendor = (await db.execute("INSERT INTO vendors (shop_name,owner_name,phone,password_hash,status,lifecycle_status,commission_rate_bps) VALUES ('Offer Vendor','V','01711220001','x',1,'active',1000)")).insertId;
    const product = async (sku, vendorId, rate) => (await db.execute("INSERT INTO products (sku,slug,name_bn,name_en,category_id,vendor_id,regular_price_paisa,sale_price_paisa,stock_on_hand,vendor_stock_on_hand,approval_status,status,is_returnable,affiliate_rate_bps) VALUES (?,?,'পণ্য','Product',?,?,100000,100000,90,90,'approved',1,1,?)", [sku, sku.toLowerCase(), category, vendorId, rate])).insertId;
    own = await product('COM-OWN', null, 300);
    owned = await product('COM-VEN', vendor, 500);
    zoneId = (await db.execute("INSERT INTO delivery_locations(division,district,upazila,delivery_charge_paisa,status) VALUES('Dhaka','Commission','Test',6000,1)")).insertId;
    await db.execute("UPDATE payment_gateways SET status=1,is_active=1 WHERE code='cod'");
    buyer = (await db.execute("INSERT INTO customers (name,phone,password_hash,status) VALUES ('Buyer','01712345601','x',1)")).insertId;
    await db.execute("INSERT INTO affiliates (affiliate_code,name,phone,password_hash) VALUES ('AFFTEAM','Lead','01711220009','x')");
    const lead = await one("SELECT id FROM affiliates WHERE affiliate_code='AFFTEAM'");
    await db.execute("INSERT INTO affiliates (affiliate_code,name,phone,password_hash,parent_affiliate_id) VALUES ('AFFONE','Seller','01711220010','x',?)", [lead.id]);
  });
  after(async () => { if (MYSQL_HOST) await closePool(); });

  const place = (cart, { affiliateCode = 'AFFONE', phone = '01712345601' } = {}) => {
    sequence += 1;
    return checkout.createOrder({ customer_name: 'Buyer', phone, address: 'House 1, Test Road', delivery_location_id: zoneId, payment_method: 'cod' },
      { locale: 'en', requestKey: `commission-order-${sequence}-key`, cart, affiliateCode, sessionCustomer: phone === '01712345601' ? { id: buyer } : null });
  };
  const lines = (orderId) => all(`SELECT i.id,i.product_id,s.vendor_entitlement_unit_paisa AS vendor_unit,a.rate_bps,a.commission_unit_paisa AS affiliate_unit
    FROM order_items i JOIN order_price_snapshots s ON s.order_item_id=i.id LEFT JOIN order_item_affiliate_shares a ON a.order_item_id=i.id WHERE i.order_id=? ORDER BY i.product_id`, [orderId]);
  const commissions = async (orderId) => (await all('SELECT tier,commission_paisa,status FROM affiliate_commissions WHERE order_id=? ORDER BY id', [orderId]))
    .map((r) => [Number(r.tier), Number(r.commission_paisa), r.status]);
  const numbers = (rows) => rows.map((r) => [Number(r.product_id), Number(r.vendor_unit), r.affiliate_unit === null ? null : Number(r.affiliate_unit)]);

  test('each line earns its own product rate, and a later change only affects new orders', async () => {
    const first = await place([{ product_id: own, qty: 1 }, { product_id: owned, qty: 2 }]);
    assert.deepEqual(numbers(await lines(first.id)), [[own, 100000, 3000], [owned, 85000, 5000]]);
    // Delivery charge is not part of it: 3% of 1000 and 5% of 2 × 1000 taka.
    assert.deepEqual(await commissions(first.id), [[1, 13000, 'pending']]);
    const sub = await one('SELECT vendor_entitlement_paisa AS e,marketplace_fee_paisa AS f FROM vendor_sub_orders WHERE order_id=?', [first.id]);
    assert.deepEqual([Number(sub.e), Number(sub.f)], [170000, 20000]);

    await db.execute('UPDATE products SET affiliate_rate_bps=2000 WHERE id=?', [owned]);
    await db.execute('UPDATE vendors SET commission_rate_bps=2500 WHERE id=?', [vendor]);
    const second = await place([{ product_id: owned, qty: 1 }]);
    assert.deepEqual(numbers(await lines(second.id)), [[owned, 55000, 20000]]);
    assert.deepEqual(numbers(await lines(first.id)), [[own, 100000, 3000], [owned, 85000, 5000]]);

    // The settlement uses what each order recorded, not the rates in force today.
    await db.execute("UPDATE orders SET order_status='delivered' WHERE id=?", [first.id]);
    await db.execute("INSERT INTO order_status_history(order_id,from_status,to_status,note) VALUES(?,'shipped','delivered','test')", [first.id]);
    await db.execute("INSERT INTO settings(setting_key,setting_value) VALUES('d7_settlement_hold_days','0') ON DUPLICATE KEY UPDATE setting_value='0'");
    const today = new Date().toISOString().slice(0, 10);
    const batch = await d7.prepareSettlement(vendor, today, today, actor);
    const saved = await one('SELECT gross_paisa,commission_paisa FROM vendor_settlement_batches WHERE id=?', [batch.id]);
    assert.deepEqual([Number(saved.gross_paisa), Number(saved.commission_paisa)], [200000, 30000]);
    await db.execute('UPDATE products SET affiliate_rate_bps=500 WHERE id=?', [owned]);
    await db.execute('UPDATE vendors SET commission_rate_bps=1000 WHERE id=?', [vendor]);
  });

  test('no commission without a product rate or on the affiliate own purchase', async () => {
    const own1 = await place([{ product_id: owned, qty: 1 }], { phone: '01711220010' });
    assert.deepEqual(numbers(await lines(own1.id)), [[owned, 90000, null]]);
    assert.deepEqual(await commissions(own1.id), []);
    await db.execute('UPDATE products SET affiliate_rate_bps=NULL WHERE id=?', [owned]);
    const none = await place([{ product_id: owned, qty: 1 }]);
    assert.deepEqual(await commissions(none.id), []);
    await db.execute('UPDATE products SET affiliate_rate_bps=500 WHERE id=?', [owned]);
  });

  test('a returned line takes back only its own commission', async () => {
    const order = await place([{ product_id: own, qty: 2 }]);
    const second = await place([{ product_id: own, qty: 1 }, { product_id: owned, qty: 1 }]);
    for (const to of ['confirmed', 'processing', 'shipped', 'delivered']) {
      const now = (await one('SELECT order_status AS s FROM orders WHERE id=?', [order.id])).s;
      if (to === 'confirmed' && now !== 'pending') continue;
      await phase08.transitionOrder(order.id, to, `test ${to}`, actor, `com-${order.id}-${to}`);
    }
    const seller = () => one("SELECT balance_paisa AS b,pending_balance_paisa AS p FROM affiliates WHERE affiliate_code='AFFONE'");
    // Delivery holds the commission; it reaches the balance only after the return window.
    assert.equal((await commissions(order.id))[0][2], 'delivered');
    await db.execute("UPDATE affiliate_commissions SET delivered_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 30 DAY) WHERE order_id = ?", [order.id]);
    await require('../src/services/affiliateService').releaseMaturedCommissions();
    const before = await seller();
    const item = (await lines(order.id))[0];
    const request = await fileReturn(buyer, order.id, { claimType: 'damaged', reason: 'Broken on arrival', items: [{ orderItemId: Number(item.id), qty: 1 }] });
    await d7.decideReturn(request.id, 'approved', 'Looks right', actor);
    const [line] = await d7.listReturnItems(request.id);
    await d7.inspectReturnItem(request.id, line.id, 'damaged', actor);
    assert.equal(Number(before.b) - Number((await seller()).b), 3000);

    // The other order is still pending: cancelling it removes its whole commission.
    assert.deepEqual(await commissions(second.id), [[1, 8000, 'pending']]);
  });

  test('team commission is off until switched on and is paid by the shop', async () => {
    const off = await place([{ product_id: owned, qty: 1 }]);
    assert.deepEqual(await commissions(off.id), [[1, 5000, 'pending']]);
    await affiliateAdmin.saveTeamSettings({ affiliate_team_enabled: 'on', affiliate_team_percent: '2' }, actor);
    const on = await place([{ product_id: owned, qty: 1 }]);
    assert.deepEqual(await commissions(on.id), [[1, 5000, 'pending'], [2, 2000, 'pending']]);
    assert.deepEqual(numbers(await lines(on.id)), [[owned, 85000, 5000]]);
    await affiliateAdmin.saveTeamSettings({ affiliate_team_percent: '2' }, actor);
    assert.equal((await affiliateService.getTeamSettings()).enabled, false);
  });

  test('a vendor sets the offer, and the admin sees and can change it at approval', async () => {
    const input = { name_bn: 'নতুন পণ্য', sku: 'COM-NEW', category_id: String(category), old_price: '1000', new_price: '1000', stock: '5',
      is_returnable: '1', affiliate_percent: '6', reseller_mode: 'price', reseller_price_bdt: '800' };
    const id = await vendorPortal.saveProduct(vendor, input);
    const row = () => one('SELECT affiliate_rate_bps,reseller_mode,reseller_rate_bps,reseller_price_paisa,is_returnable,approval_status FROM products WHERE id=?', [id]);
    let saved = await row();
    assert.deepEqual([Number(saved.affiliate_rate_bps), saved.reseller_mode, Number(saved.reseller_price_paisa), Number(saved.is_returnable), saved.approval_status], [600, 'price', 80000, 1, 'pending']);
    await assert.rejects(() => vendorPortal.saveProduct(vendor, { ...input, sku: 'COM-BAD', affiliate_percent: '95' }));

    await catalog.approvePendingVendorProduct(id, actor, { offerInput: { affiliate_percent: '4', reseller_mode: 'commission', reseller_percent: '7' } });
    saved = await row();
    assert.deepEqual([Number(saved.affiliate_rate_bps), saved.reseller_mode, Number(saved.reseller_rate_bps), saved.reseller_price_paisa, saved.approval_status], [400, 'commission', 700, null, 'approved']);

    // A new rate from the vendor waits for the admin again.
    await vendorPortal.saveProduct(vendor, { ...input, affiliate_percent: '9', reseller_mode: 'commission', reseller_percent: '7' }, { id });
    assert.equal((await row()).approval_status, 'pending');
  });

  test('the admin sets the offer of the shop product, and an edit without offer fields keeps it', async () => {
    const input = { name_bn: 'দোকানের পণ্য', sku: 'COM-SHOP', category_id: String(category), unit_label: '1 pc', regular_price_bdt: '500', sale_price_bdt: '500', cost_price_bdt: '300', old_price: '500', new_price: '500', affiliate_percent: '2.5', reseller_mode: 'commission', reseller_percent: '10' };
    const { id } = await phase06.createProduct(input, actor);
    const row = () => one('SELECT affiliate_rate_bps AS a,reseller_mode AS m,reseller_rate_bps AS r FROM products WHERE id=?', [id]);
    assert.deepEqual({ ...(await row()) }, { a: 250, m: 'commission', r: 1000 });
    const { affiliate_percent: _a, reseller_mode: _m, reseller_percent: _r, ...plain } = input;
    await phase06.updateProduct(id, plain, actor);
    assert.deepEqual({ ...(await row()) }, { a: 250, m: 'commission', r: 1000 });
    await phase06.updateProduct(id, { ...plain, affiliate_percent: '3', reseller_mode: '' }, actor);
    assert.deepEqual({ ...(await row()) }, { a: 300, m: '', r: null });
  });

  test('a reseller order uses the product offer, including a variant', async () => {
    await db.execute('UPDATE reseller_commerce_settings SET official_price_mode_enabled=1,reseller_price_mode_enabled=1,platform_fee_paisa=0,platform_fee_bps=0 WHERE id=1');
    await db.execute("UPDATE products SET reseller_mode='commission',reseller_rate_bps=800 WHERE id=?", [owned]);
    const variant = (await db.execute("INSERT INTO product_variants(product_id,variant_sku,size_label,color_label,price_paisa,stock_on_hand,status) VALUES(?,'COM-VEN-L','L','',120000,10,1)", [owned])).insertId;
    const reseller = (await db.execute("INSERT INTO resellers (name,shop_name,phone,password_hash,status,verified) VALUES ('R','Shop R','01711220020','x',1,1)")).insertId;
    const quote = await resellerOrders.quote({ productId: owned, variantId: variant, mode: 'marketplace_official', quantity: 2 });
    assert.equal(quote.resellerEarningPaisa, 19200);
    const made = await resellerOrders.create({ product_id: owned, variant_id: variant, qty: 2, customer_name: 'End Buyer', phone: '01712345699', address: 'Road 2, Dhaka', shipping_area: 'ঢাকার ভিতরে', pricing_mode: 'marketplace_official', request_key: 'commission-reseller-order-key-0001' }, { resellerId: reseller, shippingPaisa: 6000 });
    const snap = await one('SELECT s.vendor_entitlement_unit_paisa AS v,s.reseller_margin_unit_paisa AS r,s.marketplace_revenue_unit_paisa AS m FROM order_price_snapshots s JOIN order_items i ON i.id=s.order_item_id WHERE i.order_id=?', [made.id]);
    // 1200 taka: 10% marketplace, 8% reseller, the rest to the vendor.
    assert.deepEqual([Number(snap.v), Number(snap.r), Number(snap.m)], [98400, 9600, 12000]);
    await assert.rejects(() => resellerOrders.quote({ productId: owned, mode: 'marketplace_official', quantity: 1 }), 'a product with variants needs one chosen');
  });

  test('a reseller referral link waives the registration fee; without it the fee applies', async () => {
    const password = 'Reseller-Test-2026';
    const referral = require('../src/services/referralService');
    await regFee.saveRegFeeSettings({ enabled: '1', amount_bdt: '1000' }, actor);
    const inviter = await portal.register({ name: 'Inviter', phone: '01711220041', password });
    assert.equal(inviter.registration_fee_paisa, 100000);
    const { code } = await referral.getOrCreateReferralCode('reseller', inviter.id);
    const invited = await portal.register({ name: 'Invited', phone: '01711220042', password, ref: code });
    assert.equal(invited.registration_fee_paisa, 0);
    assert.equal(invited.referred, true);
    const bad = await portal.register({ name: 'NoRef', phone: '01711220043', password, ref: 'MT-RXXXX-0000' });
    assert.equal(bad.registration_fee_paisa, 100000);
    assert.equal(await portal.countReferred(inviter.id), 1);
    await regFee.saveRegFeeSettings({ enabled: '0', amount_bdt: '' }, actor);
  });

  test('the registration fee is off at first, then blocks verification until it is settled', async () => {
    const methods = [{ code: 'bkash_manual', name: 'bKash' }];
    const password = 'Reseller-Test-2026';
    const free = await portal.register({ name: 'Free', phone: '01711220031', password });
    assert.equal(free.registration_fee_paisa, 0);
    await commerce.setResellerStatus(free.id, 'approve', actor);

    await assert.rejects(() => regFee.saveRegFeeSettings({ enabled: '1', amount_bdt: '' }, actor));
    await regFee.saveRegFeeSettings({ enabled: '1', amount_bdt: '500' }, actor);
    const paying = await portal.register({ name: 'Paying', phone: '01711220032', password });
    const waived = await portal.register({ name: 'Waived', phone: '01711220033', password });
    assert.equal(paying.registration_fee_paisa, 50000);
    await regFee.saveRegFeeSettings({ enabled: '0', amount_bdt: '900' }, actor);
    assert.equal((await regFee.getRegFeeStatus(paying.id)).owedPaisa, 50000, 'the fee fixed at sign-up stays');
    assert.equal((await regFee.getRegFeeStatus(free.id)).owedPaisa, 0);

    await assert.rejects(() => commerce.setResellerStatus(paying.id, 'approve', actor), /ফি বাকি/);
    const payment = { method: 'bkash_manual', trx_id: 'FEE123456', sender_number: '01711220032' };
    await portal.createRegFeePayment(paying.id, payment, { methods });
    await assert.rejects(() => portal.createRegFeePayment(paying.id, { ...payment, trx_id: 'FEE123457' }, { methods }));
    await assert.rejects(() => portal.createRegFeePayment(waived.id, payment, { methods }), /আগেই ব্যবহার/);
    await assert.rejects(() => regFee.decideRegFee(paying.id, 'waive', actor));
    await regFee.decideRegFee(paying.id, 'reject', actor);
    await portal.createRegFeePayment(paying.id, payment, { methods });
    await regFee.decideRegFee(paying.id, 'approve', actor);
    await assert.rejects(() => regFee.decideRegFee(paying.id, 'approve', actor));
    await commerce.setResellerStatus(paying.id, 'approve', actor);
    await regFee.decideRegFee(waived.id, 'waive', actor);
    await commerce.setResellerStatus(waived.id, 'approve', actor);

    const report = await accounting.getProfitAndLoss({});
    assert.equal(report.lines.find((line) => line.en === 'Reseller registration fees').paisa, 50000);
    const book = JSON.stringify(await accounting.getCashBook({}));
    assert.ok(book.includes('reseller_reg_fee'));
  });
});
