'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ejs = require('ejs');
const { NAV, buildHelpPage } = require('../src/content/helpPages');

const facts = { site: 'Shop', phone: '01700000000', email: 'a@example.test', address: 'Dhaka', inside: '৳60', outside: '৳120' };

test('help pages have matching Bangla and English structure', () => {
  for (const key of ['how-to-buy', 'returns', 'terms']) {
    const bn = buildHelpPage(key, false, facts);
    const en = buildHelpPage(key, true, facts);
    assert.deepEqual(bn.sections.map((s) => s.id), en.sections.map((s) => s.id), key);
    assert.equal((bn.highlights || []).length, (en.highlights || []).length, `${key} highlights`);
    bn.sections.forEach((section, i) => {
      for (const field of ['steps', 'list', 'subList', 'paragraphs', 'compare']) {
        assert.equal((section[field] || []).length, (en.sections[i][field] || []).length, `${key} ${section.id} ${field}`);
      }
    });
    assert.match(bn.title, /[ঀ-৿]/);
    assert.doesNotMatch(JSON.stringify(en).replace(/৳/g, ''), /[ঀ-৿]/);
  }
  assert.equal(NAV.length, 4);
});

test('returns page states who pays and what is not refunded', () => {
  const en = JSON.stringify(buildHelpPage('returns', true, facts));
  assert.match(en, /costs you no delivery charge/);
  assert.match(en, /Any other reason, you pay the delivery charge/);
  assert.match(en, /bears the courier cost/);
  assert.match(en, /change-of-mind return is not taken/);
  assert.match(en, /up to 3 photos/);
  assert.doesNotMatch(en, /completely free/i);
  const bn = JSON.stringify(buildHelpPage('returns', false, facts));
  assert.match(bn, /ডেলিভারি চার্জ গ্রাহক দেবেন/);
  assert.match(bn, /ডেলিভারি ম্যানের সামনে/);
  assert.match(bn, /৩টি ছবি/);
  assert.doesNotMatch(bn, /সম্পূর্ণ ফ্রি/);
});

test('help template renders and escapes values', async () => {
  for (const locale of ['bn', 'en']) {
    const help = buildHelpPage('terms', locale === 'en', { ...facts, address: '<script>x</script>' });
    const source = fs.readFileSync(path.join(__dirname, '../views/store/help.ejs'), 'utf8')
      .replace(/<%- include\('partials\/(header|footer)'[^%]*%>/g, '');
    const html = ejs.render(source, { help, helpNav: NAV, locale }, { filename: path.join(__dirname, '../views/store/help.ejs') });
    assert.doesNotMatch(html, /<script>x/);
    assert.match(html, /href="\/returns-refunds"/);
  }
});

test('footer links the customer care pages and has no category column', () => {
  const footer = fs.readFileSync(path.join(__dirname, '../views/store/partials/footer.ejs'), 'utf8');
  assert.doesNotMatch(footer, /footerCategories/);
  for (const item of NAV) assert.ok(footer.includes(`'${item.url}'`), item.url);
});

test('the customer care number is in the footer, not in the top bar', () => {
  const fs = require('node:fs');
  const read = (file) => fs.readFileSync(require('node:path').join(__dirname, '..', file), 'utf8');
  assert.doesNotMatch(read('views/store/partials/header.ejs'), /store-utility-hotline/);
  assert.match(read('views/store/partials/footer.ejs'), /pb-footer-phone[^>]+href="tel:<%= siteSettings\.site_phone %>"/);
});

test('the blog rule is a one-time pop-up in both languages after subscribing', async () => {
  const ejs = require('ejs');
  const path = require('node:path');
  const fs = require('node:fs');
  const blog = fs.readFileSync(path.join(__dirname, '..', 'views/customer/blog.ejs'), 'utf8')
    .replace(/<%- include\([^%]+%>/g, '');
  const data = { isEn: false, state: { subscribed: true, blocked: false, phone: '' }, mine: [], latest: [], approvalRequired: true, csrfToken: 'x', fmt: { date: String } };
  const shown = ejs.render(blog, { ...data, showWarning: true });
  assert.match(shown, /<dialog class="mt-popup" open/);
  assert.match(shown, /অন্যরা শুধু আপনার নাম দেখতে পাবে/);
  assert.match(shown, /Only your name will be visible to others\./);
  const later = ejs.render(blog, { ...data, showWarning: false });
  assert.doesNotMatch(later, /mt-popup|নিয়ম:|Rule:/);
});
