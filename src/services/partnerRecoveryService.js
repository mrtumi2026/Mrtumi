'use strict';

// "Forgot password" for vendors, resellers and affiliates, by a 6-digit SMS code.
// Nothing new is stored in the database: the code's hash stays in the visitor's own session
// (kept on the server), and it is tied to the old password hash, so it works only once.
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const { env } = require('../config/env');
const mysql = require('../db/mysqlPool');
const { consumeLoginBucket } = require('../repositories/loginRateLimitRepository');
const { normalizeBdPhone } = require('../utils/validator');
const { ValidationError } = require('../utils/errors');
const smsService = require('./smsService');
const { logger } = require('../utils/logger');

const CODE_MINUTES = 10;
const CODES_PER_HOUR = 3;
const TRIES_PER_HOUR = 10;
const HOUR = 60 * 60 * 1000;

// Only an account that is allowed to sign in can get a new password.
const TYPES = {
  vendor: { table: 'vendors', usable: "status = 1 AND lifecycle_status NOT IN ('suspended','deactivated')" },
  reseller: { table: 'resellers', usable: 'status = 1' },
  affiliate: { table: 'affiliates', usable: 'status IN (1,2)' }
};

const sha = (value) => crypto.createHash('sha256').update(value).digest('hex');
const codeHash = (type, account, code) => crypto.createHmac('sha256', env.sessionSecret).update(`partner-otp:${type}:${account.id}:${account.password_hash}:${code}`).digest('hex');
const sameHash = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const invalidCode = () => new ValidationError('কোডটি সঠিক নয় বা মেয়াদ শেষ। নতুন কোড নিন।');

async function sendSmsCode(phone, code) {
  const result = await smsService.sendSms({ phone, message: `Mr. Tumi পাসওয়ার্ড কোড (OTP): ${code}। মেয়াদ ${CODE_MINUTES} মিনিট। কাউকে জানাবেন না।`, templateKey: 'customer_recovery' });
  if (!result || !result.success) throw new Error(result?.error || 'SMS was not sent');
}

/**
 * Returns what the session must remember. The answer looks the same whether or not an account
 * exists, so this page cannot be used to find out who has an account.
 */
async function requestCode(type, rawPhone, { send = sendSmsCode } = {}) {
  const rule = TYPES[type];
  let phone;
  try { phone = normalizeBdPhone(rawPhone); } catch (_error) { throw new ValidationError('সঠিক ১১ ডিজিটের মোবাইল নম্বর দিন।'); }
  const limit = await consumeLoginBucket({ bucketKey: `partner-recovery-send:${type}:${sha(phone)}`, max: CODES_PER_HOUR, windowMs: HOUR });
  if (!limit.allowed) throw new ValidationError('এই নম্বরে অনেকবার কোড চাওয়া হয়েছে। এক ঘণ্টা পরে চেষ্টা করুন।');
  const account = await mysql.createQueryClient(mysql.getPool()).queryOne(`SELECT id, password_hash FROM ${rule.table} WHERE phone = ? AND ${rule.usable} LIMIT 1`, [phone]);
  const state = { type, phone, accountId: null, hash: '', expiresAt: Date.now() + CODE_MINUTES * 60 * 1000 };
  if (!account) return state;
  const code = String(crypto.randomInt(100000, 1000000));
  try {
    await send(phone, code);
  } catch (error) {
    logger.warn(`Partner password code could not be sent: ${error.message}`);
    return state;
  }
  return { ...state, accountId: Number(account.id), hash: codeHash(type, account, code) };
}

async function resetPassword(type, state, { code, password, confirmation } = {}) {
  const rule = TYPES[type];
  const clean = String(password || '');
  if (clean.length < 10 || Buffer.byteLength(clean, 'utf8') > 72) throw new ValidationError('পাসওয়ার্ড কমপক্ষে ১০ অক্ষরের হতে হবে।');
  if (clean !== String(confirmation || '')) throw new ValidationError('দুই ঘরের পাসওয়ার্ড মেলেনি।');
  if (!state || state.type !== type || !(state.expiresAt > Date.now())) throw invalidCode();
  const limit = await consumeLoginBucket({ bucketKey: `partner-recovery-try:${type}:${sha(state.phone)}`, max: TRIES_PER_HOUR, windowMs: HOUR });
  if (!limit.allowed) throw new ValidationError('অনেকবার ভুল কোড দেওয়া হয়েছে। এক ঘণ্টা পরে নতুন কোড নিন।');
  const digits = String(code || '').trim();
  if (!state.accountId || !/^\d{6}$/.test(digits)) throw invalidCode();
  const newHash = await bcrypt.hash(clean, 12);
  return mysql.withTransaction(async (tx) => {
    const account = await tx.queryOne(`SELECT id, password_hash FROM ${rule.table} WHERE id = ? AND phone = ? AND ${rule.usable} FOR UPDATE`, [state.accountId, state.phone]);
    if (!account || !sameHash(codeHash(type, account, digits), String(state.hash))) throw invalidCode();
    await tx.execute(`UPDATE ${rule.table} SET password_hash = ? WHERE id = ?`, [newHash, account.id]);
    // Everyone signed in with the old password is signed out.
    await tx.execute('DELETE FROM web_sessions WHERE actor_type = ? AND actor_id = ?', [type, account.id]);
    await tx.execute("INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,after_json) VALUES(?,?,?,?,?,?)",
      [type, account.id, `${type}.recovery.completed`, type, String(account.id), JSON.stringify({ password_changed: true, active_sessions_revoked: true })]);
    return { accountId: Number(account.id) };
  });
}

module.exports = { TYPES, CODE_MINUTES, requestCode, resetPassword };
