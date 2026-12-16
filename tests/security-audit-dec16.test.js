'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.endsWith('.ejs')) out.push(full);
  }
  return out;
}

test('mixed-case portal paths are refused before any route runs', () => {
  const { canonicalPortalPath } = require('../src/middleware/canonicalPortalPath');
  const run = (p) => {
    let status = null; let passed = false;
    canonicalPortalPath({ path: p }, { sendStatus: (s) => { status = s; } }, () => { passed = true; });
    return { status, passed };
  };
  for (const p of ['/ADMIN/settings', '/Admin', '/aDmIn/access/staff', '/Vendor/orders', '/API/checkout/send-otp', '/Webhooks/pathao', '/Reseller/kit']) {
    assert.deepEqual(run(p), { status: 404, passed: false }, p);
  }
  for (const p of ['/admin/settings', '/vendor/orders', '/', '/Products/abc', '/shop/My-Store', '/api/products']) {
    assert.deepEqual(run(p), { status: null, passed: true }, p);
  }
  assert.match(read('server.js'), /canonicalPortalPath/);
});

test('every raw JSON block in a view escapes script terminators', () => {
  const offenders = [];
  for (const file of walk(path.join(root, 'views'))) {
    const source = fs.readFileSync(file, 'utf8');
    const re = /<%-\s*JSON\.stringify\(/g;
    let m;
    while ((m = re.exec(source))) {
      const end = source.indexOf('%>', m.index);
      if (!source.slice(m.index, end).includes('.replace(/</g')) offenders.push(`${path.relative(root, file)}:${source.slice(0, m.index).split('\n').length}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test('courier and cart onclick handlers quote values as JS strings', () => {
  const amb = read('views/admin/ambiguous-courier-shipments.ejs');
  assert.doesNotMatch(amb, /openCodModal\([^)]*'<%=/);
  assert.doesNotMatch(amb, /openOverrideModal\([^)]*'<%=/);
  assert.match(amb, /JSON\.stringify\(String\(/);
  for (const f of ['views/store/cart.ejs', 'views/store/checkout.ejs']) {
    assert.doesNotMatch(read(f), /removeCartItem\('<%=/, f);
  }
});

test('courier names and tracking ids are checked before they are saved', () => {
  const src = read('src/repositories/vendorOrderRepository.js');
  assert.match(src, /\\p\{L\}\\p\{M\}\\p\{N\}/);
  const name = /^[\p{L}\p{M}\p{N} ._&()-]{1,48}$/u;
  assert.ok(name.test('সুন্দরবন কুরিয়ার'));
  assert.ok(name.test('Pathao'));
  assert.ok(!name.test("x');alert(1);//"));
  assert.ok(!name.test('<img src=x onerror=alert(1)>'));
});

test('vendor product photos must be a site path or https', () => {
  const re = /^(?:\/(?!\/)(?!.*\.\.)[^\s"'<>]*|https:\/\/[^\s"'<>]+)$/i;
  assert.ok(re.test('/uploads/products/a.jpg'));
  assert.ok(re.test('https://cdn.example.com/a.jpg'));
  for (const bad of ['javascript:alert(1)', '//evil.example/a.jpg', 'http://x/a.jpg', '/uploads/../.env', 'data:text/html,x']) assert.ok(!re.test(bad), bad);
  assert.match(read('src/repositories/vendorPortalRepository.js'), /Product photo address is invalid/);
  assert.doesNotMatch(read('views/reseller/kit.ejs'), /href="<%=\s*p\.image/);
});

test('report CSV cells cannot start a spreadsheet formula', () => {
  const src = read('src/routes/adminSettings.js');
  const start = src.indexOf('function reportCsvCell');
  const body = src.slice(start, src.indexOf('\n}', start) + 2);
  // eslint-disable-next-line no-new-func
  const reportCsvCell = new Function(`${body}; return reportCsvCell;`)();
  assert.equal(reportCsvCell('=HYPERLINK("http://x")'), '"\'=HYPERLINK(""http://x"")"');
  assert.match(reportCsvCell('+1+1'), /^"'\+/);
  assert.match(reportCsvCell('@SUM(A1)'), /^"'@/);
  assert.equal(reportCsvCell('-250'), '"-250"');
  assert.equal(reportCsvCell('Rahim Store'), '"Rahim Store"');
});

test('order OTP proof is tied to the same phone and an unused code', () => {
  assert.match(read('src/services/orderOtpService.js'), /WHERE id = \? AND phone = \?/);
  const checkout = read('src/repositories/checkoutRepository.js');
  assert.match(checkout, /order_id IS NULL/);
  assert.match(checkout, /ownPhone\s*===\s*phone/);
  assert.match(read('src/routes/storefront.js'), /otpSmsIpLimiter/);
});

test('a shipped vendor parcel blocks cancel, and cancelled orders are not paid out', () => {
  assert.match(read('src/repositories/phase08Repository.js'), /'in_transit','delivered','return_requested','returned'/);
  assert.match(read('src/repositories/partnerSettlementRepository.js'), /o\.order_status NOT IN \('cancelled','failed'\)/);
});

test('staff cannot hand out permissions they do not hold', () => {
  const repo = read('src/repositories/adminAccessRepository.js');
  assert.match(repo, /async function assertActorHoldsRole/);
  assert.match(read('src/routes/adminAccess.js'), /holds:\s*\(key\)\s*=>\s*hasPermission/);
});

test('push broadcasts and device tokens are guarded', () => {
  const src = read('src/routes/storefront.js');
  assert.match(src, /communications\.send/);
  assert.match(src, /deviceTokenLimiter/);
});

test('answers seen only in the inbox are held for the seller to check', () => {
  const brain = require('../src/services/sellerBot/brain');
  const page = { id: '99' };
  const conversations = [{ messages: { data: [
    { message: 'ডেলিভারি চার্জ কত?', from: { id: '10' }, created_time: '2026-01-01T10:00:00' },
    { message: 'আপনার অর্ডার নম্বর 4455667 আপু', from: page, created_time: '2026-01-01T10:05:00' },
  ] } }];
  const { pairs } = brain.studyHistory({ pageId: '99', posts: [], conversations });
  assert.ok(pairs.length >= 1);
  for (const p of pairs) assert.equal(p.status, 'review');
});

test('Pathao webhooks only trust an enabled courier, and login timing does not reveal accounts', () => {
  assert.match(read('src/services/courierTrackingService.js'), /WHERE status=1 AND \(LOWER\(provider_type\)='pathao' OR LOWER\(code\)='pathao'\)/);
  for (const f of ['src/routes/adminAuth.js', 'src/routes/vendorPanel.js']) {
    const src = read(f);
    assert.match(src, /const DUMMY_BCRYPT_HASH = bcrypt\.hashSync\(/, f);
    assert.match(src, /: DUMMY_BCRYPT_HASH\)/, f);
  }
});
