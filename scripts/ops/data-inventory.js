'use strict';
// Read-only: lists who owns what, so test/demo data can be told apart from real data. Changes nothing.
const { env } = require('../../src/config/env');
const { createPoolFromConfig } = require('../../src/db/mysqlPool');
(async () => {
  const pool = createPoolFromConfig(env.db);
  const q = async (sql) => (await pool.query(sql))[0];
  const show = (title, rows) => { console.log(`\n== ${title} (${rows.length})`); rows.forEach((r) => console.log(Object.values(r).join(' | '))); };
  show('vendors: id|shop|status|products|orders|created', await q("SELECT v.id,v.shop_name,v.status,(SELECT COUNT(*) FROM products p WHERE p.vendor_id=v.id) AS prods,(SELECT COUNT(*) FROM vendor_sub_orders s WHERE s.vendor_id=v.id) AS subs,DATE(v.created_at) AS d FROM vendors v ORDER BY v.id"));
  show('products without vendor', await q("SELECT COUNT(*) AS n FROM products WHERE vendor_id IS NULL"));
  show('customers: id|name|phone|orders|created', await q("SELECT c.id,c.name,CONCAT(LEFT(c.phone,5),'***') AS ph,(SELECT COUNT(*) FROM orders o WHERE o.customer_id=c.id) AS orders,DATE(c.created_at) AS d FROM customers c ORDER BY c.id"));
  show('orders: status|count|first|last', await q("SELECT order_status,COUNT(*) AS n,MIN(DATE(created_at)) AS first_d,MAX(DATE(created_at)) AS last_d FROM orders GROUP BY order_status"));
  show('counts', await q("SELECT (SELECT COUNT(*) FROM products) products,(SELECT COUNT(*) FROM orders) orders,(SELECT COUNT(*) FROM customers) customers,(SELECT COUNT(*) FROM vendors) vendors,(SELECT COUNT(*) FROM reviews) reviews,(SELECT COUNT(*) FROM order_payments) payments"));
  show('delete-protection triggers (should be 7)', await q("SELECT COUNT(*) AS n FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND EVENT_MANIPULATION='DELETE'"));
  await pool.end();
})().catch((e) => { console.error('ERR', e.code || e.message); process.exit(1); });
