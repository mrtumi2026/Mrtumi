'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const facebook = require('../src/services/facebookPageService');

const settings = { fb_page_auto_post: '1', fb_page_id: '1029384756', fb_page_access_token: 'page-token-secret' };
const product = { name: 'সুন্দরবনের মধু', unit: '৫০০ গ্রাম', slug: 'sundarban-honey', new_price: 450, old_price: 500, has_discount: true };
function setup(overrides = {}) {
  const calls = []; const logs = [];
  const deps = {
    appUrl: 'https://mrtumi.com/', alreadyPosted: async () => false, findProduct: async () => ({ product }), log: async (entry) => { logs.push(entry); },
    fetchImpl: async (url, init) => { calls.push({ url, init }); return { ok: true, json: async () => ({ id: '1_2' }) }; },
    ...overrides,
  };
  return { calls, logs, deps };
}

test('nothing is posted unless switched on and fully set up', async () => {
  for (const change of [{ fb_page_auto_post: '0' }, { fb_page_id: '' }, { fb_page_id: 'me/feed?x=1' }, { fb_page_access_token: '' }]) {
    const { calls, deps } = setup();
    assert.equal(await facebook.announceProduct(5, { settings: { ...settings, ...change }, deps }), 'off');
    assert.equal(calls.length, 0);
  }
});

test('a public product is posted once with name, price and its https link', async () => {
  const { calls, logs, deps } = setup();
  assert.equal(await facebook.announceProduct(5, { settings, deps }), 'posted');
  assert.equal(calls[0].url, 'https://graph.facebook.com/v26.0/1029384756/feed');
  const body = new URLSearchParams(calls[0].init.body);
  assert.equal(body.get('link'), 'https://mrtumi.com/product/sundarban-honey');
  assert.match(body.get('message'), /সুন্দরবনের মধু[\s\S]*৳450 \(আগের দাম ৳500\)/);
  assert.equal(logs[0].action, 'product.facebook.posted');
  assert.ok(!JSON.stringify(logs).includes('page-token-secret'));
  const again = setup({ alreadyPosted: async () => true });
  assert.equal(await facebook.announceProduct(5, { settings, deps: again.deps }), 'already');
  assert.equal(again.calls.length, 0);
});

test('hidden products and non-public addresses are never announced', async () => {
  const hidden = setup({ findProduct: async () => null });
  assert.equal(await facebook.announceProduct(5, { settings, deps: hidden.deps }), 'not-public');
  const local = setup({ appUrl: 'http://localhost:3000' });
  assert.equal(await facebook.announceProduct(5, { settings, deps: local.deps }), 'no-public-address');
  assert.equal(hidden.calls.length + local.calls.length, 0);
});

test('a Facebook error is recorded without the token and never throws', async () => {
  const { logs, deps } = setup({ fetchImpl: async () => ({ ok: false, status: 400, json: async () => ({ error: { code: 190, message: 'bad page-token-secret' } }) }) });
  assert.equal(await facebook.announceProduct(5, { settings, deps }), 'failed');
  assert.equal(logs[0].metadata.problem, 'Facebook answered 400 (code 190)');
  assert.ok(!JSON.stringify(logs).includes('page-token-secret'));
  const broken = setup({ alreadyPosted: async () => { throw new Error('db down'); }, log: async () => { throw new Error('db down'); } });
  assert.equal(await facebook.announceProduct(5, { settings, deps: broken.deps }), 'failed');
});

test('the connection test only reads the page name', async () => {
  const seen = [];
  const result = await facebook.testConnection(settings, { fetchImpl: async (url, init) => { seen.push({ url, init }); return { ok: true, json: async () => ({ name: 'Mr. Tumi' }) }; } });
  assert.deepEqual(result, { ok: true, name: 'Mr. Tumi' });
  assert.equal(seen[0].init.method, undefined);
  assert.ok(!seen[0].url.includes('page-token-secret'));
});
