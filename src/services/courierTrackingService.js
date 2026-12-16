'use strict';

/**
 * Live parcel tracking.
 *
 * Courier reports (Pathao's webhook and manual status checks) are kept in courier_webhook_logs with
 * only the fields shown on the timeline. A vendor parcel also moves through the same fulfillment
 * steps as the manual screens. A report never records that money was received, and an order made of
 * the shop's own products keeps its status until the admin changes it.
 */
const crypto = require('node:crypto');
const mysql = require('../db/mysqlPool');
const { decryptProviderToken } = require('../utils/providerTokenSecurity');
const { parseOptions } = require('../repositories/courierApiAdminRepository');
const { stageOf, stageKey } = require('./courier/pathaoStatus');
const logger = require('../utils/logger');

const CONSIGNMENT = /^[A-Za-z0-9_.-]{3,100}$/;
const APPLIED_STATES = new Set(['in_transit', 'delivered', 'failed_delivery', 'returned']);
const clean = (value, max) => String(value ?? '').replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, max);

function sameSecret(a, b) {
  const digest = (value) => crypto.createHash('sha256').update(String(value)).digest();
  return crypto.timingSafeEqual(digest(a), digest(b));
}

function readSecret(options, key) {
  try { return options[key] ? String(decryptProviderToken(options[key]) || '') : ''; } catch (_error) { return ''; }
}

async function webhookProviders() {
  const rows = await mysql.queryAll("SELECT id,code,service_options_json FROM courier_apis WHERE status=1 AND (LOWER(provider_type)='pathao' OR LOWER(code)='pathao') ORDER BY id");
  return rows.map((row) => {
    const options = parseOptions(row.service_options_json);
    return { code: String(row.code), secret: readSecret(options, 'webhook_secret_enc'), responseSecret: readSecret(options, 'webhook_response_secret_enc') };
  }).filter((row) => row.secret);
}

/** Saves one courier report. The same report arriving twice is stored once. */
async function recordEvent(db, { courierCode, consignmentId, status, reason = '', reportedAt = '', source }) {
  const stage = stageKey(status);
  if (!stage || !consignmentId) return false;
  const digest = crypto.createHash('sha256').update(`${source}|${reportedAt}`).digest('hex').slice(0, 16);
  const eventId = `${consignmentId.slice(0, 60)}|${stage}|${digest}`.slice(0, 128);
  if (await db.queryOne('SELECT id FROM courier_webhook_logs WHERE courier_code=? AND event_id=? LIMIT 1', [courierCode, eventId])) return false;
  const payload = { consignment_id: consignmentId, status: stage, reason: clean(reason, 200), reported_at: clean(reportedAt, 40), source };
  await db.execute('INSERT INTO courier_webhook_logs(courier_code,event_id,signature_valid,payload_json,created_at) VALUES(?,?,?,?,UTC_TIMESTAMP())',
    [courierCode, eventId, source === 'webhook' ? 1 : 0, JSON.stringify(payload)]);
  return true;
}

/** A manual status check is added to the timeline only when the status is new. */
async function recordCheck({ courierCode, consignmentId, status }) {
  const db = mysql.createQueryClient(mysql.getPool());
  const latest = await db.queryOne(
    'SELECT event_id FROM courier_webhook_logs WHERE courier_code=? AND event_id LIKE ? ORDER BY id DESC LIMIT 1',
    [courierCode, `${likeText(consignmentId.slice(0, 60))}|%`]);
  if (latest && String(latest.event_id).split('|')[1] === stageKey(status)) return false;
  return recordEvent(db, { courierCode, consignmentId, status, reportedAt: new Date().toISOString(), source: 'check' });
}

function likeText(value) { return String(value).replace(/[\\%_]/g, '\\$&'); }

/** Handles one call from Pathao. Returns the HTTP status and the headers to send back. */
async function handlePathaoWebhook({ signature, body }) {
  const providers = await webhookProviders();
  if (!providers.length) return { status: 404, message: 'Not found' };
  const provider = providers.find((row) => signature && sameSecret(signature, row.secret));
  if (!provider) return { status: 401, message: 'Invalid signature' };
  const headers = provider.responseSecret ? { 'X-Pathao-Merchant-Webhook-Integration-Secret': provider.responseSecret } : {};
  const reply = (status, message) => ({ status, message, headers });

  const event = clean(body?.event, 64);
  if (event === 'webhook_integration') return reply(202, 'Webhook integration accepted');
  const consignmentId = String(body?.consignment_id || '').trim();
  const stage = stageOf(event);
  if (!stage || !CONSIGNMENT.test(consignmentId)) return reply(202, 'Ignored');

  const db = mysql.createQueryClient(mysql.getPool());
  const shipment = await db.queryOne(
    `SELECT vendor_sub_order_id FROM fulfillment_shipments
      WHERE courier_code=? AND (tracking_id=? OR external_consignment_id=?) ORDER BY id DESC LIMIT 1`,
    [provider.code, consignmentId, consignmentId]);
  const ownOrder = shipment ? null : await db.queryOne(
    'SELECT id FROM orders WHERE courier_tracking_id=? AND courier_code=? LIMIT 1', [consignmentId, provider.code]);
  // Parcels this shop did not book (for example made by hand in the courier panel) are not stored.
  if (!shipment && !ownOrder) return reply(202, 'Unknown parcel');

  await recordEvent(db, {
    courierCode: provider.code, consignmentId, status: stage.key, reason: body?.reason,
    reportedAt: String(body?.updated_at || body?.timestamp || ''), source: 'webhook'
  });
  if (shipment && APPLIED_STATES.has(stage.state)) {
    await mysql.withTransaction((tx) => require('../repositories/vendorOrderRepository').applyCourierStateTx(
      tx, Number(shipment.vendor_sub_order_id), stage.state, { actorType: 'courier' },
      { courierCode: provider.code, trackingReference: consignmentId }));
  }
  return reply(202, 'Accepted');
}

/* ------------------------------------------------------------------ timeline */

const MILESTONES = {
  requested: { en: 'Vendor asked for a courier booking', bn: 'ভেন্ডর কুরিয়ার বুকিং চেয়েছে' },
  rejected: { en: 'Booking request rejected', bn: 'বুকিং অনুরোধ বাতিল হয়েছে' },
  booked: { en: 'Booking approved and parcel created', bn: 'বুকিং অনুমোদিত, পার্সেল তৈরি হয়েছে' },
  physical_handover: { en: 'Handed over to the courier', bn: 'কুরিয়ারের কাছে হস্তান্তর' },
  delivery_confirmed: { en: 'Delivery confirmed', bn: 'ডেলিভারি নিশ্চিত করা হয়েছে' },
  delivery_failed: { en: 'Delivery attempt failed', bn: 'ডেলিভারি করা যায়নি' },
  return_confirmed: { en: 'Return confirmed', bn: 'ফেরত নিশ্চিত করা হয়েছে' }
};
const SUB_ORDER_STAGES = {
  order_placed: ['Waiting for the seller', 'বিক্রেতার অপেক্ষায়'],
  vendor_accepted: ['Seller accepted the order', 'বিক্রেতা অর্ডার গ্রহণ করেছে'],
  processing: ['Being prepared', 'প্রস্তুত করা হচ্ছে'],
  packed: ['Packed', 'প্যাক করা হয়েছে'],
  ready_for_pickup: ['Ready for pickup', 'পিকআপের জন্য প্রস্তুত'],
  in_transit: ['On the way', 'পথে আছে'],
  delivered: ['Delivered', 'ডেলিভারি সম্পন্ন'],
  failed_delivery: ['Delivery attempt failed', 'ডেলিভারি করা যায়নি'],
  return_requested: ['Return requested', 'ফেরত চাওয়া হয়েছে'],
  returned: ['Returned', 'ফেরত এসেছে'],
  cancelled: ['Cancelled', 'বাতিল']
};

const fromUtc = (value) => (value instanceof Date ? value : value ? new Date(`${String(value).replace(' ', 'T')}Z`) : null);
const fromEpoch = (seconds) => (Number(seconds) > 0 ? new Date(Number(seconds) * 1000) : null);

function timeLabel(date, locale) {
  if (!date || !Number.isFinite(date.getTime())) return '';
  return new Intl.DateTimeFormat(locale === 'en' ? 'en-BD' : 'bn-BD', { timeZone: 'Asia/Dhaka', dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

async function courierEvents(db, courierCode, consignmentId, locale) {
  if (!consignmentId) return [];
  const rows = await db.queryAll(
    'SELECT payload_json,created_at FROM courier_webhook_logs WHERE courier_code=? AND event_id LIKE ? ORDER BY id LIMIT 100',
    [courierCode, `${likeText(String(consignmentId).slice(0, 60))}|%`]);
  return rows.map((row) => {
    let data = {};
    try { data = typeof row.payload_json === 'string' ? JSON.parse(row.payload_json) : row.payload_json || {}; } catch (_error) { data = {}; }
    const stage = stageOf(data.status);
    return { at: fromUtc(row.created_at), label: stage ? stage[locale] : String(data.status || ''), reason: String(data.reason || ''), fromCourier: true };
  });
}

function finish(parcel, locale) {
  const events = parcel.events
    .filter((event) => event.label)
    .sort((a, b) => (a.at?.getTime() || 0) - (b.at?.getTime() || 0))
    .map((event) => ({ label: event.label, reason: event.reason || '', fromCourier: Boolean(event.fromCourier), time: timeLabel(event.at, locale) }));
  const lastReport = [...events].reverse().find((event) => event.fromCourier);
  return { ...parcel, events, courierStatus: lastReport ? lastReport.label : '' };
}

/**
 * Every parcel of one order with its dated steps. `vendorId` limits the result to that vendor's
 * parcels. The caller must already have checked that the viewer may see this order.
 */
async function getOrderParcels(orderIdInput, { locale = 'bn', vendorId = null } = {}) {
  const orderId = Number(orderIdInput);
  if (!Number.isSafeInteger(orderId) || orderId < 1) return [];
  const language = locale === 'en' ? 'en' : 'bn';
  const db = mysql.createQueryClient(mysql.getPool());
  const names = new Map((await db.queryAll('SELECT code,name FROM courier_apis')).map((row) => [String(row.code), String(row.name)]));
  const subOrders = await db.queryAll(
    `SELECT so.id,so.vendor_id,so.status,v.shop_name,fs.id AS shipment_id,fs.courier_code,fs.tracking_id
       FROM vendor_sub_orders so
       LEFT JOIN vendors v ON v.id=so.vendor_id
       LEFT JOIN fulfillment_shipments fs ON fs.id=(SELECT MAX(f2.id) FROM fulfillment_shipments f2 WHERE f2.vendor_sub_order_id=so.id)
      WHERE so.order_id=? ORDER BY so.id`, [orderId]);
  const parcels = [];
  for (const sub of subOrders) {
    if (vendorId && Number(sub.vendor_id) !== Number(vendorId)) continue;
    const events = [];
    const requests = await db.queryAll(
      'SELECT status,rejection_reason,UNIX_TIMESTAMP(created_at) AS created_s,UNIX_TIMESTAMP(updated_at) AS updated_s FROM vendor_courier_booking_requests WHERE sub_order_id=? ORDER BY id', [sub.id]);
    for (const request of requests) {
      events.push({ at: fromEpoch(request.created_s), label: MILESTONES.requested[language] });
      if (request.status === 'rejected') events.push({ at: fromEpoch(request.updated_s), label: MILESTONES.rejected[language], reason: String(request.rejection_reason || '') });
    }
    const history = await db.queryAll(
      `SELECT e.event_type,e.result_code,e.created_at FROM fulfillment_shipment_events e
         JOIN fulfillment_shipments f ON f.id=e.shipment_id WHERE f.vendor_sub_order_id=? ORDER BY e.id`, [sub.id]);
    const reports = await courierEvents(db, String(sub.courier_code || ''), sub.tracking_id, language);
    for (const row of history) {
      // When the courier's own reports exist they tell this step better than the status copy.
      if (row.event_type === 'status_sync' && reports.length) continue;
      let label = MILESTONES[row.event_type]?.[language] || '';
      if (['courier_booking', 'booking_result'].includes(row.event_type) && row.result_code === 'succeeded') label = MILESTONES.booked[language];
      if (row.event_type === 'status_sync') label = SUB_ORDER_STAGES[row.result_code]?.[language === 'en' ? 0 : 1] || '';
      if (label) events.push({ at: fromUtc(row.created_at), label });
    }
    events.push(...reports);
    parcels.push(finish({
      kind: 'vendor', status: String(sub.status || ''), subOrderId: Number(sub.id), shopName: String(sub.shop_name || ''),
      courierName: names.get(String(sub.courier_code || '')) || String(sub.courier_code || ''),
      trackingId: String(sub.tracking_id || ''),
      stage: SUB_ORDER_STAGES[sub.status]?.[language === 'en' ? 0 : 1] || String(sub.status || ''),
      events
    }, language));
  }
  if (!vendorId) {
    const order = await db.queryOne('SELECT courier_code,courier_tracking_id FROM orders WHERE id=?', [orderId]);
    const tracking = String(order?.courier_tracking_id || '');
    if (tracking && !subOrders.some((sub) => String(sub.tracking_id || '') === tracking)) {
      const code = String(order.courier_code || '');
      const booked = await db.queryOne(
        "SELECT UNIX_TIMESTAMP(created_at) AS created_s FROM audit_logs WHERE entity_type='order' AND entity_id=? AND action='courier.own_order.booked' ORDER BY id DESC LIMIT 1", [String(orderId)]);
      const events = booked ? [{ at: fromEpoch(booked.created_s), label: MILESTONES.booked[language] }] : [];
      events.push(...await courierEvents(db, code, tracking, language));
      parcels.unshift(finish({
        kind: 'own', subOrderId: null, shopName: '', courierName: names.get(code) || code,
        trackingId: tracking, stage: '', events
      }, language));
    }
  }
  return parcels;
}

/** Timeline loading must never break an order page. */
async function safeOrderParcels(orderId, options) {
  try { return await getOrderParcels(orderId, options); } catch (error) {
    logger.warn('Parcel timeline could not be loaded', { orderId: Number(orderId) || 0, code: error.code || error.name });
    return [];
  }
}

module.exports = { handlePathaoWebhook, recordCheck, getOrderParcels, safeOrderParcels };
