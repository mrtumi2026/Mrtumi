'use strict';

/** The delivery-time complaint page and the rewritten return and delivery-charge texts. */
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const MYSQL_HOST = String(process.env.MYSQL_TEST_HOST || '').trim();
if (process.env.MYSQL_TEST_REQUIRED === 'true' && !MYSQL_HOST) throw new Error('MYSQL_TEST_REQUIRED=true, but MYSQL_TEST_HOST was not provided.');
process.env.NODE_ENV = 'test';
process.env.LOG_SILENT = 'true';
if (MYSQL_HOST) {
  process.env.DB_CLIENT = 'mysql';
  process.env.DB_HOST = MYSQL_HOST;
  process.env.DB_PORT = String(process.env.MYSQL_TEST_PORT || 3306);
  process.env.DB_NAME = process.env.MYSQL_TEST_DB || 'mrtumi_test';
  process.env.DB_USER = process.env.MYSQL_TEST_USER || 'mrtumi_test';
  process.env.DB_PASSWORD = process.env.MYSQL_TEST_PASSWORD || 'mrtumi_test_pw';
}
const { getPool, closePool } = require('../src/db/mysqlPool');
const { resetDisposableMysqlDatabase, dropDisposableMysqlSchema } = require('../scripts/qa/mysql-test-database');
const { closeHttpServer } = require('../scripts/qa/demo-e2e-cleanup');

const get = (base, path, method = 'GET') => new Promise((resolve, reject) => {
  const url = new URL(path, base);
  const req = http.request({ method, hostname: url.hostname, port: url.port, path: url.pathname + url.search }, (res) => {
    let body = ''; res.setEncoding('utf8'); res.on('data', (c) => { body += c; }); res.on('end', () => resolve({ status: res.statusCode, body }));
  });
  req.on('error', reject); req.end();
});

describe('Delivery-time complaint', { skip: !MYSQL_HOST && 'SKIPPED locally: MySQL is required in CI' }, () => {
  let server; let base; let pool;
  before(async () => {
    pool = getPool(); await resetDisposableMysqlDatabase(pool);
    const { startServer } = require('../server');
    await new Promise((resolve) => { server = startServer(0, '127.0.0.1'); server.once('listening', () => { base = `http://127.0.0.1:${server.address().port}`; resolve(); }); });
  });
  after(async () => { try { if (server) await closeHttpServer(server); } finally { if (pool) { try { await dropDisposableMysqlSchema(pool); } finally { await closePool(); } } } });

  test('the page opens without signing in and asks for the order number and phone', async () => {
    const res = await get(base, '/delivery-complaint');
    assert.equal(res.status, 200);
    assert.match(res.body, /action="\/delivery-complaint\/code"/);
    assert.match(res.body, /ডেলিভারি চার্জ লাগবে না/);
  });

  test('posting without the page token is refused', async () => {
    const res = await get(base, '/delivery-complaint/code', 'POST');
    assert.ok([400, 403].includes(res.status), `status ${res.status}`);
  });

  test('the track-order page and the return policy carry the new rule', async () => {
    assert.match((await get(base, '/track-order')).body, /\/delivery-complaint/);
    const policy = (await get(base, '/returns-refunds')).body;
    assert.match(policy, /ডেলিভারি ম্যানের সামনে/);
    assert.doesNotMatch(policy, /মত বদলের রিটার্ন নেওয়া হয় না।<\/.*মত বদল করলে/);
    assert.doesNotMatch(policy, /রিটার্ন ফি গ্রাহক দেবেন/);
  });
});
