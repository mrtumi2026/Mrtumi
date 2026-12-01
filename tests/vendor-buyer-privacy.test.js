const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { hideBuyer } = require('../src/utils/hideBuyer');

test('nothing that names or reaches the buyer is left in data sent to a vendor', () => {
  const at = new Date('2026-11-30T00:00:00Z');
  const clean = hideBuyer({
    invoiceId: 'MT-1', customerName: 'A', phone: '017', address: 'Road 1', destinationArea: 'Dhaka', createdAt: at,
    quotes: [{ providerName: 'X', recipient: { name: 'A' } }],
    shipment: { customer_name: 'A', customer_phone: '017', shipping_address: 'Road 1', vendorOrderNo: 'V-1', bookingResponseJson: { to: '017' } },
  });
  assert.deepEqual(clean, { invoiceId: 'MT-1', destinationArea: 'Dhaka', createdAt: at, quotes: [{ providerName: 'X' }], shipment: { vendorOrderNo: 'V-1' } });
});

test('vendor courier and fraud-check screens go through the filter', () => {
  const routes = fs.readFileSync(path.join(__dirname, '../src/routes/vendorPanel.js'), 'utf8');
  for (const sent of ['data: hideBuyer(quotes)', 'data: hideBuyer(result.shipments)', 'data: hideBuyer(result.request)']) assert.ok(routes.includes(sent), sent);
  assert.doesNotMatch(routes, /data: result(\.\w+)?[ ,}]/);
  assert.match(routes, /bdCourierFraudService\.checkPhoneFraud\(phone, \{ forVendor: true, credits \}\)/);
  assert.match(routes, /const result = checked && !limitReached \? hideBuyerOrders\(checked\) : null;/);
  const page = fs.readFileSync(path.join(__dirname, '../views/vendor/fraud-check.ejs'), 'utf8');
  assert.doesNotMatch(page, /storeOrders|customer_name/);
  assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '../views/vendor/orders.ejs'), 'utf8'), /d\.(customerName|phone|address)\b/);
});
