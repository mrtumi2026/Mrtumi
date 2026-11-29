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
    bn.sections.forEach((section, i) => {
      for (const field of ['steps', 'list', 'subList', 'paragraphs']) {
        assert.equal((section[field] || []).length, (en.sections[i][field] || []).length, `${key} ${section.id} ${field}`);
      }
    });
    assert.match(bn.title, /[ঀ-৿]/);
    assert.doesNotMatch(JSON.stringify(en).replace(/৳/g, ''), /[ঀ-৿]/);
  }
  assert.equal(NAV.length, 4);
});

test('returns page states that a return is free', () => {
  assert.match(buildHelpPage('returns', false, facts).lead, /ফ্রি/);
  assert.match(buildHelpPage('returns', true, facts).lead, /free/i);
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
