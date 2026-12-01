'use strict';

// Balances that went below zero because a return took back money that was already paid out.
// The amount below zero is what the vendor, reseller, affiliate or customer owes. Later earnings
// fill it automatically; the administrator can also record money received by hand.

const mysql = require('../db/mysqlPool');
const { requirePositiveInt } = require('../utils/validator');
const { ValidationError, ConflictError, NotFoundError } = require('../utils/errors');

const client = () => mysql.createQueryClient(mysql.getPool());

async function listDues() {
  return client().queryAll(`
    SELECT 'vendor' AS type,v.id,v.shop_name AS name,v.phone,-w.available_balance AS due_paisa FROM vendor_wallets w JOIN vendors v ON v.id=w.vendor_id WHERE w.available_balance<0
    UNION ALL SELECT 'reseller',r.id,r.shop_name,r.phone,-w.available_balance FROM partner_wallets w JOIN resellers r ON r.id=w.reseller_id WHERE w.available_balance<0
    UNION ALL SELECT 'affiliate',a.id,a.name,a.phone,-a.balance_paisa FROM affiliates a WHERE a.balance_paisa<0
    UNION ALL SELECT 'customer',c.id,c.name,IF(c.phone LIKE 'social-%','',c.phone),-w.balance_paisa FROM customer_wallets w JOIN customers c ON c.id=w.customer_id WHERE w.balance_paisa<0
    ORDER BY due_paisa DESC LIMIT 500`);
}

async function listRecoveries(limit = 50) {
  return client().queryAll(`SELECT created_at,entity_id,after_json FROM audit_logs WHERE action='partner_due.recovered'
    ORDER BY id DESC LIMIT ${Math.min(Number(limit) || 50, 200)}`);
}

const WALLETS = {
  vendor: { lock: 'SELECT available_balance AS balance FROM vendor_wallets WHERE vendor_id=? FOR UPDATE', update: ['UPDATE vendor_wallets SET available_balance=available_balance+? WHERE vendor_id=?', 'UPDATE vendors SET balance_paisa=balance_paisa+? WHERE id=?'], ledger: ['vendor_transactions', 'vendor_id'] },
  reseller: { lock: 'SELECT available_balance AS balance FROM partner_wallets WHERE reseller_id=? FOR UPDATE', update: ['UPDATE partner_wallets SET available_balance=available_balance+? WHERE reseller_id=?', 'UPDATE resellers SET balance_paisa=balance_paisa+? WHERE id=?'], ledger: ['partner_transactions', 'reseller_id'] },
  affiliate: { lock: 'SELECT balance_paisa AS balance FROM affiliates WHERE id=? FOR UPDATE', update: ['UPDATE affiliates SET balance_paisa=balance_paisa+? WHERE id=?'] },
  customer: { lock: 'SELECT balance_paisa AS balance FROM customer_wallets WHERE customer_id=? FOR UPDATE' },
};

// Records money received against a due. The request key stops a resubmitted form counting twice.
async function recordRecovery({ type, id, amountTaka, reference, requestKey }, actor = {}) {
  const wallet = Object.hasOwn(WALLETS, String(type)) ? WALLETS[type] : null;
  if (!wallet) throw new ValidationError('Choose whose due was received.');
  const partnerId = requirePositiveInt(id, 'account ID');
  const text = String(amountTaka || '').trim();
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(text) || Number(text) <= 0) throw new ValidationError('সঠিক টাকার পরিমাণ লিখুন।');
  const note = String(reference || '').trim();
  if (note.length < 3 || note.length > 200) throw new ValidationError('TrxID বা কীভাবে টাকা পেলেন লিখুন (৩–২০০ অক্ষর)।');
  const key = String(requestKey || '');
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(key)) throw new ValidationError('পেজটি রিলোড করে আবার চেষ্টা করুন।');
  const amountPaisa = Math.round(Number(text) * 100);
  return mysql.withTransaction(async (tx) => {
    const row = await tx.queryOne(wallet.lock, [partnerId]);
    if (!row) throw new NotFoundError('Account not found.');
    const prior = await tx.queryOne("SELECT id FROM audit_logs WHERE action='partner_due.recovered' AND entity_type='partner_due' AND entity_id=?", [key]);
    if (prior) return { replayed: true, amountPaisa };
    const due = Math.max(0, -Number(row.balance));
    if (amountPaisa > due) throw new ConflictError(`বকেয়ার চেয়ে বেশি টাকা লেখা হয়েছে। বর্তমান বকেয়া ৳${(due / 100).toFixed(2)}।`);
    if (type === 'customer') {
      await require('../services/customerWalletService').creditTx(tx, { customerId: partnerId, type: 'due_recovery', amountPaisa, reference: `due:${key}`, note: `বকেয়া পরিশোধ: ${note}` });
    } else {
      for (const sql of wallet.update) await tx.execute(sql, [amountPaisa, partnerId]);
      if (wallet.ledger) {
        const [table, column] = wallet.ledger;
        await tx.execute(`INSERT INTO ${table}(${column},sub_order_id,idempotency_key,transaction_type,amount_paisa,balance_bucket,metadata_json)
          VALUES(?,NULL,?,'due_recovery',?,'available',?)`, [partnerId, `due-recovery:${key}`, amountPaisa, JSON.stringify({ reference: note, actorId: actor.id || null })]);
      }
    }
    await tx.execute("INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,after_json,ip_address,user_agent) VALUES('admin',?,'partner_due.recovered','partner_due',?,?,?,?)",
      [actor.id || null, key, JSON.stringify({ type, accountId: partnerId, amountPaisa, reference: note }), String(actor.ip || '').slice(0, 64), String(actor.userAgent || '').slice(0, 255)]);
    return { replayed: false, amountPaisa, remainingPaisa: due - amountPaisa };
  });
}

async function getDuePaisa(type, id) {
  if (!Object.hasOwn(WALLETS, type)) return 0;
  const row = await client().queryOne(WALLETS[type].lock.replace(' FOR UPDATE', ''), [Number(id)]);
  return Math.max(0, -Number(row?.balance || 0));
}

module.exports = { getDuePaisa, listDues, listRecoveries, recordRecovery };
