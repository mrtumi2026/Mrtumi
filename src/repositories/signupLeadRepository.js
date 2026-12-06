'use strict';

const mysql = require('../db/mysqlPool');

const ROLES = new Set(['vendor', 'reseller', 'affiliate']);
// Only these typed answers are kept. Passwords, NID numbers and files are never accepted.
const KEEP = ['name', 'owner_name', 'shop_name', 'store_slug', 'email', 'address', 'district', 'upazila', 'business_category', 'business_type', 'payout_method', 'payout_number', 'parent_code'];

function normalizePhone(raw) {
  const digits = String(raw || '').replace(/[\s-]/g, '').replace(/^\+?88/, '');
  return /^01[3-9]\d{8}$/.test(digits) ? digits : '';
}
const clip = (value, max) => String(value ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);

async function saveLead({ role, fields, ip }, pool = null) {
  if (!ROLES.has(role)) return { saved: false };
  const phone = normalizePhone(fields?.phone);
  if (!phone) return { saved: false };
  const details = {};
  for (const key of KEEP) if (fields[key] != null && String(fields[key]).trim() !== '') details[key] = clip(fields[key], 500);
  const name = clip(details.name || details.owner_name, 191);
  const db = mysql.createQueryClient(pool || mysql.getPool());
  await db.execute(
    `INSERT INTO signup_leads(role,phone,name,shop_name,email,district,details_json,ip_address)
     VALUES(?,?,?,?,?,?,?,?)
     ON DUPLICATE KEY UPDATE
       name=IF(VALUES(name)<>'',VALUES(name),name), shop_name=IF(VALUES(shop_name)<>'',VALUES(shop_name),shop_name),
       email=IF(VALUES(email)<>'',VALUES(email),email), district=IF(VALUES(district)<>'',VALUES(district),district),
       details_json=VALUES(details_json), ip_address=VALUES(ip_address), touches=touches+1`,
    [role, phone, name, clip(details.shop_name, 191), clip(details.email, 191), clip(details.district, 80), JSON.stringify(details), clip(ip, 64)]);
  return { saved: true };
}

module.exports = { saveLead, normalizePhone, ROLES };
