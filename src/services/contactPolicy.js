'use strict';

/** Applies the contact filter to a form and keeps a record of blocked attempts. */
const { env } = require('../config/env');
const { findContactMatch, ContactBlockedError } = require('../utils/contactGuard');
const logger = require('../utils/logger');

// The blocked text itself is not stored, only who tried, where and which kind.
async function record({ actorType, actorId, surface }, reason) {
  if (env.db.client !== 'mysql') return;
  try {
    await require('../db/mysqlPool').execute('INSERT INTO contact_block_log(actor_type,actor_id,surface,reason) VALUES(?,?,?,?)',
      [String(actorType).slice(0, 16), Number(actorId) || null, String(surface).slice(0, 40), reason]);
  } catch (error) { logger.warn('Contact block log failed', { error: error.message }); }
}

async function assertNoContact(values, who) {
  for (const value of values) {
    const match = findContactMatch(Array.isArray(value) ? value.join(' ') : value);
    if (match) {
      await record(who, match.reason);
      throw new ContactBlockedError(match.reason, match);
    }
  }
}

module.exports = { assertNoContact };
