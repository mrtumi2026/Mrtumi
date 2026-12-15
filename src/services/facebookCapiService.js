'use strict';

const crypto = require('crypto');
const { env } = require('../config/env');
const settingsRepository = require('../repositories/settingsRepository');
const sqliteDb = require('../db/database');
const { logger } = require('../utils/logger');

const GRAPH_API_VERSION = 'v19.0';
const TIMEOUT_MS = 6000;

function isMysql() {
  return env.db.client === 'mysql';
}

function sha256(val) {
  if (!val) return null;
  return crypto.createHash('sha256').update(String(val).trim().toLowerCase()).digest('hex');
}

function normalizeBdPhoneForCapi(phone) {
  if (!phone) return null;
  const digits = String(phone).replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('01')) {
    return `88${digits}`;
  }
  if (digits.length === 13 && digits.startsWith('8801')) {
    return digits;
  }
  if (digits.length === 10 && digits.startsWith('1')) {
    return `880${digits}`;
  }
  return digits.startsWith('88') ? digits : `88${digits}`;
}

async function getTrackingSettings() {
  try {
    if (isMysql()) {
      return await settingsRepository.getAllSettings();
    }
    return sqliteDb.getSettings();
  } catch (_e) {
    return sqliteDb.getSettings();
  }
}

/**
 * Send server-side event to Meta Conversions API (CAPI)
 */
async function sendCapiEvent({
  eventName = 'Purchase',
  eventId = '',
  eventSourceUrl = 'https://mrtumi.com/checkout',
  phone = '',
  email = '',
  customerName = '',
  clientIp = '',
  userAgent = '',
  fbp = '',
  fbc = '',
  customData = {}
}) {
  try {
    const settings = await getTrackingSettings();
    const pixelId = String(settings.fb_pixel_id || '').trim();
    const accessToken = String(settings.fb_capi_token || '').trim();
    const testCode = String(settings.fb_capi_test_code || '').trim();

    // If CAPI is not configured or disabled, exit quietly
    if (!pixelId || !accessToken || settings.fb_pixel_enabled === '0') {
      return { success: false, skipped: true, reason: 'Meta CAPI not configured or disabled' };
    }

    const userData = {};
    if (phone) {
      const normPhone = normalizeBdPhoneForCapi(phone);
      if (normPhone) userData.ph = [sha256(normPhone)];
    }
    if (email) {
      userData.em = [sha256(email)];
    }
    if (customerName) {
      const parts = String(customerName).trim().split(/\s+/);
      if (parts[0]) userData.fn = [sha256(parts[0])];
      if (parts.length > 1) userData.ln = [sha256(parts.slice(1).join(' '))];
    }
    if (clientIp) {
      userData.client_ip_address = String(clientIp).slice(0, 100);
    }
    if (userAgent) {
      userData.client_user_agent = String(userAgent).slice(0, 500);
    }
    if (fbp) userData.fbp = String(fbp);
    if (fbc) userData.fbc = String(fbc);

    const eventPayload = {
      event_name: eventName,
      event_time: Math.floor(Date.now() / 1000),
      event_id: eventId || `ev_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`,
      event_source_url: eventSourceUrl,
      action_source: 'website',
      user_data: userData,
      custom_data: customData
    };

    const requestBody = {
      data: [eventPayload]
    };
    if (testCode) {
      requestBody.test_event_code = testCode;
    }

    const endpoint = `https://graph.facebook.com/${GRAPH_API_VERSION}/${encodeURIComponent(pixelId)}/events?access_token=${encodeURIComponent(accessToken)}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

    try {
      const res = await (globalThis.fetch || require('node-fetch'))(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json'
        },
        body: JSON.stringify(requestBody),
        signal: controller.signal
      });

      const responseText = await res.text();
      let responseJson;
      try {
        responseJson = JSON.parse(responseText);
      } catch (_) {
        responseJson = { raw: responseText };
      }

      if (res.ok && (!responseJson.error || responseJson.events_received > 0)) {
        return { success: true, eventsReceived: responseJson.events_received || 1 };
      }

      logger.warn(`Meta CAPI response warning: HTTP ${res.status} - ${responseText}`);
      return { success: false, error: responseJson.error?.message || responseText };
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    logger.warn('Meta CAPI delivery error: ' + err.message);
    return { success: false, error: err.message };
  }
}

/**
 * Trigger CAPI Purchase Event on Order Completion
 */
function sendOrderPurchaseEvent({
  orderId = null,
  invoiceNo,
  totalAmount,
  currency = 'BDT',
  customerName = '',
  phone = '',
  email = '',
  clientIp = '',
  userAgent = '',
  fbp = '',
  fbc = ''
}) {
  if (orderId) rememberOrderBrowser({ orderId, fbp, fbc, userAgent }).catch(() => {});
  setImmediate(async () => {
    try {
      await sendCapiEvent({
        eventName: 'Purchase',
        eventId: String(invoiceNo || ''),
        eventSourceUrl: 'https://mrtumi.com/order-success/' + encodeURIComponent(invoiceNo || ''),
        phone,
        email,
        customerName,
        clientIp,
        userAgent,
        fbp,
        fbc,
        customData: {
          currency: currency || 'BDT',
          value: Number(totalAmount || 0),
          order_id: String(invoiceNo || '')
        }
      });
    } catch (_err) {
      // Non-blocking catch
    }
  });
}


/**
 * Server-side funnel events (AddToCart, InitiateCheckout).
 * The browser pixel does not send these for the main store pixel, so there is nothing to double count.
 * Never blocks the request. The same shopper is not reported twice for the same thing:
 * `dedupeKey` is remembered in the session.
 */
function sendFunnelEvent(req, { eventName, dedupeKey = '', value = 0, contentIds = [], numItems = 0 } = {}) {
  try {
    if (!req || !eventName) return;
    if (req.session && dedupeKey) {
      const sent = req.session._capiSent || (req.session._capiSent = {});
      const key = `${eventName}:${dedupeKey}`;
      if (sent[key]) return;
      const keys = Object.keys(sent);
      if (keys.length >= 30) delete sent[keys[0]];
      sent[key] = 1;
    }
    const ids = (Array.isArray(contentIds) ? contentIds : []).map((x) => String(x)).slice(0, 20);
    const clientIp = req.ip || '';
    const userAgent = (req.get && req.get('user-agent')) || '';
    const cookies = req.cookies || {};
    const eventId = `${eventName}_${crypto.createHash('sha256').update(String(req.sessionID || '') + ':' + dedupeKey).digest('hex').slice(0, 24)}`;
    const url = `https://${(req.get && req.get('host')) || 'mrtumi.com'}${String(req.originalUrl || '/').split('?')[0]}`;
    setImmediate(async () => {
      try {
        await sendCapiEvent({
          eventName,
          eventId,
          eventSourceUrl: url,
          clientIp,
          userAgent,
          fbp: cookies._fbp || '',
          fbc: cookies._fbc || '',
          customData: {
            currency: 'BDT',
            value: Number(value || 0),
            content_type: 'product',
            ...(ids.length ? { content_ids: ids } : {}),
            ...(numItems ? { num_items: Number(numItems) } : {})
          }
        });
      } catch (_err) { /* non-blocking */ }
    });
  } catch (_err) { /* tracking must never break shopping */ }
}

/**
 * Remembers the browser identifiers of an order so a later event can be matched to the same person.
 * Best effort; a failure here must never affect the order.
 */
async function rememberOrderBrowser({ orderId, fbp = '', fbc = '', userAgent = '' }) {
  try {
    if (!isMysql() || !Number(orderId)) return;
    const { getPool, createQueryClient } = require('../db/mysqlPool');
    const client = createQueryClient(getPool());
    await client.execute(
      'INSERT IGNORE INTO capi_order_events (order_id, fbp, fbc, client_ua) VALUES (?,?,?,?)',
      [Number(orderId), String(fbp || '').slice(0, 120), String(fbc || '').slice(0, 255), String(userAgent || '').slice(0, 500)]
    );
  } catch (_err) { /* optional */ }
}

/**
 * Tells Meta about orders that turned out to be real sales: delivered, the return window is over,
 * no return and no refund. This is a separate custom event ("ConfirmedPurchase"), so the normal
 * Purchase event at order time keeps working. Safe to run again and again: each order is sent once.
 */
async function sendConfirmedBuyerEvents(limit = 40) {
  if (!isMysql()) return { sent: 0 };
  const settings = await getTrackingSettings();
  if (!String(settings.fb_pixel_id || '').trim() || !String(settings.fb_capi_token || '').trim() || settings.fb_pixel_enabled === '0') {
    return { sent: 0, skipped: true };
  }
  const { getPool, createQueryClient } = require('../db/mysqlPool');
  const client = createQueryClient(getPool());
  const win = await client.queryOne('SELECT return_window_days FROM reseller_commerce_settings WHERE id = 1 LIMIT 1').catch(() => null);
  const days = win && Number(win.return_window_days) >= 0 ? Number(win.return_window_days) : 7;
  const rows = await client.queryAll(
    `SELECT e.order_id, e.fbp, e.fbc, e.client_ua, o.invoice_no, o.total_paisa, o.customer_name, o.customer_phone, o.client_ip
       FROM capi_order_events e JOIN orders o ON o.id = e.order_id
      WHERE e.confirmed_sent_at IS NULL AND o.order_status = 'delivered'
        AND (SELECT MIN(h.created_at) FROM order_status_history h WHERE h.order_id = o.id AND h.to_status = 'delivered') <= DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? DAY)
        AND NOT EXISTS (SELECT 1 FROM customer_return_requests r WHERE r.order_id = o.id AND r.status NOT IN ('rejected','cancelled','closed','withdrawn'))
        AND NOT EXISTS (SELECT 1 FROM refunds f WHERE f.order_id = o.id AND f.status NOT IN ('rejected','failed','cancelled'))
      ORDER BY e.order_id LIMIT ?`, [days, Math.max(1, Math.min(200, Number(limit) || 40))]);
  let sent = 0;
  for (const r of rows) {
    const res = await sendCapiEvent({
      eventName: 'ConfirmedPurchase',
      eventId: `cp_${r.invoice_no}`,
      eventSourceUrl: 'https://mrtumi.com/order-success/' + encodeURIComponent(r.invoice_no || ''),
      phone: r.customer_phone,
      customerName: r.customer_name,
      clientIp: r.client_ip,
      userAgent: r.client_ua,
      fbp: r.fbp,
      fbc: r.fbc,
      customData: { currency: 'BDT', value: Number(r.total_paisa || 0) / 100, order_id: String(r.invoice_no || '') }
    });
    if (res && res.success) {
      await client.execute('UPDATE capi_order_events SET confirmed_sent_at = UTC_TIMESTAMP() WHERE order_id = ? AND confirmed_sent_at IS NULL', [r.order_id]);
      sent += 1;
    }
  }
  return { sent };
}

module.exports = {
  sendCapiEvent,
  sendOrderPurchaseEvent,
  sendFunnelEvent,
  rememberOrderBrowser,
  sendConfirmedBuyerEvents,
  sha256,
  normalizeBdPhoneForCapi
};
