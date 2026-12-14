'use strict';

const mysql = require('../db/mysqlPool');
const { ValidationError, NotFoundError } = require('../utils/errors');

const MAX_ITEMS = 60;

function client() { return mysql.createQueryClient(mysql.getPool()); }
function text(value, max, label, required = false) {
  const out = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (required && !out) throw new ValidationError(`${label} লিখুন।`);
  if (out.length > max) throw new ValidationError(`${label} ${max} অক্ষরের মধ্যে রাখুন।`);
  return out;
}
// One size per line: "M | বুক ৩৮ ইঞ্চি, লম্বা ২৭ ইঞ্চি". The part after "|" is the measurement and may be empty.
function parseItems(raw) {
  const lines = Array.isArray(raw) ? raw : String(raw ?? '').split(/\r?\n/);
  const items = [];
  const seen = new Set();
  for (const line of lines) {
    const [label, ...rest] = String(line).split('|');
    const name = text(label, 80, 'সাইজের নাম');
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) throw new ValidationError(`সাইজ “${name}” দুইবার দেওয়া হয়েছে।`);
    seen.add(key);
    items.push({ label: name, measure: text(rest.join('|'), 255, 'মাপ') });
  }
  if (items.length > MAX_ITEMS) throw new ValidationError(`একটি সেটে সর্বোচ্চ ${MAX_ITEMS}টি সাইজ রাখা যায়।`);
  return items;
}

async function listSets({ includeArchived = false } = {}) {
  const db = client();
  const sets = await db.queryAll(`SELECT id,name_bn,name_en,status,sort_order FROM size_sets ${includeArchived ? '' : 'WHERE status=1'} ORDER BY sort_order,id`);
  if (!sets.length) return [];
  const items = await db.queryAll(`SELECT size_set_id,label,measure_text,sort_order FROM size_set_items WHERE size_set_id IN (${sets.map(() => '?').join(',')}) ORDER BY size_set_id,sort_order,id`, sets.map((s) => Number(s.id)));
  return sets.map((set) => ({ ...set, items: items.filter((i) => Number(i.size_set_id) === Number(set.id)).map((i) => ({ label: i.label, measure: i.measure_text })) }));
}
async function getSet(id) {
  const sets = await listSets({ includeArchived: true });
  return sets.find((s) => Number(s.id) === Number(id)) || null;
}

async function saveSet(input) {
  const nameBn = text(input.name_bn, 120, 'সেটের নাম', true);
  const nameEn = text(input.name_en, 120, 'ইংরেজি নাম') || nameBn;
  const items = parseItems(input.items);
  const id = input.id ? Number(input.id) : 0;
  return mysql.withTransaction(async (tx) => {
    let setId = id;
    if (id) {
      if (!await tx.queryOne('SELECT id FROM size_sets WHERE id=? FOR UPDATE', [id])) throw new NotFoundError('সাইজ সেট পাওয়া যায়নি।');
      await tx.execute('UPDATE size_sets SET name_bn=?,name_en=?,status=1 WHERE id=?', [nameBn, nameEn, id]);
      await tx.execute('DELETE FROM size_set_items WHERE size_set_id=?', [id]);
    } else {
      if (await tx.queryOne('SELECT id FROM size_sets WHERE name_en=? LIMIT 1', [nameEn])) throw new ValidationError('এই নামে সেট আগেই আছে।');
      const max = await tx.queryOne('SELECT COALESCE(MAX(sort_order),0) AS n FROM size_sets');
      const added = await tx.execute('INSERT INTO size_sets(name_bn,name_en,sort_order) VALUES(?,?,?)', [nameBn, nameEn, Number(max.n) + 1]);
      setId = Number(added.insertId);
    }
    for (const [index, item] of items.entries()) {
      await tx.execute('INSERT INTO size_set_items(size_set_id,label,measure_text,sort_order) VALUES(?,?,?,?)', [setId, item.label, item.measure, index + 1]);
    }
    return { id: setId };
  });
}

// A set is hidden, never deleted: products keep their own copy of the sizes and chart.
async function archiveSet(id) {
  const setId = Number(id);
  return mysql.withTransaction(async (tx) => {
    if (!await tx.queryOne('SELECT id FROM size_sets WHERE id=? FOR UPDATE', [setId])) throw new NotFoundError('সাইজ সেট পাওয়া যায়নি।');
    await tx.execute('UPDATE size_sets SET status=0 WHERE id=?', [setId]);
    await tx.execute('UPDATE categories SET default_size_set_id=NULL WHERE default_size_set_id=?', [setId]);
    await tx.execute('UPDATE subcategories SET default_size_set_id=NULL WHERE default_size_set_id=?', [setId]);
    return { id: setId };
  });
}

async function setDefault(level, targetId, setId) {
  const table = level === 'subcategory' ? 'subcategories' : 'categories';
  const target = Number(targetId);
  if (!Number.isSafeInteger(target) || target < 1) throw new ValidationError('ক্যাটাগরি বেছে নিন।');
  const chosen = setId ? Number(setId) : null;
  const db = client();
  if (chosen && !await db.queryOne('SELECT id FROM size_sets WHERE id=? AND status=1', [chosen])) throw new ValidationError('সাইজ সেট পাওয়া যায়নি।');
  const result = await db.execute(`UPDATE ${table} SET default_size_set_id=? WHERE id=?`, [chosen, target]);
  if (!result.affectedRows && !await db.queryOne(`SELECT id FROM ${table} WHERE id=?`, [target])) throw new NotFoundError('ক্যাটাগরি পাওয়া যায়নি।');
  return { level, targetId: target, setId: chosen };
}

// Sub-category default wins over the category default.
async function defaultSetFor(categoryId, subcategoryId) {
  const db = client();
  let setId = null;
  if (subcategoryId) setId = (await db.queryOne('SELECT default_size_set_id AS id FROM subcategories WHERE id=?', [Number(subcategoryId)]))?.id || null;
  if (!setId && categoryId) setId = (await db.queryOne('SELECT default_size_set_id AS id FROM categories WHERE id=?', [Number(categoryId)]))?.id || null;
  return setId ? Number(setId) : null;
}

async function listCategoryDefaults() {
  const db = client();
  const [categories, subcategories] = await Promise.all([
    db.queryAll('SELECT id,name_bn AS name,default_size_set_id FROM categories ORDER BY name_bn'),
    db.queryAll('SELECT s.id,s.name_bn AS name,s.category_id,c.name_bn AS category_name,s.default_size_set_id FROM subcategories s JOIN categories c ON c.id=s.category_id ORDER BY c.name_bn,s.name_bn'),
  ]);
  return { categories, subcategories };
}

// The chart on a product is its own editable copy, pre-filled from the set.
function chartFromSet(set, labels = null) {
  if (!set) return [];
  const wanted = labels ? new Set(labels.map((l) => String(l).toLowerCase())) : null;
  return set.items.filter((i) => !wanted || wanted.has(i.label.toLowerCase())).map((i) => ({ label: i.label, measure: i.measure }));
}
async function saveProductChart(productId, { setId, chart }) {
  const id = Number(productId);
  const rows = parseItems(chart).map((i) => ({ label: i.label, measure: i.measure }));
  const db = client();
  if (!await db.queryOne('SELECT id FROM products WHERE id=?', [id])) throw new NotFoundError('পণ্য পাওয়া যায়নি।');
  const chosen = setId ? Number(setId) : null;
  await db.execute('UPDATE products SET size_set_id=?,size_chart_json=? WHERE id=?', [chosen, rows.length ? JSON.stringify(rows) : null, id]);
  return { id, rows: rows.length };
}
function readChart(json) {
  try { const rows = JSON.parse(String(json || '[]')); return Array.isArray(rows) ? rows.filter((r) => r && r.label).map((r) => ({ label: String(r.label), measure: String(r.measure || '') })) : []; } catch (_e) { return []; }
}

module.exports = { parseItems, listSets, getSet, saveSet, archiveSet, setDefault, defaultSetFor, listCategoryDefaults, chartFromSet, saveProductChart, readChart, MAX_ITEMS };
