'use strict';

/** Which Google or Facebook sign-in belongs to which customer account. */
const { env } = require('../config/env');
const { getPool, createQueryClient, withTransaction } = require('../db/mysqlPool');
const { ConflictError, NotFoundError } = require('../utils/errors');
const { requirePositiveInt } = require('../utils/validator');
const { newSocialPhone, isSocialPhone, withVisiblePhone } = require('../utils/socialPhone');

const available = () => env.db.client === 'mysql';
const client = () => createQueryClient(getPool());
const PROVIDERS = ['google', 'facebook'];

function checkIdentity(provider, providerUserId) {
  const id = String(providerUserId || '');
  if (!PROVIDERS.includes(provider) || !/^[\x21-\x7e]{1,255}$/.test(id)) throw new ConflictError('This sign-in could not be used.');
  return id;
}

const audit = (tx, customerId, action, provider, evidence) => tx.execute(
  "INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,after_json,ip_address,user_agent) VALUES('customer',?,?,'customer',?,?,?,?)",
  [customerId, action, String(customerId), JSON.stringify({ provider }), String(evidence.ip || '').slice(0, 64), String(evidence.userAgent || '').slice(0, 255)],
);

/** The active customer who joined this sign-in, or null. */
async function findCustomer(provider, providerUserId) {
  const id = checkIdentity(provider, providerUserId);
  const row = await client().queryOne(`SELECT c.id,c.name,c.phone FROM customer_social_logins s JOIN customers c ON c.id=s.customer_id
    WHERE s.provider=? AND s.provider_user_id=? AND c.status=1 AND c.is_blocked=0 AND (c.password_hash<>'' OR c.phone LIKE 'social-%') LIMIT 1`, [provider, id]);
  return row ? withVisiblePhone({ id: row.id, name: row.name, phone: row.phone }) : null;
}

/** The first Google or Facebook sign-in opens an account by itself: no form, number or password. */
async function createAccount(provider, identity, evidence = {}) {
  const id = checkIdentity(provider, identity?.id);
  const given = String(identity.name || '').replace(/\s+/g, ' ').trim().slice(0, 191);
  const name = given.length >= 2 ? given : (provider === 'google' ? 'Google গ্রাহক' : 'Facebook গ্রাহক');
  const email = String(identity.email || '').trim().toLowerCase();
  const cleanEmail = email.length <= 191 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
  try {
    return await withTransaction(async (tx) => {
      // The email is kept for contact only. It is not marked verified and never opens another account.
      const made = await tx.execute("INSERT INTO customers(name,phone,email,password_hash) VALUES(?,?,?,'')", [name, newSocialPhone(), cleanEmail]);
      const customerId = Number(made.insertId);
      await tx.execute('INSERT INTO customer_social_logins(customer_id,provider,provider_user_id) VALUES(?,?,?)', [customerId, provider, id]);
      const policy = await tx.queryOne("SELECT version FROM privacy_policy_versions WHERE status='published' ORDER BY published_at DESC,id DESC LIMIT 1");
      if (policy) {
        await tx.execute('INSERT INTO customer_policy_acceptances(customer_id,policy_version,source,evidence_json) VALUES(?,?,?,?)', [customerId, policy.version, 'social_login', JSON.stringify({ accepted: true, notice: 'shown_under_sign_in_button', ip: String(evidence.ip || '').slice(0, 64), userAgent: String(evidence.userAgent || '').slice(0, 255) })]);
      }
      await audit(tx, customerId, 'customer.social_login.account_created', provider, evidence);
      return { id: customerId, name, phone: '', socialOnly: true };
    });
  } catch (error) {
    if (error.code !== 'DB_DUPLICATE_ENTRY') throw error;
    // Two taps at once: the first made the account. A closed or blocked account stays closed.
    const existing = await findCustomer(provider, id);
    if (existing) return existing;
    throw new ConflictError('This sign-in could not be used.');
  }
}

/** A new Google or Facebook account may be folded into an older one only while it holds no history. */
async function canJoinOlderAccount(customerId, db = null) {
  if (!available() && !db) return false;
  const owner = requirePositiveInt(customerId, 'customer ID');
  const row = await (db || client()).queryOne(`SELECT c.phone,
      (SELECT COUNT(*) FROM orders o WHERE o.customer_id=c.id) AS orders_count,
      (SELECT COUNT(*) FROM customer_wallets w WHERE w.customer_id=c.id AND (w.balance_paisa<>0 OR w.points_balance<>0)) AS wallet_count
    FROM customers c WHERE c.id=?`, [owner]);
  return Boolean(row && isSocialPhone(row.phone) && !Number(row.orders_count) && !Number(row.wallet_count));
}

/**
 * Moves the sign-in from a new Google or Facebook account to the customer's older account.
 * Call only after the older account's password has been checked. Nothing is deleted: the empty
 * new account is switched off.
 */
async function joinOlderAccount(fromId, toId, evidence = {}) {
  const from = requirePositiveInt(fromId, 'customer ID');
  const to = requirePositiveInt(toId, 'customer ID');
  if (from === to) throw new ConflictError('This is already the same account.');
  return withTransaction(async (tx) => {
    for (const lockId of [from, to].sort((a, b) => a - b)) await tx.queryOne('SELECT id FROM customers WHERE id=? FOR UPDATE', [lockId]);
    const target = await tx.queryOne("SELECT id FROM customers WHERE id=? AND status=1 AND is_blocked=0 AND password_hash<>''", [to]);
    if (!target) throw new NotFoundError('Customer account not found.');
    if (!await canJoinOlderAccount(from, tx)) throw new ConflictError('This account already has orders or wallet money. Call customer care to join the accounts.');
    const clash = await tx.queryOne('SELECT a.id FROM customer_social_logins a JOIN customer_social_logins b ON b.provider=a.provider AND b.customer_id=? WHERE a.customer_id=?', [to, from]);
    if (clash) throw new ConflictError('Another sign-in of this kind is already joined to this account.');
    const moved = await tx.execute('UPDATE customer_social_logins SET customer_id=? WHERE customer_id=?', [to, from]);
    if (!Number(moved.affectedRows)) throw new ConflictError('This sign-in could not be used.');
    await tx.execute('UPDATE customers SET status=0 WHERE id=?', [from]);
    await tx.execute("DELETE FROM web_sessions WHERE actor_type='customer' AND actor_id=?", [from]);
    await audit(tx, to, 'customer.social_login.joined_older_account', 'social', evidence);
    return { joined: true };
  });
}

async function listForCustomer(customerId) {
  if (!available()) return [];
  const rows = await client().queryAll('SELECT provider,created_at FROM customer_social_logins WHERE customer_id=? ORDER BY provider', [requirePositiveInt(customerId, 'customer ID')]);
  return rows.map((row) => ({ provider: String(row.provider), linkedAt: row.created_at }));
}

async function unlink(customerId, provider, evidence = {}) {
  const owner = requirePositiveInt(customerId, 'customer ID');
  if (!PROVIDERS.includes(provider)) return false;
  return withTransaction(async (tx) => {
    const customer = await tx.queryOne('SELECT phone FROM customers WHERE id=? FOR UPDATE', [owner]);
    // Without a number and password, this sign-in is the only way back into the account.
    if (!customer || isSocialPhone(customer.phone)) return false;
    const result = await tx.execute('DELETE FROM customer_social_logins WHERE customer_id=? AND provider=?', [owner, provider]);
    if (!Number(result.affectedRows)) return false;
    await audit(tx, owner, 'customer.social_login.removed', provider, evidence);
    return true;
  });
}

/** Part of password recovery and account removal: whoever held the account before loses their way in. */
const removeAllTx = (tx, customerId) => tx.execute('DELETE FROM customer_social_logins WHERE customer_id=?', [customerId]);

module.exports = { PROVIDERS, findCustomer, createAccount, canJoinOlderAccount, joinOlderAccount, listForCustomer, unlink, removeAllTx };
