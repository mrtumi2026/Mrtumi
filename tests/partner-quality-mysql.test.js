'use strict';

/** Returns at the door, the 3-returns flag, the held bonus and the quality badge. */
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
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
const { getPool, createQueryClient, closePool } = require('../src/db/mysqlPool');
const { resetDisposableMysqlDatabase } = require('../scripts/qa/mysql-test-database');
const d7 = require('../src/repositories/d7Repository');
const quality = require('../src/services/partnerQualityService');

describe('Partner quality — MySQL', { skip: !MYSQL_HOST && 'SKIPPED locally: MySQL is required in CI' }, () => {
  let db;
  const ids = {};
  let seq = 0;

  async function door(resellerId) {
    seq += 1;
    const order = await db.execute(`INSERT INTO orders (invoice_no,customer_id,customer_name,customer_phone,shipping_address,subtotal_paisa,total_paisa,order_status,payment_method,reseller_id)
      VALUES (?,?,'Buyer','01712345601','Dhaka',50000,50000,'shipped','cod',?)`, [`Q-${seq}`, ids.buyer, resellerId]);
    const item = await db.execute("INSERT INTO order_items (order_id,product_id,product_name,unit_price_paisa,qty,line_total_paisa) VALUES (?,?,'Product',50000,1,50000)", [order.insertId, ids.product]);
    return { id: Number(order.insertId), itemId: Number(item.insertId) };
  }
  const complain = (order, claimType = 'reasonable') => d7.requestReturn(ids.buyer, order.id, { claimType, reason: 'Delivery person is here', items: [{ orderItemId: order.itemId, qty: 1 }] });
  const flag = () => db.queryOne('SELECT * FROM partner_quality_flags WHERE reseller_id=?', [ids.reseller]);

  before(async () => {
    const pool = getPool();
    db = createQueryClient(pool);
    await resetDisposableMysqlDatabase(pool);
    const category = await db.execute("INSERT INTO categories (name_bn,name_en,slug,status) VALUES ('পরীক্ষা','Test','quality-test',1)");
    ids.reseller = (await db.execute("INSERT INTO resellers (name,shop_name,phone,password_hash,status,verified) VALUES ('R','Quality Reseller','01711110002','x',1,1)")).insertId;
    ids.buyer = (await db.execute("INSERT INTO customers (name,phone,password_hash,status) VALUES ('Buyer','01712345601','x',1)")).insertId;
    ids.product = (await db.execute("INSERT INTO products (sku,slug,name_bn,name_en,category_id,regular_price_paisa,sale_price_paisa,stock_on_hand,approval_status,status,is_returnable) VALUES ('Q-1','q-1','পণ্য','Product',?,50000,50000,100,'approved',1,1)", [category.insertId])).insertId;
  });
  after(async () => { if (MYSQL_HOST) await closePool(); });

  test('two door returns raise no flag, the third opens one and the month bonus is held', async () => {
    await complain(await door(ids.reseller));
    await complain(await door(ids.reseller), 'damaged');
    assert.equal(await flag(), null);
    assert.equal((await quality.resellerQuality(db, ids.reseller)).leftBeforeHold, 1);

    await complain(await door(ids.reseller), 'refusal');
    const row = await flag();
    assert.equal(row.status, 'open');
    assert.equal(Number(row.return_count), 3);
    assert.equal(await quality.openFlagCount(db), 1);
    const held = await quality.heldPeriods(db);
    assert.ok(held.has(`${ids.reseller}|${row.period}`));
    assert.equal((await quality.resellerQuality(db, ids.reseller)).held, true);
  });

  test('the administrator releases the bonus, or keeps it held', async () => {
    const row = await flag();
    assert.equal(await quality.decideFlag(db, row.id, 'release', 'Checked, buyers were wrong', null), true);
    assert.equal((await quality.heldPeriods(db)).has(`${ids.reseller}|${row.period}`), false);
    assert.equal(await quality.openFlagCount(db), 0);
    // A decision stays after another refresh.
    await quality.refreshFlags(db);
    assert.equal((await flag()).status, 'released');
    await quality.decideFlag(db, row.id, 'forfeit', '', null);
    assert.equal((await quality.heldPeriods(db)).has(`${ids.reseller}|${row.period}`), true);
    assert.equal(await quality.decideFlag(db, row.id, 'other', '', null).catch(() => 'bad'), 'bad');
  });

  test('a returned parcel that is later rejected no longer counts, and an open flag clears', async () => {
    await db.execute("UPDATE partner_quality_flags SET status='open' WHERE reseller_id=?", [ids.reseller]);
    await db.execute("UPDATE customer_return_requests SET status='rejected' WHERE id=(SELECT id FROM (SELECT MIN(id) AS id FROM customer_return_requests) x)");
    await quality.refreshFlags(db);
    assert.equal((await flag()).status, 'cleared');
    assert.equal((await quality.resellerQuality(db, ids.reseller)).monthReturns, 2);
  });

  test('after delivery nothing is counted and the badge follows the return rate', async () => {
    assert.equal(quality.badgeOf(2, 0).key, 'new');
    assert.equal(quality.badgeOf(98, 2).key, 'gold');
    assert.equal(quality.badgeOf(94, 6).key, 'silver');
    assert.equal(quality.badgeOf(88, 12).key, 'bronze');
    assert.equal(quality.badgeOf(70, 30).key, 'watch');
    const board = await quality.allQuality(db);
    const mine = board.resellers.find((r) => r.id === Number(ids.reseller));
    assert.ok(mine && mine.total >= 3 && mine.returned === 2);
  });
});
