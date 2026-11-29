'use strict';

// The reseller registration fee. It is off until the administrator turns it on and sets the amount.
// The amount in force at sign-up is stored with the account. A reseller who owes it pays by sending
// money to the shop's wallet and submitting the transaction ID; the account cannot be verified
// until the administrator approves that payment or waives the fee.

const { getPool, createQueryClient, withTransaction } = require('../db/mysqlPool');
const { recordAuditLog } = require('./auditLogRepository');
const { bdtToPaisa } = require('../utils/money');
const { requirePositiveInt } = require('../utils/validator');
const { ValidationError, NotFoundError, ConflictError } = require('../utils/errors');

const ENABLED_KEY = 'reseller_reg_fee_enabled';
const AMOUNT_KEY = 'reseller_reg_fee_paisa';
const MAX_FEE_PAISA = 10000000;

const clientOf = (tx) => tx || createQueryClient(getPool());
const auditArgs = (actor = {}) => ({ actorType: 'admin', actorId: actor.id || null, ipAddress: actor.ip || '', userAgent: actor.userAgent || '' });

async function readSettings(db) {
  const rows = await db.queryAll('SELECT setting_key,setting_value FROM settings WHERE setting_key IN (?,?)', [ENABLED_KEY, AMOUNT_KEY]);
  const values = Object.fromEntries(rows.map((row) => [row.setting_key, row.setting_value]));
  const amount = Number(values[AMOUNT_KEY] || 0);
  return { switchedOn: values[ENABLED_KEY] === 'on', amountPaisa: Number.isSafeInteger(amount) && amount > 0 ? amount : 0 };
}

// `enabled` means new sign-ups are charged: the switch is on and an amount is set.
async function getRegFeeSettings(tx = null) {
  const settings = await readSettings(clientOf(tx));
  return { ...settings, enabled: settings.switchedOn && settings.amountPaisa > 0 };
}

async function saveRegFeeSettings(input = {}, actor = {}, { pool = null } = {}) {
  const on = String([].concat(input.enabled ?? '0').pop()) === '1';
  const text = String(input.amount_bdt ?? '').trim();
  let amount = 0;
  if (text) {
    try { amount = bdtToPaisa(text); } catch (_error) { throw new ValidationError('ফি-র সঠিক টাকার পরিমাণ লিখুন।'); }
  }
  if (!Number.isSafeInteger(amount) || amount < 0 || amount > MAX_FEE_PAISA) throw new ValidationError('ফি ৳০ থেকে ৳১,০০,০০০ এর মধ্যে হতে হবে।');
  if (on && amount < 100) throw new ValidationError('ফি চালু করতে কমপক্ষে ৳১ লিখুন।');
  return withTransaction(async (tx) => {
    const before = await readSettings(tx);
    for (const [key, value] of [[ENABLED_KEY, on ? 'on' : 'off'], [AMOUNT_KEY, String(amount)]]) {
      await tx.execute('INSERT INTO settings(setting_key,setting_value) VALUES(?,?) ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value)', [key, value]);
    }
    await recordAuditLog({ ...auditArgs(actor), action: 'reseller.registration_fee.settings', entityType: 'settings', entityId: ENABLED_KEY,
      beforeState: before, afterState: { switchedOn: on, amountPaisa: amount } }, tx);
    return { switchedOn: on, amountPaisa: amount };
  }, { pool: pool || getPool() });
}

// owedPaisa is zero when there was no fee, it was waived, or it has been paid.
function statusFrom(feePaisa, payments) {
  const paid = payments.some((p) => p.status === 'completed');
  const pending = payments.find((p) => p.status === 'pending') || null;
  return { feePaisa, paid, pending, owedPaisa: paid ? 0 : feePaisa };
}

async function getRegFeeStatus(resellerIdInput, tx = null) {
  const id = requirePositiveInt(resellerIdInput, 'Reseller ID');
  const db = clientOf(tx);
  const reseller = await db.queryOne('SELECT registration_fee_paisa FROM resellers WHERE id=?', [id]);
  if (!reseller) throw new NotFoundError('Reseller not found.');
  const payments = await db.queryAll("SELECT id,amount_paisa,method,trx_id,status,created_at FROM reseller_transactions WHERE reseller_id=? AND tx_type='registration_fee' ORDER BY id DESC", [id]);
  return statusFrom(Number(reseller.registration_fee_paisa || 0), payments);
}

// Map(resellerId -> status) for every account that has a fee or a fee payment.
async function listRegFeeStatuses({ pool = null } = {}) {
  const db = createQueryClient(pool || getPool());
  const [fees, payments] = await Promise.all([
    db.queryAll('SELECT id,registration_fee_paisa FROM resellers WHERE registration_fee_paisa>0'),
    db.queryAll("SELECT id,reseller_id,amount_paisa,method,trx_id,status,created_at FROM reseller_transactions WHERE tx_type='registration_fee' ORDER BY id DESC"),
  ]);
  const result = new Map();
  for (const row of fees) {
    const id = Number(row.id);
    result.set(id, statusFrom(Number(row.registration_fee_paisa), payments.filter((p) => Number(p.reseller_id) === id)));
  }
  return result;
}

// action: approve or reject the pending payment, or waive an unpaid fee.
async function decideRegFee(resellerIdInput, action, actor = {}, { pool = null } = {}) {
  const id = requirePositiveInt(resellerIdInput, 'Reseller ID');
  if (!['approve', 'reject', 'waive'].includes(action)) throw new ValidationError('Unsupported registration fee action.');
  return withTransaction(async (tx) => {
    const reseller = await tx.queryOne('SELECT id FROM resellers WHERE id=? FOR UPDATE', [id]);
    if (!reseller) throw new NotFoundError('Reseller not found.');
    const status = await getRegFeeStatus(id, tx);
    if (action === 'waive') {
      if (!status.owedPaisa) throw new ConflictError('এই রিসেলারের কোনো ফি বাকি নেই।');
      if (status.pending) throw new ConflictError('আগে জমা দেওয়া ফি অনুমোদন বা বাতিল করুন।');
      await tx.execute('UPDATE resellers SET registration_fee_paisa=0 WHERE id=?', [id]);
    } else {
      if (!status.pending) throw new ConflictError('যাচাইয়ের অপেক্ষায় কোনো ফি নেই।');
      await tx.execute("UPDATE reseller_transactions SET status=? WHERE id=? AND reseller_id=? AND tx_type='registration_fee' AND status='pending'",
        [action === 'approve' ? 'completed' : 'rejected', status.pending.id, id]);
    }
    await recordAuditLog({ ...auditArgs(actor), action: `reseller.registration_fee.${action}`, entityType: 'reseller', entityId: id,
      beforeState: { owedPaisa: status.owedPaisa, paymentId: status.pending ? Number(status.pending.id) : null }, afterState: { action } }, tx);
    return { id, action };
  }, { pool: pool || getPool() });
}

module.exports = { ENABLED_KEY, AMOUNT_KEY, getRegFeeSettings, saveRegFeeSettings, getRegFeeStatus, listRegFeeStatuses, decideRegFee };
