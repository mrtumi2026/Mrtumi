'use strict';

// Re-review of vendor products. Whatever a customer can see or pay for goes back
// to the admin when a vendor changes it. Stock counts and on/off switches do not,
// otherwise every restock would pull the product out of the shop.
//
// The version the admin last approved is kept in vendor_product_history, so the
// admin can see exactly what changed. No extra table is needed.

const { getPool, createQueryClient } = require('../db/mysqlPool');

const REQUESTED = 'review_requested';
const APPROVED = 'review_approved';

const PRODUCT_COLUMNS = `p.name_bn,p.name_en,p.category_id,p.brand_id,p.regular_price_paisa,p.sale_price_paisa,
  p.wholesale_price_paisa,p.image_url,p.short_desc_bn,p.description_bn,p.unit_label,p.is_returnable,
  p.affiliate_rate_bps,p.reseller_mode,p.reseller_rate_bps,p.reseller_price_paisa,
  c.name_bn AS category_name,b.name_bn AS brand_name`;

const FIELDS = [
  ['name_bn', 'পণ্যের নাম', 'Name', (s) => s.name_bn],
  ['name_en', 'ইংরেজি নাম', 'English name', (s) => s.name_en],
  ['category_id', 'ক্যাটাগরি', 'Category', (s) => s.category_name],
  ['brand_id', 'ব্র্যান্ড', 'Brand', (s) => s.brand_name],
  ['regular_price_paisa', 'আগের/নিয়মিত দাম', 'Regular price', (s) => taka(s.regular_price_paisa)],
  ['sale_price_paisa', 'বিক্রয় দাম', 'Sale price', (s) => taka(s.sale_price_paisa)],
  ['wholesale_price_paisa', 'পাইকারি দাম', 'Wholesale price', (s) => taka(s.wholesale_price_paisa)],
  ['image_url', 'ছবি', 'Photo', (s) => s.image_url],
  ['short_desc_bn', 'সংক্ষিপ্ত বিবরণ', 'Short description', (s) => s.short_desc_bn],
  ['description_bn', 'বিস্তারিত বিবরণ', 'Description', (s) => s.description_bn],
  ['unit_label', 'একক', 'Unit', (s) => s.unit_label],
  ['is_returnable', 'ফেরত', 'Return', (s) => (Number(s.is_returnable) === 1 ? 'ফেরতযোগ্য' : 'ফেরতযোগ্য নয়')],
  ['affiliate_rate_bps', 'অ্যাফিলিয়েট কমিশন', 'Affiliate commission', (s) => rate(s.affiliate_rate_bps)],
  ['reseller_mode', 'রিসেলারের নিয়ম', 'Reseller rule', (s) => RESELLER_RULE[String(s.reseller_mode || '')]],
  ['reseller_rate_bps', 'রিসেলার কমিশন', 'Reseller commission', (s) => rate(s.reseller_rate_bps)],
  ['reseller_price_paisa', 'রিসেলার দাম', 'Reseller price', (s) => (s.reseller_price_paisa == null ? 'নেই' : taka(s.reseller_price_paisa))],
];

const RESELLER_RULE = { '': 'রিসেলার বিক্রি করবে না', commission: 'শতাংশ কমিশন', price: 'রিসেলার দাম' };
function rate(bps) { return bps === null || bps === undefined ? 'নেই' : `${Number(bps) / 100}%`; }

function taka(paisa) { return `৳${(Number(paisa || 0) / 100).toFixed(2).replace(/\.00$/, '')}`; }

// Line endings and empty-versus-null must not count as a change.
function normal(value) { return String(value ?? '').replace(/\r\n?/g, '\n').trim(); }

function sameContent(a, b) {
  return FIELDS.every(([key]) => normal(a[key]) === normal(b[key]));
}

async function takeSnapshot(tx, productId) {
  const product = await tx.queryOne(`SELECT ${PRODUCT_COLUMNS} FROM products p
    LEFT JOIN categories c ON c.id=p.category_id LEFT JOIN brands b ON b.id=p.brand_id WHERE p.id=?`, [productId]);
  const variants = await tx.queryAll('SELECT id,variant_sku,size_label,color_label,price_paisa,image_url FROM product_variants WHERE product_id=? ORDER BY id', [productId]);
  return {
    ...product,
    variants: variants.map((v) => ({ id: Number(v.id), variant_sku: v.variant_sku, size_label: v.size_label, color_label: v.color_label, price_paisa: Number(v.price_paisa), image_url: String(v.image_url || '') })),
  };
}

// Call after the change is written. `approvedSnapshot` was taken before it.
async function recordRequestTx(tx, productId, vendorId, approvedSnapshot) {
  await tx.execute('INSERT INTO vendor_product_history(product_id,vendor_id,action,before_json) VALUES(?,?,?,?)',
    [productId, vendorId, REQUESTED, JSON.stringify(approvedSnapshot)]);
}

// Hides the product until the admin approves it again.
async function holdForReviewTx(tx, productId, vendorId) {
  await tx.execute("UPDATE products SET status=0,approval_status='pending',approval_rejection_reason='' WHERE id=? AND vendor_id=?", [productId, vendorId]);
}

async function recordApprovalTx(tx, productId, vendorId) {
  await tx.execute('INSERT INTO vendor_product_history(product_id,vendor_id,action) VALUES(?,?,?)', [productId, vendorId, APPROVED]);
}

function parse(value) {
  if (!value) return null;
  if (typeof value !== 'string' && !Buffer.isBuffer(value)) return value;
  try { return JSON.parse(String(value)); } catch (_error) { return null; }
}

function variantText(v) {
  return `${[v.size_label, v.color_label].filter(Boolean).join(' / ') || v.variant_sku} — ${taka(v.price_paisa)} (SKU ${v.variant_sku})`;
}

function describeChanges(before, after) {
  const changes = [];
  for (const [key, bn, en, show] of FIELDS) {
    // A version saved before a field existed has nothing to compare it with.
    if (before[key] === undefined || normal(before[key]) === normal(after[key])) continue;
    changes.push({ key, bn, en, from: normal(show(before)), to: normal(show(after)) });
  }
  const old = new Map((before.variants || []).map((v) => [Number(v.id), v]));
  for (const variant of after.variants || []) {
    const previous = old.get(Number(variant.id));
    if (!previous) changes.push({ key: 'variant', bn: 'নতুন ভ্যারিয়েন্ট', en: 'New variant', from: '', to: variantText(variant) });
    else if (variantText(previous) !== variantText(variant)) changes.push({ key: 'variant', bn: 'ভ্যারিয়েন্ট', en: 'Variant', from: variantText(previous), to: variantText(variant) });
    // A version saved before options had photos has nothing to compare them with.
    if (previous && previous.image_url !== undefined && previous.image_url !== variant.image_url) {
      changes.push({ key: 'variant_photo', bn: `ভ্যারিয়েন্টের ছবি (${variant.variant_sku})`, en: `Option photo (${variant.variant_sku})`, from: previous.image_url, to: variant.image_url });
    }
  }
  return changes;
}

const CONTENT_ACTIONS = "('created','updated','variant_created','variant_updated')";

// Changes whenever the vendor saves the product again. The approve button sends
// the value the admin was looking at, so a later edit cannot slip through unseen.
async function listReviewVersions(productIds, { pool = null } = {}) {
  const ids = [...new Set(productIds.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
  if (!ids.length) return new Map();
  const db = createQueryClient(pool || getPool());
  const rows = await db.queryAll(`SELECT product_id,MAX(id) AS version FROM vendor_product_history
    WHERE action IN ${CONTENT_ACTIONS} AND product_id IN (${ids.map(() => '?').join(',')}) GROUP BY product_id`, ids);
  return new Map(rows.map((r) => [Number(r.product_id), Number(r.version)]));
}

async function currentVersionTx(tx, productId) {
  const row = await tx.queryOne(`SELECT MAX(id) AS version FROM vendor_product_history WHERE product_id=? AND action IN ${CONTENT_ACTIONS}`, [productId]);
  return Number(row?.version || 0);
}

// For each id that was approved before and is waiting again: what is different now.
// Returns Map(productId -> changes[]). Brand-new submissions are not in the map.
async function listReviewChanges(productIds, { pool = null } = {}) {
  const ids = [...new Set(productIds.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
  const result = new Map();
  if (!ids.length) return result;
  const db = createQueryClient(pool || getPool());
  const marks = ids.map(() => '?').join(',');
  const rows = await db.queryAll(`SELECT h.product_id,h.before_json FROM vendor_product_history h
    JOIN (SELECT r.product_id,MIN(r.id) AS id FROM vendor_product_history r
      WHERE r.action='${REQUESTED}' AND r.product_id IN (${marks})
        AND r.id > COALESCE((SELECT MAX(a.id) FROM vendor_product_history a WHERE a.product_id=r.product_id AND a.action='${APPROVED}'),0)
      GROUP BY r.product_id) first_request ON first_request.id=h.id`, ids);
  for (const row of rows) {
    const before = parse(row.before_json);
    if (before) result.set(Number(row.product_id), describeChanges(before, await takeSnapshot(db, Number(row.product_id))));
  }
  return result;
}

// Numbers for the admin notification: products waiting, and how many of them are edits.
async function pendingSummary({ pool = null, limit = 5 } = {}) {
  const db = createQueryClient(pool || getPool());
  const rows = await db.queryAll(`SELECT p.id,p.name_bn,v.shop_name,
      EXISTS(SELECT 1 FROM vendor_product_history r WHERE r.product_id=p.id AND r.action='${REQUESTED}'
        AND r.id > COALESCE((SELECT MAX(a.id) FROM vendor_product_history a WHERE a.product_id=p.id AND a.action='${APPROVED}'),0)) AS is_edit
    FROM products p JOIN vendors v ON v.id=p.vendor_id
    WHERE p.is_archived=0 AND p.approval_status='pending' ORDER BY p.updated_at DESC,p.id DESC`);
  const edits = rows.filter((r) => Number(r.is_edit) === 1).length;
  return {
    total: rows.length,
    edits,
    fresh: rows.length - edits,
    latest: rows.slice(0, limit).map((r) => ({ id: Number(r.id), name: r.name_bn, shop: r.shop_name, isEdit: Number(r.is_edit) === 1 })),
  };
}

module.exports = {
  sameContent, describeChanges, takeSnapshot, recordRequestTx, holdForReviewTx, recordApprovalTx,
  listReviewChanges, listReviewVersions, currentVersionTx, pendingSummary,
};
