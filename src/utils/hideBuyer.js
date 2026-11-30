'use strict';

// A vendor packs and hands over a parcel without the buyer's name or contact details.
// Anything sent to a vendor's screen goes through here first.
const BUYER_KEYS = new Set(['customername', 'customer_name', 'customerphone', 'customer_phone', 'customeremail', 'customer_email',
  'phone', 'address', 'shippingaddress', 'shipping_address', 'recipient', 'storeorders', 'bookingresponsejson']);

function hideBuyer(value) {
  if (Array.isArray(value)) return value.map(hideBuyer);
  if (!value || typeof value !== 'object' || value instanceof Date) return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !BUYER_KEYS.has(key.toLowerCase()))
    .map(([key, entry]) => [key, hideBuyer(entry)]));
}

module.exports = { hideBuyer };
