'use strict';

/** Which Google or Facebook sign-in belongs to which customer account. */
const { env } = require('../config/env');
const { getPool, createQueryClient, withTransaction } = require('../db/mysqlPool');
const { ConflictError, NotFoundError } = require('../utils/errors');
const { requirePositiveInt } = require('../utils/validator');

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
    WHERE s.provider=? AND s.provider_user_id=? AND c.status=1 AND c.is_blocked=0 AND c.password_hash<>'' LIMIT 1`, [provider, id]);
  return row ? { id: row.id, name: row.name, phone: row.phone } : null;
}

/** Joins a sign-in to an account. Call only after the customer has proved the account with its password. */
async function link(customerId, provider, providerUserId, evidence = {}) {
  const owner = requirePositiveInt(customerId, 'customer ID');
  const id = checkIdentity(provider, providerUserId);
  try {
    return await withTransaction(async (tx) => {
      const customer = await tx.queryOne('SELECT id FROM customers WHERE id=? AND status=1 AND is_blocked=0 FOR UPDATE', [owner]);
      if (!customer) throw new NotFoundError('Customer account not found.');
      const same = await tx.queryOne('SELECT id,provider_user_id FROM customer_social_logins WHERE customer_id=? AND provider=?', [owner, provider]);
      if (same) {
        if (String(same.provider_user_id) === id) return { linked: true };
        throw new ConflictError('Another sign-in of this kind is already joined to this account.');
      }
      await tx.execute('INSERT INTO customer_social_logins(customer_id,provider,provider_user_id) VALUES(?,?,?)', [owner, provider, id]);
      await audit(tx, owner, 'customer.social_login.linked', provider, evidence);
      return { linked: true };
    });
  } catch (error) {
    if (error.code === 'DB_DUPLICATE_ENTRY') throw new ConflictError('This sign-in is already joined to another account.');
    throw error;
  }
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
    const result = await tx.execute('DELETE FROM customer_social_logins WHERE customer_id=? AND provider=?', [owner, provider]);
    if (!Number(result.affectedRows)) return false;
    await audit(tx, owner, 'customer.social_login.removed', provider, evidence);
    return true;
  });
}

/** Part of password recovery and account removal: whoever held the account before loses their way in. */
const removeAllTx = (tx, customerId) => tx.execute('DELETE FROM customer_social_logins WHERE customer_id=?', [customerId]);

module.exports = { PROVIDERS, findCustomer, link, listForCustomer, unlink, removeAllTx };
