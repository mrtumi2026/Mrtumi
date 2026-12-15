'use strict';

/** Meta Conversions API: shared event IDs, funnel events and the "real buyer" event after the return window. */
const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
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

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

describe('Meta pixel and server event share one event ID', () => {
  test('browser Purchase carries the invoice number as eventID', () => {
    for (const file of ['views/store/partials/purchase-pixel.ejs', 'views/store/order-success.ejs']) {
      const text = read(file);
      assert.match(text, /fbq\('track', 'Purchase'[\s\S]*?\{ eventID: /, file);
    }
  });
});

describe('Meta server funnel events', () => {
  const capi = require('../src/services/facebookCapiService');
  test('same product is reported once per session and never blocks', () => {
    const req = { session: {}, sessionID: 's1', ip: '1.2.3.4', cookies: {}, originalUrl: '/cart/add', get: () => 'x' };
    capi.sendFunnelEvent(req, { eventName: 'AddToCart', dedupeKey: '5:0', value: 100, contentIds: [5], numItems: 1 });
    const first = Object.keys(req.session._capiSent);
    capi.sendFunnelEvent(req, { eventName: 'AddToCart', dedupeKey: '5:0', value: 100, contentIds: [5], numItems: 1 });
    capi.sendFunnelEvent(req, { eventName: 'AddToCart', dedupeKey: '6:0', value: 100, contentIds: [6], numItems: 1 });
    assert.deepEqual(first, ['AddToCart:5:0']);
    assert.equal(Object.keys(req.session._capiSent).length, 2);
    assert.doesNotThrow(() => capi.sendFunnelEvent(null, { eventName: 'AddToCart' }));
  });
});

describe('Confirmed buyer event', { skip: !MYSQL_HOST }, () => {
  const { getPool, createQueryClient, closePool } = require('../src/db/mysqlPool');
  const { resetDisposableMysqlDatabase } = require('../scripts/qa/mysql-test-database');
  const capi = require('../src/services/facebookCapiService');
  let db; let seq = 0; let calls; const realFetch = globalThis.fetch;

  before(async () => {
    db = createQueryClient(getPool()); await resetDisposableMysqlDatabase(getPool());
    await db.execute('INSERT INTO reseller_commerce_settings (id, return_window_days) VALUES (1, 7) ON DUPLICATE KEY UPDATE return_window_days = 7');
    for (const [k, v] of [['fb_pixel_id', '123456789012345'], ['fb_capi_token', 'test-token'], ['fb_pixel_enabled', '1']]) {
      await db.execute('INSERT INTO settings (setting_key, setting_value) VALUES (?,?) ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value)', [k, v]);
    }
  });
  after(async () => { globalThis.fetch = realFetch; if (MYSQL_HOST) await closePool(); });
  beforeEach(async () => {
    await db.execute('DELETE FROM capi_order_events');
    calls = [];
    globalThis.fetch = async (url, init) => { calls.push(JSON.parse(init.body).data[0]); return { ok: true, text: async () => JSON.stringify({ events_received: 1 }) }; };
  });

  async function order({ daysAgo = 10, status = 'delivered', remember = true } = {}) {
    seq += 1;
    const id = (await db.execute("INSERT INTO orders (invoice_no,customer_name,customer_phone,shipping_address,order_status,payment_status,total_paisa,client_ip) VALUES (?,?,?,?,?,'paid',250000,'1.2.3.4')", [`INV-C${seq}`, 'Buyer One', '01712345678', 'Dhaka', status])).insertId;
    await db.execute("INSERT INTO order_status_history (order_id,to_status,created_at) VALUES (?,'delivered',DATE_SUB(UTC_TIMESTAMP(),INTERVAL ? DAY))", [id, daysAgo]);
    if (remember) await capi.rememberOrderBrowser({ orderId: id, fbp: 'fb.1.1.2', fbc: 'fb.1.1.3', userAgent: 'UA' });
    return id;
  }

  test('sent once after the return window, with the order value and hashed phone', async () => {
    const id = await order({ daysAgo: 10 });
    const first = await capi.sendConfirmedBuyerEvents(50);
    assert.equal(first.sent, 1);
    const ev = calls.find((c) => c.event_id === `cp_INV-C${seq}`);
    assert.equal(ev.event_name, 'ConfirmedPurchase');
    assert.equal(ev.custom_data.value, 2500);
    assert.equal(ev.user_data.fbp, 'fb.1.1.2');
    assert.match(ev.user_data.ph[0], /^[0-9a-f]{64}$/);
    const again = await capi.sendConfirmedBuyerEvents(50);
    assert.equal(again.sent, 0);
    const row = await db.queryOne('SELECT confirmed_sent_at FROM capi_order_events WHERE order_id=?', [id]);
    assert.ok(row.confirmed_sent_at);
  });

  test('not sent while the return window is open, after a return request, a refund or when not delivered', async () => {
    const early = await order({ daysAgo: 2 });
    const returned = await order({ daysAgo: 20 });
    const customer = (await db.execute("INSERT INTO customers (name,phone,password_hash,status) VALUES ('Buyer','01712345600','x',1)")).insertId;
    await db.execute("INSERT INTO customer_return_requests (order_id,customer_id,claim_type,reason,status) VALUES (?,?,'return','Wrong size','requested')", [returned, customer]);
    const cancelled = await order({ daysAgo: 20, status: 'cancelled' });
    const result = await capi.sendConfirmedBuyerEvents(50);
    assert.deepEqual(calls.map((c) => c.event_id), []);
    assert.equal(result.sent, 0);
    for (const id of [early, returned, cancelled]) {
      const row = await db.queryOne('SELECT confirmed_sent_at FROM capi_order_events WHERE order_id=?', [id]);
      assert.equal(row.confirmed_sent_at, null);
    }
  });

  test('a failed send is retried later and nothing is sent when Meta is not configured', async () => {
    const id = await order({ daysAgo: 12 });
    globalThis.fetch = async () => ({ ok: false, text: async () => JSON.stringify({ error: { message: 'down' } }) });
    assert.equal((await capi.sendConfirmedBuyerEvents(50)).sent, 0);
    assert.equal((await db.queryOne('SELECT confirmed_sent_at FROM capi_order_events WHERE order_id=?', [id])).confirmed_sent_at, null);
    globalThis.fetch = async (url, init) => { calls.push(JSON.parse(init.body).data[0]); return { ok: true, text: async () => '{"events_received":1}' }; };
    assert.equal((await capi.sendConfirmedBuyerEvents(50)).sent, 1);
    await db.execute("UPDATE settings SET setting_value='' WHERE setting_key='fb_capi_token'");
    const off = await capi.sendConfirmedBuyerEvents(50);
    assert.equal(off.skipped, true);
    await db.execute("UPDATE settings SET setting_value='test-token' WHERE setting_key='fb_capi_token'");
  });
});
