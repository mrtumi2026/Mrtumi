'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
process.env.NODE_ENV = 'test'; process.env.LOG_SILENT = 'true';
const service = require('../src/services/bdCourierFraudService');
const settingsRepository = require('../src/repositories/settingsRepository');
const sqliteDb = require('../src/db/database');
// Saving answers is tested with a real database in vendor-fraud-check-quota-mysql.test.js.
const savedResults = require('../src/repositories/fraudResultRepository');
savedResults.find = async () => null;
savedResults.save = async () => {};

// The reply shape published at https://bdcourier.com/api-docs
const reply = (summary, couriers = {}) => ({ status: 'success', data: { ...couriers, summary }, reports: [] });
const counts = (total, success, cancelled) => ({ total_parcel: total, success_parcel: success, cancelled_parcel: cancelled });

async function withBdCourier(fetchImpl, run, extra = {}) {
  const saved = { fetch: globalThis.fetch, all: settingsRepository.getAllSettings, sqlite: sqliteDb.getSettings };
  const settings = { bdcourier_api_key: 'test-key', bdcourier_enabled: '1', ...extra };
  settingsRepository.getAllSettings = async () => settings;
  sqliteDb.getSettings = () => settings;
  globalThis.fetch = fetchImpl;
  try { return await run(); } finally { globalThis.fetch = saved.fetch; settingsRepository.getAllSettings = saved.all; sqliteDb.getSettings = saved.sqlite; }
}
const answers = (body, ok = true) => async () => ({ ok, status: ok ? 200 : 401, json: async () => body });

test('asks the documented BD Courier address with the key in the header only', async () => {
  let seen = null;
  await withBdCourier(async (url, options) => { seen = { url, options }; return { ok: true, json: async () => reply(counts(0, 0, 0)) }; }, () => service.checkPhoneFraud('01999999901'));
  assert.equal(seen.url, 'https://api.bdcourier.com/courier-check');
  assert.equal(seen.options.headers.Authorization, 'Bearer test-key');
  assert.deepEqual(JSON.parse(seen.options.body), { phone: '01999999901' });
});

test('reads the score and each courier from the summary', async () => {
  const body = reply(counts(10, 7, 3), { pathao: { name: 'Pathao', ...counts(10, 7, 3) }, redx: { name: 'Redx', ...counts(0, 0, 0) } });
  const result = await withBdCourier(answers(body), () => service.checkPhoneFraud('01999999902'));
  assert.deepEqual([result.kind, result.successRate, result.rating, result.externalState], ['history', 70, 'medium', 'ok']);
  assert.deepEqual(result.couriers.map((c) => [c.name, c.total]), [['Pathao', 10], ['Redx', 0]]);
});

test('a buyer with no parcel is a new customer with no score', async () => {
  const result = await withBdCourier(answers(reply(counts(0, 0, 0))), () => service.checkPhoneFraud('01999999903'));
  assert.deepEqual([result.kind, result.successRate, result.rating], ['new', null, 'none']);
});

test('a failed or unfamiliar reply falls back to the store record and is never scored 100', async () => {
  for (const fetchImpl of [answers({}, false), answers({ status: 'error' }), answers({ status: 'success', data: { total_parcel: 5 } }), answers(reply({ total_parcel: 'x' })), async () => { throw new Error('offline'); }]) {
    const result = await withBdCourier(fetchImpl, () => service.checkPhoneFraud('01999999904'));
    assert.deepEqual([result.externalState, result.provider, result.successRate], ['failed', 'internal_store', null]);
  }
});

test('a vendor check uses BD Courier too, unless the administrator switches that off', async () => {
  const on = await withBdCourier(answers(reply(counts(2, 2, 0))), () => service.checkPhoneFraud('01999999905', { forVendor: true }));
  assert.deepEqual([on.externalState, on.successRate], ['ok', 100]);
  let called = false;
  const fetchImpl = async () => { called = true; return { ok: true, json: async () => reply(counts(1, 1, 0)) }; };
  const off = await withBdCourier(fetchImpl, () => service.checkPhoneFraud('01999999905', { forVendor: true }), { bdcourier_vendor_enabled: '0' });
  assert.deepEqual([called, off.externalState], [false, 'not_used']);
});

test('only a full Bangladeshi mobile number is checked', async () => {
  for (const bad of ['', '12345', '0171234567', 'abcdefghijk']) assert.equal((await service.checkPhoneFraud(bad)).available, false);
});

test('without BD Courier a vendor uses no check, and with none left sees nothing', async () => {
  let reserved = 0;
  const credits = (left) => ({ hasCredit: async () => left > 0, reserve: async () => { reserved += 1; return { allowed: true, release: async () => {} }; } });
  const open = await withBdCourier(answers(reply(counts(1, 1, 0))), () => service.checkPhoneFraud('01999999906', { forVendor: true, credits: credits(3) }), { bdcourier_api_key: '' });
  assert.deepEqual([open.externalState, open.checkUsed, reserved], ['off', false, 0]);
  const closed = await withBdCourier(answers({}), () => service.checkPhoneFraud('01999999906', { forVendor: true, credits: credits(0) }), { bdcourier_vendor_enabled: '0' });
  assert.deepEqual([closed.limitReached, closed.store], [true, undefined]);
});
