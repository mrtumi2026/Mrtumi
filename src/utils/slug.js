'use strict';

const SAFE_SLUG = /^[a-z0-9-]+$/;

function slugify(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 170)
    .replace(/-+$/g, '');
}

function safeIdentifier(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '');
}

/** Always returns an ASCII-only, URL-segment-safe product slug. */
function generateSafeProductSlug(nameBn, nameEn, sku, id) {
  // A name with Bangla (or other non-Latin) letters would keep only its stray English bits ("শার্ট XL" → "xl").
  const generated = /(?![\u0000-\u024f])\p{L}/u.test(String(nameBn ?? '')) ? '' : slugify(nameBn);
  if (generated && SAFE_SLUG.test(generated)) return generated;

  const fallbackName = slugify(nameEn || 'product') || 'product';
  const fallbackId = safeIdentifier(sku) || safeIdentifier(id) || String(Date.now());
  const fallback = `${fallbackName}-${fallbackId}`.slice(0, 191).replace(/-+$/g, '');
  if (SAFE_SLUG.test(fallback)) return fallback;

  return `product-${Date.now()}`;
}

/** New products need an English name; it becomes the search-friendly product link. */
function seoSlugFromEnglishName(nameEn) {
  const name = String(nameEn ?? '').trim();
  const slug = /(?![\u0000-\u024f])\p{L}/u.test(name) || !/[a-z]/i.test(name) ? '' : slugify(name);
  if (!slug) {
    const { ValidationError } = require('./errors');
    throw new ValidationError('পণ্যের ইংরেজি নাম দিন (শুধু ইংরেজি অক্ষরে)। যেমন: Rajshahi Himsagar Mango 5 kg। এই নাম থেকেই পণ্যের লিংক তৈরি হয়।');
  }
  return slug;
}

/** First free product link: the name itself, then name-2, name-3 … so equal product names can both be saved. */
async function uniqueProductSlug(tx, base) {
  const stem = String(base).slice(0, 180).replace(/-+$/g, '');
  for (let n = 1; n <= 50; n += 1) {
    const candidate = n === 1 ? base : `${stem}-${n}`;
    if (!await tx.queryOne('SELECT id FROM products WHERE slug=? LIMIT 1', [candidate])) return candidate;
  }
  return `${stem}-${Date.now()}`;
}

module.exports = { seoSlugFromEnglishName, uniqueProductSlug, generateSafeProductSlug, SAFE_SLUG, slugify };
