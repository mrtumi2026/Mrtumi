'use strict';

// Home page choices: which vendors rotate in "For you", which shops come first, which categories show.
// Everything is kept in the settings table. An empty value means "decide automatically".
const mysql = require('../db/mysqlPool');
const settingsRepository = require('./settingsRepository');
const { ValidationError } = require('../utils/errors');

const KEYS = Object.freeze({
  pickVendors: 'home_pick_vendor_ids', // 0 stands for the store's own products
  shopOrder: 'home_shop_order_ids',
  sections: 'home_section_category_ids',
  hiddenIcons: 'home_icon_hidden_category_ids',
});
const FOR_YOU_COUNT = 24;
const SHOP_ROW_LIMIT = 12;
const SECTION_LIMIT = 6;
const NEW_SHOP_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;

const PUBLIC_VENDOR = "v.`status` = 1 AND v.`verified` = 1 AND (v.`lifecycle_status` = 'active' OR v.`lifecycle_status` IS NULL) AND (v.`store_status` = 1 OR v.`store_status` IS NULL)";

function parseIds(value) {
  return [...new Set(String(value ?? '').split(',').map((part) => part.trim()).filter((part) => /^\d+$/.test(part)).map(Number))];
}

function readChoices(settings = {}) {
  return {
    pickVendorIds: parseIds(settings[KEYS.pickVendors]),
    shopOrderIds: parseIds(settings[KEYS.shopOrder]).filter((id) => id > 0),
    sectionIds: parseIds(settings[KEYS.sections]).filter((id) => id > 0).slice(0, SECTION_LIMIT),
    hiddenIconIds: parseIds(settings[KEYS.hiddenIcons]).filter((id) => id > 0),
  };
}

const dhakaDay = (nowMs = Date.now()) => new Date(nowMs + DHAKA_OFFSET_MS).toISOString().slice(0, 10);

/**
 * Today's "For you" product ids. Every vendor gives one product before any vendor gives a second,
 * products in stock come first, and the order is reshuffled once a day (Bangladesh date).
 */
async function pickForYouIds(client, { activeWhere, inStockSql, vendorIds = [], day, limit = FOR_YOU_COUNT }) {
  const run = async (ids) => {
    const clauses = [activeWhere];
    const filterParams = [];
    if (ids.length) {
      const vendors = ids.filter((id) => id > 0);
      const parts = [];
      if (ids.includes(0)) parts.push('p.`vendor_id` IS NULL');
      if (vendors.length) {
        parts.push(`p.\`vendor_id\` IN (${vendors.map(() => '?').join(',')})`);
        filterParams.push(...vendors);
      }
      clauses.push(`(${parts.join(' OR ')})`);
    }
    const rows = await client.queryAll(
      `SELECT ranked.id FROM (
         SELECT p.\`id\` AS id, COALESCE(p.\`vendor_id\`, 0) AS vendor_key,
           ROW_NUMBER() OVER (
             PARTITION BY COALESCE(p.\`vendor_id\`, 0)
             ORDER BY (CASE WHEN ${inStockSql} THEN 0 ELSE 1 END), MD5(CONCAT(?, ':', p.\`id\`))
           ) AS turn
         FROM \`products\` p LEFT JOIN \`vendors\` v ON v.\`id\` = p.\`vendor_id\`
         WHERE ${clauses.join(' AND ')}
       ) ranked
       ORDER BY ranked.turn, MD5(CONCAT(?, ':v', ranked.vendor_key))
       LIMIT ${Number(limit)}`,
      [day, ...filterParams, day]
    );
    return rows.map((row) => Number(row.id));
  };
  const chosen = await run(vendorIds);
  // If every chosen vendor has nothing to sell, show everyone instead of an empty home page.
  return chosen.length || !vendorIds.length ? chosen : run([]);
}

async function listPublicShops(client, activeWhere) {
  return client.queryAll(
    `SELECT v.\`id\`, v.\`shop_name\`, v.\`slug\`, v.\`logo_url\`, v.\`created_at\`,
       COUNT(p.\`id\`) AS product_count, COALESCE(SUM(p.\`sold_count\`), 0) AS sold_total
     FROM \`vendors\` v JOIN \`products\` p ON p.\`vendor_id\` = v.\`id\`
     WHERE ${PUBLIC_VENDOR} AND v.\`slug\` IS NOT NULL AND v.\`slug\` <> '' AND ${activeWhere}
     GROUP BY v.\`id\`, v.\`shop_name\`, v.\`slug\`, v.\`logo_url\`, v.\`created_at\``
  );
}

/** The admin's shops first, in the admin's order; then newest and best-selling shops by turns. */
function arrangeShops(shops, orderIds = [], nowMs = Date.now(), limit = SHOP_ROW_LIMIT) {
  const byId = new Map(shops.map((shop) => [Number(shop.id), shop]));
  const picked = [];
  const used = new Set();
  const take = (shop) => {
    if (!shop || used.has(Number(shop.id)) || picked.length >= limit) return false;
    used.add(Number(shop.id));
    picked.push(shop);
    return true;
  };
  for (const id of orderIds) take(byId.get(id));
  const time = (shop) => new Date(shop.created_at || 0).getTime() || 0;
  const queues = [
    [...shops].sort((a, b) => time(b) - time(a) || Number(b.id) - Number(a.id)),
    [...shops].sort((a, b) => Number(b.sold_total) - Number(a.sold_total) || Number(b.product_count) - Number(a.product_count) || Number(a.id) - Number(b.id)),
  ];
  for (let turn = 0; picked.length < limit && queues.some((queue) => queue.length); turn += 1) {
    const queue = queues[turn % 2];
    while (queue.length && !take(queue.shift()));
  }
  return picked.map((shop) => ({ ...shop, is_new: nowMs - time(shop) < NEW_SHOP_DAYS * DAY_MS }));
}

/** Big category sections: the admin's list in order, otherwise the first featured categories with products. */
function arrangeSections(categories, sectionIds = []) {
  const stocked = categories.filter((category) => category.product_count > 0);
  const chosen = sectionIds.map((id) => stocked.find((category) => category.id === id)).filter(Boolean);
  return (chosen.length ? chosen : stocked.filter((category) => category.front_view)).slice(0, SECTION_LIMIT);
}

/** Small icons at the top: every category with products that the admin has not hidden. */
function arrangeIcons(categories, { sectionIds = [], hiddenIconIds = [] } = {}) {
  const rank = (category) => {
    const index = sectionIds.indexOf(category.id);
    return index < 0 ? sectionIds.length : index;
  };
  return categories
    .filter((category) => category.product_count > 0 && !hiddenIconIds.includes(category.id))
    .sort((a, b) => rank(a) - rank(b));
}

async function getAdminPage(activeWhere) {
  const settings = await settingsRepository.getAllSettings();
  const choices = readChoices(settings);
  const client = mysql.createQueryClient(mysql.getPool());
  const [shops, categories, own] = await Promise.all([
    listPublicShops(client, activeWhere),
    client.queryAll(
      `SELECT c.\`id\`, c.\`name_bn\`, c.\`name_en\`, c.\`icon\`, c.\`front_view\`,
         (SELECT COUNT(*) FROM \`products\` p LEFT JOIN \`vendors\` v ON v.\`id\` = p.\`vendor_id\`
           WHERE p.\`category_id\` = c.\`id\` AND ${activeWhere}) AS product_count
       FROM \`categories\` c WHERE c.\`status\` = 1 ORDER BY c.\`sort_order\` ASC, c.\`id\` ASC`
    ),
    client.queryOne('SELECT COUNT(*) AS cnt FROM `products` p LEFT JOIN `vendors` v ON v.`id` = p.`vendor_id` WHERE p.`vendor_id` IS NULL AND ' + activeWhere),
  ]);
  const position = (list, id) => (list.includes(id) ? list.indexOf(id) + 1 : '');
  return {
    pickAll: !choices.pickVendorIds.length,
    ownStore: { product_count: Number(own?.cnt || 0), picked: choices.pickVendorIds.includes(0) },
    shops: shops
      .map((shop) => ({
        id: Number(shop.id),
        shop_name: shop.shop_name,
        product_count: Number(shop.product_count),
        picked: choices.pickVendorIds.includes(Number(shop.id)),
        position: position(choices.shopOrderIds, Number(shop.id)),
      }))
      .sort((a, b) => (a.position || 1e9) - (b.position || 1e9) || Number(b.picked) - Number(a.picked) || a.id - b.id),
    categories: categories.map((category) => ({
      id: Number(category.id),
      name_bn: category.name_bn,
      name_en: category.name_en,
      icon: category.icon,
      product_count: Number(category.product_count),
      showIcon: !choices.hiddenIconIds.includes(Number(category.id)),
      position: position(choices.sectionIds, Number(category.id)),
    })),
    sectionLimit: SECTION_LIMIT,
  };
}

// Reads "name_<id>" position boxes and returns the ids in the order the admin typed.
function orderedByPosition(input, prefix, ids) {
  return ids
    .map((id) => {
      const raw = String(input[`${prefix}_${id}`] ?? '').trim();
      if (!raw) return null;
      if (!/^\d{1,3}$/.test(raw) || Number(raw) < 1) throw new ValidationError('ক্রমের ঘরে ১ বা তার বড় সংখ্যা লিখুন, অথবা ঘরটি খালি রাখুন।');
      return { id, position: Number(raw) };
    })
    .filter(Boolean)
    .sort((a, b) => a.position - b.position || a.id - b.id)
    .map((row) => row.id);
}

async function saveChoices(input, actor = {}) {
  const shownShops = parseIds(input.shown_shop_ids);
  const shownCategories = parseIds(input.shown_category_ids);
  let picks = [];
  if (input.pick_mode === 'selected') {
    picks = parseIds([].concat(input.pick_vendor || []).join(','));
    if (!picks.length) throw new ValidationError('অন্তত একটি দোকানে টিক দিন, অথবা "সব দোকান" বেছে নিন।');
  }
  const sections = orderedByPosition(input, 'section', shownCategories);
  if (sections.length > SECTION_LIMIT) throw new ValidationError('নিচের বড় অংশে সর্বোচ্চ ৬টি ক্যাটাগরি রাখা যায়।');
  const shopOrder = orderedByPosition(input, 'shop_position', shownShops);
  const shownIcons = new Set(parseIds([].concat(input.show_icon || []).join(',')));
  await settingsRepository.saveSettings({
    [KEYS.pickVendors]: picks.join(','),
    [KEYS.shopOrder]: shopOrder.join(','),
    [KEYS.sections]: sections.join(','),
    [KEYS.hiddenIcons]: shownCategories.filter((id) => !shownIcons.has(id)).join(','),
  }, actor);
  return { picks: picks.length, shops: shopOrder.length, sections: sections.length };
}

module.exports = {
  KEYS, FOR_YOU_COUNT, SHOP_ROW_LIMIT, SECTION_LIMIT,
  parseIds, readChoices, dhakaDay, pickForYouIds, listPublicShops, arrangeShops, arrangeSections, arrangeIcons,
  getAdminPage, saveChoices,
};
