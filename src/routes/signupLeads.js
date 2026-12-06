'use strict';

const express = require('express');
const { env } = require('../config/env');
const { requireCsrf } = require('../middleware/csrf');
const { createRateLimiter, getClientIp } = require('../middleware/rateLimit');
const { sameOriginOnly } = require('../middleware/publicSubmitGuard');
const repo = require('../repositories/signupLeadRepository');

const router = express.Router();
const limiter = createRateLimiter({ keyPrefix: 'signup_lead_ip', windowMs: 10 * 60 * 1000, max: 120, keyGenerator: getClientIp });

// Called by the sign-up forms while the person is still typing. Always answers quickly and never blocks the form.
router.post('/signup-lead', sameOriginOnly, limiter, requireCsrf, async (req, res) => {
  try {
    if (env.db.client === 'mysql') await repo.saveLead({ role: String(req.body?.role || ''), fields: req.body?.fields || {}, ip: getClientIp(req) });
  } catch (_error) { /* a lost draft must never disturb the sign-up */ }
  res.status(204).end();
});

module.exports = router;
