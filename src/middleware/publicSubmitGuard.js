'use strict';

/**
 * Guards for forms that anyone can submit without signing in.
 * The per-IP ceilings are generous because many Bangladeshi mobile users share
 * one carrier address; they only stop scripted floods that rotate phone numbers.
 */
const { createRateLimiter, getClientIp } = require('./rateLimit');
const { AuthorizationError } = require('../utils/errors');

const byIp = (req) => getClientIp(req);

const messageIpCeiling = createRateLimiter({ keyPrefix: 'public_message_ip', windowMs: 10 * 60 * 1000, max: 60, keyGenerator: byIp });
const registerIpCeiling = createRateLimiter({ keyPrefix: 'public_register_ip', windowMs: 60 * 60 * 1000, max: 30, keyGenerator: byIp });

// Browsers always send Origin on a cross-site POST, so another website cannot post here.
function sameOriginOnly(req, _res, next) {
  const origin = req.get('origin');
  if (!origin) return next();
  let host = '';
  try { host = new URL(origin).host; } catch (_error) { /* "null" and malformed origins are refused */ }
  if (host && host === req.get('host')) return next();
  return next(new AuthorizationError('This form can only be submitted from this website.'));
}

module.exports = { messageIpCeiling, registerIpCeiling, sameOriginOnly };
