'use strict';

// Turns one product's reseller offer into the numbers of one sold unit.
//
// - Commission offer: the reseller sells at the shop's price and earns the product's percentage.
//   On a vendor product it comes out of the vendor's share.
// - Reseller-price offer: the product has a reseller price. The reseller chooses the selling price
//   and keeps the difference (less any platform fee). For a vendor product the marketplace
//   commission is taken from the reseller price, and the vendor receives the rest.

const { calculateResellerPricing, MODES } = require('./resellerPricing');
const { offerFromRow, retailPaisa, shareOf, RESELLER_OFFERS } = require('./commissionRules');
const { ConflictError } = require('../utils/errors');

const MODE_OF_OFFER = Object.freeze({
  [RESELLER_OFFERS.COMMISSION]: MODES.OFFICIAL,
  [RESELLER_OFFERS.PRICE]: MODES.RESELLER,
});

const modeSwitchedOn = (settings, mode) => Number(settings?.[mode === MODES.RESELLER ? 'reseller_price_mode_enabled' : 'official_price_mode_enabled']) === 1;

// The mode a reseller may order this product in, or '' when it is not offered at the moment.
function offeredMode(product, settings) {
  const offer = offerFromRow(product);
  const mode = MODE_OF_OFFER[offer.resellerMode] || '';
  const complete = offer.resellerMode === RESELLER_OFFERS.PRICE ? offer.resellerPricePaisa > 0 : offer.resellerRateBps > 0;
  return mode && complete && modeSwitchedOn(settings, mode) ? mode : '';
}

const variantRetailPaisa = (product, variant) => (variant && Number(variant.price_paisa) > 0 ? Number(variant.price_paisa) : retailPaisa(product));

// A variant with its own price gets the reseller price in the same proportion.
function variantResellerPricePaisa(product, variant) {
  // A price typed for this option wins over the proportional one.
  if (variant && Number(variant.reseller_price_paisa) > 0) return Number(variant.reseller_price_paisa);
  const base = offerFromRow(product).resellerPricePaisa;
  const retail = retailPaisa(product);
  const own = variantRetailPaisa(product, variant);
  if (!base || retail <= 0 || own === retail) return base;
  return Number((BigInt(base) * BigInt(own)) / BigInt(retail));
}

function priceResellerUnit({ product, variant = null, settings, limits = null, vendorCommissionBps = 0, mode, quantity, sellingUnitPricePaisa }) {
  if (!offeredMode(product, settings) || offeredMode(product, settings) !== mode) throw new ConflictError('Selected reseller pricing mode is not enabled for this product.');
  const offer = offerFromRow(product);
  const isVendor = Boolean(product.vendor_id);
  const official = variantRetailPaisa(product, variant);
  const commissionBps = isVendor ? Number(vendorCommissionBps || 0) : 0;
  const feeOf = (price) => (String(settings.platform_fee_type || 'fixed') === 'percent'
    ? shareOf(price, Number(settings.platform_fee_bps || 0))
    : Number(settings.platform_fee_paisa || 0));

  if (mode === MODES.OFFICIAL) {
    const resellerUnit = shareOf(official, offer.resellerRateBps);
    const marketCut = isVendor ? shareOf(official, commissionBps) : 0;
    // For the shop's own product the snapshot keeps what the shop receives from the sale.
    const vendorUnit = official - marketCut - resellerUnit;
    if (vendorUnit <= 0) throw new ConflictError('এই পণ্যের রিসেলার কমিশন ও মার্কেটপ্লেস কমিশন মিলে দামের চেয়ে বেশি। পণ্যের হার ঠিক করতে হবে।');
    const pricing = calculateResellerPricing({
      mode, quantity, officialUnitPricePaisa: official, vendorEntitlementUnitPaisa: vendorUnit,
      platformFeeUnitPaisa: 0, resellerCommissionBps: offer.resellerRateBps,
    });
    return { pricing, officialUnitPaisa: official, vendorUnitPaisa: vendorUnit, feeUnitPaisa: 0, basePaisa: official };
  }

  const base = variantResellerPricePaisa(product, variant);
  const marketCut = isVendor ? shareOf(base, commissionBps) : 0;
  const vendorUnit = base - marketCut;
  const selling = Number(sellingUnitPricePaisa);
  const feeUnit = Number.isSafeInteger(selling) && selling > 0 ? feeOf(selling) : 0;
  const pricing = calculateResellerPricing({
    mode, quantity, officialUnitPricePaisa: official, resellerSellingUnitPaisa: sellingUnitPricePaisa,
    vendorEntitlementUnitPaisa: vendorUnit, marketplaceCutUnitPaisa: marketCut, platformFeeUnitPaisa: feeUnit,
    minimumSellingUnitPaisa: limits?.minimum_price_paisa ?? settings.minimum_price_paisa,
    maximumSellingUnitPaisa: limits?.maximum_price_paisa ?? settings.maximum_price_paisa,
  });
  return { pricing, officialUnitPaisa: official, vendorUnitPaisa: vendorUnit, feeUnitPaisa: feeUnit, basePaisa: base };
}

module.exports = { offeredMode, priceResellerUnit, variantRetailPaisa, variantResellerPricePaisa };
