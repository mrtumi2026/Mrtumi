'use strict';

// Flash Sale and Hot Deal: the on/off switch, the end time and the chosen products.
const mysql = require('../db/mysqlPool');
const settingsRepository = require('./settingsRepository');
const { parsePromoWindow } = require('./storefrontRepository');
const { recordAuditLog } = require('./auditLogRepository');
const { ValidationError } = require('../utils/errors');

const DEALS = Object.freeze({
  flash: { column: 'is_flash_sale', enabledKey: 'flash_sale_enabled', endKey: 'flash_sale_end' },
  hot: { column: 'is_hot_deal', enabledKey: 'hot_deal_enabled', endKey: 'hot_deal_end' },
});
const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;
const LIST_LIMIT = 300;

// "2026-12-01T21:30" typed by the admin is Bangladesh time, whatever the server clock uses.
function dhakaInputToIso(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(text) || !Number.isFinite(Date.parse(`${text}:00+06:00`))) {
    throw new ValidationError('শেষ সময়টি ঠিকভাবে দিন (তারিখ ও সময়)।');
  }
  return `${text}:00+06:00`;
}

function isoToDhakaInput(value) {
  const ms = Date.parse(String(value || '').trim());
  return Number.isFinite(ms) ? new Date(ms + DHAKA_OFFSET_MS).toISOString().slice(0, 16) : '';
}

const idList = (value) => [...new Set([].concat(value || []).flatMap((item) => String(item).split(','))
  .map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];

async function getDealsPage(nowMs = Date.now()) {
  const settings = await settingsRepository.getAllSettings();
  const deals = {};
  for (const [key, deal] of Object.entries(DEALS)) {
    const end = settings[deal.endKey] || '';
    deals[key] = {
      enabled: String(settings[deal.enabledKey] ?? '1') !== '0',
      endInput: isoToDhakaInput(end),
      ...parsePromoWindow(settings[deal.enabledKey], end, nowMs),
    };
  }
  const products = await mysql.queryAll(
    `SELECT p.id,p.sku,p.name_bn,p.name_en,p.sale_price_paisa,p.regular_price_paisa,p.is_flash_sale,p.is_hot_deal,
        p.status,p.approval_status,v.shop_name
      FROM products p LEFT JOIN vendors v ON v.id=p.vendor_id
      WHERE p.is_archived=0 AND p.approval_status='approved' AND p.status=1
      ORDER BY (p.is_flash_sale+p.is_hot_deal) DESC,p.id DESC LIMIT ${LIST_LIMIT}`
  );
  return { deals, products, limit: LIST_LIMIT };
}

// Only the products listed on the submitted page change; anything not shown keeps its marks.
async function saveDeals(input, actor = {}) {
  const shown = idList(input.shown_ids).slice(0, LIST_LIMIT);
  const next = {};
  for (const [key, deal] of Object.entries(DEALS)) {
    const enabled = String(input[`${key}_enabled`] || '') === '1';
    const end = dhakaInputToIso(input[`${key}_end`]);
    const ids = idList(input[`${key}_ids`]).filter((id) => shown.includes(id));
    if (enabled && end && Date.parse(end) <= Date.now()) {
      throw new ValidationError(`${key === 'flash' ? 'ফ্ল্যাশ সেল' : 'হট ডিল'}: শেষ সময় অবশ্যই এখনকার পরে হতে হবে।`);
    }
    // A flash sale always runs against a clock, so the countdown is never missing.
    if (key === 'flash' && enabled && ids.length && !end) {
      throw new ValidationError('ফ্ল্যাশ সেল চালু রাখতে শেষ সময় দিন, না হলে countdown timer দেখাবে না।');
    }
    next[key] = { ...deal, enabled, end, ids };
  }

  await settingsRepository.saveSettings(Object.fromEntries(Object.values(next).flatMap((deal) => [
    [deal.enabledKey, deal.enabled ? '1' : '0'], [deal.endKey, deal.end],
  ])), actor);

  await mysql.withTransaction(async (tx) => {
    for (const deal of Object.values(next)) {
      if (!shown.length) continue;
      const marks = (list) => list.map(() => '?').join(',');
      await tx.execute(`UPDATE products SET ${deal.column}=0 WHERE id IN (${marks(shown)})`, shown);
      if (deal.ids.length) await tx.execute(`UPDATE products SET ${deal.column}=1 WHERE id IN (${marks(deal.ids)})`, deal.ids);
    }
    await recordAuditLog({ actorType: 'admin', actorId: actor.id || null, action: 'admin.deals.updated', entityType: 'deals', entityId: 'flash_hot',
      afterState: Object.fromEntries(Object.entries(next).map(([key, deal]) => [key, { enabled: deal.enabled, end: deal.end, productIds: deal.ids }])),
      ipAddress: actor.ip || '', userAgent: actor.userAgent || '' }, tx);
  });
  return { flash: next.flash.ids.length, hot: next.hot.ids.length };
}

module.exports = { getDealsPage, saveDeals, dhakaInputToIso, isoToDhakaInput };
