'use strict';
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const MYSQL_HOST = String(process.env.MYSQL_TEST_HOST || '').trim();
const REQUIRED = process.env.MYSQL_TEST_REQUIRED === 'true';
const SKIP_REASON = 'SKIPPED locally: no disposable MySQL/MariaDB service; required in exact database CI.';
if (REQUIRED && !MYSQL_HOST) throw new Error('MYSQL_TEST_REQUIRED=true, but MYSQL_TEST_HOST was not provided.');
process.env.NODE_ENV = 'test'; process.env.LOG_SILENT = 'true';
if (MYSQL_HOST) { process.env.DB_CLIENT = 'mysql'; process.env.DB_HOST = MYSQL_HOST; process.env.DB_PORT = String(process.env.MYSQL_TEST_PORT || 3306); process.env.DB_NAME = process.env.MYSQL_TEST_DB || 'mrtumi_test'; process.env.DB_USER = process.env.MYSQL_TEST_USER || 'mrtumi_test'; process.env.DB_PASSWORD = process.env.MYSQL_TEST_PASSWORD || 'mrtumi_test_pw'; }
const { getPool, createQueryClient, closePool } = require('../src/db/mysqlPool');
const { resetDisposableMysqlDatabase } = require('../scripts/qa/mysql-test-database');
const social = require('../src/repositories/customerSocialRepository');

describe('Google and Facebook sign-in links', () => {
  let db = null;
  before(async () => {
    if (!MYSQL_HOST) return;
    const pool = getPool(); db = createQueryClient(pool); await resetDisposableMysqlDatabase(pool);
  });
  after(async () => { if (MYSQL_HOST) await closePool(); });
  const customer = async (phone) => Number((await db.execute("INSERT INTO customers (name,phone,password_hash) VALUES ('ক্রেতা',?,'x')", [phone])).insertId);

  test('the first sign-in makes one account, and the next one opens the same account', { skip: !MYSQL_HOST ? SKIP_REASON : false }, async () => {
    assert.equal(await social.findCustomer('google', 'AbC123'), null);
    const made = await social.createAccount('google', { id: 'AbC123', name: 'রহিম', email: 'a@example.com' });
    assert.equal(made.phone, '');
    const row = await db.queryOne('SELECT phone,password_hash,email,email_verified_at,status FROM customers WHERE id=?', [made.id]);
    assert.match(row.phone, /^social-[a-f0-9]{24}$/);
    assert.equal(row.password_hash, '');
    assert.equal(row.email_verified_at, null);
    assert.equal(Number((await social.findCustomer('google', 'AbC123')).id), made.id);
    assert.equal(Number((await social.createAccount('google', { id: 'AbC123', name: 'রহিম' })).id), made.id);
    assert.equal(await social.findCustomer('google', 'abc123'), null);
    assert.equal(await social.findCustomer('facebook', 'AbC123'), null);
    // It is not mistaken for an order-made account that still needs a password.
    assert.equal(await require('../src/repositories/customerRepository').getPasswordlessAccount(made.id, db), null);
    // The only way in cannot be removed.
    assert.equal(await social.unlink(made.id, 'google'), false);

    await db.execute('UPDATE customers SET is_blocked=1 WHERE id=?', [made.id]);
    assert.equal(await social.findCustomer('google', 'AbC123'), null);
    await assert.rejects(social.createAccount('google', { id: 'AbC123', name: 'রহিম' }), /could not be used/);
    await assert.rejects(social.createAccount('twitter', { id: 'x' }));
  });

  test('an empty new account can be folded into the older one, without deleting anything', { skip: !MYSQL_HOST ? SKIP_REASON : false }, async () => {
    const older = await customer('01810000001');
    const fresh = await social.createAccount('google', { id: 'join-1', name: 'করিম' });
    assert.equal(await social.canJoinOlderAccount(fresh.id), true);
    assert.equal(await social.canJoinOlderAccount(older), false);
    await social.joinOlderAccount(fresh.id, older);
    assert.equal(Number((await social.findCustomer('google', 'join-1')).id), older);
    assert.equal(Number((await db.queryOne('SELECT status FROM customers WHERE id=?', [fresh.id])).status), 0);
    // An account can have one sign-in of each kind.
    const second = await social.createAccount('google', { id: 'join-2', name: 'করিম' });
    await assert.rejects(social.joinOlderAccount(second.id, older), /already joined/);
    assert.equal(Number((await social.findCustomer('google', 'join-2')).id), second.id);
    // A normal account may remove a sign-in.
    assert.equal(await social.unlink(older, 'google'), true);
    assert.equal(await social.findCustomer('google', 'join-1'), null);
  });

  test('an account holding wallet money is not folded away', { skip: !MYSQL_HOST ? SKIP_REASON : false }, async () => {
    const older = await customer('01810000002');
    const fresh = await social.createAccount('facebook', { id: 'fb-wallet', name: 'সালমা' });
    await db.execute('INSERT INTO customer_wallets(customer_id,balance_paisa,points_balance) VALUES(?,500,0)', [fresh.id]);
    assert.equal(await social.canJoinOlderAccount(fresh.id), false);
    await assert.rejects(social.joinOlderAccount(fresh.id, older), /customer care/);
  });

  test('removing a customer removes their sign-in links', { skip: !MYSQL_HOST ? SKIP_REASON : false }, async () => {
    const fresh = await social.createAccount('facebook', { id: '998877', name: 'নাম' });
    await db.execute('DELETE FROM customer_policy_acceptances WHERE customer_id=?', [fresh.id]);
    await db.execute('DELETE FROM customers WHERE id=?', [fresh.id]);
    assert.equal(Number((await db.queryOne("SELECT COUNT(*) AS n FROM customer_social_logins WHERE provider_user_id='998877'")).n), 0);
  });
});
