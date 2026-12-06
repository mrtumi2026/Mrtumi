'use strict';
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const MYSQL_HOST = String(process.env.MYSQL_TEST_HOST || '').trim();
const SKIP_REASON = 'SKIPPED locally: no disposable MySQL/MariaDB service; required in exact database CI.';
process.env.NODE_ENV = 'test'; process.env.LOG_SILENT = 'true';
if (MYSQL_HOST) { process.env.DB_CLIENT='mysql'; process.env.DB_HOST=MYSQL_HOST; process.env.DB_PORT=String(process.env.MYSQL_TEST_PORT||3306); process.env.DB_NAME=process.env.MYSQL_TEST_DB||'mrtumi_test'; process.env.DB_USER=process.env.MYSQL_TEST_USER||'mrtumi_test'; process.env.DB_PASSWORD=process.env.MYSQL_TEST_PASSWORD||'mrtumi_test_pw'; }
const { getPool, createQueryClient, closePool } = require('../src/db/mysqlPool');
const { resetDisposableMysqlDatabase } = require('../scripts/qa/mysql-test-database');
const repo = require('../src/repositories/signupLeadRepository');

describe('Incomplete sign-ups', () => {
  let client = null;
  before(async () => { if (!MYSQL_HOST) return; const pool = getPool(); client = createQueryClient(pool); await resetDisposableMysqlDatabase(pool); });
  after(async () => { if (MYSQL_HOST) await closePool(); });

  test('only real Bangladesh mobile numbers are accepted and normalised', () => {
    assert.equal(repo.normalizePhone('+8801712-345678'), '01712345678');
    assert.equal(repo.normalizePhone('8801912345678'), '01912345678');
    assert.equal(repo.normalizePhone('0171234567'), '');
    assert.equal(repo.normalizePhone('01212345678'), '');
    assert.equal(repo.normalizePhone('abc'), '');
  });

  test('a partly filled form is saved, updated in place, and never keeps secrets', { skip: !MYSQL_HOST ? SKIP_REASON : false }, async () => {
    const phone = '0171' + String(Date.now()).slice(-7);
    assert.equal((await repo.saveLead({ role: 'vendor', fields: { phone: '123' }, ip: '1.1.1.1' })).saved, false);
    assert.equal((await repo.saveLead({ role: 'admin', fields: { phone }, ip: '1.1.1.1' })).saved, false);
    await repo.saveLead({ role: 'vendor', ip: '1.1.1.1', fields: { phone, owner_name: 'Rahim', password: 'SuperSecret123', nid_number: '1234567890' } });
    await repo.saveLead({ role: 'vendor', ip: '1.1.1.1', fields: { phone, owner_name: '', shop_name: 'Rahim Store', district: 'Dhaka' } });
    const rows = await client.queryAll('SELECT * FROM signup_leads WHERE phone=?', [phone]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].name, 'Rahim', 'an empty later value does not erase a typed one');
    assert.equal(rows[0].shop_name, 'Rahim Store');
    assert.equal(rows[0].touches, 2);
    assert.ok(!/SuperSecret|1234567890|password|nid/i.test(rows[0].details_json));
    await client.execute('DELETE FROM signup_leads WHERE phone=?', [phone]);
  });

  test('every sign-up form loads the helper, and the phone comes first', () => {
    for (const [file, marker] of [['views/vendor/onboarding-register.ejs', 'data-signup="vendor"'], ['views/reseller/auth.ejs', 'data-signup="reseller"'], ['views/affiliate/auth.ejs', 'data-signup="affiliate"']]) {
      const html = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
      assert.ok(html.includes(marker), file);
      assert.ok(html.includes('signup-assist.js'), file);
      const phoneAt = html.indexOf('name="phone"');
      const firstOther = Math.min(...['name="name"', 'name="shop_name"', 'name="owner_name"'].map((n) => { const i = html.indexOf(n); return i < 0 ? Infinity : i; }));
      assert.ok(phoneAt > 0 && phoneAt < firstOther, `${file}: phone is the first field`);
    }
  });
});
