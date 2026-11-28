'use strict';

/** Product link names: optional, readable, and never blocking two products with the same name. */
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const MYSQL_HOST = String(process.env.MYSQL_TEST_HOST || '').trim();
if (process.env.MYSQL_TEST_REQUIRED === 'true' && !MYSQL_HOST) throw new Error('MYSQL_TEST_REQUIRED=true, but MYSQL_TEST_HOST was not provided.');
process.env.NODE_ENV = 'test';
process.env.LOG_SILENT = 'true';
if (MYSQL_HOST) {
  process.env.DB_CLIENT = 'mysql';
  process.env.DB_HOST = MYSQL_HOST;
  process.env.DB_PORT = String(process.env.MYSQL_TEST_PORT || 3306);
  process.env.DB_NAME = process.env.MYSQL_TEST_DB || 'mrtumi_test';
  process.env.DB_USER = process.env.MYSQL_TEST_USER || 'mrtumi_test';
  process.env.DB_PASSWORD = process.env.MYSQL_TEST_PASSWORD || 'mrtumi_test_pw';
}
const { getPool, closePool } = require('../src/db/mysqlPool');
const { resetDisposableMysqlDatabase } = require('../scripts/qa/mysql-test-database');
const phase06 = require('../src/repositories/phase06Repository');

describe('Product link names — MySQL', { skip: !MYSQL_HOST && 'SKIPPED locally: MySQL is required in CI' }, () => {
  before(async () => { await resetDisposableMysqlDatabase(getPool()); });
  after(async () => { await closePool(); });
  const create = (sku, name_bn, extra = {}) => phase06.createProduct({ sku, name_bn, regular_price_bdt: '10', sale_price_bdt: '9', ...extra });

  test('products with the same name both save, with numbered links', async () => {
    assert.equal((await create('A1', 'Cotton Shirt')).product.slug, 'cotton-shirt');
    assert.equal((await create('A2', 'Cotton Shirt')).product.slug, 'cotton-shirt-2');
    assert.equal((await create('A3', 'সুতি শার্ট', { slug: 'cotton-shirt' })).product.slug, 'cotton-shirt-3');
  });

  test('a mixed Bangla name does not shrink to its stray English letters', async () => {
    assert.equal((await create('A4', 'শার্ট XL')).product.slug, 'product-a4');
    assert.equal((await create('A5', 'শার্ট XL', { name_en: 'Shirt XL' })).product.slug, 'shirt-xl-a5');
  });

  test('a new product link comes from the English name, which is required', async () => {
    const { seoSlugFromEnglishName } = require('../src/utils/slug');
    assert.equal(seoSlugFromEnglishName(' Rajshahi Himsagar Mango 5 kg '), 'rajshahi-himsagar-mango-5-kg');
    assert.equal(seoSlugFromEnglishName('Men’s Café Shirt'), 'men-s-cafe-shirt');
    for (const bad of ['', '   ', 'আম', 'শার্ট XL', '500']) assert.throws(() => seoSlugFromEnglishName(bad), { code: 'VALIDATION_ERROR' }, bad);
    const made = await create('A6', 'হিমসাগর আম', { name_en: 'Himsagar Mango', slug: seoSlugFromEnglishName('Himsagar Mango') });
    assert.equal(made.product.slug, 'himsagar-mango');
  });

  test('a repeated SKU is explained in Bangla', async () => {
    await assert.rejects(create('A1', 'Another'), (error) => error.code === 'DUPLICATE_SKU' && /SKU/.test(error.message));
  });
});
