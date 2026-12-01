'use strict';

/*
 * A customer who joined with Google or Facebook has no mobile number or password yet.
 * customers.phone is required and unique, so such an account holds a random marker instead.
 * The marker is never a phone number: nobody can type it to sign in, register or recover.
 */
const crypto = require('node:crypto');

const PREFIX = 'social-';
const SOCIAL_PHONE_SQL_LIKE = `${PREFIX}%`;
const newSocialPhone = () => `${PREFIX}${crypto.randomBytes(12).toString('hex')}`;
const isSocialPhone = (value) => String(value || '').startsWith(PREFIX);
/** What people may see: the marker is shown as no number at all. */
const visiblePhone = (value) => (isSocialPhone(value) ? '' : value);
const withVisiblePhone = (row) => (row && isSocialPhone(row.phone) ? { ...row, phone: '', socialOnly: true } : row);

module.exports = { SOCIAL_PHONE_SQL_LIKE, newSocialPhone, isSocialPhone, visiblePhone, withVisiblePhone };
