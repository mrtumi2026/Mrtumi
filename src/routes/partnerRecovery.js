'use strict';

const express = require('express');
const { env } = require('../config/env');
const { requireCsrf } = require('../middleware/csrf');
const { createRateLimiter, getClientIp } = require('../middleware/rateLimit');
const asyncHandler = require('../utils/asyncHandler');
const { ValidationError } = require('../utils/errors');
const { localizeError } = require('../utils/bnErrors');
const recovery = require('../services/partnerRecoveryService');
const customerRecoveryService = require('../services/customerRecoveryService');

const router = express.Router();
const BASE = '/:type(vendor|reseller|affiliate)/forgot';
const byIp = (req) => getClientIp(req);
const sendLimiter = createRateLimiter({ keyPrefix: 'partner_forgot_ip', windowMs: 60 * 60 * 1000, max: 15, keyGenerator: byIp });
const resetLimiter = createRateLimiter({ keyPrefix: 'partner_reset_ip', windowMs: 15 * 60 * 1000, max: 30, keyGenerator: byIp });

// The code goes out on the same SMS gateway and switch as customer password recovery.
async function smsReady() {
  if (env.db.client !== 'mysql') return false;
  return (await customerRecoveryService.getRecoveryProviderStatus()).sms.available;
}

const page = (req, res, extra, status = 200) => res.status(status).render('partner/forgot', { type: req.params.type, step: 'phone', ready: true, error: null, sentTo: '', ...extra });
const message = (req, error) => localizeError(error.message, req.locale);

router.get(BASE, asyncHandler(async (req, res) => page(req, res, { ready: await smsReady() })));

router.post(BASE, sendLimiter, requireCsrf, asyncHandler(async (req, res) => {
  if (!(await smsReady())) return page(req, res, { ready: false }, 503);
  try {
    req.session.partnerReset = await recovery.requestCode(req.params.type, req.body.phone);
  } catch (error) {
    if (error instanceof ValidationError) return page(req, res, { error: message(req, error) }, 400);
    throw error;
  }
  return res.redirect(`/${req.params.type}/forgot/reset`);
}));

const waiting = (req) => (req.session.partnerReset && req.session.partnerReset.type === req.params.type ? req.session.partnerReset : null);

router.get(`${BASE}/reset`, (req, res) => {
  const state = waiting(req);
  if (!state) return res.redirect(`/${req.params.type}/forgot`);
  return page(req, res, { step: 'code', sentTo: state.phone });
});

router.post(`${BASE}/reset`, resetLimiter, requireCsrf, asyncHandler(async (req, res) => {
  const state = waiting(req);
  try {
    await recovery.resetPassword(req.params.type, state, req.body);
  } catch (error) {
    if (error instanceof ValidationError) return page(req, res, { step: 'code', sentTo: state?.phone || '', error: message(req, error) }, 400);
    throw error;
  }
  delete req.session.partnerReset;
  return page(req, res, { step: 'done' });
}));

module.exports = router;
