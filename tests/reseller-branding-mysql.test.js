'use strict';

/** A reseller proposes a shop name and logo; only an admin approval makes it appear on orders. */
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

describe('Reseller branding submission', { skip: !MYSQL_HOST }, () => {
  const { getPool, createQueryClient, closePool } = require('../src/db/mysqlPool');
  const { resetDisposableMysqlDatabase } = require('../scripts/qa/mysql-test-database');
  const portal = require('../src/repositories/resellerPortalRepository');
  const admin = require('../src/repositories/adminResellerCommerceRepository');
  const actor = { id: null, ip: '127.0.0.1', userAgent: 'test' };
  let db;

  before(async () => { db = createQueryClient(getPool()); await resetDisposableMysqlDatabase(getPool()); });
  after(async () => { if (MYSQL_HOST) await closePool(); });

  test('submit goes to review, admin approval and a changed name go back to review', async () => {
    const r = await portal.register({ name: 'Brand Tester', phone: '01711009901', password: 'Reseller-Test-2026' });
    const sent = await portal.submitBranding(r.id, { shopName: 'Rina Fashion', logoUrl: '/uploads/custom/rina.png' });
    assert.equal(sent.branding_status, 'pending');
    let row = await db.queryOne('SELECT shop_name,logo_url,branding_status FROM resellers WHERE id=?', [r.id]);
    assert.deepEqual([row.shop_name, row.logo_url, row.branding_status], ['Rina Fashion', '/uploads/custom/rina.png', 'pending']);
    assert.equal((await portal.getProfile(r.id)).logo_url, '/uploads/custom/rina.png');

    // The admin form fields are read by the review: approve with the submitted values.
    await admin.reviewBranding(r.id, { action: 'approve', shopName: 'Rina Fashion', logoUrl: '/uploads/custom/rina.png' }, actor);
    row = await db.queryOne('SELECT branding_status FROM resellers WHERE id=?', [r.id]);
    assert.equal(row.branding_status, 'approved');

    // Sending only a new name keeps the logo and asks for a new approval.
    const again = await portal.submitBranding(r.id, { shopName: 'Rina Fashion House', logoUrl: '' });
    assert.equal(again.logo_url, '/uploads/custom/rina.png');
    row = await db.queryOne('SELECT shop_name,branding_status FROM resellers WHERE id=?', [r.id]);
    assert.deepEqual([row.shop_name, row.branding_status], ['Rina Fashion House', 'pending']);

    // Renaming the shop in the plain profile form also needs approval again.
    await admin.reviewBranding(r.id, { action: 'approve', shopName: 'Rina Fashion House', logoUrl: '/uploads/custom/rina.png' }, actor);
    await portal.updateProfile(r.id, { name: 'Brand Tester', shop_name: 'Something Else', email: '' }, { sessionId: 's', currentPassword: '' });
    row = await db.queryOne('SELECT branding_status FROM resellers WHERE id=?', [r.id]);
    assert.equal(row.branding_status, 'pending');
  });

  test('a name is required and the logo path must be an uploaded file', async () => {
    const r = await portal.register({ name: 'Brand Two', phone: '01711009902', password: 'Reseller-Test-2026' });
    await assert.rejects(() => portal.submitBranding(r.id, { shopName: '  ', logoUrl: '' }), /নাম/);
    await assert.rejects(() => portal.submitBranding(r.id, { shopName: 'X', logoUrl: 'http://evil.example/x.png' }), /লোগো/);
    await assert.rejects(() => portal.submitBranding(r.id, { shopName: 'X', logoUrl: '/uploads/../etc/passwd' }), /লোগো/);
  });
});
