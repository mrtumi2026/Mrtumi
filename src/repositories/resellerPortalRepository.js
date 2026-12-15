'use strict';

const { normalizeWalletNumber } = require('../services/paymentMethodEligibility');
const bcrypt = require('bcryptjs');
const { env } = require('../config/env');
const { getPool, createQueryClient, withTransaction } = require('../db/mysqlPool');
const { requirePositiveInt } = require('../utils/validator');
const { ValidationError, NotFoundError, ConflictError } = require('../utils/errors');
const { normalizeBdPhone } = require('./customerRepository');
const { getRegFeeSettings, getRegFeeStatus } = require('./resellerRegFeeRepository');

// A manual payment of the registration fee. The amount is the one stored with the account; only an
// admin approval marks it paid.
async function createRegFeePayment(resellerId, input = {}, { pool, methods } = {}) {
  const ownerId = requirePositiveInt(resellerId, 'Reseller ID');
  const { chosen, trxId, sender } = readManualPayment(input, methods);
  assertMysql();
  return withTransaction(async (tx) => {
    const reseller = await tx.queryOne('SELECT id,status FROM resellers WHERE id=? FOR UPDATE', [ownerId]);
    if (!reseller || Number(reseller.status) !== 1) throw new NotFoundError('Reseller account not found.');
    const status = await getRegFeeStatus(ownerId, tx);
    if (!status.owedPaisa) throw new ConflictError('আপনার কোনো রেজিস্ট্রেশন ফি বাকি নেই।');
    if (status.pending) throw new ConflictError('আপনার জমা দেওয়া ফি যাচাইয়ের অপেক্ষায় আছে।');
    await assertTrxUnusedTx(tx, trxId);
    const made = await tx.execute("INSERT INTO reseller_transactions(reseller_id,tx_type,amount_paisa,method,trx_id,status) VALUES(?,'registration_fee',?,?,?,'pending')", [ownerId, status.owedPaisa, `${chosen.name} · ${sender}`.slice(0, 64), trxId]);
    await tx.execute("INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,after_json) VALUES('reseller',?,'reseller.registration_fee.submitted','reseller_transaction',?,?)", [ownerId, String(made.insertId), JSON.stringify({ amount_paisa: status.owedPaisa, method: chosen.code })]);
    return { id: Number(made.insertId), amountPaisa: status.owedPaisa };
  }, { pool });
}

function assertMysql() {
  if (env.db.client !== 'mysql') throw new Error('Reseller portal repository requires MySQL.');
}

function client(pool) {
  return createQueryClient(pool || getPool());
}

function text(value, label, max, { required = false } = {}) {
  if (typeof value !== 'string') throw new ValidationError(`${label} must be text.`);
  const out = value.trim();
  if ((required && !out) || out.length > max) {
    throw new ValidationError(`${label} is required and must not exceed ${max} characters.`);
  }
  return out;
}

function validEmail(value) {
  const email = text(value || '', 'Email', 191);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new ValidationError('Enter a valid email address.');
  }
  return email.toLowerCase();
}

function validPassword(value) {
  const password = String(value || '');
  if (password.length < 10 || password.length > 72) {
    throw new ValidationError('Password must contain 10–72 characters.');
  }
  return password;
}

async function authenticate(identifier, password, pool) {
  assertMysql();
  const key = String(identifier || '').trim();
  if (!key || String(password || '').length > 72) return null;
  let phone = key;
  try { phone = normalizeBdPhone(key); } catch { /* The identifier can be an email; phone lookup then falls back to the exact value. */ }
  const row = await client(pool).queryOne(
    'SELECT id,name,shop_name,phone,email,password_hash,verified FROM resellers WHERE status=1 AND (LOWER(email)=LOWER(?) OR phone=?) LIMIT 1',
    [key, phone]
  );
  if (!row || !row.password_hash || !(await bcrypt.compare(String(password || ''), row.password_hash))) return null;
  return {
    id: Number(row.id),
    name: row.name,
    shop_name: row.shop_name,
    phone: row.phone,
    email: row.email || '',
    verified: Number(row.verified),
  };
}

// The id of the active reseller who owns this referral code, or null.
async function findReferrerId(tx, rawCode) {
  const code = String(rawCode || '').trim().toUpperCase();
  if (code.length < 4 || code.length > 32) return null;
  if (!(await require('../services/referralSwitches').isEnabled(tx, 'reseller'))) return null;
  const row = await tx.queryOne(
    "SELECT rc.actor_id FROM referral_codes rc JOIN resellers r ON r.id=rc.actor_id AND r.status=1 WHERE rc.code=? AND rc.actor_type='reseller' AND rc.is_active=1 LIMIT 1",
    [code]
  );
  return row ? Number(row.actor_id) : null;
}

async function countReferred(resellerId, pool) {
  const row = await client(pool).queryOne('SELECT COUNT(*) AS n FROM resellers WHERE referred_by_reseller_id=?', [requirePositiveInt(resellerId, 'Reseller ID')]);
  return Number(row?.n || 0);
}

async function register(input, pool) {
  assertMysql();
  const name = text(input.name, 'Name', 191, { required: true });
  const shop = text(input.shop_name || '', 'Shop name', 191);
  const phone = normalizeBdPhone(input.phone);
  const email = validEmail(input.email || '');
  const passwordHash = await bcrypt.hash(validPassword(input.password), 12);

  try {
    return await withTransaction(async (tx) => {
      // The fee in force now is stored with the account, so a later change does not affect it.
      const fee = await getRegFeeSettings(tx);
      // A valid reseller referral code means the fee is waived for this sign-up.
      const referrerId = await findReferrerId(tx, input.ref);
      // A team link works the same way: the sign-up joins the team and pays no fee.
      const team = await require('./resellerBonusRepository').findTeamByCode(tx, input.team);
      const feePaisa = fee.enabled && !referrerId && !team ? fee.amountPaisa : 0;
      const result = await tx.execute(
        'INSERT INTO resellers(name,shop_name,phone,email,password_hash,verified,status,registration_fee_paisa,referred_by_reseller_id,team_id) VALUES(?,?,?,?,?,0,1,?,?,?)',
        [name, shop, phone, email || null, passwordHash, feePaisa, referrerId, team ? team.id : null]
      );
      if (referrerId) await tx.execute("UPDATE referral_codes SET conversions_count = conversions_count + 1 WHERE actor_type='reseller' AND actor_id=?", [referrerId]);
      await tx.execute(
        "INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,before_json,after_json) VALUES('reseller',?,'reseller.account.registered','reseller',?,'{}',?)",
        [result.insertId, String(result.insertId), JSON.stringify({ created: true, verified: false })]
      );
      return { id: Number(result.insertId), name, shop_name: shop, phone, email, verified: 0, registration_fee_paisa: feePaisa, referred: Boolean(referrerId || team) };
    }, { pool });
  } catch (error) {
    if (error.code === 'DB_DUPLICATE_ENTRY') {
      throw new ConflictError('An account already exists for this phone number.');
    }
    throw error;
  }
}

async function getProfile(resellerId, pool) {
  assertMysql();
  const id = requirePositiveInt(resellerId, 'Reseller ID');
  const row = await client(pool).queryOne(
    `SELECT r.id, r.name, r.shop_name, r.logo_url, r.branding_status, r.branding_review_note, r.phone, r.email, r.balance_paisa, r.deposit_paisa, r.verified, r.status, r.created_at,
            COALESCE(w.available_balance, r.balance_paisa, 0) AS available_balance_paisa,
            COALESCE(w.pending_balance, 0) AS pending_balance_paisa,
            COALESCE(w.bonus_balance, 0) AS bonus_balance_paisa
     FROM resellers r
     LEFT JOIN partner_wallets w ON w.reseller_id = r.id
     WHERE r.id = ? AND r.status = 1`,
    [id]
  );
  if (!row) throw new NotFoundError('Reseller account not found.');
  const availablePaisa = Number(row.available_balance_paisa || 0);
  const pendingPaisa = Number(row.pending_balance_paisa || 0);
  return {
    ...row,
    id: Number(row.id),
    email: row.email || '',
    balance_paisa: availablePaisa,
    available_balance_paisa: availablePaisa,
    pending_balance_paisa: pendingPaisa,
    bonus_balance: Number(row.bonus_balance_paisa || 0) / 100,
    balance: availablePaisa / 100,
    available_balance: availablePaisa / 100,
    pending_balance: pendingPaisa / 100,
    deposit_amount: Number(row.deposit_paisa || 0) / 100,
  };
}

async function updateProfile(resellerId, input, { pool = null, sessionId = null, currentPassword = '' } = {}) {
  assertMysql();
  const id = requirePositiveInt(resellerId, 'Reseller ID');
  const name = text(input.name, 'Name', 191, { required: true });
  const shop = text(input.shop_name || '', 'Shop name', 191);
  const email = validEmail(input.email || '');
  const password = input.new_password ? validPassword(input.new_password) : null;
  const passwordHash = password ? await bcrypt.hash(password, 12) : null;

  return withTransaction(async (tx) => {
    const before = await tx.queryOne(
      'SELECT id,name,shop_name,email,password_hash FROM resellers WHERE id=? AND status=1 FOR UPDATE',
      [id]
    );
    if (!before) throw new NotFoundError('Reseller account not found.');
    if (password && (!currentPassword || !before.password_hash || !await bcrypt.compare(String(currentPassword), before.password_hash))) throw new ConflictError('Current password is incorrect.');

    await tx.execute(
      "UPDATE resellers SET branding_status=IF(shop_name<=>?,branding_status,'pending'),name=?,shop_name=?,email=? WHERE id=? AND status=1",
      [shop, name, shop, email || null, id]
    );
    if (passwordHash) {
      await tx.execute('UPDATE resellers SET password_hash=? WHERE id=? AND status=1', [passwordHash, id]);
      await tx.execute("DELETE FROM web_sessions WHERE actor_type='reseller' AND actor_id=? AND sid<>?", [id, String(sessionId || '')]);
    }
    await tx.execute(
      "INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,before_json,after_json) VALUES('reseller',?,'reseller.profile.updated','reseller',?,?,?)",
      [
        id,
        String(id),
        JSON.stringify({ name: before.name, shop_name: before.shop_name, email: before.email || null }),
        JSON.stringify({ name, shop_name: shop, email: email || null, password_changed: Boolean(passwordHash) }),
      ]
    );
    return { id, name, shop_name: shop, email };
  }, { pool });
}

function pagination(pageInput, perPageInput) {
  const raw = Number(pageInput || 1);
  const perPage = Number(perPageInput || 20);
  if (!Number.isSafeInteger(raw) || raw < 1 || raw > 1000000) {
    throw new ValidationError('Page must be a positive whole number.');
  }
  if (!Number.isSafeInteger(perPage) || perPage < 1 || perPage > 50) {
    throw new ValidationError('Page size must be between 1 and 50.');
  }
  return { page: raw, perPage };
}

async function getDashboardSummary(resellerId, pool) {
  assertMysql();
  const id = requirePositiveInt(resellerId, 'Reseller ID');
  return client(pool).queryOne(
    `SELECT COUNT(*) AS total_orders,
            SUM(order_status IN ('delivered','completed')) AS delivered_orders,
            SUM(order_status IN ('pending','confirmed','processing')) AS pending_orders,
            COALESCE(SUM(CASE WHEN order_status IN ('delivered','completed') THEN reseller_margin_paisa ELSE 0 END), 0) AS total_earned_paisa
     FROM orders WHERE reseller_id=?`,
    [id]
  );
}

async function listOrders(resellerId, { page: pageInput = 1, perPage: perPageInput = 20, status = '', search = '' } = {}, pool) {
  assertMysql();
  const ownerId = requirePositiveInt(resellerId, 'Reseller ID');
  const { page: requestedPage, perPage } = pagination(pageInput, perPageInput);
  const cleanStatus = text(status || '', 'Status', 32);
  if (cleanStatus && !/^[a-z0-9_-]{1,32}$/.test(cleanStatus)) {
    throw new ValidationError('Order status filter must be a status slug.');
  }
  const query = text(search || '', 'Search', 80);
  const db = client(pool);
  const where = ['reseller_id=?'];
  const args = [ownerId];
  if (cleanStatus) {
    where.push('order_status=?');
    args.push(cleanStatus);
  }
  if (query) {
    where.push('(invoice_no LIKE ? OR customer_name LIKE ?)');
    args.push(`%${query}%`, `%${query}%`);
  }
  const clause = where.join(' AND ');
  const count = await db.queryOne(`SELECT COUNT(*) AS total FROM orders WHERE ${clause}`, args);
  const total = Number(count.total || 0);
  const totalPages = Math.max(1, Math.ceil(total / perPage));
  const page = Math.min(requestedPage, totalPages);
  const orders = await db.queryAll(
    `SELECT o.id,o.invoice_no AS invoice_id,o.customer_name,o.customer_phone AS phone,o.shipping_address AS address,o.total_paisa AS amount_paisa,o.reseller_margin_paisa AS reseller_margin_paisa,o.order_status AS status,COALESCE(os.name,o.order_status) AS status_label,COALESCE(os.badge_class,CASE WHEN o.order_status IN ('delivered','completed') THEN 'sb-6' WHEN o.order_status='cancelled' THEN 'sb-7' ELSE 'sb-1' END) AS badge_class,o.courier_code AS courier_name,o.courier_tracking_id,o.created_at FROM orders o LEFT JOIN order_statuses os ON os.slug=o.order_status WHERE ${clause} ORDER BY o.id DESC LIMIT ? OFFSET ?`,
    [...args, perPage, (page - 1) * perPage]
  );
  return { orders, page, perPage, total, totalPages, status: cleanStatus, search: query };
}

async function getOrderDetails(resellerId, orderId, pool) {
  assertMysql();
  const ownerId = requirePositiveInt(resellerId, 'Reseller ID');
  const id = requirePositiveInt(orderId, 'Order ID');
  const db = client(pool);
  const order = await db.queryOne(
    'SELECT id,fulfilment_type,invoice_no AS invoice_id,customer_name,customer_phone AS phone,shipping_address AS address,order_status AS status,payment_method,payment_status,total_paisa,paid_paisa,cod_due_paisa,reseller_margin_paisa,courier_code,courier_tracking_id,created_at FROM orders WHERE id=? AND reseller_id=?',
    [id, ownerId]
  );
  if (!order) throw new NotFoundError('Reseller order not found.');
  const items = await db.queryAll(
    'SELECT product_name,product_image,unit_price_paisa,qty,line_total_paisa,size_label,color_label FROM order_items WHERE order_id=? ORDER BY id',
    [id]
  );
  return { order, items };
}

const DEPOSIT_MIN_PAISA = 10000;
const DEPOSIT_MAX_PAISA = 50000000;
const DEPOSIT_MAX_PENDING = 3;

// The method, transaction ID and sender number of a manual payment to the shop's own wallet.
function readManualPayment(input, methods) {
  const chosen = (methods || []).find((item) => item.code === String(input.method || ''));
  if (!chosen) throw new ValidationError('চালু থাকা একটি পেমেন্ট মাধ্যম নির্বাচন করুন।');
  const trxId = String(input.trx_id || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{6,40}$/.test(trxId)) throw new ValidationError('সঠিক Transaction ID লিখুন (৬-৪০টি ইংরেজি অক্ষর ও সংখ্যা)।');
  let sender;
  try {
    sender = (String(chosen.code).startsWith('rocket') && normalizeWalletNumber(input.sender_number, 'rocket'))
      || normalizeBdPhone(input.sender_number);
  } catch (_error) { throw new ValidationError('যে নম্বর থেকে টাকা পাঠিয়েছেন সেটি সঠিকভাবে লিখুন।'); }
  return { chosen, trxId, sender };
}

// One transaction ID pays for one thing only.
async function assertTrxUnusedTx(tx, trxId) {
  const used = await tx.queryOne("SELECT id FROM reseller_transactions WHERE tx_type IN ('deposit','registration_fee') AND UPPER(trx_id)=? AND status<>'rejected' LIMIT 1", [trxId]);
  const usedByOrder = used || await tx.queryOne("SELECT id FROM order_payments WHERE UPPER(provider_trx_id)=? AND status<>'rejected' LIMIT 1", [trxId]);
  if (usedByOrder) throw new ConflictError('এই Transaction ID আগেই ব্যবহার করা হয়েছে।');
}

// A manual security-deposit claim: the reseller sends money to the shop's own number and reports the
// transaction ID. Nothing is credited here; only an admin approval adds it to the deposit balance.
async function createDepositRequest(resellerId, input = {}, { pool, methods } = {}) {
  const ownerId = requirePositiveInt(resellerId, 'Reseller ID');
  const rawAmount = String(input.amount || '').trim();
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(rawAmount)) throw new ValidationError('সঠিক টাকার পরিমাণ লিখুন।');
  const amount = Math.round(Number(rawAmount) * 100);
  if (amount < DEPOSIT_MIN_PAISA || amount > DEPOSIT_MAX_PAISA) throw new ValidationError('ডিপোজিট ৳১০০ থেকে ৳৫,০০,০০০ এর মধ্যে হতে হবে।');
  const { chosen, trxId, sender } = readManualPayment(input, methods);
  assertMysql();
  const work = async (tx) => {
    const reseller = await tx.queryOne('SELECT id,status FROM resellers WHERE id=? FOR UPDATE', [ownerId]);
    if (!reseller || Number(reseller.status) !== 1) throw new NotFoundError('Reseller account not found.');
    const pending = await tx.queryOne("SELECT COUNT(*) AS total FROM reseller_transactions WHERE reseller_id=? AND tx_type='deposit' AND status='pending'", [ownerId]);
    if (Number(pending?.total || 0) >= DEPOSIT_MAX_PENDING) throw new ConflictError('আপনার ৩টি ডিপোজিট অনুমোদনের অপেক্ষায় আছে। সেগুলো যাচাই হওয়ার পর আবার চেষ্টা করুন।');
    await assertTrxUnusedTx(tx, trxId);
    const made = await tx.execute("INSERT INTO reseller_transactions(reseller_id,tx_type,amount_paisa,method,trx_id,status) VALUES(?,'deposit',?,?,?,'pending')", [ownerId, amount, `${chosen.name} · ${sender}`.slice(0, 64), trxId]);
    await tx.execute("INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,after_json) VALUES('reseller',?,'reseller.deposit.requested','reseller_transaction',?,?)", [ownerId, String(made.insertId), JSON.stringify({ amount_paisa: amount, method: chosen.code })]);
    return { id: Number(made.insertId), amountPaisa: amount };
  };
  return withTransaction(work, { pool });
}

async function listTransactions(resellerId, type = '', { page: pageInput = 1, perPage: perPageInput = 20 } = {}, pool) {
  assertMysql();
  const ownerId = requirePositiveInt(resellerId, 'Reseller ID');
  const txType = text(type || '', 'Transaction type', 40);
  if (txType && !/^[a-z0-9_-]{1,40}$/.test(txType)) {
    throw new ValidationError('Transaction type must be a type slug.');
  }
  const { page: requestedPage, perPage } = pagination(pageInput, perPageInput);
  const db = client(pool);
  const where = ['reseller_id=?'];
  const args = [ownerId];
  if (txType) {
    where.push('tx_type=?');
    args.push(txType);
  }
  const clause = where.join(' AND ');
  const count = await db.queryOne(`SELECT COUNT(*) AS total FROM reseller_transactions WHERE ${clause}`, args);
  const total = Number(count.total || 0);
  const totalPages = Math.max(1, Math.ceil(total / perPage));
  const page = Math.min(requestedPage, totalPages);
  const transactions = await db.queryAll(
    `SELECT id,tx_type,amount_paisa,bonus_paisa,fee_paisa,method,trx_id,status,reference_order_id,created_at FROM reseller_transactions WHERE ${clause} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...args, perPage, (page - 1) * perPage]
  );
  return { transactions, page, perPage, total, totalPages, type: txType };
}

async function listPublicProducts(search = '', pool) {
  assertMysql();
  const query = text(search || '', 'Search', 80);
  const db = client(pool);
  const settings = await db.queryOne('SELECT * FROM reseller_commerce_settings WHERE id=1');
  if (!settings) return [];
  const rows = await db.queryAll(
    `SELECT p.id,p.sku,p.slug,p.vendor_id,p.name_bn AS name,p.name_bn,p.name_en,p.image_url AS image,p.unit_label AS sizes,
       p.regular_price_paisa,p.sale_price_paisa,p.reseller_mode,p.reseller_rate_bps,p.reseller_price_paisa,
       CAST(p.regular_price_paisa/100 AS DECIMAL(20,2)) AS old_price,
       CAST(CASE WHEN p.sale_price_paisa>0 THEN p.sale_price_paisa ELSE p.regular_price_paisa END/100 AS DECIMAL(20,2)) AS new_price,
       e.minimum_price_paisa AS product_minimum_paisa,e.maximum_price_paisa AS product_maximum_paisa,
       CASE WHEN COALESCE(c.is_digital,0)=1 THEN 9999 WHEN p.vendor_id IS NULL THEN p.stock_on_hand-p.stock_reserved ELSE p.vendor_stock_on_hand-p.vendor_stock_reserved END AS base_stock,
       COALESCE(c.is_digital,0) AS is_digital,
       p.sold_count,c.name_bn AS category_name
     FROM products p LEFT JOIN categories c ON c.id=p.category_id LEFT JOIN vendors v ON v.id=p.vendor_id
     LEFT JOIN reseller_product_eligibility e ON e.product_id=p.id
     WHERE p.status=1 AND p.is_archived=0 AND p.approval_status='approved' AND p.reseller_mode<>''
       AND (p.vendor_id IS NULL OR (v.status=1 AND v.lifecycle_status='active'))
       AND (?='' OR p.name_bn LIKE ? OR p.name_en LIKE ?)
     ORDER BY p.sold_count DESC,p.id LIMIT 300`,
    [query, `%${query}%`, `%${query}%`]
  );
  const ids = rows.map((row) => Number(row.id));
  const variants = ids.length ? await db.queryAll(
    `SELECT id,product_id,variant_sku,size_label,color_label,price_paisa,reseller_price_paisa,stock_on_hand-stock_reserved AS available
     FROM product_variants WHERE status=1 AND product_id IN (${ids.map(() => '?').join(',')}) ORDER BY id`, ids
  ) : [];
  const { offeredMode, variantRetailPaisa, variantResellerPricePaisa } = require('../services/resellerOffer');
  const { shareOf } = require('../services/commissionRules');
  return rows.map((row) => {
    const mode = offeredMode(row, settings);
    if (!mode) return null;
    const isPrice = mode === 'reseller_price';
    // Only what the reseller needs: never the vendor's share or the marketplace commission.
    const choice = (variant) => {
      const retail = variantRetailPaisa(row, variant);
      return {
        retailPaisa: retail,
        resellerPricePaisa: isPrice ? variantResellerPricePaisa(row, variant) : null,
        earningPaisa: isPrice ? null : shareOf(retail, Number(row.reseller_rate_bps)),
      };
    };
    const own = variants.filter((v) => Number(v.product_id) === Number(row.id));
    const options = own.filter((v) => Number(v.available) > 0).map((v) => ({
      id: Number(v.id), label: [v.size_label, v.color_label].filter(Boolean).join(' / ') || v.variant_sku,
      stock: Number(v.available), ...choice(v),
    }));
    const stock = own.length ? options.reduce((sum, v) => sum + v.stock, 0) : Number(row.base_stock);
    if (stock <= 0) return null;
    return {
      id: Number(row.id), sku: row.sku, slug: row.slug, name: row.name, name_bn: row.name_bn, name_en: row.name_en,
      image: row.image, sizes: row.sizes, old_price: row.old_price, new_price: row.new_price, category_name: row.category_name,
      sold_count: Number(row.sold_count || 0), available_stock: stock, has_variants: own.length ? 1 : 0, variants: options,
      wholesale_price: null, reseller_cost: null, pricing_mode: mode,
      commission_percent: isPrice ? null : Number(row.reseller_rate_bps) / 100,
      minimum_price: Number(row.product_minimum_paisa ?? settings.minimum_price_paisa ?? 0) / 100,
      maximum_price: (row.product_maximum_paisa ?? settings.maximum_price_paisa) == null ? null : Number(row.product_maximum_paisa ?? settings.maximum_price_paisa) / 100,
      ...choice(null),
    };
  }).filter(Boolean).slice(0, 100);
}


// A reseller proposes the shop name and logo that appear on parcels. Nothing is used on orders until an admin approves it.
async function submitBranding(resellerId, { shopName, logoUrl } = {}) {
  assertMysql();
  const id = requirePositiveInt(resellerId, 'Reseller ID');
  const shop = String(shopName || '').trim().slice(0, 120);
  if (!shop) throw new ValidationError('দোকান বা পেজের নাম দিন।');
  const logo = String(logoUrl || '').trim();
  if (logo && !(/^\/uploads\/[a-zA-Z0-9_./-]+$/.test(logo) && !logo.includes('..'))) throw new ValidationError('লোগো ছবি সঠিক নয়।');
  return withTransaction(async (tx) => {
    const before = await tx.queryOne('SELECT id,shop_name,logo_url,branding_status FROM resellers WHERE id=? AND status=1 FOR UPDATE', [id]);
    if (!before) throw new NotFoundError('Reseller account not found.');
    const nextLogo = logo || before.logo_url || '';
    await tx.execute("UPDATE resellers SET shop_name=?,logo_url=?,branding_status='pending',branding_review_note='' WHERE id=?", [shop, nextLogo, id]);
    await tx.execute(
      "INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,before_json,after_json) VALUES('reseller',?,'reseller.branding.submitted','reseller',?,?,?)",
      [id, String(id), JSON.stringify({ shop_name: before.shop_name, logo_url: before.logo_url, status: before.branding_status }), JSON.stringify({ shop_name: shop, logo_url: nextLogo, status: 'pending' })]
    );
    return { id, shop_name: shop, logo_url: nextLogo, branding_status: 'pending' };
  });
}

module.exports = { submitBranding,
  createDepositRequest, createRegFeePayment,
  authenticate,
  register,
  findReferrerId,
  countReferred,
  getProfile,
  updateProfile,
  getDashboardSummary,
  listOrders,
  getOrderDetails,
  listTransactions,
  listPublicProducts,
  pagination,
};
