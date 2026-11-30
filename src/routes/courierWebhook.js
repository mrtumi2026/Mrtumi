'use strict';

/**
 * Pathao status webhook. It is mounted before the session middleware: the caller is Pathao's server,
 * which has no session or CSRF token and proves itself with the shared secret instead.
 * The route answers 404 until a webhook secret is saved in Admin → Courier API.
 */
const express = require('express');
const { createDistributedRateLimiter } = require('../middleware/rateLimiter');
const { env } = require('../config/env');
const logger = require('../utils/logger');

const router = express.Router();
const limiter = createDistributedRateLimiter({
  keyPrefix: 'courier-webhook', windowMs: 60_000, max: 600, message: 'Too many requests.',
  keyGenerator: (req) => String(req.ip || 'unknown')
});

router.post('/webhooks/courier/pathao', limiter, async (req, res) => {
  if (env.db.client !== 'mysql') return res.sendStatus(404);
  try {
    const result = await require('../services/courierTrackingService').handlePathaoWebhook({
      signature: String(req.get('x-pathao-signature') || ''), body: req.body || {}
    });
    if (result.headers) res.set(result.headers);
    return res.status(result.status).json({ message: result.message });
  } catch (error) {
    // A 5xx answer makes Pathao send the report again; every step here is safe to repeat.
    logger.error('Pathao webhook failed', { code: error.code || error.name, message: String(error.message || '').slice(0, 200) });
    return res.status(500).json({ message: 'Temporary error' });
  }
});

module.exports = router;
