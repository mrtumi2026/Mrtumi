'use strict';
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const MYSQL_HOST = String(process.env.MYSQL_TEST_HOST || '').trim();
const REQUIRED = process.env.MYSQL_TEST_REQUIRED === 'true';
const SKIP_REASON = 'SKIPPED locally: no disposable MySQL/MariaDB service; required in exact database CI.';
if (REQUIRED && !MYSQL_HOST) throw new Error('MYSQL_TEST_REQUIRED=true, but MYSQL_TEST_HOST was not provided.');
process.env.NODE_ENV = 'test'; process.env.LOG_SILENT = 'true';
if (MYSQL_HOST) { process.env.DB_CLIENT = 'mysql'; process.env.DB_HOST = MYSQL_HOST; process.env.DB_PORT = String(process.env.MYSQL_TEST_PORT || 3306); process.env.DB_NAME = process.env.MYSQL_TEST_DB || 'mrtumi_test'; process.env.DB_USER = process.env.MYSQL_TEST_USER || 'mrtumi_test'; process.env.DB_PASSWORD = process.env.MYSQL_TEST_PASSWORD || 'mrtumi_test_pw'; }
const bcrypt = require('bcryptjs');
const { getPool, createQueryClient, closePool } = require('../src/db/mysqlPool');
const { resetDisposableMysqlDatabase } = require('../scripts/qa/mysql-test-database');
const recovery = require('../src/services/partnerRecoveryService');
const skip = { skip: !MYSQL_HOST ? SKIP_REASON : false };

describe('Password reset for vendors, resellers and affiliates', () => {
  let db = null; let serial = 0;
  before(async () => {
    if (!MYSQL_HOST) return;
    const pool = getPool(); db = createQueryClient(pool); await resetDisposableMysqlDatabase(pool);
  });
  after(async () => { if (MYSQL_HOST) await closePool(); });
  const nextPhone = () => { serial += 1; return `0181${String(Date.now()).slice(-4)}${String(serial).padStart(3, '0')}`; };
  const create = {
    vendor: async (phone) => (await db.execute("INSERT INTO vendors (shop_name,owner_name,phone,password_hash,status,lifecycle_status,commission_rate_bps) VALUES (?,'V',?,'old',1,'active',1000)", [`Reset ${phone}`, phone])).insertId,
    reseller: async (phone) => (await db.execute("INSERT INTO resellers (name,shop_name,phone,password_hash,verified,status) VALUES ('R','S',?,'old',1,1)", [phone])).insertId,
    affiliate: async (phone) => (await db.execute("INSERT INTO affiliates (affiliate_code,name,phone,password_hash,status) VALUES (?,'A',?,'old',1)", [`AFF-${phone.slice(-7)}`, phone])).insertId
  };
  const ask = async (type, phone) => {
    const sent = [];
    const state = await recovery.requestCode(type, phone, { send: async (to, code) => { sent.push({ to, code }); } });
    return { state, sent };
  };
  const newPassword = { password: 'A-new-password-123', confirmation: 'A-new-password-123' };
  const invalid = (promise) => assert.rejects(promise, /কোডটি সঠিক নয়/);

  for (const type of ['vendor', 'reseller', 'affiliate']) {
    test(`${type}: the code changes the password once and signs the old sessions out`, skip, async () => {
      const phone = nextPhone();
      const id = Number(await create[type](phone));
      await db.execute("INSERT INTO web_sessions (sid,actor_type,actor_id,data_json,expires_at) VALUES (?,?,?,'{}',DATE_ADD(NOW(),INTERVAL 1 DAY))", [`s-${phone}`, type, id]);
      const { state, sent } = await ask(type, phone);
      assert.equal(sent.length, 1);
      assert.equal(sent[0].to, phone);
      assert.ok(!JSON.stringify(state).includes(sent[0].code), 'the session never holds the code itself');
      const wrong = sent[0].code === '111111' ? '222222' : '111111';
      await invalid(recovery.resetPassword(type, state, { code: wrong, ...newPassword }));
      for (const other of ['vendor', 'reseller', 'affiliate'].filter((t) => t !== type)) await invalid(recovery.resetPassword(other, state, { code: sent[0].code, ...newPassword }));
      await recovery.resetPassword(type, state, { code: sent[0].code, ...newPassword });
      const row = await db.queryOne(`SELECT password_hash FROM ${recovery.TYPES[type].table} WHERE id=?`, [id]);
      assert.ok(await bcrypt.compare(newPassword.password, row.password_hash));
      assert.equal(Number((await db.queryOne('SELECT COUNT(*) AS n FROM web_sessions WHERE actor_type=? AND actor_id=?', [type, id])).n), 0);
      await invalid(recovery.resetPassword(type, state, { code: sent[0].code, ...newPassword }));
    });
  }

  test('an unknown number looks the same and sends nothing', skip, async () => {
    const { state, sent } = await ask('vendor', nextPhone());
    assert.equal(sent.length, 0);
    assert.equal(state.accountId, null);
    await invalid(recovery.resetPassword('vendor', state, { code: '123456', ...newPassword }));
  });

  test('a stopped account, an expired code and weak or different passwords are refused', skip, async () => {
    const stopped = nextPhone();
    await create.reseller(stopped);
    await db.execute('UPDATE resellers SET status=0 WHERE phone=?', [stopped]);
    assert.equal((await ask('reseller', stopped)).sent.length, 0);
    const phone = nextPhone();
    await create.vendor(phone);
    const { state, sent } = await ask('vendor', phone);
    await invalid(recovery.resetPassword('vendor', { ...state, expiresAt: Date.now() - 1 }, { code: sent[0].code, ...newPassword }));
    await assert.rejects(recovery.resetPassword('vendor', state, { code: sent[0].code, password: 'short', confirmation: 'short' }), /১০ অক্ষর/);
    await assert.rejects(recovery.resetPassword('vendor', state, { code: sent[0].code, password: 'A-new-password-123', confirmation: 'A-new-password-124' }), /মেলেনি/);
  });

  test('only three codes an hour for a number, and ten tries', skip, async () => {
    const phone = nextPhone();
    await create.vendor(phone);
    let last;
    for (let i = 0; i < 3; i += 1) last = await ask('vendor', phone);
    await assert.rejects(ask('vendor', phone), /অনেকবার কোড/);
    const bad = last.sent[0].code === '111111' ? '222222' : '111111';
    for (let i = 0; i < 10; i += 1) await invalid(recovery.resetPassword('vendor', last.state, { code: bad, ...newPassword }));
    await assert.rejects(recovery.resetPassword('vendor', last.state, { code: last.sent[0].code, ...newPassword }), /অনেকবার ভুল কোড/);
  });
});
