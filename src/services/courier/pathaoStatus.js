'use strict';

/**
 * Pathao parcel stages: webhook event names and the order_status text of the order info API.
 * `state` is what the platform may apply to a parcel. 'hold' is shown on the timeline only and
 * never changes an order, a parcel or any money.
 */
const STAGES = {
  created: { state: 'booked', en: 'Parcel booked with Pathao', bn: 'Pathao-তে পার্সেল বুক হয়েছে' },
  pending: { state: 'booked', en: 'Waiting for Pathao to accept', bn: 'Pathao-র গ্রহণের অপেক্ষায়' },
  pickup_requested: { state: 'booked', en: 'Pickup requested', bn: 'পিকআপ অনুরোধ করা হয়েছে' },
  assigned_for_pickup: { state: 'booked', en: 'Rider assigned for pickup', bn: 'পিকআপের জন্য রাইডার দেওয়া হয়েছে' },
  pickup_failed: { state: 'hold', en: 'Pickup failed', bn: 'পিকআপ করা যায়নি' },
  pickup_cancelled: { state: 'hold', en: 'Pickup cancelled', bn: 'পিকআপ বাতিল হয়েছে' },
  picked: { state: 'in_transit', en: 'Rider picked up the parcel', bn: 'রাইডার পার্সেল গ্রহণ করেছে' },
  at_the_sorting_hub: { state: 'in_transit', en: 'At the sorting hub', bn: 'সর্টিং হাবে পৌঁছেছে' },
  in_transit: { state: 'in_transit', en: 'On the way', bn: 'পথে আছে' },
  received_at_last_mile_hub: { state: 'in_transit', en: 'Reached the delivery hub', bn: 'গ্রাহকের এলাকার হাবে পৌঁছেছে' },
  assigned_for_delivery: { state: 'in_transit', en: 'Rider is out for delivery', bn: 'ডেলিভারির জন্য রাইডার বের হয়েছে' },
  delivered: { state: 'delivered', en: 'Delivered to the customer', bn: 'গ্রাহকের কাছে পৌঁছে দেওয়া হয়েছে' },
  partial_delivery: { state: 'hold', en: 'Partly delivered', bn: 'আংশিক ডেলিভারি হয়েছে' },
  delivery_failed: { state: 'failed_delivery', en: 'Delivery attempt failed', bn: 'ডেলিভারি করা যায়নি' },
  on_hold: { state: 'hold', en: 'On hold', bn: 'সাময়িকভাবে আটকে আছে' },
  returned: { state: 'hold', en: 'Return started', bn: 'ফেরত প্রক্রিয়া শুরু হয়েছে' },
  return_id_created: { state: 'hold', en: 'Return parcel created', bn: 'ফেরত পার্সেল তৈরি হয়েছে' },
  return_in_transit: { state: 'hold', en: 'Return on the way', bn: 'ফেরত পার্সেল পথে আছে' },
  returned_to_merchant: { state: 'returned', en: 'Returned to the sender', bn: 'প্রেরকের কাছে ফেরত এসেছে' },
  exchanged: { state: 'hold', en: 'Exchanged', bn: 'বদল করা হয়েছে' },
  paid: { state: 'hold', en: 'Pathao reports the payment as settled', bn: 'Pathao পেমেন্ট নিষ্পত্তির খবর দিয়েছে' },
  paid_return: { state: 'hold', en: 'Paid return', bn: 'পেইড রিটার্ন' }
};

const ALIASES = {
  picked_up: 'picked', pickup: 'picked', return: 'returned', exchange: 'exchanged', partial_delivered: 'partial_delivery',
  at_sorting_hub: 'at_the_sorting_hub', hold: 'on_hold', pickup_cancel: 'pickup_cancelled'
};

/** "order.assigned-for-pickup", "Assigned_for_Pickup" and "Assigned for Pickup" all give one key. */
function stageKey(raw) {
  const key = String(raw || '').trim().toLowerCase().replace(/^order\./, '').replace(/[\s-]+/g, '_').slice(0, 48);
  return ALIASES[key] || key;
}

function stageOf(raw) {
  const key = stageKey(raw);
  return Object.hasOwn(STAGES, key) ? { key, ...STAGES[key] } : null;
}

module.exports = { STAGES, stageKey, stageOf };
