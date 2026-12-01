'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const agent = require('../src/services/storeAssistantService');
const { encryptProviderToken } = require('../src/utils/providerTokenSecurity');

const facts = { site: 'Mr. Tumi', phone: '01700000000', email: 'a@example.invalid', address: 'Dhaka', inside: '৳60', outside: '৳120' };
const on = () => ({ gemini_enabled: '1', gemini_api_key: encryptProviderToken('test-key-not-real') });
const geminiSays = (text) => async () => ({ ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: 'thinking', thought: true }, { text }] } }] }) });

test('the AI agent stays off until the owner saves a key and switches it on', async () => {
  const never = async () => assert.fail('Gemini must not be called');
  assert.equal(agent.isReady({}), false);
  assert.equal(await agent.answer({ question: 'hello', locale: 'en', settings: {}, facts, fetchImpl: never }), null);
  assert.equal(await agent.answer({ question: 'hello', locale: 'en', settings: { gemini_enabled: '1' }, facts, fetchImpl: never }), null);
  assert.equal(await agent.answer({ question: 'hello', locale: 'en', settings: { ...on(), gemini_enabled: '0' }, facts, fetchImpl: never }), null);
  assert.equal(agent.readConfig(on()).apiKey, 'test-key-not-real');
  assert.equal(agent.readConfig({ gemini_model: 'gemini-2.5-flash' }).model, agent.DEFAULT_MODEL);
  assert.equal(agent.readConfig({ gemini_model: 'gemini-x/../evil?k=1' }).model, agent.DEFAULT_MODEL);
});

test('messages carrying contact details or references never leave the server', async () => {
  for (const text of ['amar number 01712345678', 'ফোন ০১৭১২-৩৪৫৬৭৮', 'call +880 1712 345 678', 'mail me at someone@example.com', 'see https://example.com/x', 'order 20261201-0042 kothay', 'bkash trx 9KD7G2HX1Q']) {
    assert.equal(agent.hasPersonalData(text), true, text);
    const answered = await agent.answer({ question: text, locale: 'bn', settings: on(), facts, fetchImpl: async () => assert.fail('sent to Google') });
    assert.equal(answered.source, 'privacy');
    assert.equal(answered.turns, undefined);
    assert.match(answered.reply, /01700000000/);
  }
  for (const text of ['মধুর দাম কত?', '5 kg rice price', '500 টাকার মধ্যে গিফট আছে?', 'delivery charge outside Dhaka']) {
    assert.equal(agent.hasPersonalData(text), false, text);
  }
});

test('catalogue search words drop filler and common Bangla endings', () => {
  assert.deepEqual(agent.searchWords('মধুর দাম কত?'), ['মধু']);
  assert.deepEqual(agent.searchWords('do you have honey please'), ['honey']);
});

test('product cards come only from listed products, never from the model text', () => {
  const listed = [{ slug: 'honey', name: 'Honey', new_price: 450, old_price: 500, has_discount: true, stock: 3, is_in_stock: true, image: '/h.jpg' }];
  const { reply, cards } = agent.readPicks('Try this honey [honey].\nPICKS: honey, made-up-item, honey', listed);
  assert.equal(reply, 'Try this honey.');
  assert.deepEqual(cards, [{ name: 'Honey', price: 450, oldPrice: 500, image: '/h.jpg', url: '/product/honey', inStock: true }]);
});

test('the agent sends public facts and earlier turns, with the key only in the header', async () => {
  let sent;
  const answered = await agent.answer({
    question: 'what gifts do you have', locale: 'en', settings: on(), facts,
    history: [{ q: 'hello', a: 'Hello! What do you need?' }],
    fetchImpl: async (url, options) => { sent = { url, options }; return geminiSays('We have a few.')(); },
  });
  assert.equal(answered.reply, 'We have a few.');
  assert.equal(answered.turns.length, 2);
  assert.match(sent.url, /models\/gemini-3\.5-flash-lite:generateContent$/);
  assert.equal(sent.options.headers['x-goog-api-key'], 'test-key-not-real');
  assert.doesNotMatch(sent.options.body, /test-key-not-real/);
  const body = JSON.parse(sent.options.body);
  assert.deepEqual(body.contents.map((c) => c.role), ['user', 'model', 'user']);
  const system = body.system_instruction.parts[0].text;
  assert.match(system, /sales agent/);
  assert.match(system, /Never invent/);
  assert.match(system, /Delivery charge: ৳60 inside Dhaka/);
});

test('a Gemini failure falls back to the fixed replies and the daily cap is enforced', async () => {
  const failed = await agent.answer({ question: 'delivery charge', locale: 'en', settings: on(), facts, fetchImpl: async () => ({ ok: false, status: 429, json: async () => ({ error: { status: 'RESOURCE_EXHAUSTED' } }) }) });
  assert.equal(failed, null);
  const test429 = await agent.testConnection(on(), { fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({ error: { status: 'NOT_FOUND' } }) }) });
  assert.deepEqual([test429.ok, test429.problem], [false, 'Gemini answered 404 NOT_FOUND']);
  const day = new Date('2030-01-01T05:00:00Z');
  assert.deepEqual([agent.takeDailySlot(2, day), agent.takeDailySlot(2, day), agent.takeDailySlot(2, day)], [true, true, false]);
  assert.equal(agent.takeDailySlot(2, new Date('2030-01-02T05:00:00Z')), true);
});

test('the key is stored encrypted and no other settings page can overwrite the model', () => {
  const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  assert.match(read('src/routes/adminSettings.js'), /changes\.gemini_api_key = encryptProviderToken/);
  assert.equal(read('views/admin/settings.ejs').split('name="gemini_model"').length, 2);
  assert.match(read('views/store/partials/footer.ejs'), /Do not type your name, phone or address/);
});
