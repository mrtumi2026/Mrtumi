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

  test('one sign-in belongs to one account, ids are case-sensitive, and it can be removed', { skip: !MYSQL_HOST ? SKIP_REASON : false }, async () => {
    const first = await customer('01810000001');
    const second = await customer('01810000002');
    assert.equal(await social.findCustomer('google', 'AbC123'), null);
    await social.link(first, 'google', 'AbC123');
    await social.link(first, 'google', 'AbC123');
    assert.equal(Number((await social.findCustomer('google', 'AbC123')).id), first);
    assert.equal(await social.findCustomer('google', 'abc123'), null);
    assert.equal(await social.findCustomer('facebook', 'AbC123'), null);
    await assert.rejects(social.link(second, 'google', 'AbC123'), /another account/);
    await assert.rejects(social.link(first, 'google', 'other-id'), /already joined/);
    await assert.rejects(social.link(first, 'twitter', 'x'));
    assert.deepEqual((await social.listForCustomer(first)).map((row) => row.provider), ['google']);

    await db.execute('UPDATE customers SET is_blocked=1 WHERE id=?', [first]);
    assert.equal(await social.findCustomer('google', 'AbC123'), null);
    await db.execute('UPDATE customers SET is_blocked=0 WHERE id=?', [first]);

    assert.equal(await social.unlink(second, 'google'), false);
    assert.equal(await social.unlink(first, 'google'), true);
    assert.equal(await social.findCustomer('google', 'AbC123'), null);
  });

  test('removing a customer removes their sign-in links', { skip: !MYSQL_HOST ? SKIP_REASON : false }, async () => {
    const id = await customer('01810000003');
    await social.link(id, 'facebook', '998877');
    await db.execute('DELETE FROM customers WHERE id=?', [id]);
    assert.equal(Number((await db.queryOne("SELECT COUNT(*) AS n FROM customer_social_logins WHERE provider_user_id='998877'")).n), 0);
  });
});
