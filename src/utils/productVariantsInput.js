'use strict';

// The size / colour rows a seller types on the "new product" form. Vendor and admin
// forms share these rules, so a product behaves the same whoever uploads it.
const { ValidationError } = require('./errors');
const { bdtToPaisa } = require('./money');

const MAX_ROWS = 30;
const list = (value) => (Array.isArray(value) ? value : value === undefined ? [] : [value]).map((item) => String(item ?? '').trim());

function priceOf(text, fallback, row) {
  if (!text) return fallback;
  let paisa = null;
  if (/^\d{1,11}(\.\d{1,2})?$/.test(text)) paisa = bdtToPaisa(text);
  if (!Number.isSafeInteger(paisa) || paisa < 1) throw new ValidationError(`অপশন ${row}: দাম সঠিকভাবে লিখুন (যেমন 250 বা 250.50)।`);
  return paisa;
}

// Returns [] when the product is sold in one kind only.
function readNewVariants(input, basePricePaisa, photos = {}) {
  if (String(input.sell_mode || '') !== 'options') return [];
  const sizes = list(input.variant_size);
  const colors = list(input.variant_color);
  const prices = list(input.variant_price);
  const stocks = list(input.variant_stock);
  const supplierSkus = list(input.variant_supplier_sku);
  const costs = list(input.variant_cost);
  const resellerPrices = list(input.variant_reseller_price);
  const rows = [];
  const seen = new Set();
  const length = Math.max(sizes.length, colors.length, prices.length, stocks.length, supplierSkus.length, costs.length, resellerPrices.length);
  for (let i = 0; i < length; i += 1) {
    const size = sizes[i] || '';
    const color = colors[i] || '';
    if (!size && !color && !prices[i] && !stocks[i]) continue;
    const row = rows.length + 1;
    if (!size && !color) throw new ValidationError(`অপশন ${row}: সাইজ/ওজন অথবা রং/ধরন লিখুন।`);
    if (size.length > 80 || color.length > 80) throw new ValidationError(`অপশন ${row}: নাম ৮০ অক্ষরের মধ্যে রাখুন।`);
    const price = priceOf(prices[i] || '', basePricePaisa, row);
    if (price < basePricePaisa) throw new ValidationError(`অপশন ${row}: দাম উপরের বিক্রয় মূল্যের চেয়ে কম হতে পারবে না। সবচেয়ে কম দামটি বিক্রয় মূল্যে লিখুন।`);
    const stockText = stocks[i] || '0';
    if (!/^\d{1,8}$/.test(stockText) || Number(stockText) > 100000000) throw new ValidationError(`অপশন ${row}: স্টক পূর্ণ সংখ্যায় লিখুন।`);
    const key = `${size.toLowerCase()}|${color.toLowerCase()}`;
    if (seen.has(key)) throw new ValidationError(`অপশন ${row}: একই সাইজ ও রং দুইবার দেওয়া হয়েছে।`);
    seen.add(key);
    // `photos` is keyed by the row's place on the form, which blank rows do not shift.
    if ((supplierSkus[i] || '').length > 80) throw new ValidationError(`অপশন ${row}: সাপ্লায়ার SKU ৮০ অক্ষরের মধ্যে রাখুন।`);
    // Blank = the product's own buying / reseller price.
    const costPaisa = costs[i] ? priceOf(costs[i], null, row) : null;
    const resellerPaisa = resellerPrices[i] ? priceOf(resellerPrices[i], null, row) : null;
    if (resellerPaisa !== null && resellerPaisa > price) throw new ValidationError(`অপশন ${row}: রিসেলার দাম বিক্রয় মূল্যের বেশি হতে পারবে না।`);
    rows.push({ size, color, pricePaisa: price, stock: Number(stockText), image: String((photos && photos[i]) || ''), supplierSku: supplierSkus[i] || '', costPaisa, resellerPaisa });
  }
  if (!rows.length) throw new ValidationError('কমপক্ষে একটি সাইজ বা রং যোগ করুন, অথবা “এক রকমই” বেছে নিন।');
  if (rows.length > MAX_ROWS) throw new ValidationError(`একবারে সর্বোচ্চ ${MAX_ROWS}টি অপশন যোগ করা যায়।`);
  // A buyer picks a size and a colour; a half-filled column would make the choice ambiguous.
  for (const [field, label] of [['size', 'সাইজ/ওজন'], ['color', 'রং/ধরন']]) {
    const filled = rows.filter((r) => r[field]).length;
    if (filled && filled !== rows.length) throw new ValidationError(`${label} দিলে সব অপশনেই দিন, নাহলে সব ফাঁকা রাখুন।`);
  }
  // One photo per colour is enough: the other sizes of that colour show it too.
  const byColor = new Map();
  for (const r of rows) if (r.color && r.image && !byColor.has(r.color.toLowerCase())) byColor.set(r.color.toLowerCase(), r.image);
  for (const r of rows) if (!r.image && r.color) r.image = byColor.get(r.color.toLowerCase()) || '';
  // The supplier's code belongs to the colour, so every size of that colour carries it.
  const skuByColor = new Map();
  for (const r of rows) if (r.color && r.supplierSku && !skuByColor.has(r.color.toLowerCase())) skuByColor.set(r.color.toLowerCase(), r.supplierSku);
  for (const r of rows) if (!r.supplierSku && r.color) r.supplierSku = skuByColor.get(r.color.toLowerCase()) || '';
  return rows;
}

// Option SKUs are made from the product's own SKU, so nobody has to invent them.
const variantSku = (productSku, index) => `${String(productSku).slice(0, 74)}-${String(index + 1).padStart(2, '0')}`;

module.exports = { readNewVariants, variantSku, MAX_ROWS };
