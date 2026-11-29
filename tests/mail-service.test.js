'use strict';
const test = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const { sendMail, getMailConfig } = require('../src/services/mailService');

test('sendMail delivers through a real SMTP conversation on a local stub server', async () => {
  let received = '';
  const server = net.createServer((sock) => {
    let data = false; let buf = '';
    sock.write('220 stub\r\n');
    sock.on('data', (chunk) => {
      buf += chunk.toString();
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (data) { if (line === '.') { data = false; sock.write('250 queued\r\n'); } else received += `${line}\n`; continue; }
        if (/^EHLO/i.test(line)) sock.write('250-stub\r\n250 AUTH PLAIN\r\n');
        else if (/^AUTH/i.test(line)) sock.write('235 ok\r\n');
        else if (/^DATA/i.test(line)) { data = true; sock.write('354 go\r\n'); }
        else if (/^QUIT/i.test(line)) sock.end('221 bye\r\n');
        else sock.write('250 ok\r\n');
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const result = await sendMail(
      { to: 'buyer@example.test', subject: 'Stub', text: 'hello-stub' },
      { settings: { smtp_host: '127.0.0.1', smtp_port: String(server.address().port), smtp_user: 'u', smtp_pass: 'p', smtp_from_email: 'shop@example.test' } }
    );
    assert.strictEqual(result.delivered, true);
    assert.match(received, /hello-stub/);
    assert.match(received, /shop@example\.test/);
  } finally { server.close(); }
});

test('mail stays disabled without a verified sender email', async () => {
  const config = await getMailConfig({ smtp_host: 'smtp.example.test', smtp_port: '587', smtp_user: 'u', smtp_pass: 'p' });
  assert.deepStrictEqual(config.missing, ['Verified sender email']);
});

test('with a Brevo API key mail goes over the HTTPS API and the SMTP fields are not needed', async () => {
  const { encryptProviderToken } = require('../src/utils/providerTokenSecurity');
  const calls = [];
  const fetchFn = async (url, options) => { calls.push({ url, options }); return { ok: true, status: 201, json: async () => ({ messageId: '<m1@relay>' }) }; };
  const settings = { brevo_api_key: encryptProviderToken('xkeysib-test-value'), smtp_from_email: 'shop@example.test', smtp_from_name: 'Shop' };
  const result = await sendMail({ to: 'buyer@example.test', subject: 'Hi', text: 'hello-api' },
    { settings, fetchFn, createTransport: () => assert.fail('SMTP must not be used') });
  assert.deepStrictEqual(result, { delivered: true, messageId: '<m1@relay>' });
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].url, 'https://api.brevo.com/v3/smtp/email');
  assert.strictEqual(calls[0].options.headers['api-key'], 'xkeysib-test-value');
  assert.strictEqual(calls[0].options.redirect, 'error');
  assert.deepStrictEqual(JSON.parse(calls[0].options.body), {
    sender: { name: 'Shop', email: 'shop@example.test' }, to: [{ email: 'buyer@example.test' }], subject: 'Hi', textContent: 'hello-api'
  });
});

test('Brevo API failures explain the cause without repeating the key', async () => {
  const send = (key, fetchFn) => sendMail({ to: 'buyer@example.test', subject: 'x', text: 'y' },
    { settings: { brevo_api_key: key, smtp_from_email: 'shop@example.test' }, fetchFn });
  const reply = (status) => async () => ({ ok: false, status, json: async () => ({ message: 'xkeysib-secret-value' }) });
  for (const [key, fetchFn, pattern] of [
    ['xkeysib-secret-value', reply(401), /Brevo 401.*API key/],
    ['xkeysib-secret-value', reply(400), /sender email is verified/],
    ['xsmtpsib-secret-value', reply(401), /SMTP key.*xkeysib-/],
    ['xkeysib-secret-value', async () => { throw new Error('boom xkeysib-secret-value'); }, /could not be reached/],
  ]) {
    await assert.rejects(send(key, fetchFn), (error) => pattern.test(error.message) && !error.message.includes('secret-value'));
  }
});

test('an API key still needs a verified sender email', async () => {
  const config = await getMailConfig({ brevo_api_key: 'xkeysib-x' });
  assert.strictEqual(config.transport, 'brevo_api');
  assert.deepStrictEqual(config.missing, ['Verified sender email']);
});
