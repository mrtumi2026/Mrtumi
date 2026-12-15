const test = require('node:test');
const assert = require('node:assert/strict');
const { readNewVariants, variantSku } = require('../src/utils/productVariantsInput');

const options = (over) => ({ sell_mode: 'options', variant_size: ['500 g', '1 kg', ''], variant_color: ['', '', ''], variant_price: ['', '180.50', ''], variant_stock: ['5', '3', ''], ...over });

test('a one-kind product creates no variants, even if rows were left on the form', () => {
  assert.deepEqual(readNewVariants({ ...options(), sell_mode: 'single' }, 10000), []);
  assert.deepEqual(readNewVariants({}, 10000), []);
});

test('size rows become variants; a blank price means the sale price and blank rows are skipped', () => {
  assert.deepEqual(readNewVariants(options(), 10000), [
    { size: '500 g', color: '', pricePaisa: 10000, stock: 5, image: '', supplierSku: '', costPaisa: null, resellerPaisa: null },
    { size: '1 kg', color: '', pricePaisa: 18050, stock: 3, image: '', supplierSku: '', costPaisa: null, resellerPaisa: null },
  ]);
});

test('a single row sent as plain text is accepted', () => {
  assert.equal(readNewVariants({ sell_mode: 'options', variant_size: '', variant_color: 'লাল', variant_price: '', variant_stock: '' }, 500)[0].color, 'লাল');
});

test('rows a buyer could not tell apart, or priced below the shown price, are refused', () => {
  const bad = [
    options({ variant_size: ['1 kg', '1 KG', ''] }),
    options({ variant_color: ['লাল', '', ''] }),
    options({ variant_price: ['90', '', ''] }),
    options({ variant_price: ['abc', '', ''] }),
    options({ variant_stock: ['-1', '3', ''] }),
    options({ variant_size: ['', '1 kg', ''] }),
    { sell_mode: 'options' },
    { sell_mode: 'options', variant_size: Array.from({ length: 31 }, (_, i) => `s${i}`) },
  ];
  for (const input of bad) assert.throws(() => readNewVariants(input, 10000), { statusCode: 400 });
});

test('a photo stays with its own form row and one photo serves every size of a colour', () => {
  const input = { sell_mode: 'options', variant_size: ['M', '', 'L', 'M'], variant_color: ['লাল', '', 'লাল', 'নীল'], variant_price: ['', '', '', ''], variant_stock: ['1', '', '1', '1'] };
  // Row 1 is blank, so the photo chosen on row 2 must not slide onto another row.
  const rows = readNewVariants(input, 500, { 2: '/uploads/custom/red.jpg', 3: '/uploads/custom/blue.jpg' });
  assert.deepEqual(rows.map((row) => row.image), ['/uploads/custom/red.jpg', '/uploads/custom/red.jpg', '/uploads/custom/blue.jpg']);
});

test('a colour with its own photo keeps it, and sizes without a colour never borrow one', () => {
  const same = readNewVariants({ sell_mode: 'options', variant_size: ['M', 'L'], variant_color: ['লাল', 'লাল'] }, 500, { 0: '/a.jpg', 1: '/b.jpg' });
  assert.deepEqual(same.map((row) => row.image), ['/a.jpg', '/b.jpg']);
  const sizes = readNewVariants({ sell_mode: 'options', variant_size: ['M', 'L'] }, 500, { 0: '/a.jpg' });
  assert.deepEqual(sizes.map((row) => row.image), ['/a.jpg', '']);
});

test('option SKUs come from the product SKU and stay within the column', () => {
  assert.equal(variantSku('VABC', 0), 'VABC-01');
  assert.ok(variantSku('X'.repeat(64), 29).length <= 80);
});
