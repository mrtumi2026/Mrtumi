'use strict';

/**
 * Anti-spam limits for website orders, set in Admin → Order Restriction.
 * They apply only after the admin saves the switch as "Active".
 */
const { ConflictError } = require('../utils/errors');

const KEYS = ['order_restriction_enabled', 'max_orders_per_hour', 'duplicate_order_block_minutes'];
// Mobile networks put many real shoppers behind one address, so the address limit is looser.
const IP_MULTIPLIER = 4;

function wholeNumber(value, max) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? Math.min(n, max) : 0;
}

function signature(lines) {
  return lines.map((l) => `${Number(l.productId)}:${Number(l.variantId || 0)}:${Number(l.qty)}`).sort().join(',');
}

async function assertOrderAllowed(db, { phone, ip, items, locale = 'bn' }) {
  const rows = await db.queryAll(`SELECT setting_key,setting_value FROM settings WHERE setting_key IN (${KEYS.map(() => '?').join(',')})`, KEYS);
  const settings = Object.fromEntries(rows.map((r) => [r.setting_key, r.setting_value]));
  if (settings.order_restriction_enabled !== '1') return;
  const say = (en, bn) => (locale === 'en' ? en : bn);

  const perHour = wholeNumber(settings.max_orders_per_hour, 1000);
  if (perHour) {
    const count = async (column, value) => Number((await db.queryOne(
      `SELECT COUNT(*) AS n FROM orders WHERE ${column}=? AND order_status<>'cancelled' AND created_at>DATE_SUB(CURRENT_TIMESTAMP, INTERVAL 1 HOUR)`, [value],
    ))?.n || 0);
    const address = String(ip || '').slice(0, 64);
    if (await count('customer_phone', phone) >= perHour || (address && await count('client_ip', address) >= perHour * IP_MULTIPLIER)) {
      throw new ConflictError(say('Too many orders in a short time. Please try again later or call us.', 'অল্প সময়ে অনেকগুলো অর্ডার হয়েছে। কিছুক্ষণ পরে চেষ্টা করুন বা আমাদের ফোন করুন।'));
    }
  }

  const minutes = wholeNumber(settings.duplicate_order_block_minutes, 10080);
  if (minutes) {
    const recent = await db.queryAll(
      `SELECT o.id,oi.product_id,oi.variant_id,oi.qty FROM orders o JOIN order_items oi ON oi.order_id=o.id
        WHERE o.customer_phone=? AND o.order_status<>'cancelled' AND o.created_at>DATE_SUB(CURRENT_TIMESTAMP, INTERVAL ? MINUTE)`,
      [phone, minutes],
    );
    const byOrder = new Map();
    for (const row of recent) {
      if (!byOrder.has(row.id)) byOrder.set(row.id, []);
      byOrder.get(row.id).push({ productId: row.product_id, variantId: row.variant_id, qty: row.qty });
    }
    const wanted = signature(items);
    if ([...byOrder.values()].some((lines) => signature(lines) === wanted)) {
      throw new ConflictError(say('We already received this same order from your number a moment ago.', 'এই নম্বর থেকে একই অর্ডার একটু আগেই আমরা পেয়েছি।'));
    }
  }
}

module.exports = { assertOrderAllowed };
