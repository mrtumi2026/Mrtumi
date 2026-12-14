'use strict';

// One buyer return window for the whole site: the `d7_default_return_days` setting.
// Customer returns, affiliate commission and referral rewards all wait on it. Default 1 day (24 hours).
const DEFAULT_RETURN_WINDOW_DAYS = 1;

async function getBuyerReturnDays(client) {
  const row = await client.queryOne("SELECT setting_value FROM settings WHERE setting_key='d7_default_return_days'").catch(() => null);
  const n = Number(row && row.setting_value);
  return Number.isInteger(n) && n >= 1 ? n : DEFAULT_RETURN_WINDOW_DAYS;
}

module.exports = { DEFAULT_RETURN_WINDOW_DAYS, getBuyerReturnDays };
