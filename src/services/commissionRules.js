'use strict';

// Affiliate and reseller offers are set product by product: by the vendor for a vendor product,
// by the administrator for the shop's own product. On a vendor product the money comes out of
// the vendor's share; the marketplace commission does not change. All amounts are integer paisa
// and all rates are basis points (500 = 5%).

const { ValidationError } = require('../utils/errors');
const { bdtToPaisa } = require('../utils/money');

const RESELLER_OFFERS = Object.freeze({ NONE: '', COMMISSION: 'commission', PRICE: 'price' });
const MAX_RATE_BPS = 9000;
const TEAM_ENABLED_KEY = 'affiliate_team_enabled';
const TEAM_RATE_KEY = 'affiliate_team_rate_bps';

// Whole-paisa share of an amount, always rounded down.
const shareOf = (paisa, bps) => Number((BigInt(paisa) * BigInt(bps)) / 10000n);

const percentText = (bps) => String(Number(bps || 0) / 100);

// The price a customer pays for one unit of the product without a variant.
function retailPaisa(product) {
  return Number(product.sale_price_paisa) > 0 ? Number(product.sale_price_paisa) : Number(product.regular_price_paisa || 0);
}

function parsePercent(value, label) {
  const text = String(value ?? '').trim().replace(/%$/, '').trim();
  if (!text) return null;
  if (!/^\d{1,3}(?:\.\d{1,2})?$/.test(text)) throw new ValidationError(`${label}: শুধু সংখ্যা লিখুন, যেমন 5 বা 7.5।`);
  const bps = Math.round(Number(text) * 100);
  if (bps > MAX_RATE_BPS) throw new ValidationError(`${label}: সর্বোচ্চ ${MAX_RATE_BPS / 100}% দেওয়া যাবে।`);
  return bps === 0 ? null : bps;
}

function parsePrice(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  try {
    const paisa = bdtToPaisa(text);
    if (Number.isSafeInteger(paisa) && paisa > 0) return paisa;
  } catch (_error) { /* reported below */ }
  throw new ValidationError('রিসেলার দাম: সঠিক টাকার পরিমাণ লিখুন।');
}

function offerFromRow(row = {}) {
  return {
    affiliateRateBps: row.affiliate_rate_bps === null || row.affiliate_rate_bps === undefined ? null : Number(row.affiliate_rate_bps),
    resellerMode: String(row.reseller_mode || ''),
    resellerRateBps: row.reseller_rate_bps === null || row.reseller_rate_bps === undefined ? null : Number(row.reseller_rate_bps),
    resellerPricePaisa: row.reseller_price_paisa === null || row.reseller_price_paisa === undefined ? null : Number(row.reseller_price_paisa),
  };
}

// Reads the offer fields of a product form. A field the form did not send keeps its current value,
// so callers that know nothing about offers (imports, older forms) never erase them.
function readOfferInput(input = {}, current = {}) {
  const offer = offerFromRow(current);
  if (input.affiliate_percent !== undefined) offer.affiliateRateBps = parsePercent(input.affiliate_percent, 'অ্যাফিলিয়েট কমিশন');
  if (input.reseller_mode !== undefined) {
    const mode = String(input.reseller_mode || '');
    if (!Object.values(RESELLER_OFFERS).includes(mode)) throw new ValidationError('রিসেলারের নিয়ম বেছে নিন।');
    offer.resellerMode = mode;
    offer.resellerRateBps = null;
    offer.resellerPricePaisa = null;
    if (mode === RESELLER_OFFERS.COMMISSION) {
      offer.resellerRateBps = parsePercent(input.reseller_percent, 'রিসেলার কমিশন');
      if (offer.resellerRateBps === null) throw new ValidationError('রিসেলার কমিশন কত শতাংশ, সেটি লিখুন।');
    }
    if (mode === RESELLER_OFFERS.PRICE) {
      offer.resellerPricePaisa = parsePrice(input.reseller_price_bdt);
      if (offer.resellerPricePaisa === null) throw new ValidationError('রিসেলার দাম কত টাকা, সেটি লিখুন।');
    }
  }
  return offer;
}

// The offer must fit inside the price together with the marketplace commission. This is checked
// again on every save, because a price change can make an old reseller price too high.
function assertOfferFits(offer, { retail, vendorCommissionBps = 0 }) {
  const commission = Number(vendorCommissionBps || 0);
  const room = (10000 - commission) / 100;
  for (const [bps, label] of [[offer.affiliateRateBps, 'অ্যাফিলিয়েট কমিশন'], [offer.resellerRateBps, 'রিসেলার কমিশন']]) {
    if (bps !== null && bps + commission > 10000) {
      throw new ValidationError(`${label} সর্বোচ্চ ${room}% হতে পারবে, কারণ মার্কেটপ্লেস কমিশন ${percentText(commission)}%।`);
    }
  }
  if (offer.resellerMode === RESELLER_OFFERS.PRICE && offer.resellerPricePaisa > retail) {
    throw new ValidationError('রিসেলার দাম বিক্রয় দামের চেয়ে বেশি হতে পারবে না।');
  }
}

function sameOffer(a, b) {
  return ['affiliateRateBps', 'resellerMode', 'resellerRateBps', 'resellerPricePaisa'].every((key) => a[key] === b[key]);
}

// What the offer fields of a form should show: the text just typed (after an error), else the saved offer.
function offerFormValues(row = {}, draft = null) {
  const offer = offerFromRow(row || {});
  const saved = {
    affiliate_percent: offer.affiliateRateBps === null ? '' : percentText(offer.affiliateRateBps),
    reseller_mode: offer.resellerMode,
    reseller_percent: offer.resellerRateBps === null ? '' : percentText(offer.resellerRateBps),
    reseller_price_bdt: offer.resellerPricePaisa === null ? '' : String(offer.resellerPricePaisa / 100),
  };
  for (const key of Object.keys(saved)) {
    if (draft && typeof draft[key] === 'string') saved[key] = draft[key];
  }
  return saved;
}

const OFFER_UPDATE_SQL = 'UPDATE products SET affiliate_rate_bps=?,reseller_mode=?,reseller_rate_bps=?,reseller_price_paisa=? WHERE id=?';
const offerParams = (offer, productId) => [offer.affiliateRateBps, offer.resellerMode, offer.resellerRateBps, offer.resellerPricePaisa, productId];

// Splits one unit of a normal (not reseller) order line.
// `couponPaisa` and `subtotalPaisa` describe the whole order: the affiliate is paid on the price
// after this unit's share of the coupon. Delivery charge and wallet payment play no part.
function splitSaleUnit({ unitPricePaisa, vendorCommissionBps = 0, affiliateRateBps = 0, couponPaisa = 0, subtotalPaisa = 0, isVendor }) {
  const feeUnit = isVendor ? shareOf(unitPricePaisa, vendorCommissionBps) : 0;
  const couponUnit = subtotalPaisa > 0 ? Number((BigInt(unitPricePaisa) * BigInt(Math.min(couponPaisa, subtotalPaisa))) / BigInt(subtotalPaisa)) : 0;
  const affiliateBaseUnit = Math.max(0, unitPricePaisa - couponUnit);
  let affiliateUnit = shareOf(affiliateBaseUnit, affiliateRateBps || 0);
  // If the marketplace commission was raised after the offer was saved, the vendor never goes below zero.
  if (isVendor) affiliateUnit = Math.min(affiliateUnit, unitPricePaisa - feeUnit);
  return {
    feeUnit,
    affiliateBaseUnit,
    affiliateUnit,
    // For the shop's own product this column keeps the selling price; the shop pays the affiliate itself.
    vendorEntitlementUnit: isVendor ? unitPricePaisa - feeUnit - affiliateUnit : unitPricePaisa,
  };
}

module.exports = {
  RESELLER_OFFERS, MAX_RATE_BPS, TEAM_ENABLED_KEY, TEAM_RATE_KEY, shareOf, percentText, retailPaisa,
  offerFromRow, offerFormValues, readOfferInput, assertOfferFits, sameOffer, OFFER_UPDATE_SQL, offerParams, splitSaleUnit,
};
