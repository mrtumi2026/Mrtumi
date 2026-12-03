'use strict';
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const ejs = require('ejs');
const MYSQL_HOST = String(process.env.MYSQL_TEST_HOST || '').trim();
const SKIP_REASON = 'SKIPPED locally: no disposable MySQL/MariaDB service; required in exact database CI.';
process.env.NODE_ENV = 'test'; process.env.LOG_SILENT = 'true';
if (MYSQL_HOST) { process.env.DB_CLIENT='mysql'; process.env.DB_HOST=MYSQL_HOST; process.env.DB_PORT=String(process.env.MYSQL_TEST_PORT||3306); process.env.DB_NAME=process.env.MYSQL_TEST_DB||'mrtumi_test'; process.env.DB_USER=process.env.MYSQL_TEST_USER||'mrtumi_test'; process.env.DB_PASSWORD=process.env.MYSQL_TEST_PASSWORD||'mrtumi_test_pw'; }
const { getPool, createQueryClient, closePool } = require('../src/db/mysqlPool');
const { resetDisposableMysqlDatabase } = require('../scripts/qa/mysql-test-database');

const render = (data) => ejs.renderFile(path.join(__dirname, '../views/store/partials/vendor-pixel.ejs'), data);

describe('Seller Facebook Pixel', () => {
  let client = null;
  before(async () => { if (!MYSQL_HOST) return; const pool = getPool(); client = createQueryClient(pool); await resetDisposableMysqlDatabase(pool); });
  after(async () => { if (MYSQL_HOST) await closePool(); });

  test('the pixel snippet sends only product data to the seller pixel and rejects bad ids', async () => {
    const html = await render({ pixelId: '123456789012345', pixelProduct: { id: 7, name: 'Fresh "Lychee"</script>', new_price: 250 } });
    assert.match(html, /trackSingle', "123456789012345", 'PageView'/);
    assert.match(html, /ViewContent/);
    assert.ok(!/<\/script>"/.test(html.split('<script>')[1].split('</script>')[0]), 'product name cannot close the script');
    assert.ok(!/phone|address|customer/i.test(html));
    assert.equal((await render({ pixelId: '12ab' })).trim(), '');
    assert.equal((await render({ pixelId: "1');alert(1);//" })).trim(), '');
    assert.equal((await render({ pixelId: '123456789012', siteSettings: { vendor_pixel_enabled: '0' } })).trim(), '');
  });

  test('a seller saves, keeps and removes the pixel id on the profile', { skip: !MYSQL_HOST ? SKIP_REASON : false }, async (t) => {
    const suffix = String(Date.now()).slice(-8);
    const vendor = (await client.execute("INSERT INTO vendors(shop_name,owner_name,phone,email,address,password_hash,verified,status,lifecycle_status) VALUES(?,?,?,?,?,'x',1,1,'active')", [`Pixel Shop ${suffix}`, 'Owner', `013${suffix}777`, `pixel-${suffix}@example.invalid`, 'Dhaka'])).insertId;
    t.after(async () => { await client.execute('DELETE FROM vendors WHERE id=?', [vendor]); });
    const onboarding = require('../src/repositories/vendorOnboardingRepository');
    const base = { shop_name: `Pixel Shop ${suffix}`, owner_name: 'Owner', email: `pixel-${suffix}@example.invalid`, address: 'Dhaka', district: 'Comilla', upazila: 'Debidwar' };
    await assert.rejects(() => onboarding.updateVendorProfile(vendor, { ...base, fb_pixel_id: 'abc' }, {}), { code: 'VALIDATION_ERROR' });
    await onboarding.updateVendorProfile(vendor, { ...base, fb_pixel_id: ' 123456789012345 ' }, {});
    assert.equal((await onboarding.getVendorProfile(vendor)).fb_pixel_id, '123456789012345');
    await onboarding.updateVendorProfile(vendor, { ...base }, {});
    assert.equal((await onboarding.getVendorProfile(vendor)).fb_pixel_id, '123456789012345', 'unchanged when the form omits it');
    await onboarding.updateVendorProfile(vendor, { ...base, fb_pixel_id: '' }, {});
    assert.equal((await onboarding.getVendorProfile(vendor)).fb_pixel_id, null);
  });

  test('migration 0050 has a matching rollback', () => {
    const dir = path.join(__dirname, '../src/db/migrations');
    assert.ok(fs.existsSync(path.join(dir, '0050_vendor_fb_pixel.up.sql')));
    assert.match(fs.readFileSync(path.join(dir, '0050_vendor_fb_pixel.down.sql'), 'utf8'), /DROP COLUMN `fb_pixel_id`/);
  });
});
