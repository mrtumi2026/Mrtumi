'use strict';

/**
 * "Sign in with Google" and "Sign in with Facebook" (server-side authorization code flow).
 * The only things read are the person's id at the provider, name and email.
 * Provider tokens are used once and never stored.
 */
const crypto = require('crypto');
const { env } = require('../config/env');
const { decryptProviderToken } = require('../utils/providerTokenSecurity');

const GRAPH = 'https://graph.facebook.com/v26.0/';
const TIMEOUT_MS = 12_000;
const SETTING_KEYS = {
  google: { enabled: 'google_login_enabled', id: 'google_client_id', secret: 'google_client_secret', label: 'Google' },
  facebook: { enabled: 'facebook_login_enabled', id: 'facebook_app_id', secret: 'facebook_app_secret', label: 'Facebook' },
};

const redirectUri = (provider, appUrl = env.appUrl) => `${String(appUrl).replace(/\/+$/, '')}/auth/${provider}/callback`;

function readConfig(provider, settings = {}) {
  const keys = Object.hasOwn(SETTING_KEYS, provider) ? SETTING_KEYS[provider] : null;
  if (!keys) return null;
  const clientId = String(settings[keys.id] || '').trim();
  const secret = String(decryptProviderToken(String(settings[keys.secret] || '')) || '').trim();
  const clientSecret = secret.startsWith('enc:') ? '' : secret;
  return { provider, label: keys.label, clientId, clientSecret, ready: settings[keys.enabled] === '1' && Boolean(clientId && clientSecret) && env.db.client === 'mysql' };
}

/** The sign-in buttons that may be shown. */
const readyProviders = (settings) => Object.keys(SETTING_KEYS).map((name) => readConfig(name, settings)).filter((config) => config.ready);

const random = () => crypto.randomBytes(32).toString('base64url');

/** Where to send the visitor, and what must be remembered to check the answer. */
function begin(config, { appUrl } = {}) {
  const flow = { provider: config.provider, state: random(), nonce: random(), verifier: random(), at: Date.now() };
  const query = new URLSearchParams({ client_id: config.clientId, redirect_uri: redirectUri(config.provider, appUrl), response_type: 'code', state: flow.state });
  if (config.provider === 'google') {
    query.set('scope', 'openid email profile');
    query.set('nonce', flow.nonce);
    query.set('code_challenge', crypto.createHash('sha256').update(flow.verifier).digest('base64url'));
    query.set('code_challenge_method', 'S256');
    query.set('prompt', 'select_account');
    return { flow, url: `https://accounts.google.com/o/oauth2/v2/auth?${query}` };
  }
  query.set('scope', 'public_profile,email');
  return { flow, url: `https://www.facebook.com/v26.0/dialog/oauth?${query}` };
}

function stateMatches(flow, provider, state, now = Date.now()) {
  if (!flow || flow.provider !== provider || now - Number(flow.at) > 10 * 60 * 1000) return false;
  const a = Buffer.from(String(flow.state));
  const b = Buffer.from(String(state || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function getJson(fetchImpl, url, init = {}) {
  const response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`Sign-in provider answered ${response.status}`);
  return response.json();
}

const clean = (value, max) => String(value || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, max);

async function googleIdentity(config, code, flow, { fetchImpl, appUrl, now }) {
  const tokens = await getJson(fetchImpl, 'https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: config.clientId, client_secret: config.clientSecret, redirect_uri: redirectUri('google', appUrl), grant_type: 'authorization_code', code_verifier: flow.verifier }).toString(),
  });
  // The ID token comes straight from Google over HTTPS in a request authenticated with our secret,
  // so its claims are checked here without a separate signature check, as Google's guide allows.
  let claims;
  try { claims = JSON.parse(Buffer.from(String(tokens.id_token || '').split('.')[1] || '', 'base64url').toString('utf8')); } catch (_e) { claims = null; }
  const valid = claims && ['https://accounts.google.com', 'accounts.google.com'].includes(claims.iss) && claims.aud === config.clientId
    && Number(claims.exp) * 1000 > now && claims.nonce === flow.nonce && claims.sub;
  if (!valid) throw new Error('Google sign-in answer did not pass the checks');
  return { id: String(claims.sub), name: clean(claims.name, 191), email: claims.email_verified === true ? clean(claims.email, 191).toLowerCase() : '' };
}

async function facebookIdentity(config, code, _flow, { fetchImpl, appUrl }) {
  const tokens = await getJson(fetchImpl, `${GRAPH}oauth/access_token?${new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, redirect_uri: redirectUri('facebook', appUrl), code })}`);
  const token = String(tokens.access_token || '');
  if (!token) throw new Error('Facebook sent no access token');
  const checked = (await getJson(fetchImpl, `${GRAPH}debug_token?${new URLSearchParams({ input_token: token, access_token: `${config.clientId}|${config.clientSecret}` })}`)).data;
  if (!checked?.is_valid || String(checked.app_id) !== config.clientId || !checked.user_id) throw new Error('Facebook sign-in answer did not pass the checks');
  const proof = crypto.createHmac('sha256', config.clientSecret).update(token).digest('hex');
  const me = await getJson(fetchImpl, `${GRAPH}me?${new URLSearchParams({ fields: 'id,name,email', appsecret_proof: proof })}`, { headers: { Authorization: `Bearer ${token}` } });
  if (String(me.id || '') !== String(checked.user_id)) throw new Error('Facebook sign-in answer did not pass the checks');
  return { id: String(me.id), name: clean(me.name, 191), email: clean(me.email, 191).toLowerCase() };
}

/** Turns the code from the provider into { id, name, email }. Throws when anything does not check out. */
async function identify(config, code, flow, { fetchImpl = fetch, appUrl, now = Date.now() } = {}) {
  const value = String(code || '');
  if (!value || value.length > 2048) throw new Error('No sign-in code');
  return (config.provider === 'google' ? googleIdentity : facebookIdentity)(config, value, flow, { fetchImpl, appUrl, now });
}

module.exports = { readConfig, readyProviders, redirectUri, begin, stateMatches, identify };
