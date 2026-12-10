'use strict';

// One on/off switch per referral kind, stored in settings. A missing value means on.
const KEYS = Object.freeze({
  customer: 'referral_customer_enabled',
  vendor: 'referral_vendor_enabled',
  reseller: 'referral_reseller_enabled',
});

async function readAll(client) {
  const out = { customer: true, vendor: true, reseller: true };
  try {
    const rows = await client.queryAll('SELECT setting_key,setting_value FROM settings WHERE setting_key IN (?,?,?)', Object.values(KEYS));
    for (const r of rows) {
      const kind = Object.keys(KEYS).find((k) => KEYS[k] === r.setting_key);
      if (kind && String(r.setting_value).trim() === 'off') out[kind] = false;
    }
  } catch (_e) { /* all on */ }
  return out;
}

async function isEnabled(client, kind) {
  return (await readAll(client))[kind] !== false;
}

module.exports = { KEYS, readAll, isEnabled };
