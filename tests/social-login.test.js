'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const social = require('../src/services/socialLoginService');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const google = { provider: 'google', clientId: 'gid', clientSecret: 'gsecret', ready: true };
const facebook = { provider: 'facebook', clientId: 'fid', clientSecret: 'fsecret', ready: true };
const json = (body) => ({ ok: true, json: async () => body });
const idToken = (claims) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;

test('a button needs the switch and both keys', () => {
  const full = { google_client_id: 'gid', google_client_secret: 'gsecret' };
  assert.equal(social.readConfig('google', full).ready, false);
  assert.equal(social.readConfig('google', { google_login_enabled: '1', google_client_id: 'gid' }).ready, false);
  assert.deepEqual(social.readyProviders({}), []);
  for (const name of ['constructor', 'toString', 'x']) assert.equal(social.readConfig(name, full), null);
});

test('the start address carries a fresh state, and Google also gets a nonce and PKCE', () => {
  const first = social.begin(google, { appUrl: 'https://shop.example/' });
  const url = new URL(first.url);
  assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(url.searchParams.get('redirect_uri'), 'https://shop.example/auth/google/callback');
  assert.equal(url.searchParams.get('state'), first.flow.state);
  assert.equal(url.searchParams.get('nonce'), first.flow.nonce);
  assert.equal(url.searchParams.get('code_challenge'), crypto.createHash('sha256').update(first.flow.verifier).digest('base64url'));
  // No forced account chooser, so a returning visitor already signed in to Google can pass straight through.
  assert.equal(url.searchParams.get('prompt'), null);
  assert.ok(!first.url.includes('gsecret') && !first.url.includes(first.flow.verifier));
  assert.notEqual(social.begin(google).flow.state, first.flow.state);
  const fb = new URL(social.begin(facebook, { appUrl: 'https://shop.example' }).url);
  assert.equal(fb.pathname, '/v26.0/dialog/oauth');
  assert.equal(fb.searchParams.get('scope'), 'public_profile,email');
});

test('the answer is accepted only with the same state, for the same provider, in time', () => {
  const { flow } = social.begin(google);
  assert.equal(social.stateMatches(flow, 'google', flow.state), true);
  assert.equal(social.stateMatches(flow, 'facebook', flow.state), false);
  assert.equal(social.stateMatches(flow, 'google', `${flow.state}x`), false);
  assert.equal(social.stateMatches(flow, 'google', undefined), false);
  assert.equal(social.stateMatches(undefined, 'google', flow.state), false);
  assert.equal(social.stateMatches(flow, 'google', flow.state, Date.now() + 11 * 60 * 1000), false);
});

test('Google claims are checked and an unverified email is dropped', async () => {
  const flow = { nonce: 'n1', verifier: 'v1' };
  const good = { iss: 'https://accounts.google.com', aud: 'gid', exp: Date.now() / 1000 + 600, nonce: 'n1', sub: '110', name: 'রহিম <b>', email: 'A@Example.com', email_verified: true };
  const ask = (claims) => social.identify(google, 'code', flow, { fetchImpl: async () => json({ id_token: idToken(claims) }) });
  assert.deepEqual(await ask(good), { id: '110', name: 'রহিম b', email: 'a@example.com' });
  assert.equal((await ask({ ...good, email_verified: false })).email, '');
  for (const bad of [{ iss: 'https://evil.example' }, { aud: 'other' }, { exp: 1 }, { nonce: 'n2' }, { sub: '' }]) await assert.rejects(ask({ ...good, ...bad }));
  await assert.rejects(social.identify(google, 'code', flow, { fetchImpl: async () => json({}) }));
  await assert.rejects(social.identify(google, '', flow));
});

test('a Facebook token must belong to this app and the same person', async () => {
  const run = (debug, meId = '55') => social.identify(facebook, 'code', {}, {
    fetchImpl: async (url, init) => {
      if (url.includes('oauth/access_token')) return json({ access_token: 'user-token' });
      if (url.includes('debug_token')) return json({ data: debug });
      assert.equal(init.headers.Authorization, 'Bearer user-token');
      assert.equal(new URL(url).searchParams.get('appsecret_proof'), crypto.createHmac('sha256', 'fsecret').update('user-token').digest('hex'));
      return json({ id: meId, name: 'Karim' });
    },
  });
  const good = { is_valid: true, app_id: 'fid', user_id: '55' };
  assert.deepEqual(await run(good), { id: '55', name: 'Karim', email: '' });
  for (const bad of [{ is_valid: false }, { app_id: 'another-app' }, { user_id: '' }]) await assert.rejects(run({ ...good, ...bad }));
  await assert.rejects(run(good, '56'));
});

test('one click opens an account, and an email address never opens someone else\u2019s', () => {
  const routes = read('src/routes/customerAccount.js');
  const callback = routes.slice(routes.indexOf("router.get('/auth/:provider/callback'"), routes.indexOf("router.post('/customer/account/social/join'"));
  assert.match(callback, /social\.findCustomer\(config\.provider, identity\.id\)/);
  assert.match(callback, /social\.createAccount\(config\.provider, identity/);
  assert.doesNotMatch(callback, /joinOlderAccount|WHERE email|findByEmail/);
  // The older account is joined only after its own password is checked, with the login limits.
  assert.match(routes, /router\.post\('\/customer\/account\/social\/join', requireCustomer, \.\.\.customerLoginLimiters, requireCsrf/);
  const join = routes.slice(routes.indexOf("router.post('/customer/account/social/join'"), routes.indexOf("router.post('/customer/account/social/unlink'"));
  assert.ok(join.indexOf('authenticateCustomer(req.body.phone, req.body.password)') < join.indexOf('joinOlderAccount('));
  assert.match(routes, /router\.post\('\/customer\/account\/social\/unlink', requireCustomer, requireCsrf/);
  // Only a known page can be named as the place to return to.
  assert.match(routes, /if \(req\.query\.next === 'checkout'\) flow\.next = 'checkout';/);
  assert.match(read('src/repositories/customerRepository.js'), /customerSocialRepository'\)\.removeAllTx/);
  assert.match(read('src/repositories/privacyRepository.js'), /customerSocialRepository'\)\.removeAllTx/);
  assert.match(read('src/routes/adminSettings.js'), /\['google_client_secret', 'facebook_app_secret'\]/);
});

test('the stand-in for a mobile number can never be typed or shown', () => {
  const { newSocialPhone, isSocialPhone, visiblePhone, withVisiblePhone } = require('../src/utils/socialPhone');
  const { normalizeBdPhone } = require('../src/repositories/customerRepository');
  const marker = newSocialPhone();
  assert.ok(marker.length <= 32 && isSocialPhone(marker) && marker !== newSocialPhone());
  assert.throws(() => normalizeBdPhone(marker));
  assert.equal(isSocialPhone('01712345678'), false);
  assert.equal(visiblePhone(marker), '');
  assert.deepEqual(withVisiblePhone({ id: 1, phone: marker }), { id: 1, phone: '', socialOnly: true });
  assert.deepEqual(withVisiblePhone({ id: 1, phone: '01712345678' }), { id: 1, phone: '01712345678' });
});
