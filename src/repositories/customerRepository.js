'use strict';

const bcrypt = require('bcryptjs');
const { env } = require('../config/env');
const { getPool, createQueryClient, withTransaction } = require('../db/mysqlPool');
const { ValidationError, ConflictError, NotFoundError } = require('../utils/errors');
const { requirePositiveInt } = require('../utils/validator');
const { withVisiblePhone } = require('../utils/socialPhone');

function normalizeBdPhone(value) {
  let digits = String(value || '').trim().replace(/[\s()-]/g, '');
  if (digits.startsWith('+880')) digits = `0${digits.slice(4)}`;
  else if (digits.startsWith('880')) digits = `0${digits.slice(3)}`;
  if (!/^01[3-9]\d{8}$/.test(digits)) throw new ValidationError('Enter a valid Bangladesh mobile number.');
  return digits;
}
function validatePassword(value) {
  const password = String(value || '');
  if (password.length < 10 || password.length > 72) throw new ValidationError('Password must contain 10–72 characters.');
  return password;
}
function mysqlClient() {
  if (env.db.client !== 'mysql') throw new Error('Customer account functions require the MySQL production adapter.');
  return createQueryClient(getPool());
}
async function registerCustomer({ name, phone, password, email = '', policyVersion = '', orderInvoice = '', evidence = {} }) {
  const cleanName = String(name || '').trim();
  if (cleanName.length < 2 || cleanName.length > 191) throw new ValidationError('Name must contain 2–191 characters.');
  const cleanPhone = normalizeBdPhone(phone);
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (cleanEmail && (cleanEmail.length > 191 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail))) throw new ValidationError('Enter a valid email address of at most 191 characters.');
  const hash = await bcrypt.hash(validatePassword(password), 12);
  try {
    return await withTransaction(async (tx) => {
      // An account without a password was created automatically (first order or counter sale).
      const unclaimed = await tx.queryOne("SELECT id,password_hash,status,is_blocked FROM customers WHERE phone=? FOR UPDATE", [cleanPhone]);
      let id;
      if (unclaimed && unclaimed.password_hash === '' && Number(unclaimed.status) === 1 && Number(unclaimed.is_blocked) !== 1) {
        id = Number(unclaimed.id);
        await claimUnusedAccountTx(tx, id, String(orderInvoice || '').trim().toUpperCase(), evidence);
        await tx.execute('UPDATE customers SET name=?, email=?, password_hash=? WHERE id=?', [cleanName, cleanEmail || null, hash, id]);
      } else {
        const result = await tx.execute(
          'INSERT INTO `customers` (`name`, `phone`, `email`, `password_hash`) VALUES (?, ?, ?, ?)',
          [cleanName, cleanPhone, cleanEmail || null, hash]
        );
        id = result.insertId;
      }
      if (policyVersion) {
        const policy = await tx.queryOne("SELECT version FROM privacy_policy_versions WHERE version=? AND status='published' FOR UPDATE", [String(policyVersion)]);
        if (!policy) throw new ConflictError('The privacy notice changed. Reload the registration form and review the current version.');
        await tx.execute('INSERT INTO customer_policy_acceptances(customer_id,policy_version,source,evidence_json) VALUES(?,?,?,?)', [id, policy.version, 'registration', JSON.stringify({ accepted: true, ip: String(evidence.ip || '').slice(0,64), userAgent: String(evidence.userAgent || '').slice(0,255) })]);
        await tx.execute("INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,after_json,ip_address,user_agent) VALUES('customer',?,'privacy.policy.accepted','customer_policy_acceptance',?,?,?,?)", [id, String(id), JSON.stringify({ policy_version: policy.version, source: 'registration' }), String(evidence.ip || '').slice(0,64), String(evidence.userAgent || '').slice(0,255)]);
      }
      await tx.execute("INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,after_json,ip_address,user_agent) VALUES('customer',?,'customer.account.registered','customer',?,?,?,?)", [id, String(id), JSON.stringify({ account_created: true, policy_accepted: Boolean(policyVersion) }), String(evidence.ip || '').slice(0,64), String(evidence.userAgent || '').slice(0,255)]);
      return { id, name: cleanName, phone: cleanPhone };
    });
  } catch (err) {
    if (err.code === 'DB_DUPLICATE_ENTRY') throw new ConflictError('An account already exists for this phone number.');
    throw err;
  }
}
// Old orders stay on the account only when the person proves they hold one of its order numbers.
// Otherwise they are detached (kept as guest orders), so knowing a phone number never reveals history.
async function claimUnusedAccountTx(tx, customerId, orderInvoice, evidence = {}) {
  if (orderInvoice) {
    const owned = await tx.queryOne('SELECT id FROM orders WHERE customer_id=? AND invoice_no=?', [customerId, orderInvoice]);
    if (!owned) throw new ValidationError('এই অর্ডার নম্বরটি এই মোবাইল নম্বরের সাথে মেলেনি। নম্বরটি আবার দেখুন, অথবা ঘরটি খালি রাখুন।');
    return;
  }
  const wallet = await tx.queryOne('SELECT balance_paisa,points_balance FROM customer_wallets WHERE customer_id=? FOR UPDATE', [customerId]);
  if (wallet && (Number(wallet.balance_paisa) > 0 || Number(wallet.points_balance) > 0)) {
    throw new ValidationError('এই মোবাইল নম্বরে ওয়ালেট ব্যালেন্স আছে। অ্যাকাউন্ট চালু করতে আগের যেকোনো একটি অর্ডার নম্বর দিন।');
  }
  const detached = await tx.execute('UPDATE orders SET customer_id=NULL WHERE customer_id=?', [customerId]);
  await tx.execute("UPDATE customers SET total_orders=0, address=NULL, district='' WHERE id=?", [customerId]);
  await tx.execute("INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,after_json,ip_address,user_agent) VALUES('customer',?,'customer.account.claimed_without_order','customer',?,?,?,?)", [customerId, String(customerId), JSON.stringify({ detached_orders: Number(detached?.affectedRows || 0) }), String(evidence.ip || '').slice(0,64), String(evidence.userAgent || '').slice(0,255)]);
}
// True while the account made by this exact order still has no password and holds nothing else.
// An account created by a first order has no password until its owner chooses one.
async function getPasswordlessAccount(customerId, db = null) {
  const q = db || mysqlClient();
  const row = await q.queryOne("SELECT id,name,phone FROM customers WHERE id=? AND password_hash='' AND phone NOT LIKE 'social-%' AND status=1 AND is_blocked=0", [requirePositiveInt(customerId, 'customer ID')]);
  return row ? { id: Number(row.id), name: row.name, phone: row.phone } : null;
}
async function setInitialPassword(customerId, { password, confirmation, policyVersion = '', evidence = {} } = {}) {
  const clean = validatePassword(password);
  if (clean !== String(confirmation || '')) throw new ValidationError('The two passwords do not match.');
  const hash = await bcrypt.hash(clean, 12);
  return withTransaction(async (tx) => {
    await tx.queryOne('SELECT id FROM customers WHERE id=? FOR UPDATE', [requirePositiveInt(customerId, 'customer ID')]);
    const account = await getPasswordlessAccount(customerId, tx);
    if (!account) throw new ConflictError('A password is already set for this account.');
    await tx.execute("UPDATE customers SET password_hash=? WHERE id=? AND password_hash=''", [hash, account.id]);
    if (policyVersion) {
      const policy = await tx.queryOne("SELECT version FROM privacy_policy_versions WHERE version=? AND status='published' FOR UPDATE", [String(policyVersion)]);
      if (!policy) throw new ConflictError('The privacy notice changed. Reload the page and review the current version.');
      await tx.execute('INSERT INTO customer_policy_acceptances(customer_id,policy_version,source,evidence_json) VALUES(?,?,?,?)', [account.id, policy.version, 'registration', JSON.stringify({ accepted: true, ip: String(evidence.ip || '').slice(0,64), userAgent: String(evidence.userAgent || '').slice(0,255) })]);
    }
    await tx.execute("INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,after_json,ip_address,user_agent) VALUES('customer',?,'customer.account.password_set_after_order','customer',?,?,?,?)", [account.id, String(account.id), JSON.stringify({ password_set: true }), String(evidence.ip || '').slice(0,64), String(evidence.userAgent || '').slice(0,255)]);
    return account;
  });
}
// SMS recovery uses a short code that people can type, so it is limited three ways: it expires in
// 10 minutes, one account gets at most 3 codes an hour, and a number gets at most 10 tries an hour.
const OTP_MINUTES = 10;
const OTP_MAX_PER_HOUR = 3;
const OTP_MAX_TRIES_PER_HOUR = 10;
const phoneOtpHash = (customerId, code) => require('node:crypto').createHmac('sha256', env.sessionSecret).update(`recovery-otp:${customerId}:${code}`).digest('hex');

async function issueCustomerRecovery(identifier, channel, deliver, { pool = null } = {}) {
  if (!['email','phone'].includes(channel) || typeof deliver !== 'function') throw new ValidationError('A verified recovery channel and configured delivery provider are required.');
  const key = String(identifier || '').trim();
  if (!key || key.length > 191) return { accepted: true };
  let match;
  try {
    match = channel === 'phone' ? normalizeBdPhone(key) : key.toLowerCase();
  } catch (_e) {
    return { accepted: true };
  }
  if (channel === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(match)) return { accepted: true };
  const crypto = require('node:crypto');
  const minutes = channel === 'phone' ? OTP_MINUTES : 20;
  let issue = null;
  await withTransaction(async (tx) => {
    const verifiedColumn = channel === 'email' ? 'email_verified_at' : 'phone_verified_at';
    const proof = channel === 'email' ? `AND ${verifiedColumn} IS NOT NULL` : '';
    const customer = await tx.queryOne(`SELECT id,${channel} AS destination FROM customers WHERE ${channel}=? ${proof} AND status=1 AND is_blocked=0 LIMIT 1 FOR UPDATE`, [match]);
    if (!customer) return;
    let token; let tokenHash;
    if (channel === 'phone') {
      const recent = await tx.queryOne("SELECT COUNT(*) AS n FROM customer_recovery_tokens WHERE customer_id=? AND channel='phone' AND created_at>DATE_SUB(CURRENT_TIMESTAMP,INTERVAL 1 HOUR)", [customer.id]);
      if (Number(recent?.n || 0) >= OTP_MAX_PER_HOUR) return;
      // Only the newest code works.
      await tx.execute("UPDATE customer_recovery_tokens SET revoked_at=CURRENT_TIMESTAMP WHERE customer_id=? AND channel='phone' AND consumed_at IS NULL AND revoked_at IS NULL", [customer.id]);
      for (let attempt = 0; attempt < 5 && !tokenHash; attempt++) {
        const code = String(crypto.randomInt(100000, 1000000));
        const hashed = phoneOtpHash(customer.id, code);
        if (!await tx.queryOne('SELECT id FROM customer_recovery_tokens WHERE token_hash=?', [hashed])) { token = code; tokenHash = hashed; }
      }
      if (!tokenHash) return;
    } else {
      token = crypto.randomBytes(32).toString('base64url');
      tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    }
    const result = await tx.execute(`INSERT INTO customer_recovery_tokens(customer_id,channel,token_hash,expires_at) VALUES(?,?,?,DATE_ADD(CURRENT_TIMESTAMP,INTERVAL ${minutes} MINUTE))`,[customer.id,channel,tokenHash]);
    await tx.execute("INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,after_json) VALUES('system',?,'customer.recovery.issued','customer_recovery_token',?,?)",[customer.id,String(result.insertId),JSON.stringify({channel,expires_minutes:minutes})]);
    issue = { id:result.insertId,customerId:Number(customer.id),destination:customer.destination,token };
  },{pool});
  if (!issue) return { accepted:true };
  try { await deliver({ channel, destination:issue.destination, token:issue.token, expiresInSeconds:minutes * 60 }); }
  catch (_error) {
    const db=createQueryClient(pool||getPool());
    await db.execute('UPDATE customer_recovery_tokens SET revoked_at=CURRENT_TIMESTAMP WHERE id=? AND consumed_at IS NULL',[issue.id]);
    return { accepted:true };
  }
  return { accepted:true };
}
// Sets the new password for a locked, still-usable recovery row. Runs inside the caller's transaction.
async function finishRecoveryTx(tx, row, passwordHash) {
  if(!row||row.consumed_at||row.revoked_at||new Date(row.expires_at).getTime()<=Date.now())throw new ValidationError('Recovery link is invalid or expired.');
  const customer=await tx.queryOne('SELECT id FROM customers WHERE id=? AND status=1 AND is_blocked=0 FOR UPDATE',[row.customer_id]);
  if(!customer)throw new ValidationError('Recovery link is invalid or expired.');
  await tx.execute('UPDATE customers SET password_hash=? WHERE id=?',[passwordHash,row.customer_id]);
  await require('./customerSocialRepository').removeAllTx(tx,row.customer_id);
  if(row.channel==='phone')await tx.execute('UPDATE customers SET phone_verified_at=COALESCE(phone_verified_at,UTC_TIMESTAMP()) WHERE id=?',[row.customer_id]);
  await tx.execute('UPDATE customer_recovery_tokens SET consumed_at=CURRENT_TIMESTAMP WHERE id=?',[row.id]);
  await tx.execute('UPDATE customer_recovery_tokens SET revoked_at=CURRENT_TIMESTAMP WHERE customer_id=? AND id<>? AND consumed_at IS NULL AND revoked_at IS NULL',[row.customer_id,row.id]);
  await tx.execute("DELETE FROM web_sessions WHERE actor_type='customer' AND actor_id=?",[row.customer_id]);
  await tx.execute("INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,after_json) VALUES('customer',?,'customer.recovery.completed','customer',?,?)",[row.customer_id,String(row.customer_id),JSON.stringify({password_changed:true,active_sessions_revoked:true})]);
  return {customerId:Number(row.customer_id)};
}
async function consumeCustomerRecoveryToken(token, password, { pool = null } = {}) {
  const raw=String(token||'');
  if(!raw||raw.length>160)throw new ValidationError('Recovery link is invalid or expired.');
  const tokenHash=require('node:crypto').createHash('sha256').update(raw).digest('hex');
  const passwordHash=await bcrypt.hash(validatePassword(password),12);
  return withTransaction(async tx=>{
    const row=await tx.queryOne('SELECT id,customer_id,channel,expires_at,consumed_at,revoked_at FROM customer_recovery_tokens WHERE token_hash=? FOR UPDATE',[tokenHash]);
    return finishRecoveryTx(tx,row,passwordHash);
  },{pool});
}
async function consumeCustomerPhoneOtp(phone, code, password, { pool = null, consume = require('./loginRateLimitRepository').consumeLoginBucket } = {}) {
  const invalid = () => new ValidationError('Recovery link is invalid or expired.');
  const digits = String(code || '').trim();
  let clean;
  try { clean = normalizeBdPhone(phone); } catch (_error) { throw invalid(); }
  if (!/^\d{6}$/.test(digits)) throw invalid();
  const passwordHash = await bcrypt.hash(validatePassword(password), 12);
  const outcome = await consume({ bucketKey: `customer-recovery-otp:${require('node:crypto').createHash('sha256').update(clean).digest('hex')}`, max: OTP_MAX_TRIES_PER_HOUR, windowMs: 60 * 60 * 1000 });
  if (!outcome.allowed) throw new ValidationError('Too many wrong codes. Wait one hour, then ask for a new code.');
  return withTransaction(async tx => {
    const customer = await tx.queryOne('SELECT id FROM customers WHERE phone=? AND status=1 AND is_blocked=0 LIMIT 1', [clean]);
    if (!customer) throw invalid();
    const row = await tx.queryOne("SELECT id,customer_id,channel,expires_at,consumed_at,revoked_at FROM customer_recovery_tokens WHERE token_hash=? AND customer_id=? AND channel='phone' FOR UPDATE", [phoneOtpHash(customer.id, digits), customer.id]);
    return finishRecoveryTx(tx, row, passwordHash);
  }, { pool });
}
// A stable throwaway hash so a login attempt on an unknown phone still runs one bcrypt compare.
// Without it, missing accounts return instantly and the response time reveals which phone numbers
// have an account (an enumeration oracle). Mirrors the admin login's DUMMY_BCRYPT_HASH.
const DUMMY_BCRYPT_HASH = bcrypt.hashSync(require('crypto').randomBytes(16).toString('hex'), 12);
async function authenticateCustomer(phone, password) {
  const cleanPhone = normalizeBdPhone(phone);
  const user = await mysqlClient().queryOne('SELECT `id`, `name`, `phone`, `password_hash` FROM `customers` WHERE `phone` = ? AND `status` = 1 AND `is_blocked` = 0 LIMIT 1', [cleanPhone]);
  const matches = await bcrypt.compare(String(password || ''), (user && user.password_hash) || DUMMY_BCRYPT_HASH);
  if (!user || !matches) return null;
  return { id: user.id, name: user.name, phone: user.phone };
}
async function getProfile(customerId) {
  const id = requirePositiveInt(customerId, 'customer ID');
  const profile = await mysqlClient().queryOne('SELECT `id`, `name`, `phone`, `email`, `created_at` FROM `customers` WHERE `id` = ? AND `status` = 1 AND `is_blocked` = 0 LIMIT 1', [id]);
  if (!profile) throw new NotFoundError('Customer account not found.');
  return withVisiblePhone(profile);
}
async function updateProfile(customerId, input = {}, evidence = {}) {
  const owner = requirePositiveInt(customerId, 'customer ID');
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ValidationError('Enter valid profile details.');
  const name = String(input.name || '').trim();
  const email = String(input.email || '').trim().toLowerCase();
  if (name.length < 2 || name.length > 191) throw new ValidationError('Name must contain 2–191 characters.');
  if (email && (email.length > 191 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) throw new ValidationError('Enter a valid email address of at most 191 characters.');
  return withTransaction(async (tx) => {
    const customer = await tx.queryOne('SELECT id,name,email,password_hash,status,is_blocked FROM customers WHERE id=? FOR UPDATE', [owner]);
    if (!customer || Number(customer.status) !== 1 || Number(customer.is_blocked) === 1) throw new NotFoundError('Customer account not found.');
    if (!await bcrypt.compare(String(input.current_password || ''), customer.password_hash || '')) throw new ValidationError('Current password is incorrect.');
    await tx.execute('UPDATE customers SET name=?,email=? WHERE id=?', [name, email || null, owner]);
    await tx.execute("INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,before_json,after_json,ip_address,user_agent) VALUES('customer',?,'customer.profile.updated','customer',?,?,?, ?,?)", [owner, String(owner), JSON.stringify({ name: customer.name, email: customer.email || '' }), JSON.stringify({ name, email, phone_unchanged: true }), String(evidence.ip || '').slice(0,64), String(evidence.userAgent || '').slice(0,255)]);
    return { id: owner, name, email };
  });
}
async function changePassword(customerId, input = {}, sessionId, evidence = {}) {
  const owner = requirePositiveInt(customerId, 'customer ID');
  const currentPassword = String(input.current_password || '');
  const newPassword = validatePassword(input.new_password);
  if (!sessionId || String(sessionId).length > 128) throw new ValidationError('The active session is invalid. Sign in again.');
  const newHash = await bcrypt.hash(newPassword, 12);
  return withTransaction(async (tx) => {
    const customer = await tx.queryOne('SELECT id,password_hash,status,is_blocked FROM customers WHERE id=? FOR UPDATE', [owner]);
    if (!customer || Number(customer.status) !== 1 || Number(customer.is_blocked) === 1) throw new NotFoundError('Customer account not found.');
    if (!await bcrypt.compare(currentPassword, customer.password_hash || '')) throw new ValidationError('Current password is incorrect.');
    await tx.execute('UPDATE customers SET password_hash=? WHERE id=?', [newHash, owner]);
    const revoked = await tx.execute("DELETE FROM web_sessions WHERE actor_type='customer' AND actor_id=? AND sid<>?", [owner, String(sessionId)]);
    await tx.execute("INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,after_json,ip_address,user_agent) VALUES('customer',?,'customer.password.changed','customer',?,?,?,?)", [owner, String(owner), JSON.stringify({ password_changed: true, other_sessions_revoked: Number(revoked.affectedRows || 0) }), String(evidence.ip || '').slice(0,64), String(evidence.userAgent || '').slice(0,255)]);
    return { customerId: owner, revokedSessions: Number(revoked.affectedRows || 0) };
  });
}
async function listAddresses(customerId) {
  const id = requirePositiveInt(customerId, 'customer ID');
  return mysqlClient().queryAll('SELECT `id`, `label`, `recipient_name`, `recipient_phone`, `division`, `district`, `upazila`, `street_address`, `is_default` FROM `customer_addresses` WHERE `customer_id` = ? ORDER BY `is_default` DESC, `id` DESC', [id]);
}
async function listOrders(customerId, requestedPage = 1) {
  const id = requirePositiveInt(customerId, 'customer ID');
  const pageNumber = Number(requestedPage);
  if (!Number.isSafeInteger(pageNumber) || pageNumber < 1) throw new ValidationError('Order history page must be a positive whole number.');
  const db = mysqlClient();
  const count = await db.queryOne('SELECT COUNT(*) AS `total` FROM `orders` WHERE `customer_id` = ?', [id]);
  const total = Number(count?.total || 0);
  const perPage = 20;
  const totalPages = Math.max(1, Math.ceil(total / perPage));
  const page = Math.min(pageNumber, totalPages);
  const offset = (page - 1) * perPage;
  const orders = await db.queryAll(
    `SELECT o.id, o.invoice_no, o.order_status, o.payment_status, o.total_paisa, o.fulfilment_type, o.created_at,
            (SELECT COALESCE(SUM(i.qty), 0) FROM order_items i WHERE i.order_id = o.id) AS item_quantity
     FROM orders o WHERE o.customer_id = ? ORDER BY o.created_at DESC, o.id DESC LIMIT ? OFFSET ?`,
    [id, perPage, offset]
  );
  return { orders, page, perPage, total, totalPages };
}
async function getOrderDetails(customerId, orderId) {
  const ownerId = requirePositiveInt(customerId, 'customer ID');
  const id = requirePositiveInt(orderId, 'order ID');
  const db = mysqlClient();
  const order = await db.queryOne(
    `SELECT id, invoice_no, order_status, payment_status, payment_method, customer_name, customer_phone,
            shipping_address, division, district, upazila, shipping_zone, courier_code, courier_tracking_id,
            subtotal_paisa, discount_paisa, shipping_paisa, total_paisa, paid_paisa, cod_due_paisa, fulfilment_type, created_at
     FROM orders WHERE id = ? AND customer_id = ? LIMIT 1`,
    [id, ownerId]
  );
  if (!order) throw new NotFoundError('Order not found.');
  const items = await db.queryAll(
    `SELECT oi.id, oi.product_name, oi.qty, oi.unit_price_paisa, oi.line_total_paisa, oi.size_label, oi.color_label,
            COALESCE(oi.is_returnable, p.is_returnable, 0) AS is_returnable
     FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id WHERE oi.order_id = ? ORDER BY oi.id`,
    [id]
  );
  const shipments = await db.queryAll(
    `SELECT fs.id, fs.courier_code, fs.tracking_id, fs.external_consignment_id, fs.status AS delivery_status,
            fs.booking_status, fs.picked_up_at, fs.delivered_at,
            ca.name AS courier_name
     FROM vendor_sub_orders vso
     JOIN fulfillment_shipments fs ON fs.vendor_sub_order_id = vso.id
     LEFT JOIN courier_apis ca ON ca.code = fs.courier_code
     WHERE vso.order_id = ?
     ORDER BY fs.id ASC`,
    [id]
  );
  return { order, items, shipments };
}
function normalizeAddressInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ValidationError('Enter a valid address.');
  const fields = ['label', 'recipient_name', 'recipient_phone', 'division', 'district', 'upazila', 'street_address'];
  const values = Object.fromEntries(fields.map((key) => {
    const raw = input[key];
    if (raw !== undefined && raw !== null && typeof raw !== 'string') throw new ValidationError('Address fields must be text.');
    return [key, String(raw || '').trim()];
  }));
  if (!values.recipient_name || values.recipient_name.length > 191 || !values.street_address || values.street_address.length > 2000 || !values.division || !values.district) throw new ValidationError('Recipient, division, district and street address are required.');
  values.recipient_phone = normalizeBdPhone(values.recipient_phone);
  if (values.label.length > 64 || values.division.length > 80 || values.district.length > 80 || values.upazila.length > 80) throw new ValidationError('Address fields exceed their allowed length.');
  return { values, isDefault: input.is_default === '1' || input.is_default === true, fields };
}
async function saveAddress(customerId, input, evidence = {}) {
  const normalized = normalizeAddressInput(input);
  const { values, fields } = normalized;
  let isDefault = normalized.isDefault;
  const owner = requirePositiveInt(customerId, 'customer ID');
  return withTransaction(async (tx) => {
    const customer = await tx.queryOne('SELECT `id` FROM `customers` WHERE `id` = ? FOR UPDATE', [owner]);
    if (!customer) throw new NotFoundError('Customer account not found.');
    const currentDefault = await tx.queryOne('SELECT id FROM customer_addresses WHERE customer_id=? AND is_default=1 LIMIT 1 FOR UPDATE', [owner]);
    if (isDefault || !currentDefault) isDefault = true;
    if (isDefault) await tx.execute('UPDATE `customer_addresses` SET `is_default` = 0 WHERE `customer_id` = ?', [owner]);
    const result = await tx.execute('INSERT INTO `customer_addresses` (`customer_id`, `label`, `recipient_name`, `recipient_phone`, `division`, `district`, `upazila`, `street_address`, `is_default`) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [owner, values.label || 'Home', values.recipient_name, values.recipient_phone, values.division, values.district, values.upazila, values.street_address, isDefault ? 1 : 0]);
    await tx.execute("INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,after_json,ip_address,user_agent) VALUES('customer',?,'customer.address.created','customer_address',?,?,?,?)", [owner, String(result.insertId), JSON.stringify({ changed_fields: fields, is_default: isDefault }), String(evidence.ip || '').slice(0,64), String(evidence.userAgent || '').slice(0,255)]);
    return Number(result.insertId);
  });
}
async function updateAddress(customerId, addressId, input, evidence = {}) {
  const { values, isDefault, fields } = normalizeAddressInput(input);
  const owner = requirePositiveInt(customerId, 'customer ID');
  const id = requirePositiveInt(addressId, 'address ID');
  return withTransaction(async (tx) => {
    const customer = await tx.queryOne('SELECT id FROM customers WHERE id=? FOR UPDATE', [owner]);
    if (!customer) throw new NotFoundError('Customer account not found.');
    const prior = await tx.queryOne('SELECT id,is_default FROM customer_addresses WHERE id=? AND customer_id=? FOR UPDATE', [id, owner]);
    if (!prior) throw new NotFoundError('Address not found.');
    if (isDefault) await tx.execute('UPDATE customer_addresses SET is_default=0 WHERE customer_id=?', [owner]);
    await tx.execute('UPDATE customer_addresses SET label=?,recipient_name=?,recipient_phone=?,division=?,district=?,upazila=?,street_address=?,is_default=? WHERE id=? AND customer_id=?', [values.label || 'Home', values.recipient_name, values.recipient_phone, values.division, values.district, values.upazila, values.street_address, isDefault ? 1 : 0, id, owner]);
    await tx.execute("INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,before_json,after_json,ip_address,user_agent) VALUES('customer',?,'customer.address.updated','customer_address',?,?,?,?,?)", [owner, String(id), JSON.stringify({ is_default: Boolean(prior.is_default) }), JSON.stringify({ changed_fields: fields, is_default: isDefault }), String(evidence.ip || '').slice(0,64), String(evidence.userAgent || '').slice(0,255)]);
    return id;
  });
}
async function setDefaultAddress(customerId, addressId, evidence = {}) {
  const owner = requirePositiveInt(customerId, 'customer ID');
  const id = requirePositiveInt(addressId, 'address ID');
  return withTransaction(async (tx) => {
    const customer = await tx.queryOne('SELECT id FROM customers WHERE id=? FOR UPDATE', [owner]);
    if (!customer) throw new NotFoundError('Customer account not found.');
    const address = await tx.queryOne('SELECT id,is_default FROM customer_addresses WHERE id=? AND customer_id=? FOR UPDATE', [id, owner]);
    if (!address) throw new NotFoundError('Address not found.');
    if (Number(address.is_default) === 1) return id;
    await tx.execute('UPDATE customer_addresses SET is_default=0 WHERE customer_id=?', [owner]);
    await tx.execute('UPDATE customer_addresses SET is_default=1 WHERE id=? AND customer_id=?', [id, owner]);
    await tx.execute("INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,after_json,ip_address,user_agent) VALUES('customer',?,'customer.address.default_changed','customer_address',?,?,?,?)", [owner, String(id), JSON.stringify({ is_default: true }), String(evidence.ip || '').slice(0,64), String(evidence.userAgent || '').slice(0,255)]);
    return id;
  });
}
async function getAddressForCheckout(customerId, addressId) {
  const owner = requirePositiveInt(customerId, 'customer ID');
  const id = requirePositiveInt(addressId, 'address ID');
  return mysqlClient().queryOne('SELECT id,label,recipient_name,recipient_phone,division,district,upazila,street_address,is_default FROM customer_addresses WHERE id=? AND customer_id=? LIMIT 1', [id, owner]);
}
async function deleteAddress(customerId, addressId, evidence = {}) {
  const owner = requirePositiveInt(customerId, 'customer ID');
  const id = requirePositiveInt(addressId, 'address ID');
  return withTransaction(async (tx) => {
    const customer = await tx.queryOne('SELECT id FROM customers WHERE id=? FOR UPDATE', [owner]);
    if (!customer) throw new NotFoundError('Customer account not found.');
    const address = await tx.queryOne('SELECT id,is_default FROM customer_addresses WHERE id=? AND customer_id=? FOR UPDATE', [id, owner]);
    if (!address) throw new NotFoundError('Address not found.');
    await tx.execute('DELETE FROM customer_addresses WHERE id=? AND customer_id=?', [id, owner]);
    let promotedAddressId = null;
    if (Number(address.is_default) === 1) {
      const next = await tx.queryOne('SELECT id FROM customer_addresses WHERE customer_id=? ORDER BY id ASC LIMIT 1 FOR UPDATE', [owner]);
      if (next) {
        promotedAddressId = Number(next.id);
        await tx.execute('UPDATE customer_addresses SET is_default=1 WHERE id=? AND customer_id=?', [promotedAddressId, owner]);
      }
    }
    await tx.execute("INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,before_json,after_json,ip_address,user_agent) VALUES('customer',?,'customer.address.deleted','customer_address',?,?,?,?,?)", [owner, String(id), JSON.stringify({ is_default: Boolean(address.is_default) }), JSON.stringify({ promoted_address_id: promotedAddressId }), String(evidence.ip || '').slice(0,64), String(evidence.userAgent || '').slice(0,255)]);
  });
}
async function getOrderSelfServiceDetails(customerId, orderId) {
  const owner = requirePositiveInt(customerId, 'customer ID');
  const id = requirePositiveInt(orderId, 'order ID');
  const details = await getOrderDetails(owner, id); // verifies ownership before any related-data read
  const db = mysqlClient();
  const [statusHistory, tracking, cancellations, returns, refundRows] = await Promise.all([
    db.queryAll('SELECT h.to_status,h.created_at FROM order_status_history h JOIN orders o ON o.id=h.order_id WHERE h.order_id=? AND o.customer_id=? ORDER BY h.id ASC LIMIT 100', [id, owner]),
    db.queryAll('SELECT s.courier_code,s.consignment_id,s.tracking_code,s.courier_status,s.created_at,s.updated_at FROM courier_shipments s JOIN orders o ON o.id=s.order_id WHERE s.order_id=? AND o.customer_id=? AND s.is_active=1 ORDER BY s.updated_at DESC,s.id DESC LIMIT 5', [id, owner]),
    db.queryAll('SELECT id,status,reason,created_at FROM order_cancellation_requests WHERE order_id=? AND customer_id=? ORDER BY id DESC LIMIT 10', [id, owner]),
    db.queryAll('SELECT id,claim_type,status,reason,decision_note,evidence_path,pickup_method,pickup_courier,pickup_tracking,fee_payer,pickup_cost_paisa,created_at,updated_at FROM customer_return_requests WHERE order_id=? AND customer_id=? ORDER BY id DESC LIMIT 20', [id, owner]),
    db.queryAll('SELECT r.id,r.amount_paisa,r.reason,r.status,r.method,r.created_at FROM refunds r JOIN orders o ON o.id=r.order_id WHERE r.order_id=? AND o.customer_id=? ORDER BY r.id DESC LIMIT 20', [id, owner]),
  ]);
  const [returnEvents, refundEvents] = await Promise.all([
    db.queryAll('SELECT e.return_request_id,e.from_status,e.to_status,e.created_at FROM customer_return_events e JOIN customer_return_requests r ON r.id=e.return_request_id WHERE r.order_id=? AND r.customer_id=? AND e.to_status<>? ORDER BY e.id ASC LIMIT 100', [id, owner, 'partner_waived']),
    db.queryAll('SELECT h.refund_id,h.from_status,h.to_status,h.created_at FROM refund_status_history h JOIN refunds r ON r.id=h.refund_id JOIN orders o ON o.id=r.order_id WHERE o.id=? AND o.customer_id=? ORDER BY h.id ASC LIMIT 100', [id, owner]),
  ]);
  return { ...details, statusHistory, tracking, cancellations, returns, returnEvents, refunds: refundRows, refundEvents };
}
async function getReturnEvidence(customerId, returnId) {
  const owner = requirePositiveInt(customerId, 'customer ID');
  const id = requirePositiveInt(returnId, 'return ID');
  return mysqlClient().queryOne('SELECT r.id,r.evidence_path FROM customer_return_requests r WHERE r.id=? AND r.customer_id=? LIMIT 1', [id, owner]);
}

function normalizeCartLines(sessionCart, { additive = false } = {}) {
  if (!Array.isArray(sessionCart)) return [];
  const normalized = new Map();
  for (const item of sessionCart) {
    const productId = Number(item.product_id || item.productId || item.id);
    const variantId = Number(item.variant_id || item.variantId) || null;
    const quantity = Number(item.qty || item.quantity);
    if (!Number.isSafeInteger(productId) || productId < 1 || variantId !== null && (!Number.isSafeInteger(variantId) || variantId < 1) || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 99) continue;
    const key = `${productId}:${variantId || 0}`;
    const previous = normalized.get(key)?.quantity || 0;
    normalized.set(key, { productId, variantId, quantity: Math.min(99, quantity + (additive ? previous : 0)) });
  }
  return [...normalized.values()];
}
async function lockCustomerCart(tx, customerId) {
  const customer = await tx.queryOne('SELECT `id` FROM `customers` WHERE `id`=? FOR UPDATE', [customerId]);
  if (!customer) throw new NotFoundError('Customer not found.');
}
async function mergeCart(customerId, sessionCart) {
  const normalized = normalizeCartLines(sessionCart, { additive: true });
  await withTransaction(async (tx) => {
    await lockCustomerCart(tx, customerId);
    for (const item of normalized) {
      const product = await tx.queryOne('SELECT `id` FROM `products` WHERE `id` = ? AND `status` = 1 AND `is_archived` = 0 LIMIT 1', [item.productId]);
      if (!product) continue;
      if (item.variantId) {
        const variant = await tx.queryOne('SELECT `id` FROM `product_variants` WHERE `id` = ? AND `product_id` = ? AND `status` = 1 LIMIT 1', [item.variantId, item.productId]);
        if (!variant) continue;
      }
      await tx.execute('INSERT INTO `customer_cart_items` (`customer_id`, `product_id`, `variant_id`, `quantity`) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE `quantity` = LEAST(99, `quantity` + VALUES(`quantity`))', [customerId, item.productId, item.variantId, item.quantity]);
    }
  });
}
async function listCart(customerId, locale = 'bn') {
  const rows = await mysqlClient().queryAll('SELECT c.product_id, c.variant_id, c.quantity, p.sku, p.slug, p.name_bn, p.name_en, p.image_url, p.regular_price_paisa, p.sale_price_paisa, p.wholesale_price_paisa, p.wholesale_min_qty, p.is_wholesale, p.approval_status, v.variant_sku, v.size_label, v.color_label, v.price_paisa, v.image_url AS variant_image FROM customer_cart_items c JOIN products p ON p.id=c.product_id LEFT JOIN product_variants v ON v.id=c.variant_id WHERE c.customer_id=? ORDER BY c.id', [customerId]);
  return rows.map((row) => {
    const qty = Number(row.quantity);
    const retailPaisa = Number(row.sale_price_paisa) > 0 ? Number(row.sale_price_paisa) : Number(row.regular_price_paisa);
    const wholesalePaisa = Number(row.wholesale_price_paisa || 0);
    const eligibleWholesale = Number(row.is_wholesale) === 1 && row.approval_status === 'approved' && Number(row.wholesale_min_qty) >= 2 && qty >= Number(row.wholesale_min_qty) && wholesalePaisa > 0 && wholesalePaisa < retailPaisa;
    const unitPaisa = eligibleWholesale ? wholesalePaisa : Number(row.price_paisa) > 0 ? Number(row.price_paisa) : retailPaisa;
    return { key: `saved-${row.product_id}-${row.variant_id || 0}`, product_id: Number(row.product_id), variant_id: row.variant_id == null ? null : Number(row.variant_id), sku: row.variant_sku || row.sku, name: locale === 'en' ? row.name_en || row.name_bn : row.name_bn || row.name_en, slug: row.slug, image: row.variant_image || row.image_url, regular_price: retailPaisa / 100, wholesale_price: wholesalePaisa / 100, wholesale_min_qty: Number(row.wholesale_min_qty || 0), price: unitPaisa / 100, qty, size: row.size_label || '', color: row.color_label || '' };
  });
}
async function addCartLine(customerId, line, maxQuantity = 99) {
  const [item] = normalizeCartLines([line]);
  const maximum = Number(maxQuantity);
  if (!item || !Number.isSafeInteger(maximum) || maximum < 1 || maximum > 99) throw new ValidationError('Invalid cart line or stock limit.');
  return withTransaction(async (tx) => {
    await lockCustomerCart(tx, customerId);
    const product = await tx.queryOne('SELECT `id` FROM `products` WHERE `id`=? AND `status`=1 AND `is_archived`=0 LIMIT 1', [item.productId]);
    if (!product) throw new NotFoundError('Product is no longer available.');
    if (item.variantId) {
      const variant = await tx.queryOne('SELECT `id` FROM `product_variants` WHERE `id`=? AND `product_id`=? AND `status`=1 LIMIT 1', [item.variantId, item.productId]);
      if (!variant) throw new NotFoundError('Product variant is no longer available.');
    }
    await tx.execute('INSERT INTO `customer_cart_items` (`customer_id`,`product_id`,`variant_id`,`quantity`) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE `quantity`=LEAST(?,`quantity`+VALUES(`quantity`))', [customerId, item.productId, item.variantId, item.quantity, maximum]);
    const saved = await tx.queryOne('SELECT `quantity` FROM `customer_cart_items` WHERE `customer_id`=? AND `product_id`=? AND `variant_id` <=> ? LIMIT 1', [customerId, item.productId, item.variantId]);
    return Number(saved?.quantity || 0);
  });
}
function normalizedCartIdentity(line) {
  const quantity = Number(line?.qty ?? line?.quantity);
  const [item] = normalizeCartLines([{ ...line, qty: quantity > 0 ? quantity : 1 }]);
  return item || null;
}
async function setCartLine(customerId, line) {
  const item = normalizedCartIdentity(line);
  const quantity = Number(line?.qty ?? line?.quantity);
  if (!item || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 99) throw new ValidationError('Cart quantity must be a whole number from 1 to 99.');
  await withTransaction(async (tx) => {
    await lockCustomerCart(tx, customerId);
    await tx.execute('UPDATE `customer_cart_items` SET `quantity`=? WHERE `customer_id`=? AND `product_id`=? AND `variant_id` <=> ?', [quantity, customerId, item.productId, item.variantId]);
  });
}
async function removeCartLine(customerId, line) {
  const item = normalizedCartIdentity(line);
  if (!item) return;
  await withTransaction(async (tx) => {
    await lockCustomerCart(tx, customerId);
    await tx.execute('DELETE FROM `customer_cart_items` WHERE `customer_id`=? AND `product_id`=? AND `variant_id` <=> ?', [customerId, item.productId, item.variantId]);
  });
}
async function reconcileCart(customerId, { caps = [], removals = [] } = {}) {
  const normalizedCaps = caps.map((line) => ({ item: normalizedCartIdentity(line), maximum: Number(line.maxQuantity) })).filter(({ item, maximum }) => item && Number.isSafeInteger(maximum) && maximum >= 1 && maximum <= 99);
  const normalizedRemovals = removals.map(normalizedCartIdentity).filter(Boolean);
  await withTransaction(async (tx) => {
    await lockCustomerCart(tx, customerId);
    for (const item of normalizedRemovals) await tx.execute('DELETE FROM `customer_cart_items` WHERE `customer_id`=? AND `product_id`=? AND `variant_id` <=> ?', [customerId, item.productId, item.variantId]);
    for (const { item, maximum } of normalizedCaps) await tx.execute('UPDATE `customer_cart_items` SET `quantity`=LEAST(`quantity`,?) WHERE `customer_id`=? AND `product_id`=? AND `variant_id` <=> ?', [maximum, customerId, item.productId, item.variantId]);
  });
}
async function replaceCart(customerId, sessionCart) {
  const normalized = normalizeCartLines(sessionCart);
  await withTransaction(async (tx) => {
    await lockCustomerCart(tx, customerId);
    await tx.execute('DELETE FROM `customer_cart_items` WHERE `customer_id`=?', [customerId]);
    for (const item of normalized) {
      const product = await tx.queryOne('SELECT `id` FROM `products` WHERE `id`=? AND `status`=1 AND `is_archived`=0 LIMIT 1', [item.productId]);
      if (!product) continue;
      if (item.variantId) {
        const variant = await tx.queryOne('SELECT `id` FROM `product_variants` WHERE `id`=? AND `product_id`=? AND `status`=1 LIMIT 1', [item.variantId, item.productId]);
        if (!variant) continue;
      }
      await tx.execute('INSERT INTO `customer_cart_items` (`customer_id`,`product_id`,`variant_id`,`quantity`) VALUES (?,?,?,?)', [customerId, item.productId, item.variantId, item.quantity]);
    }
  });
}
async function clearCart(customerId) {
  await withTransaction(async (tx) => {
    await lockCustomerCart(tx, customerId);
    await tx.execute('DELETE FROM `customer_cart_items` WHERE `customer_id`=?', [customerId]);
  });
}
module.exports = {
  getPasswordlessAccount,
  setInitialPassword, normalizeBdPhone, validatePassword, registerCustomer, issueCustomerRecovery, consumeCustomerRecoveryToken, consumeCustomerPhoneOtp, authenticateCustomer, getProfile, updateProfile, changePassword, listAddresses, listOrders, getOrderDetails, getOrderSelfServiceDetails, getReturnEvidence, saveAddress, updateAddress, setDefaultAddress, getAddressForCheckout, deleteAddress, mergeCart, listCart, addCartLine, setCartLine, removeCartLine, reconcileCart, replaceCart, clearCart };
