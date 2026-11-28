'use strict';

// Adds `partnerDuePaisa` to vendor, reseller and affiliate pages so the panel can show what is
// owed after a return. A failed lookup never blocks the page.
const { env } = require('../config/env');
const { getDuePaisa } = require('../repositories/partnerDuesRepository');
const { logger } = require('../utils/logger');

const PANELS = [
  { prefix: '/vendor', type: 'vendor', session: 'vendorUser' },
  { prefix: '/reseller', type: 'reseller', session: 'resellerUser' },
  { prefix: '/affiliate', type: 'affiliate', session: 'affiliateUser' },
];

async function partnerDueNotice(req, res, next) {
  if (env.db.client !== 'mysql' || req.method !== 'GET') return next();
  const panel = PANELS.find((item) => req.path.startsWith(`${item.prefix}/`));
  const id = panel && req.session?.[panel.session]?.id;
  if (id) {
    try { res.locals.partnerDuePaisa = await getDuePaisa(panel.type, id); } catch (error) {
      logger.warn('Could not read the partner due balance', { type: panel.type, error: error.message });
    }
  }
  return next();
}

module.exports = { partnerDueNotice };
