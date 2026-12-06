'use strict';
/**
 * Removes ALL products, vendors, customers and orders (and everything that hangs off them)
 * so the store can start with real data. Banners, categories, settings, delivery locations,
 * pages, blogs, campaigns and admin staff are NOT touched.
 *
 * Default is a dry run (counts only). To delete: node scripts/ops/purge-test-data.js --execute
 * Always take a database backup first (scripts/go-live.sh does one; or mysqldump).
 */
const { env } = require('../../src/config/env');
const { createPoolFromConfig } = require('../../src/db/mysqlPool');

const ROOTS = ['orders', 'customers', 'products', 'vendors'];
const EXECUTE = process.argv.includes('--execute');

async function main() {
  const pool = createPoolFromConfig(env.db);
  const conn = await pool.getConnection();
  const [[dbRow]] = await conn.query('SELECT DATABASE() AS db');
  const schema = dbRow.db;
  const [fks] = await conn.query(
    `SELECT k.TABLE_NAME AS child, k.COLUMN_NAME AS col, k.REFERENCED_TABLE_NAME AS parent, k.REFERENCED_COLUMN_NAME AS pcol, r.DELETE_RULE AS rule
       FROM information_schema.KEY_COLUMN_USAGE k
       JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA=k.TABLE_SCHEMA AND r.CONSTRAINT_NAME=k.CONSTRAINT_NAME AND r.TABLE_NAME=k.TABLE_NAME
      WHERE k.TABLE_SCHEMA=? AND k.REFERENCED_TABLE_NAME IS NOT NULL`, [schema]);
  const childrenOf = (parent) => fks.filter((f) => f.parent === parent && f.rule !== 'CASCADE' && f.rule !== 'SET NULL');
  const plan = new Map(); // table -> count
  const order = []; // [table, whereSql] deletion order (children first)
  const seen = new Set();

  // Collect: rows of `table` matching `where` plus every dependent row that would block deletion.
  function collect(table, where) {
    const key = `${table}::${where}`;
    if (seen.has(key)) return;
    seen.add(key);
    for (const f of childrenOf(table)) {
      if (f.child === table) continue;
      collect(f.child, `\`${f.col}\` IN (SELECT \`${f.pcol}\` FROM \`${table}\` WHERE ${where})`);
    }
    order.push([table, where]);
  }
  for (const root of ROOTS) collect(root, '1=1');

  await conn.beginTransaction();
  try {
    await conn.query('SET FOREIGN_KEY_CHECKS=1');
    for (const [table, where] of order) {
      const [[c]] = await conn.query(`SELECT COUNT(*) AS n FROM \`${table}\` WHERE ${where}`);
      if (Number(c.n)) plan.set(table, (plan.get(table) || 0) + Number(c.n));
      if (EXECUTE && Number(c.n)) await conn.query(`DELETE FROM \`${table}\` WHERE ${where}`);
    }
    if (EXECUTE) {
      for (const root of ROOTS) {
        const [[left]] = await conn.query(`SELECT COUNT(*) AS n FROM \`${root}\``);
        if (Number(left.n) !== 0) throw new Error(`${root} still has ${left.n} rows; rolled back`);
      }
      await conn.commit();
      for (const root of ROOTS) await conn.query(`ALTER TABLE \`${root}\` AUTO_INCREMENT=1`);
    } else {
      await conn.rollback();
    }
  } catch (e) {
    await conn.rollback();
    console.error('FAILED, nothing was changed:', e.code || e.message);
    process.exitCode = 1;
  } finally {
    conn.release();
  }
  console.log(EXECUTE ? 'DELETED (rows per table):' : 'DRY RUN - would delete (rows per table):');
  for (const [t, n] of plan) console.log(`  ${t}: ${n}`);
  await pool.end();
}
main().catch((e) => { console.error('ERR', e.code || e.message); process.exit(1); });
