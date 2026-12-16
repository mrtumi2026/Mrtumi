'use strict';

const express = require('express');
const crypto = require('crypto');
const db = require('../db/database');
const { requireCsrf, requireCsrfForAuthenticatedCustomer } = require('../middleware/csrf');
const checkoutRepo = require('../repositories/checkoutRepository');
const phase08Repo = require('../repositories/phase08Repository');
const { asyncHandler } = require('../utils/asyncHandler');
const { createRateLimiter, getClientIp } = require('../middleware/rateLimit');
const { messageIpCeiling, sameOriginOnly } = require('../middleware/publicSubmitGuard');
const storefrontRepo = require('../repositories/storefrontRepository');
const customerRepo = require('../repositories/customerRepository');
const customerPrivacyRepo = require('../repositories/privacyRepository');
const { env } = require('../config/env');
const { ValidationError } = require('../utils/errors');
const { localizeError } = require('../utils/bnErrors');
const checkoutAccount = require('../services/checkoutAccountService');
const { captureAttribution, consentGranted } = require('../analytics/attribution');
const { safeReferrer } = require('../utils/urlSecurity');
const { isReservedRoute, SLUG_REGEX } = require('../utils/vendorSlug');

const { NAV: HELP_NAV, buildHelpPage } = require('../content/helpPages');
const storeAssistant = require('../services/storeAssistantService');
const { NAV: EARN_NAV, buildEarnPage } = require('../content/earnPages');
const router = express.Router();

router.use((req, res, next) => {
  res.locals.mysqlCheckoutEnabled = typeof res.locals.mysqlCheckoutEnabled === 'boolean'
    ? res.locals.mysqlCheckoutEnabled
    : Boolean(env.db.client === 'mysql' || (req.app && req.app.locals && req.app.locals.mysqlCheckoutEnabled));

  // Non-blocking storefront visitor & platform analytics tracking
  if (req.method === 'GET') {
    setImmediate(() => {
      try {
        const { recordVisitorEvent } = require('../services/visitorTrackingService');
        recordVisitorEvent(req);
      } catch (_) {}
    });
  }

  try { require('../services/referralSweep').maybeSweep(); } catch (_) {}
  // AI কর্মচারী: check sellers' Pages for new comments (also on a timer; this covers a paused host).
  try { require('../services/sellerBot/employee').maybePoll(); } catch (_) {}

  // Capture referral tracking code from ?ref=...
  if (req.query && req.query.ref && typeof req.query.ref === 'string') {
    const rawRef = req.query.ref.trim();
    if (rawRef && rawRef.length <= 32) {
      if (req.session) {
        req.session.referralCode = rawRef;
      }
      res.cookie('mrtumi_ref', rawRef, {
        maxAge: 10 * 24 * 60 * 60 * 1000,
        httpOnly: true,
        sameSite: 'lax',
        secure: env.isProduction,
      });
      try {
        const { trackClick } = require('../services/referralService');
        trackClick(rawRef);
      } catch (_) {}
    }
  }

  // Capture affiliate tracking code from ?aff=...
  if (req.query && req.query.aff && typeof req.query.aff === 'string') {
    const rawAff = req.query.aff.trim();
    if (rawAff && rawAff.length <= 32) {
      if (req.session) {
        req.session.affiliateCode = rawAff;
      }
      res.cookie('mrtumi_aff', rawAff, {
        maxAge: 7 * 24 * 60 * 60 * 1000,
        httpOnly: true,
        sameSite: 'lax',
        secure: env.isProduction,
      });
      try {
        const { trackClick } = require('../services/affiliateService');
        trackClick(rawAff);
      } catch (_) {}
    }
  }

  next();
});

const publicFormLimiter = createRateLimiter({
  keyPrefix: 'store_public_form',
  windowMs: 60_000,
  max: 20,
});
const authAttemptLimiter = createRateLimiter({ keyPrefix: 'portal_auth', windowMs: 60_000, max: 8 });
const storeAssistantLimiter = createRateLimiter({ keyPrefix: 'store_assistant', windowMs: 60_000, max: 20 });
// Per address, not per session, so a script cannot reset it by dropping its cookie.
const storeAssistantHourly = createRateLimiter({ keyPrefix: 'store_assistant_hour', windowMs: 60 * 60_000, max: 60, keyGenerator: getClientIp });
const quickQuoteLimiter = createRateLimiter({
  keyPrefix: 'store_quick_quote',
  windowMs: 60_000,
  max: 90,
});

router.use((req, res, next) => {
  const enabled = env.analyticsAttributionEnabled === true;
  res.locals.analyticsAttributionEnabled = enabled;
  res.locals.analyticsConsent = consentGranted(req.session, enabled);
  res.locals.analyticsConsentChoice = String(req.session.analyticsConsentChoice || '');
  captureAttribution(req.session, req.query, enabled);
  next();
});

router.get('/api/search-suggestions', publicFormLimiter, asyncHandler(async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (q.length < 2) return res.json({ suggestions: [] });
  const suggestions = await storefrontRepo.getSearchSuggestions(q, req.locale || 'bn');
  return res.json({ suggestions });
}));

function safeLocalReturnPath(value) {
  const path = String(value || '/').trim();
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\') || /[\u0000-\u001f\u007f]/.test(path)) return '/';
  try {
    const target = new URL(path, 'https://local.invalid');
    if (target.origin !== 'https://local.invalid') return '/';
    return `${target.pathname}${target.search}${target.hash}`;
  } catch {
    return '/';
  }
}

router.post('/analytics/consent', publicFormLimiter, requireCsrf, asyncHandler(async (req, res) => {
  if (env.analyticsAttributionEnabled !== true) return res.sendStatus(404);
  const choice = String(req.body.choice || '');
  if (!['accept', 'reject', 'withdraw'].includes(choice)) return res.status(400).send('Choose an available analytics preference.');
  const granted = choice === 'accept';
  if (storefrontRepo.isMysqlMode() && req.customerUser?.id) {
    await customerPrivacyRepo.setConsent(req.customerUser.id,'analytics',granted?'grant':'withdraw',{ip:req.ip||'',userAgent:req.get('user-agent')||''});
  }
  req.session.analyticsConsent = granted;
  req.session.analyticsConsentChoice = granted ? 'accepted' : choice === 'withdraw' ? 'withdrawn' : 'rejected';
  if (!granted) delete req.session.analyticsAttribution;
  return res.redirect(303, safeLocalReturnPath(req.body.return_to));
}));

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function buildBaseUrl(req) {
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http')
    .split(',')[0]
    .trim();
  const host = String(req.get('host') || 'localhost:3000').trim();
  return `${proto}://${host}`;
}

function safeProductPath(product) {
  const slug = String(product?.slug || '');
  const reference = slug && !slug.includes('?') && /^[a-zA-Z0-9_-]+$/.test(slug)
    ? slug
    : String(product?.id || product?.product_id || '');
  return /^[1-9][0-9]*$/.test(reference) || /^[a-zA-Z0-9_-]+$/.test(reference)
    ? `/product/${encodeURIComponent(reference)}`
    : '/all-products';
}

function buildPaginationBaseUrl(pathname, queryObj = {}) {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(queryObj)) {
    if (k === 'page' || k === '_sid' || v === undefined || v === null || String(v).trim() === '') {
      continue;
    }
    params.set(k, String(v).trim());
  }
  const qs = params.toString();
  return qs ? `${pathname}?${qs}` : pathname;
}

function renderStoreNotFound(req, res) {
  const isEn = req.locale === 'en';
  return res.status(404).render('store/page', {
    mode: 'cms',
    blogs: [],
    relatedBlogs: [],
    page: {
      slug: '404',
      title: isEn ? '404 — Page or Product Not Found' : '৪০৪ — পেজ বা পণ্যটি খুঁজে পাওয়া যায়নি',
      content: isEn
        ? 'Sorry, the product or page you requested is unavailable or has moved. Browse our verified products below.'
        : 'দুঃখিত, আপনি যে পণ্য বা পেজটি খুঁজছেন তা বর্তমানে উপলব্ধ নেই। আমাদের যাচাইকৃত পণ্য তালিকা থেকে পছন্দের পণ্য দেখুন।',
    },
    pageMeta: {
      title: isEn ? '404 Not Found' : '৪০৪ খুঁজে পাওয়া যায়নি',
      robots: 'noindex,follow',
    },
  });
}

// ─── Legacy Prototype Helpers (Scheduled for MySQL Conversion in Phases 07 & 08) ───
function generateInvoiceId() {
  for (let i = 0; i < 10; i++) {
    const code = String(Math.floor(10000 + Math.random() * 90000));
    const exists = db.get('SELECT id FROM orders WHERE invoice_id = ?', code);
    if (!exists) return code;
  }
  return String(Date.now()).slice(-6);
}

function detectTrafficSource(req) {
  const ref = String(req.get('Referrer') || req.query.utm_source || '').toLowerCase();
  if (ref.includes('facebook') || ref.includes('fb')) return 'Facebook';
  if (ref.includes('google')) return 'Google';
  if (ref.includes('tiktok')) return 'TikTok';
  if (ref && !ref.includes(req.get('host') || '')) return 'Other';
  return 'Direct';
}

function wantsJson(req) {
  const accept = String(req.headers.accept || '');
  const ctype = String(req.headers['content-type'] || '');
  return (
    req.xhr ||
    req.headers['x-requested-with'] === 'XMLHttpRequest' ||
    accept.includes('application/json') ||
    ctype.includes('application/json')
  );
}

const cartSelection = require('../utils/cartSelection');

async function refreshCustomerCart(req) {
  if (!storefrontRepo.isMysqlMode() || !req.customerUser?.id) return { availabilityAdjusted:false };
  const savedCart = await customerRepo.listCart(req.customerUser.id, req.locale);
  const refreshed = [];
  for (const item of savedCart) {
    const product = await storefrontRepo.findProductForCart(item.product_id, { locale:req.locale });
    if (!product) continue;
    const variant = item.variant_id
      ? (product.variants || []).find((row) => Number(row.id) === Number(item.variant_id)) || null
      : null;
    if (item.variant_id && !variant) continue;
    const productAvailable = Number(product.available_stock);
    const variantAvailable = variant ? Number(variant.available_stock) : productAvailable;
    const available = variant ? Math.min(productAvailable, variantAvailable) : productAvailable;
    if (!Number.isSafeInteger(available) || available <= 0) continue;
    const quantity = Math.min(Number(item.qty), available);
    if (!Number.isSafeInteger(quantity) || quantity <= 0) continue;
    refreshed.push({ ...item, qty:quantity, price:resolveEffectiveUnitPrice(product, variant, quantity) });
  }
  const refreshedByKey = new Map(refreshed.map((item) => [item.key, item]));
  const removals = savedCart.filter((item) => !refreshedByKey.has(item.key));
  const caps = refreshed.filter((item) => {
    const saved = savedCart.find((row) => row.key === item.key);
    return saved && item.qty < saved.qty;
  }).map((item) => ({ product_id: item.product_id, variant_id: item.variant_id, maxQuantity: item.qty }));
  const availabilityAdjusted = removals.length > 0 || caps.length > 0;
  if (availabilityAdjusted) await customerRepo.reconcileCart(req.customerUser.id, { caps, removals });
  req.session.cart = await customerRepo.listCart(req.customerUser.id, req.locale);
  return { availabilityAdjusted };
}
async function persistCustomerCart(req) {
  if (storefrontRepo.isMysqlMode() && req.customerUser?.id) {
    await customerRepo.replaceCart(req.customerUser.id, req.session.cart || []);
  }
}
function computeCartTotals(req) {
  if (!Array.isArray(req.session.cart)) req.session.cart = [];
  const cart = req.session.cart;
  const cartCount = cart.reduce((s, i) => s + (Number(i.qty) || 1), 0);
  const cartSubtotal = cart.reduce((s, i) => s + (Number(i.price) || 0) * (Number(i.qty) || 1), 0);

  // Recalculate coupon discount if applied (full MySQL coupon engine scheduled for Phase 07)
  let discount = 0;
  if (req.session.appliedCoupon && req.session.appliedCoupon.code && !storefrontRepo.isMysqlMode()) {
    const cpn = db.get(
      'SELECT * FROM coupons WHERE UPPER(code) = ? AND status = 1',
      String(req.session.appliedCoupon.code).toUpperCase()
    );
    if (cpn && cartSubtotal >= Number(cpn.min_purchase || 0)) {
      discount =
        cpn.type === 'percent'
          ? Math.round((cartSubtotal * Number(cpn.value)) / 100)
          : Number(cpn.value);
      req.session.appliedCoupon.discount = discount;
    } else if (cartSubtotal === 0) {
      delete req.session.appliedCoupon;
    }
  }

  const lines = cart.map((item) => ({ ...item, selected: cartSelection.isSelected(req.session, item) }));
  const chosen = lines.filter((item) => item.selected);

  return {
    cart: lines,
    cartCount,
    cartSubtotal,
    selectedCount: chosen.reduce((s, i) => s + (Number(i.qty) || 1), 0),
    selectedSubtotal: chosen.reduce((s, i) => s + (Number(i.price) || 0) * (Number(i.qty) || 1), 0),
    discount,
    appliedCoupon: req.session.appliedCoupon || null,
  };
}

function resolveEffectiveUnitPrice(prod, matchedVariant, qty) {
  if (
    prod.has_valid_wholesale &&
    prod.wholesale_price > 0 &&
    prod.wholesale_min_qty >= 2 &&
    qty >= prod.wholesale_min_qty
  ) {
    return Number(prod.wholesale_price);
  }
  if (matchedVariant && matchedVariant.price > 0) {
    return Number(matchedVariant.price);
  }
  return Number(prod.new_price);
}

// ============================================================================
// PHASE 05 — MYSQL-FIRST STOREFRONT CATALOGUE, DETAIL, CONTENT & SEO ROUTES
// ============================================================================

// The home page content is the same for every visitor, so it is remembered for a
// few seconds. This keeps a rush of visitors from repeating the same database
// queries; a change made by the admin shows up within HOME_CACHE_MS.
const HOME_CACHE_MS = process.env.NODE_ENV === 'test' ? 0 : 30 * 1000;
const homeCache = new Map();
async function cachedHomepageData(locale, load) {
  if (!HOME_CACHE_MS) return load();
  const key = String(locale || 'default');
  const hit = homeCache.get(key);
  const now = Date.now();
  if (hit && hit.expires > now) return hit.value;
  if (hit && hit.pending) return hit.pending;
  const pending = load().then((value) => {
    homeCache.set(key, { value, expires: Date.now() + HOME_CACHE_MS });
    return value;
  }).catch((error) => {
    homeCache.delete(key);
    throw error;
  });
  homeCache.set(key, { pending, expires: 0 });
  return pending;
}

// ─── Storefront Homepage ───
router.get(
  '/',
  asyncHandler(async (req, res) => {
    const baseUrl = buildBaseUrl(req);
    const homeData = await cachedHomepageData(req.locale, () => storefrontRepo.getHomepageData({
      locale: req.locale,
      siteSettings: res.locals.siteSettings,
    }));

    res.render('store/home', {
      ...homeData,
      pageMeta: {
        canonicalUrl: `${baseUrl}/`,
        ogType: 'website',
        jsonLd: {
          '@context': 'https://schema.org',
          '@type': 'WebSite',
          name: res.locals.siteSettings.site_name,
          url: `${baseUrl}/`,
          potentialAction: {
            '@type': 'SearchAction',
            target: `${baseUrl}/all-products?q={search_term_string}`,
            'query-input': 'required name=search_term_string',
          },
        },
      },
    });
  })
);

// ─── Shared Catalogue Listing Renderer ───
function dealWindow(res, dealType) {
  if (dealType !== 'flash' && dealType !== 'hot') return null;
  const settings = res.locals.siteSettings || {};
  return dealType === 'flash'
    ? storefrontRepo.parsePromoWindow(settings.flash_sale_enabled, settings.flash_sale_end)
    : storefrontRepo.parsePromoWindow(settings.hot_deal_enabled, settings.hot_deal_end);
}

async function renderCatalogueListing(req, res, preset = {}) {
  const t = res.locals.t;
  const baseUrl = buildBaseUrl(req);

  const queryFilters = {
    locale: req.locale,
    q: preset.q !== undefined ? preset.q : String(req.query.q || '').trim(),
    categorySlug: preset.categorySlug || String(req.query.category || '').trim(),
    subcategorySlug: preset.subcategorySlug || String(req.query.subcategory || '').trim(),
    childcategorySlug: preset.childcategorySlug || String(req.query.childcategory || '').trim(),
    brandSlug: preset.brandSlug || String(req.query.brand || '').trim(),
    dealType: preset.dealType || String(req.query.deal || '').trim(),
    minPrice: req.query.min_price,
    maxPrice: req.query.max_price,
    inStockOnly: req.query.in_stock,
    sort: req.query.sort || 'newest',
    page: req.query.page || 1,
    perPage: req.query.per_page || 12,
  };

  const [found, facets] = await Promise.all([
    storefrontRepo.listStorefrontProducts(queryFilters),
    storefrontRepo.getCatalogFacets({ locale: req.locale }),
  ]);
  // A Flash Sale or Hot Deal that is switched off or over lists nothing.
  const offer = dealWindow(res, queryFilters.dealType);
  const offerClosed = Boolean(offer && !offer.active);
  const listing = offerClosed ? { ...found, items: [], total: 0, totalPages: 0 } : found;

  const activeCategory = queryFilters.categorySlug
    ? facets.categories.find((c) => c.slug === queryFilters.categorySlug) || null
    : null;

  let activeSubcategory = null;
  let activeChildcategory = null;
  for (const c of facets.categories) {
    for (const sc of c.subcategories || []) {
      if (queryFilters.subcategorySlug && sc.slug === queryFilters.subcategorySlug) {
        activeSubcategory = { ...sc, parentCategory: c };
      }
      for (const cc of sc.childcategories || []) {
        if (queryFilters.childcategorySlug && cc.slug === queryFilters.childcategorySlug) {
          activeChildcategory = { ...cc, parentSubcategory: sc, parentCategory: c };
        }
      }
    }
  }

  const activeBrand = queryFilters.brandSlug
    ? facets.brands.find((b) => b.slug === queryFilters.brandSlug) || null
    : null;

  if (preset.requireEntityMatch) {
    if (preset.categorySlug && !activeCategory) return renderStoreNotFound(req, res);
    if (preset.subcategorySlug && !activeSubcategory) return renderStoreNotFound(req, res);
    if (preset.childcategorySlug && !activeChildcategory) return renderStoreNotFound(req, res);
    if (preset.brandSlug && !activeBrand) return renderStoreNotFound(req, res);
  }

  let pageTitle = preset.pageTitle || t('common.allProducts');
  let subtitle = preset.subtitle || t('store.catalogDefaultSub');

  if (activeChildcategory) {
    pageTitle = activeChildcategory.name;
    subtitle = t('store.categoryBrowseSub', { name: activeChildcategory.name });
  } else if (activeSubcategory) {
    pageTitle = activeSubcategory.name;
    subtitle = t('store.categoryBrowseSub', { name: activeSubcategory.name });
  } else if (activeCategory) {
    pageTitle = activeCategory.name;
    subtitle = t('store.categoryBrowseSub', { name: activeCategory.name });
  } else if (activeBrand) {
    pageTitle = activeBrand.name;
    subtitle = t('store.categoryBrowseSub', { name: activeBrand.name });
  } else if (queryFilters.q) {
    pageTitle = t('store.searchResultsTitle', { query: queryFilters.q });
  }

  if (offerClosed) {
    subtitle = req.locale === 'en' ? 'This offer is not running right now. A new one will appear here.' : 'এই অফারটি এখন চলছে না। নতুন অফার এলে এখানে দেখাবে।';
  }

  const actionPath = preset.actionPath || req.path;
  const paginationBaseUrl = buildPaginationBaseUrl(actionPath, req.query);

  return res.render('store/catalog', {
    pageTitle,
    subtitle,
    products: listing.items,
    totalProducts: listing.total,
    page: listing.page,
    perPage: listing.perPage,
    totalPages: listing.totalPages,
    paginationBaseUrl,
    actionPath,
    searchQuery: queryFilters.q,
    sort: listing.sort,
    facets,
    activeCategory,
    activeSubcategory,
    activeChildcategory,
    activeBrand,
    promoCountdownIso: offer && offer.active ? offer.countdownIso : null,
    filterState: {
      q: queryFilters.q,
      category: queryFilters.categorySlug,
      subcategory: queryFilters.subcategorySlug,
      childcategory: queryFilters.childcategorySlug,
      brand: queryFilters.brandSlug,
      deal: queryFilters.dealType,
      min_price: req.query.min_price ? String(req.query.min_price).trim() : '',
      max_price: req.query.max_price ? String(req.query.max_price).trim() : '',
      in_stock:
        req.query.in_stock === '1' || req.query.in_stock === 'true' ? '1' : '',
      sort: listing.sort,
    },
    pageMeta: {
      title: pageTitle,
      description: subtitle,
      canonicalUrl: `${baseUrl}${actionPath}`,
      ogType: 'website',
    },
  });
}

router.get(
  ['/all-products', '/search'],
  asyncHandler(async (req, res) => renderCatalogueListing(req, res, { actionPath: '/all-products' }))
);

router.get(
  '/flash-sales',
  asyncHandler(async (req, res) =>
    renderCatalogueListing(req, res, {
      dealType: 'flash',
      actionPath: '/flash-sales',
      pageTitle: `⚡ ${res.locals.t('store.flashSaleTitle')}`,
      subtitle: res.locals.t('store.flashSaleSub'),
    })
  )
);

router.get(
  '/hot-deals',
  asyncHandler(async (req, res) =>
    renderCatalogueListing(req, res, {
      dealType: 'hot',
      actionPath: '/hot-deals',
      pageTitle: `🔥 ${res.locals.t('store.hotDealTitle')}`,
      subtitle: res.locals.t('store.hotDealBadge'),
    })
  )
);

router.get(
  '/category/:slug',
  asyncHandler(async (req, res) =>
    renderCatalogueListing(req, res, {
      categorySlug: req.params.slug,
      actionPath: `/category/${encodeURIComponent(req.params.slug)}`,
      requireEntityMatch: true,
    })
  )
);

router.get(
  '/subcategory/:slug',
  asyncHandler(async (req, res) =>
    renderCatalogueListing(req, res, {
      subcategorySlug: req.params.slug,
      actionPath: `/subcategory/${encodeURIComponent(req.params.slug)}`,
      requireEntityMatch: true,
    })
  )
);

router.get(
  '/childcategory/:slug',
  asyncHandler(async (req, res) =>
    renderCatalogueListing(req, res, {
      childcategorySlug: req.params.slug,
      actionPath: `/childcategory/${encodeURIComponent(req.params.slug)}`,
      requireEntityMatch: true,
    })
  )
);

router.get(
  '/brand/:slug',
  asyncHandler(async (req, res) =>
    renderCatalogueListing(req, res, {
      brandSlug: req.params.slug,
      actionPath: `/brand/${encodeURIComponent(req.params.slug)}`,
      requireEntityMatch: true,
    })
  )
);

// ─── Legacy Vendor Storefront Redirect (/store/:slug -> /:slug) ───
router.get('/store/:slug', (req, res) => {
  const rawSlug = String(req.params.slug || '').trim().toLowerCase();
  if (!rawSlug) return res.redirect(301, '/');
  const queryStr = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
  return res.redirect(301, `/${encodeURIComponent(rawSlug)}${queryStr}`);
});

// ─── Single Product Detail (/product/:slug) ───
router.get(
  '/product/:slug',
  asyncHandler(async (req, res) => {
    const detail = await storefrontRepo.getStorefrontProductDetail(req.params.slug, {
      locale: req.locale,
    });
    if (!detail) {
      return renderStoreNotFound(req, res);
    }

    const baseUrl = buildBaseUrl(req);
    const { product, reviews, reviewStats, relatedProducts } = detail;
    const flashOffer = product.is_flash_sale ? dealWindow(res, 'flash') : null;
    const hotOffer = product.is_hot_deal ? dealWindow(res, 'hot') : null;
    product.is_flash_sale = Boolean(flashOffer && flashOffer.active);
    product.is_hot_deal = Boolean(hotOffer && hotOffer.active);
    const productCountdownIso = (flashOffer && flashOffer.active && flashOffer.countdownIso) || null;

    const jsonLd = {
      '@context': 'https://schema.org',
      '@type': 'Product',
      name: product.name,
      sku: product.sku,
      image: product.gallery_images.map((img) =>
        img.startsWith('http') ? img : `${baseUrl}${img}`
      ),
      description: product.short_desc || product.description || product.name,
      brand: {
        '@type': 'Brand',
        name: product.brand_name || res.locals.brand.defaultProductBrand,
      },
      offers: {
        '@type': 'Offer',
        priceCurrency: 'BDT',
        price: Number(product.new_price).toFixed(2),
        availability: product.is_in_stock
          ? 'https://schema.org/InStock'
          : 'https://schema.org/OutOfStock',
        url: `${baseUrl}${safeProductPath(product)}`,
      },
    };
    if (reviewStats.count > 0) {
      jsonLd.aggregateRating = {
        '@type': 'AggregateRating',
        ratingValue: reviewStats.averageRating,
        reviewCount: reviewStats.count,
      };
    }

    const vendorTrusted = env.db.client === 'mysql' && product.vendor_id
      ? await require('../repositories/vendorTrustSubscriptionRepository').isTrusted(product.vendor_id) : false;

    // Products of the fixed Digital Goods category are bought on their own page: no cart, no address.
    if (env.db.client === 'mysql') {
      const digitalGoods = require('../services/digitalGoodsService');
      if ((await digitalGoods.digitalProductIds(null, [product.id])).has(Number(product.id))) {
        const mysql = require('../db/mysqlPool');
        const w = await mysql.createQueryClient(mysql.getPool()).queryOne('SELECT warranty_days,warranty_note FROM products WHERE id=?', [product.id]);
        const gateways = (await checkoutRepo.listCheckoutMethods()).filter((g) => g.code !== 'cod');
        if (!req.session.digitalRequestKey) req.session.digitalRequestKey = crypto.randomBytes(24).toString('hex');
        return res.render('store/digital-product', {
          product, relatedProducts, gateways, customer: req.customerUser || null,
          warrantyDays: Number(w?.warranty_days || 0), warrantyNote: String(w?.warranty_note || ''),
          requestKey: req.session.digitalRequestKey, csrfToken: req.csrfToken(),
          pageMeta: { title: product.name, description: (product.short_desc || product.name).slice(0, 160), canonicalUrl: `${baseUrl}${safeProductPath(product)}`, ogType: 'product', ogImage: product.image.startsWith('http') ? product.image : `${baseUrl}${product.image}`, jsonLd },
        });
      }
    }

    return res.render('store/product', {
      vendorTrusted,
      productCountdownIso,
      product,
      reviews,
      reviewStats,
      relatedProducts,
      pageMeta: {
        title: product.name,
        description: (product.short_desc || product.description || product.name).slice(0, 160),
        canonicalUrl: `${baseUrl}${safeProductPath(product)}`,
        ogType: 'product',
        ogImage: product.image.startsWith('http') ? product.image : `${baseUrl}${product.image}`,
        jsonLd,
      },
    });
  })
);

// ─── Dedicated Shopping Cart Page (/cart) ───
router.get('/cart', asyncHandler(async (req, res) => {
  const cartRefresh = await refreshCustomerCart(req);
  const state = computeCartTotals(req);
  res.render('store/cart', { ...state, availabilityAdjusted:cartRefresh.availabilityAdjusted });
}));

// ─── Cart Entry Endpoints (Product Lookup Backed by MySQL-First Repository) ───
router.post(
  '/cart/add',
  requireCsrf,
  asyncHandler(async (req, res) => {
    const cartRefresh = await refreshCustomerCart(req);
    const t = res.locals.t;
    const { product_id, variant_id, qty, size, color, buy_now } = req.body;
    const qtyText = qty === undefined || qty === null || String(qty).trim() === '' ? '1' : String(qty).trim();
    if ((typeof qty !== 'undefined' && qty !== null && typeof qty !== 'string' && typeof qty !== 'number') || !/^\d+$/.test(qtyText)) {
      throw new (require('../utils/errors').ValidationError)('Quantity must be a whole number from 1 to 99.');
    }
    const addQty = Number(qtyText);
    if (!Number.isSafeInteger(addQty) || addQty < 1 || addQty > 99) {
      throw new (require('../utils/errors').ValidationError)('Quantity must be a whole number from 1 to 99.');
    }
    const prod = await storefrontRepo.findProductForCart(product_id, { locale: req.locale });
    if (!prod) {
      const msg = t('store.productNotFoundMsg');
      if (wantsJson(req)) {
        return res.status(404).json({ success: false, message: msg });
      }
      req.flash('error', msg);
      return res.redirect('/all-products');
    }

    if (storefrontRepo.isMysqlMode() && (await require('../services/digitalGoodsService').digitalProductIds(null, [prod.id])).has(Number(prod.id))) {
      const msg = req.locale === 'en' ? 'Digital goods are bought with Buy now on the product page.' : 'ডিজিটাল পণ্য কার্টে যায় না, পণ্যের পেজ থেকে "এখনই কিনুন" চাপুন।';
      if (wantsJson(req)) return res.status(400).json({ success: false, message: msg, redirect: safeProductPath(prod) });
      req.flash('error', msg);
      return res.redirect(safeProductPath(prod));
    }

    let matchedVariant = null;
    if (prod.variants && prod.variants.length > 0) {
      if (variant_id) {
        matchedVariant = prod.variants.find((v) => Number(v.id) === Number(variant_id)) || null;
      }
      if (!matchedVariant && (size || color)) {
        matchedVariant =
          prod.variants.find(
            (v) =>
              (!size || v.size_label === String(size).trim()) &&
              (!color || !v.color_label || v.color_label === String(color).trim())
          ) || null;
      }
      if (!matchedVariant) {
        matchedVariant = prod.variants.find((v) => v.is_in_stock) || prod.variants[0];
      }
    }

    const availableStock = matchedVariant
      ? Number(matchedVariant.available_stock || 0)
      : Number(prod.available_stock || 0);

    if (availableStock <= 0) {
      const msg = t('store.outOfStockMsg', { name: prod.name });
      if (wantsJson(req)) {
        return res.status(400).json({ success: false, message: msg });
      }
      req.flash('error', msg);
      return res.redirect(safeReferrer(req, safeProductPath(prod)));
    }

    const chosenSize = String(
      (matchedVariant && matchedVariant.size_label) ||
        size ||
        prod.size_options[0] ||
        prod.unit ||
        'Standard'
    ).trim();
    const chosenColor = String(
      (matchedVariant && matchedVariant.color_label) ||
        color ||
        prod.color_options[0] ||
        ''
    ).trim();

    if (!Array.isArray(req.session.cart)) req.session.cart = [];
    const existing = req.session.cart.find(
      (it) =>
        Number(it.product_id) === Number(prod.id) &&
        Number(it.variant_id || 0) === Number(matchedVariant ? matchedVariant.id : 0) &&
        // MariaDB orders tell lines apart by product and variant only, so two lines
        // that differ just in a typed size would move together.
        (storefrontRepo.isMysqlMode() || (it.size === chosenSize && it.color === chosenColor))
    );

    if (storefrontRepo.isMysqlMode() && req.customerUser?.id) {
      await customerRepo.addCartLine(req.customerUser.id, {
        product_id: prod.id,
        variant_id: matchedVariant ? matchedVariant.id : null,
        qty: addQty,
      }, Math.min(99, availableStock));
      req.session.cart = await customerRepo.listCart(req.customerUser.id, req.locale);
    } else if (existing) {
      existing.qty = Math.min(availableStock, Number(existing.qty || 1) + addQty);
      existing.price = resolveEffectiveUnitPrice(prod, matchedVariant, existing.qty);
    } else {
      const finalQty = Math.min(availableStock, addQty);
      const baseRetail = matchedVariant && matchedVariant.price > 0 ? matchedVariant.price : prod.new_price;
      const unitPrice = resolveEffectiveUnitPrice(prod, matchedVariant, finalQty);

      req.session.cart.push({
        key: `${prod.id}-${matchedVariant ? matchedVariant.id : 0}-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        product_id: prod.id,
        variant_id: matchedVariant ? matchedVariant.id : null,
        sku: matchedVariant ? matchedVariant.variant_sku : prod.sku,
        name: prod.name,
        slug: prod.slug,
        image: (matchedVariant && matchedVariant.image) || prod.image,
        regular_price: Number(baseRetail),
        wholesale_price: Number(prod.wholesale_price || 0),
        wholesale_min_qty: Number(prod.wholesale_min_qty || 0),
        price: unitPrice,
        qty: finalQty,
        size: chosenSize,
        color: chosenColor,
      });
    }

    if (!(storefrontRepo.isMysqlMode() && req.customerUser?.id)) await persistCustomerCart(req);
    cartSelection.setSelected(req.session, [{ product_id: prod.id, variant_id: matchedVariant ? matchedVariant.id : null }], true);
    const addedMsg = t('store.addedToCartMsg', { name: prod.name });
    try {
      require('../services/facebookCapiService').sendFunnelEvent(req, {
        eventName: 'AddToCart',
        dedupeKey: `${prod.id}:${matchedVariant ? matchedVariant.id : 0}`,
        value: Number(resolveEffectiveUnitPrice(prod, matchedVariant, addQty) || 0) * addQty,
        contentIds: [prod.id],
        numItems: addQty
      });
    } catch (_capiErr) { /* tracking must never block shopping */ }

    const state = computeCartTotals(req);
    const isBuyNow = String(buy_now || '') === '1' || buy_now === true;
    if (wantsJson(req)) {
      return res.json({
        success: true,
        message: addedMsg,
        ...state,
        availabilityAdjusted:cartRefresh.availabilityAdjusted,
        sessionToken: req.sessionID,
        redirect: isBuyNow ? '/customer/checkout' : null,
        // Only the product, never the customer: used to tell the seller's own pixel about the add.
        sellerPixel: /^\d{8,20}$/.test(String(prod.vendor_fb_pixel_id || '')) ? {
          id: String(prod.vendor_fb_pixel_id),
          product_id: String(prod.id),
          name: String(prod.name || ''),
          value: Number((Number(resolveEffectiveUnitPrice(prod, matchedVariant, addQty)) * addQty).toFixed(2)) || 0,
        } : null,
      });
    }

    if (isBuyNow) {
      return res.redirect('/customer/checkout');
    }
    req.flash('success', addedMsg);
    return res.redirect(safeReferrer(req, '/cart'));
  })
);

router.post(
  '/cart/update',
  requireCsrf,
  asyncHandler(async (req, res) => {
    const cartRefresh = await refreshCustomerCart(req);
    const t = res.locals.t;
    const { key, qty } = req.body;
    const qtyText = String(qty ?? '');
    if (!/^\d+$/.test(qtyText) || Number(qtyText) > 99) throw new (require('../utils/errors').ValidationError)('Quantity must be a whole number from 0 to 99.');
    let availabilityAdjusted = cartRefresh.availabilityAdjusted;
    let changedLine = null;
    if (Array.isArray(req.session.cart)) {
      const item = req.session.cart.find((i) => i.key === key);
      if (item) {
        const requested = Number(qtyText);
        if (requested === 0) {
          req.session.cart = req.session.cart.filter((i) => i.key !== key);
          changedLine = { product_id: item.product_id, variant_id: item.variant_id, qty: 0 };
        } else {
          const prod = await storefrontRepo.findProductForCart(item.product_id, { locale: req.locale });
          const matchedVariant = prod && item.variant_id
            ? (prod.variants || []).find((v) => Number(v.id) === Number(item.variant_id)) || null
            : null;
          const staleVariant = Boolean(item.variant_id) && !matchedVariant;
          const availableStock = matchedVariant ? Number(matchedVariant.available_stock || 0) : Number(prod?.available_stock || 0);
          if (!prod || staleVariant || !Number.isSafeInteger(availableStock) || availableStock <= 0) {
            req.session.cart = req.session.cart.filter((i) => i.key !== key);
            changedLine = { product_id: item.product_id, variant_id: item.variant_id, qty: 0 };
            availabilityAdjusted = true;
          } else {
            item.qty = Math.min(availableStock, requested);
            availabilityAdjusted = item.qty !== requested;
            item.price = resolveEffectiveUnitPrice(prod, matchedVariant, item.qty);
            changedLine = { product_id: item.product_id, variant_id: item.variant_id, qty: item.qty };
          }
        }
      }
    }

    if (storefrontRepo.isMysqlMode() && req.customerUser?.id) {
      if (changedLine?.qty === 0) await customerRepo.removeCartLine(req.customerUser.id, changedLine);
      else if (changedLine) await customerRepo.setCartLine(req.customerUser.id, changedLine);
      req.session.cart = await customerRepo.listCart(req.customerUser.id, req.locale);
    } else {
      await persistCustomerCart(req);
    }
    const state = computeCartTotals(req);
    if (wantsJson(req)) {
      return res.json({
        success: true,
        message: t('store.updatedCartMsg'),
        availabilityAdjusted,
        ...state,
        sessionToken: req.sessionID,
      });
    }
    return res.redirect(safeReferrer(req, '/customer/checkout'));
  })
);

router.post('/cart/remove', requireCsrf, asyncHandler(async (req, res) => {
  await refreshCustomerCart(req);
  const t = res.locals.t;
  const { key } = req.body;
  const removedItem = Array.isArray(req.session.cart) ? req.session.cart.find((item) => item.key === key) : null;
  if (Array.isArray(req.session.cart)) req.session.cart = req.session.cart.filter((item) => item.key !== key);
  if (removedItem) cartSelection.setSelected(req.session, [removedItem], true);
  if (storefrontRepo.isMysqlMode() && req.customerUser?.id) {
    if (removedItem) await customerRepo.removeCartLine(req.customerUser.id, removedItem);
    req.session.cart = await customerRepo.listCart(req.customerUser.id, req.locale);
  } else {
    await persistCustomerCart(req);
  }
  const state = computeCartTotals(req);
  if (wantsJson(req)) {
    return res.json({
      success: true,
      message: t('store.removedFromCartMsg'),
      ...state,
      sessionToken: req.sessionID,
    });
  }
  return res.redirect(safeReferrer(req, '/customer/checkout'));
}));

router.post('/cart/clear', requireCsrf, asyncHandler(async (req, res) => {
  await refreshCustomerCart(req);
  const t = res.locals.t;
  req.session.cart = [];
  delete req.session.cartUnselected;
  delete req.session.appliedCoupon;
  if (storefrontRepo.isMysqlMode() && req.customerUser?.id) await customerRepo.clearCart(req.customerUser.id);
  if (wantsJson(req)) {
    return res.json({
      success: true,
      message: t('store.clearedCartMsg'),
      cart: [],
      cartCount: 0,
      cartSubtotal: 0,
      discount: 0,
    });
  }
  req.flash('success', t('store.clearedCartMsg'));
  return res.redirect('/cart');
}));

// Tick or un-tick cart lines. Only ticked lines go to checkout; the rest stay in the cart.
router.post('/cart/select', requireCsrf, asyncHandler(async (req, res) => {
  await refreshCustomerCart(req);
  const cart = Array.isArray(req.session.cart) ? req.session.cart : [];
  const targets = String(req.body.all || '') === '1' ? cart : cart.filter((item) => item.key === String(req.body.key || ''));
  cartSelection.setSelected(req.session, targets, String(req.body.selected) === '1');
  if (wantsJson(req)) return res.json({ success: true, ...computeCartTotals(req) });
  return res.redirect('/cart');
}));

router.get('/cart/json', asyncHandler(async (req, res) => {
  const cartRefresh = await refreshCustomerCart(req);
  const state = computeCartTotals(req);
  res.json({
    ...state,
    availabilityAdjusted:cartRefresh.availabilityAdjusted,
    sessionToken: req.sessionID,
  });
}));

// ============================================================================
// DEFERRED CHECKOUT, ORDER & LANDING PAGE ROUTES (SCHEDULED PHASES 07, 08, 15)
// Documented in `docs/internal/PHASE_05_CUSTOMER_STOREFRONT.md` §2.2
// ============================================================================

// ─── Direct 1-Click Quick Order (from Quick Order Modal or Product Page) ───
// 📱 Order OTP Verification Routes (Full verification before order completion)
// Each number already has its own hourly cap; this one stops one visitor texting many numbers.
const otpSmsIpLimiter = createRateLimiter({ keyPrefix: 'checkout_otp_ip', windowMs: 60 * 60_000, max: 15, keyGenerator: getClientIp });
router.post('/api/checkout/send-otp', otpSmsIpLimiter, publicFormLimiter, requireCsrf, asyncHandler(async (req, res) => {
  const orderOtpService = require('../services/orderOtpService');
  const result = await orderOtpService.requestCheckoutOtp({
    phone: req.body.phone,
    sessionSid: req.sessionID,
    customerId: req.customerUser?.id || null
  });
  return res.json(result);
}));

const deviceTokenLimiter = createRateLimiter({ keyPrefix: 'device_token', windowMs: 60 * 60_000, max: 30, keyGenerator: getClientIp });
router.post('/api/device/register-token', deviceTokenLimiter, asyncHandler(async (req, res) => {
  const pushService = require('../services/pushNotificationService');
  // Only a signed-in staff member, seller or reseller may register a device for their own app.
  const wanted = String(req.body.app_type || 'customer');
  const signedIn = { admin: req.session?.adminUser, vendor: req.session?.vendorUser, reseller: req.session?.resellerUser };
  const appType = wanted !== 'customer' && signedIn[wanted] ? wanted : 'customer';
  const result = await pushService.registerDeviceToken({
    token: req.body.token,
    appType,
    userId: req.customerUser?.id || null,
    platform: req.body.platform || 'android',
    topic: req.body.topic || 'general',
  });
  return res.json({ success: Boolean(result), data: result });
}));

router.post('/api/push/broadcast-offer', requireCsrf, asyncHandler(async (req, res) => {
  const { hasPermission } = require('../middleware/rbac');
  if (!req.session?.adminUser || !hasPermission(req.adminUser || req.session.adminUser, 'communications.send')) return res.status(404).json({ success: false });
  // A notification may only open a page on this site.
  const deepLink = String(req.body.deep_link || '');
  if (deepLink && !/^\/(?!\/)[^\s]*$/.test(deepLink)) return res.status(400).json({ success: false, error: 'Link must be a page on this site, starting with /.' });
  const pushService = require('../services/pushNotificationService');
  const result = await pushService.broadcastOfferNotification({
    title: req.body.title,
    body: req.body.body,
    imageUrl: req.body.image_url,
    deepLink,
    appType: req.body.app_type || 'customer',
  });
  return res.json({ success: Boolean(result), data: result });
}));

router.post('/api/checkout/verify-otp', publicFormLimiter, requireCsrf, asyncHandler(async (req, res) => {
  const orderOtpService = require('../services/orderOtpService');
  const result = await orderOtpService.verifyCheckoutOtp({
    phone: req.body.phone,
    code: req.body.code || req.body.otp,
    sessionSid: req.sessionID,
    customerId: req.customerUser?.id || null
  });
  if (result.success) {
    const { normalizeBdPhone } = require('../utils/validator');
    req.session.orderOtpVerified = true;
    req.session.orderOtpPhone = normalizeBdPhone(req.body.phone);
  }
  return res.json(result);
}));

router.get('/api/checkout/otp-status', asyncHandler(async (req, res) => {
  const orderOtpService = require('../services/orderOtpService');
  const settings = await orderOtpService.getOtpSettings();
  const { normalizeBdPhone } = require('../utils/validator');
  const phone = req.query.phone ? normalizeBdPhone(req.query.phone) : '';
  const isVerified = Boolean(req.session.orderOtpVerified && (!phone || req.session.orderOtpPhone === phone));
  return res.json({
    otpEnabled: settings.enabled,
    isVerified
  });
}));

router.get('/api/checkout/delivery-locations', asyncHandler(async (_req, res) => {
  if (!storefrontRepo.isMysqlMode()) return res.status(404).json({ success:false, message:'Configured delivery locations are only exposed by canonical checkout.' });
  const locations=await checkoutRepo.listDeliveryLocations();
  return res.json({success:true,locations:locations.map(location=>({id:Number(location.id),division:String(location.division||''),district:String(location.district||''),upazila:String(location.upazila||''),delivery_charge_paisa:Number(location.delivery_charge_paisa)}))});
}));

router.get('/api/checkout/payment-methods', quickQuoteLimiter, asyncHandler(async (_req,res)=>{
  if(!storefrontRepo.isMysqlMode())return res.json({success:true,methods:[{code:'cod',name:'Cash on Delivery',gateway_type:'auto',account_number:'',instructions:''}]});
  const methods=await checkoutRepo.listCheckoutMethods();
  return res.json({success:true,methods:methods.map(method=>({code:String(method.code),name:String(method.name),gateway_type:String(method.gateway_type),account_number:String(method.account_number||''),instructions:String(method.instructions||'')}))});
}));

router.get('/api/checkout/quick-quote', quickQuoteLimiter, asyncHandler(async (req,res)=>{
  if(!storefrontRepo.isMysqlMode())return res.status(404).json({success:false,message:'Canonical quick-order quotes are only available in MySQL mode.'});
  const quote=await checkoutRepo.quoteQuickOrder({productId:req.query.product_id,qty:req.query.qty,size:req.query.size,color:req.query.color,deliveryLocationId:req.query.delivery_location_id,locale:req.locale});
  return res.json({success:true,...quote});
}));

const accountCheckLimiter = createRateLimiter({ keyPrefix: 'checkout_account_check', windowMs: 60_000, max: 30 });
router.post('/api/checkout/account-check', accountCheckLimiter, requireCsrf, asyncHandler(async (req, res) => {
  const result = await checkoutAccount.checkAccount({ phone: req.body.phone, password: req.body.password, sessionCustomer: req.customerUser || null, ip: req.ip || '' });
  const english = req.locale === 'en';
  let message = '';
  if (result.passwordRequired && !result.passwordOk) {
    const source = req.body.password ? checkoutAccount.WRONG_MESSAGE
      : (result.signedIn ? checkoutAccount.SIGNED_IN_MESSAGE : checkoutAccount.REQUIRED_MESSAGE);
    message = english ? source : localizeError(source, 'bn');
  }
  return res.json({ success: true, passwordRequired: result.passwordRequired, passwordOk: result.passwordOk, message });
}));

// Digital goods checkout page: same look as the normal checkout, one product, no address.
async function digitalCheckoutLine(req) {
  const productId = Number(req.query.product_id ?? req.body?.product_id);
  const rawVariant = req.query.variant_id ?? req.body?.variant_id;
  const variantId = rawVariant ? Number(rawVariant) : null;
  if (!Number.isSafeInteger(productId) || productId < 1 || (variantId !== null && (!Number.isSafeInteger(variantId) || variantId < 1))) throw new ValidationError('Choose a valid product.');
  const digitalGoods = require('../services/digitalGoodsService');
  if (!(await digitalGoods.digitalProductIds(null, [productId])).has(productId)) throw new ValidationError('Choose a valid product.');
  const quote = await checkoutRepo.quoteCart([{ product_id: productId, variant_id: variantId, qty: 1 }], { locale: req.locale });
  return { productId, variantId, item: quote.items[0], subtotalPaisa: quote.subtotalPaisa };
}

router.get('/digital/checkout', asyncHandler(async (req, res) => {
  if (!storefrontRepo.isMysqlMode()) return res.status(404).send('Not available');
  let line;
  try { line = await digitalCheckoutLine(req); } catch (error) { return res.redirect('/category/digital-goods'); }
  const gateways = (await checkoutRepo.listCheckoutMethods()).filter((g) => g.code !== 'cod');
  if (!req.session.digitalRequestKey) req.session.digitalRequestKey = crypto.randomBytes(24).toString('hex');
  res.set('Cache-Control', 'no-store');
  return res.render('store/digital-checkout', {
    line, gateways, customer: req.customerUser || null, requestKey: req.session.digitalRequestKey, csrfToken: req.csrfToken(),
    pageMeta: { title: line.item.name, description: line.item.name, robots: 'noindex,nofollow' },
  });
}));

router.post('/digital/apply-coupon', publicFormLimiter, requireCsrf, asyncHandler(async (req, res) => {
  if (!storefrontRepo.isMysqlMode()) return res.status(404).json({ success: false });
  try {
    const line = await digitalCheckoutLine(req);
    const result = await checkoutRepo.validateCoupon(req.body.code, [{ product_id: line.productId, variant_id: line.variantId, qty: 1 }], { locale: req.locale });
    return res.json({ success: true, code: result.code, discount: result.amount / 100, message: `Coupon applied: ৳${result.amount / 100}` });
  } catch (error) {
    return res.json({ success: false, message: localizeError(error?.message || 'Coupon is invalid.', req.locale) });
  }
}));

// Digital goods: pay first (Bangla QR, bKash, Nagad or Rocket), no address, no cart. One product per order.
router.post('/digital/buy', publicFormLimiter, requireCsrf, asyncHandler(async (req, res) => {
  if (!storefrontRepo.isMysqlMode()) return res.status(404).send('Not available');
  const rawKey = String(req.body.digital_request_key || '').trim();
  if (!/^[A-Za-z0-9_-]{20,80}$/.test(rawKey)) throw new ValidationError('The page expired. Refresh and try again.');
  const productId = Number(req.body.product_id);
  const variantId = req.body.variant_id ? Number(req.body.variant_id) : null;
  if (!Number.isSafeInteger(productId) || productId < 1 || (variantId !== null && (!Number.isSafeInteger(variantId) || variantId < 1))) throw new ValidationError('Choose a valid product.');
  const sessionHash = crypto.createHash('sha256').update(String(req.sessionID || 'anon')).digest('hex').slice(0, 16);
  const verifiedAccountId = await checkoutAccount.resolveCheckoutAccount({ phone: req.body.phone, password: req.body.account_password, sessionCustomer: req.customerUser || null, ip: req.ip || '' });
  const result = await checkoutRepo.createOrder({
    customer_name: req.body.customer_name,
    phone: req.body.phone,
    payment_method: req.body.payment_method,
    trx_id: req.body.trx_id,
    sender_number: req.body.sender_number,
    coupon_code: req.body.coupon_code,
  }, {
    digitalMode: true,
    locale: req.locale,
    sessionCustomer: req.customerUser || null,
    verifiedAccountId,
    ip: req.ip || '',
    userAgent: req.get('user-agent'),
    fbp: req.cookies?._fbp,
    fbc: req.cookies?._fbc,
    requestKey: `digital:${sessionHash}:${rawKey}`,
    cart: [{ product_id: productId, variant_id: variantId, qty: 1 }],
    clearSavedCart: false,
    referralCode: req.session?.referralCode || req.cookies?.mrtumi_ref || null,
    affiliateCode: req.session?.affiliateCode || req.cookies?.mrtumi_aff || null,
  });
  delete req.session.digitalRequestKey;
  rememberOrderForSuccess(req, result);
  return res.redirect(`/order-success/${encodeURIComponent(result.invoiceNo)}`);
}));

router.post('/order/quick-submit', publicFormLimiter, requireCsrf, asyncHandler(async (req, res) => {
  if (storefrontRepo.isMysqlMode()) {
    const rawKey=String(req.body.quick_order_request_key||'').trim();
    if(!/^[A-Za-z0-9_-]{20,80}$/.test(rawKey))throw new ValidationError('Quick order request key is missing or invalid. Refresh the page and try again.');
    const productId=Number(req.body.product_id);
    const variantId=await checkoutRepo.resolveQuickOrderVariant(productId,req.body.size,req.body.color);
    const sessionHash=crypto.createHash('sha256').update(String(req.sessionID||'anon')).digest('hex').slice(0,16);
    const verifiedAccountId=await checkoutAccount.resolveCheckoutAccount({phone:req.body.phone,password:req.body.account_password,sessionCustomer:req.customerUser||null,ip:req.ip||''});
    const result=await checkoutRepo.createOrder({
      customer_name:req.body.customer_name,
      phone:req.body.phone,
      address:req.body.address,
      delivery_location_id:req.body.delivery_location_id,
      payment_method:req.body.payment_method||'cod',
      trx_id:req.body.trx_id,
      sender_number:req.body.sender_number,
      note:req.body.note,
    },{
      locale:req.locale,
      sessionCustomer:req.customerUser||null,
      verifiedAccountId,
      ip:req.ip||'',
      requestKey:`quick:${sessionHash}:${rawKey}`,
      cart:[{product_id:productId,variant_id:variantId,qty:req.body.qty}],
      clearSavedCart:false,
      referralCode: req.body.referral_code || req.session?.referralCode || req.cookies?.mrtumi_ref || null,
      affiliateCode: req.body.affiliate_code || req.session?.affiliateCode || req.cookies?.mrtumi_aff || null,
    });
    rememberOrderForSuccess(req, result);
    const redirect=`/order-success/${encodeURIComponent(result.invoiceNo)}`;
    return res.json({success:true,invoice_id:result.invoiceNo,redirect,message:req.locale==='en'?`Order #${result.invoiceNo} was submitted successfully.`:`অর্ডার #${result.invoiceNo} সফলভাবে গ্রহণ করা হয়েছে!`,replayed:Boolean(result.replayed)});
  }
  const {
    product_id,
    qty,
    size,
    color,
    customer_name,
    phone,
    address,
    shipping_area,
    note,
  } = req.body;

  const prod = db.get('SELECT * FROM products WHERE id = ? AND status = 1', Number(product_id));
  if (!prod) {
    if (wantsJson(req)) {
      return res.status(404).json({ success: false, message: 'পণ্য খুঁজে পাওয়া যায়নি।' });
    }
    req.flash('error', 'পণ্য খুঁজে পাওয়া যায়নি।');
    return res.redirect('/all-products');
  }

  const cleanName = String(customer_name || '').trim();
  const cleanPhone = String(phone || '').replace(/[^\d+]/g, '').trim();
  const cleanAddr = String(address || '').trim();

  if (!cleanName || cleanPhone.length < 10 || !cleanAddr) {
    const errMsg = 'অনুগ্রহ করে নাম, সঠিক মোবাইল নম্বর (১১ সংখ্যা) এবং সম্পূর্ণ ঠিকানা লিখুন।';
    if (wantsJson(req)) {
      return res.status(400).json({ success: false, message: errMsg });
    }
    req.flash('error', errMsg);
    return res.redirect(safeReferrer(req, safeProductPath(prod)));
  }

  const clientIp = req.ip || '';
  const blocked = db.get(
    'SELECT * FROM ip_blocks WHERE status = 1 AND (ip_or_phone = ? OR ip_or_phone = ?)',
    cleanPhone,
    clientIp
  );
  if (blocked) {
    const msg = 'দুঃখিত, আপনার নম্বর থেকে বর্তমানে অর্ডার গ্রহণ করা সম্ভব হচ্ছে না। হটলাইনে যোগাযোগ করুন।';
    if (wantsJson(req)) return res.status(403).json({ success: false, message: msg });
    req.flash('error', msg);
    return res.redirect('/');
  }

  const orderQty = Math.max(1, Number(qty || 1));
  const unitPrice =
    prod.wholesale_price > 0 && prod.wholesale_min_qty > 0 && orderQty >= prod.wholesale_min_qty
      ? Number(prod.wholesale_price)
      : Number(prod.new_price);

  const settings = db.getSettings();
  const insideCharge = Number(settings.inside_dhaka_charge || 60);
  const outsideCharge = Number(settings.outside_dhaka_charge || 120);
  const freeMin = Number(settings.free_shipping_min || 2500);

  const subtotal = unitPrice * orderQty;
  let shippingCharge = shipping_area === 'ঢাকার বাইরে' ? outsideCharge : insideCharge;
  if (freeMin > 0 && subtotal >= freeMin) shippingCharge = 0;

  const totalAmount = subtotal + shippingCharge;
  const inv = generateInvoiceId();
  const trafficSource = detectTrafficSource(req);
  const chosenSize = String(size || (prod.sizes ? prod.sizes.split(',')[0].trim() : 'Standard')).trim();
  const chosenColor = String(color || '').trim();

  const ordRes = db.run(
    `INSERT INTO orders
    (invoice_id, customer_name, phone, address, shipping_area, shipping_charge, subtotal, discount, coupon_code,
     amount, payment_method, payment_status, status, traffic_source, order_type, note, is_seen)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, '', ?, 'ক্যাশ অন ডেলিভারি', 'unpaid', 'pending', ?, 'quick_order', ?, 0)`,
    inv,
    cleanName,
    cleanPhone,
    cleanAddr,
    shipping_area || 'ঢাকার ভিতরে',
    shippingCharge,
    subtotal,
    totalAmount,
    trafficSource,
    note || ''
  );

  db.run(
    `INSERT INTO order_items (order_id, product_id, product_name, product_image, price, qty, size, color)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ordRes.lastInsertRowid,
    prod.id,
    prod.name,
    prod.image,
    unitPrice,
    orderQty,
    chosenSize,
    chosenColor
  );

  db.run(
    'UPDATE products SET stock = MAX(0, stock - ?), sold_count = sold_count + ? WHERE id = ?',
    orderQty,
    orderQty,
    prod.id
  );

  const existingCust = db.get('SELECT id FROM customers WHERE phone = ?', cleanPhone);
  if (!existingCust) {
    db.run(
      'INSERT INTO customers (name, phone, address, ip_address, total_orders) VALUES (?, ?, ?, ?, 1)',
      cleanName,
      cleanPhone,
      cleanAddr,
      clientIp
    );
  } else {
    db.run(
      'UPDATE customers SET total_orders = total_orders + 1, address = ? WHERE id = ?',
      cleanAddr,
      existingCust.id
    );
  }

  try {
    const smsService = require('../services/smsService');
    smsService.sendOrderPlacedSms({
      orderId: ordRes.lastInsertRowid,
      invoiceNo: inv,
      customerName: cleanName,
      phone: cleanPhone,
      totalAmount: totalAmount,
      deliveryArea: shipping_area || 'ঢাকার ভিতরে'
    });
  } catch (_) {}

  const successUrl = `/order-success/${inv}`;
  req.session.checkoutLastInvoice = String(inv);
  if (wantsJson(req)) {
    return res.json({
      success: true,
      invoice_id: inv,
      redirect: successUrl,
      message: `অর্ডার #${inv} সফলভাবে সম্পন্ন হয়েছে!`,
    });
  }
  return res.redirect(successUrl);
}));

// ─── Coupon Validation ───
router.post('/checkout/apply-coupon', requireCsrf, asyncHandler(async (req, res) => {
  if (storefrontRepo.isMysqlMode()) {
    const result = await checkoutRepo.validateCoupon(req.body.code, cartSelection.selectedLines(req.session), { locale: req.locale });
    req.session.appliedCoupon = { code: result.code };
    return res.json({ success: true, code: result.code, discount: result.amount / 100, message: `Coupon applied: ৳${result.amount / 100}` });
  }
  const code = String(req.body.code || '').trim().toUpperCase();
  const subtotal = cartSelection.selectedLines(req.session).reduce((s, i) => s + Number(i.price) * Number(i.qty), 0);

  const coupon = db.get('SELECT * FROM coupons WHERE UPPER(code) = ? AND status = 1', code);
  if (!coupon) {
    return res.json({ success: false, message: 'কুপন কোডটি সঠিক নয় বা মেয়াদোত্তীর্ণ।' });
  }
  if (subtotal < Number(coupon.min_purchase || 0)) {
    return res.json({
      success: false,
      message: `এই কুপন ব্যবহার করতে ন্যূনতম ৳${coupon.min_purchase} অর্ডার করতে হবে।`,
    });
  }

  const discount =
    coupon.type === 'percent'
      ? Math.round((subtotal * Number(coupon.value)) / 100)
      : Number(coupon.value);

  req.session.appliedCoupon = { code: coupon.code, discount };
  return res.json({
    success: true,
    code: coupon.code,
    discount,
    message: `কুপন "${coupon.code}" প্রয়োগ হয়েছে! ছাড়: ৳${discount}`,
  });
}));

// ─── Save Incomplete / Abandoned Checkout ───
router.post('/checkout/save-incomplete', requireCsrf, asyncHandler(async (req, res) => {
  const { name, phone, address } = req.body;
  if (storefrontRepo.isMysqlMode()) {
    const mode = await phase08Repo.getRecoveryCaptureMode();
    if (mode === 'off') return res.json({ ok: false, reason: 'capture_off' });
    // No route here ever opts a shopper in to messages.
    if (req.body.notification_consent === 'true') return res.json({ ok: false, reason: 'explicit_consent_required' });
    const consented = req.body.consent === 'true';
    if (mode === 'consent' && !consented) return res.json({ ok: false, reason: 'explicit_consent_required' });
    // Quick-order popup and campaign pages send the one product; checkout uses the ticked cart lines.
    const singleProductId = Number(req.body.product_id || 0);
    let cart;
    if (singleProductId) {
      const variantId = await checkoutRepo.resolveQuickOrderVariant(singleProductId, req.body.size, req.body.color);
      cart = [{ product_id: singleProductId, variant_id: variantId, qty: Number(req.body.qty || 1) }];
    } else {
      cart = cartSelection.selectedLines(req.session).map((item) => ({ product_id: item.product_id ?? item.productId ?? item.id, variant_id: item.variant_id ?? item.variantId ?? null, qty: item.qty ?? item.quantity }));
    }
    let estimatedPaisa = 0;
    try { estimatedPaisa = Number((await checkoutRepo.quoteCart(cart, { locale: req.locale })).subtotalPaisa) || 0; } catch (_) { estimatedPaisa = 0; }
    const result = await phase08Repo.recordIncompleteCheckout({
      consent: consented, basis: mode === 'notice' ? 'notice' : '', notificationConsent: false, phone, name, address, estimatedPaisa, sessionSid: req.sessionID, cart,
    });
    if (!singleProductId) {
      if (result.recorded) req.session.incompleteCheckoutId = result.id;
      else delete req.session.incompleteCheckoutId;
    }
    // A single-product record is never linked to the cart checkout; the id is only for opt-out.
    return res.json({ ok: Boolean(result.recorded), id: result.id || null, reason: result.reason || null });
  }
  const cleanPhone = String(phone || '').trim();
  if (cleanPhone.length >= 10 && Array.isArray(req.session.cart) && req.session.cart.length > 0) {
    const summary = req.session.cart.map((i) => `${i.name} × ${i.qty}`).join(', ');
    const est = req.session.cart.reduce((s, i) => s + Number(i.price) * Number(i.qty), 0);
    const existing = db.get(
      "SELECT id FROM incomplete_orders WHERE phone = ? AND status = 'abandoned'",
      cleanPhone
    );
    if (existing) {
      db.run(
        'UPDATE incomplete_orders SET customer_name = ?, address = ?, cart_summary = ?, estimated_amount = ? WHERE id = ?',
        name || '',
        address || '',
        summary,
        est,
        existing.id
      );
    } else {
      db.run(
        'INSERT INTO incomplete_orders (customer_name, phone, address, cart_summary, estimated_amount) VALUES (?, ?, ?, ?, ?)',
        name || '',
        cleanPhone,
        address || '',
        summary,
        est
      );
    }
  }
  res.json({ ok: true });
}));

router.post('/checkout/withdraw-recovery-consent', requireCsrf, asyncHandler(async (req, res) => {
  if (!storefrontRepo.isMysqlMode()) return res.json({ ok: true });
  const result = await phase08Repo.withdrawIncompleteCheckout(req.body.record_id, req.sessionID);
  if (Number(req.session.incompleteCheckoutId) === Number(result.id)) delete req.session.incompleteCheckoutId;
  return res.json({ ok: true, status: result.status });
}));

// ─── Customer Checkout Page ───
// ─── Checkout link sent by a seller's MR.TUMI AI Manager in Messenger ───
// Opens checkout with the product, size, agreed price and the customer's details filled in.
// The customer still chooses how to pay and confirms the order; the bot never places it.
const LINK_PREVIEW_BOTS = /facebookexternalhit|facebot|meta-externalagent|whatsapp|telegrambot|twitterbot|slackbot|discordbot|linkedinbot/i;
router.get('/o/:token', asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  if (!storefrontRepo.isMysqlMode()) return res.redirect('/');
  // Messenger fetches a link to draw its preview. That must not use up the customer's one-time link.
  if (LINK_PREVIEW_BOTS.test(String(req.get('user-agent') || ''))) return res.status(204).end();
  const sellerAi = require('../repositories/sellerAiRepository');
  const opened = Array.isArray(req.session.aiCheckoutLinks) ? req.session.aiCheckoutLinks : [];
  const link = await sellerAi.openCheckoutLink(req.params.token, { allowIds: opened });
  const en = req.locale === 'en';
  if (!link) {
    req.flash('error', en ? 'This order link has expired or was already used. Ask the shop for a new one in Messenger.' : 'এই অর্ডার লিংকের মেয়াদ শেষ বা আগেই ব্যবহার হয়েছে। মেসেঞ্জারে দোকানের কাছে নতুন লিংক চান।');
    return res.redirect('/');
  }
  req.session.aiCheckoutLinks = [...new Set([...opened, link.id])].slice(-10);
  const product = await storefrontRepo.findProductForCart(link.productId, { locale: req.locale });
  const variant = link.variantId ? (product?.variants || []).find((row) => Number(row.id) === link.variantId) || null : null;
  const available = product ? (variant ? Math.min(Number(product.available_stock), Number(variant.available_stock)) : Number(product.available_stock)) : 0;
  if (!product || (link.variantId && !variant) || !(available > 0)) {
    req.flash('error', en ? 'Sorry, this product is out of stock now.' : 'দুঃখিত, পণ্যটি এখন স্টকে নেই।');
    return res.redirect(product ? `/product/${encodeURIComponent(product.slug)}` : '/');
  }
  const qty = Math.min(link.qty, available);
  const line = { product_id: product.id, variant_id: variant ? variant.id : null };
  if (!Array.isArray(req.session.cart)) req.session.cart = [];
  // Only this product is ticked for ordering; anything already in the cart stays saved for later.
  cartSelection.setSelected(req.session, req.session.cart, false);
  if (req.customerUser?.id) {
    await customerRepo.addCartLine(req.customerUser.id, { ...line, qty }, Math.min(99, available));
    req.session.cart = await customerRepo.listCart(req.customerUser.id, req.locale);
  } else if (!req.session.cart.some((it) => cartSelection.lineId(it) === cartSelection.lineId(line))) {
    req.session.cart.push({
      key: `${product.id}-${variant ? variant.id : 0}-${Date.now()}`, ...line, sku: variant ? variant.variant_sku : product.sku, name: product.name, slug: product.slug,
      image: (variant && variant.image) || product.image, regular_price: Number(variant && variant.price > 0 ? variant.price : product.new_price),
      price: resolveEffectiveUnitPrice(product, variant, qty), qty, size: variant ? variant.size_label : '', color: variant ? variant.color_label : '',
    });
  }
  cartSelection.setSelected(req.session, [line], true);
  if (link.couponCode) req.session.appliedCoupon = { code: link.couponCode };
  else delete req.session.appliedCoupon;
  const p = link.prefill || {};
  req.session.botPrefill = { name: String(p.name || '').slice(0, 191), phone: String(p.phone || '').slice(0, 20), address: String(p.address || '').slice(0, 500), until: Date.now() + 24 * 60 * 60 * 1000 };
  return res.redirect('/customer/checkout');
}));

router.get('/customer/checkout', asyncHandler(async (req, res) => {
  if (storefrontRepo.isMysqlMode()) {
    await refreshCustomerCart(req);
    const source = cartSelection.selectedLines(req.session);
    const saved = cartSelection.savedLines(req.session);
    if (!source.length && saved.length) {
      req.flash('error', req.locale === 'en' ? 'Tick at least one product in your cart to order.' : 'অর্ডার করতে কার্ট থেকে অন্তত একটি পণ্যে টিক দিন।');
      return res.redirect('/cart');
    }
    const quote = source.length ? await checkoutRepo.quoteCart(source, { locale: req.locale }) : { items: [], subtotalPaisa: 0, count: 0 };
    const sourceKeys = new Map(source.map((item) => [`${Number(item.product_id ?? item.productId ?? item.id)}:${Number(item.variant_id ?? item.variantId ?? 0)}:${String(item.size||'')}:${String(item.color||'')}`, item.key]));
    const cart = quote.items.map((item) => ({ ...item, key: sourceKeys.get(`${Number(item.product_id)}:${Number(item.variant_id||0)}:${String(item.size||'')}:${String(item.color||'')}`) || `${item.product_id}:${item.variant_id || 0}`, price: item.price_paisa / 100 }));
    req.session.cart = [...cart.map((item) => ({ key: item.key, product_id: item.product_id, variant_id: item.variant_id, qty: item.qty, name: item.name, image: item.image, price: item.price, size: item.size, color: item.color })), ...saved];
    let discount = 0;
    if (req.session.appliedCoupon?.code && cart.length) {
      try { discount = (await checkoutRepo.validateCoupon(req.session.appliedCoupon.code, cart, { locale: req.locale })).amount / 100; }
      catch (_err) { delete req.session.appliedCoupon; }
    }
    if (!req.session.checkoutRequestKey || req.session.checkoutLastRequestKey === req.session.checkoutRequestKey) req.session.checkoutRequestKey = crypto.randomBytes(24).toString('hex');
    const [locations, methods, savedAddresses] = await Promise.all([
      checkoutRepo.listDeliveryLocations(),
      checkoutRepo.listCheckoutMethods(),
      req.customerUser?.id ? customerRepo.listAddresses(req.customerUser.id).then((rows) => rows.map((row) => ({ ...row, checkoutPhoneMatches: !req.customerUser.phone || customerRepo.normalizeBdPhone(row.recipient_phone) === customerRepo.normalizeBdPhone(req.customerUser.phone) }))) : Promise.resolve([]),
    ]);
    let checkoutWallet = null;
    if (req.customerUser?.id) {
      const walletService = require('../services/customerWalletService');
      const [balancePaisa, maxPercent] = await Promise.all([walletService.getBalancePaisa(req.customerUser.id), walletService.getMaxPercent()]);
      if (balancePaisa > 0 && maxPercent > 0) checkoutWallet = { balancePaisa, maxPercent };
    }
    try {
      require('../services/facebookCapiService').sendFunnelEvent(req, {
        eventName: 'InitiateCheckout',
        dedupeKey: cart.map((item) => `${item.product_id}x${item.qty}`).join(','),
        value: quote.subtotalPaisa / 100,
        contentIds: cart.map((item) => item.product_id),
        numItems: quote.count
      });
    } catch (_capiErr) { /* tracking must never block shopping */ }
    return res.render('store/checkout', {
      checkoutWallet,
      savedLineCount: saved.length,
      cart, cartCount: quote.count, cartSubtotal: quote.subtotalPaisa / 100, discount,
      sellerOf: Object.fromEntries(quote.items.map((item) => [String(item.product_id), item.seller_key])), sellerCount: quote.sellerCount || 1,
      // The view shows the coupon's amount, so pass the one just checked (the session keeps only the code).
      appliedCoupon: req.session.appliedCoupon ? { ...req.session.appliedCoupon, discount } : null, gateways: methods,
      deliveryLocations: locations, savedAddresses, checkoutCustomer: req.customerUser || null,
      socialProviders: req.customerUser ? [] : require('../services/socialLoginService').readyProviders(res.locals.siteSettings || {}),
      checkoutAvailable: Boolean(locations.length && methods.length), canonicalMysqlCheckout: true, checkoutRequestKey: req.session.checkoutRequestKey,
      botPrefill: req.session.botPrefill && req.session.botPrefill.until > Date.now() ? req.session.botPrefill : null,
      csrfToken: req.csrfToken(), siteSettings: { ...res.locals.siteSettings, free_shipping_min: 0 }, isEn: req.locale === 'en',
    });
  }
  const state = computeCartTotals(req);
  const gateways = db.all('SELECT * FROM payment_gateways WHERE status = 1 ORDER BY id ASC');
  return res.render('store/checkout', { ...state, gateways, canonicalMysqlCheckout: false, csrfToken: req.csrfToken() });
}));

router.post('/customer/checkout', requireCsrf, asyncHandler(async (req, res) => {
  if (storefrontRepo.isMysqlMode()) {
    const candidate = String(req.body.checkout_request_key || '');
    const activeKey = String(req.session.checkoutRequestKey || '');
    const replayKey = String(req.session.checkoutLastRequestKey || '');
    const matches = (key) => key && candidate.length === key.length && crypto.timingSafeEqual(Buffer.from(key), Buffer.from(candidate));
    const expected = matches(activeKey) ? activeKey : (matches(replayKey) ? replayKey : '');
    if (!expected) throw new (require('../utils/errors').ConflictError)('Checkout session expired. Reload checkout and try again.');
    if (req.body.confirm_order !== 'yes') throw new (require('../utils/errors').ValidationError)('Confirm the order details before submitting.');
    const isReplay = matches(replayKey);
    const sourceCart = isReplay ? (req.session.checkoutLastCart || []) : cartSelection.selectedLines(req.session);
    let incompleteOrderId = isReplay ? (req.session.checkoutLastRecoveryId || null) : (req.session.incompleteCheckoutId || null);
    if (!Array.isArray(sourceCart) || !sourceCart.length) throw new (require('../utils/errors').ValidationError)('Your server-side cart is empty.');
    const checkoutInput = { ...req.body };
    const savedAddressId = String(req.body.address_id || '').trim();
    if (savedAddressId) {
      if (!req.customerUser?.id || !/^[1-9][0-9]*$/.test(savedAddressId) || !Number.isSafeInteger(Number(savedAddressId))) {
        throw new ValidationError('Select a saved address belonging to your signed-in customer account.');
      }
      const savedAddress = await customerRepo.getAddressForCheckout(req.customerUser.id, Number(savedAddressId));
      if (!savedAddress) throw new (require('../utils/errors').NotFoundError)('Saved address not found.');
      const selectedPhone = customerRepo.normalizeBdPhone(savedAddress.recipient_phone);
      // A Google or Facebook account has no number of its own to compare with.
      if (req.customerUser.phone && selectedPhone !== customerRepo.normalizeBdPhone(req.customerUser.phone)) throw new ValidationError('To use a saved address, its recipient phone must match your signed-in account phone.');
      checkoutInput.customer_name = savedAddress.recipient_name;
      checkoutInput.phone = selectedPhone;
      checkoutInput.address = [savedAddress.street_address, savedAddress.upazila, savedAddress.district, savedAddress.division].filter(v=>v&&String(v).toLowerCase()!=='all').join(', ');
    }
    const { normalizeBdPhone } = require('../utils/validator');
    const cleanCustomerPhone = normalizeBdPhone(checkoutInput.phone);
    if (!isReplay && incompleteOrderId) {
      incompleteOrderId = await phase08Repo.resolveRecoveryLink(incompleteOrderId, req.sessionID, cleanCustomerPhone);
    }
    const isOtpSessionVerified = Boolean(req.session.orderOtpVerified && req.session.orderOtpPhone === cleanCustomerPhone);
    const verifiedAccountId = await checkoutAccount.resolveCheckoutAccount({ phone: cleanCustomerPhone, password: req.body.account_password, sessionCustomer: req.customerUser || null, ip: req.ip || '' });
    const result = await checkoutRepo.createOrder({
      customer_name: checkoutInput.customer_name, phone: checkoutInput.phone, address: checkoutInput.address,
      delivery_location_id: checkoutInput.delivery_location_id, payment_method: checkoutInput.payment_method,
      trx_id: req.body.trx_id, sender_number: req.body.sender_number, use_wallet: req.body.use_wallet,
      note: req.body.note, coupon_code: matches(replayKey) ? String(req.body.coupon_code || '') : (req.session.appliedCoupon?.code || ''),
    }, { locale: req.locale, sessionCustomer: req.customerUser || null, verifiedAccountId, ip: req.ip, userAgent: req.get('user-agent'), fbp: req.cookies?._fbp, fbc: req.cookies?._fbc, requestKey: expected, cart: sourceCart, incompleteOrderId, sessionSid: req.sessionID, otpVerified: isOtpSessionVerified, referralCode: req.body.referral_code || req.session.referralCode || req.cookies?.mrtumi_ref || null, affiliateCode: req.body.affiliate_code || req.session?.affiliateCode || req.cookies?.mrtumi_aff || null, analyticsConsent: consentGranted(req.session, env.analyticsAttributionEnabled), attribution: req.session.analyticsAttribution || null });
    delete req.session.orderOtpVerified; delete req.session.orderOtpPhone;
    if (!isReplay) { req.session.checkoutLastCart = JSON.parse(JSON.stringify(sourceCart)); req.session.checkoutLastRequestKey = expected; req.session.checkoutLastRecoveryId = incompleteOrderId; delete req.session.incompleteCheckoutId; req.session.cart = cartSelection.savedLines(req.session); delete req.session.appliedCoupon; }
    // The order transaction empties the saved cart, so write back the lines the customer did not order.
    if (!isReplay && req.customerUser?.id && req.session.cart.length) await persistCustomerCart(req).catch((err) => console.error('[cart] could not keep un-ordered lines:', err.message));
    rememberOrderForSuccess(req, result);
    return res.redirect(`/order-success/${encodeURIComponent(result.invoiceNo)}`);
  }
  const {
    customer_name,
    phone,
    address,
    shipping_area,
    note,
    payment_method,
    trx_id,
    sender_number,
    cart_backup_json,
  } = req.body;

  // Legacy SQLite mode must remain COD-only as well; never accept a provider or
  // manual-transfer name/transaction reference as evidence of payment.
  if (String(payment_method || '').trim().toLowerCase() !== 'cod' || String(trx_id || '').trim() || String(sender_number || '').trim()) {
    req.flash('error', 'Only cash on delivery is currently available. Do not submit online payment details.');
    return res.redirect('/customer/checkout');
  }

  let cart = Array.isArray(req.session.cart) ? req.session.cart : [];
  if (!cart.length && cart_backup_json) {
    try {
      const parsed = JSON.parse(cart_backup_json);
      if (Array.isArray(parsed) && parsed.length) {
        cart = parsed;
      }
    } catch (_e) {}
  }

  if (!cart.length) {
    req.flash('error', 'আপনার কার্ট খালি! প্রথমে পছন্দের পণ্য কার্টে যোগ করুন।');
    return res.redirect('/all-products');
  }

  const cleanName = String(customer_name || '').trim();
  const cleanPhone = String(phone || '').replace(/[^\d+]/g, '').trim();
  const cleanAddress = String(address || '').trim();

  if (!cleanName || cleanPhone.length < 10 || !cleanAddress) {
    req.flash('error', 'অনুগ্রহ করে আপনার পূর্ণ নাম, ১১ সংখ্যার মোবাইল নম্বর এবং সম্পূর্ণ ঠিকানা সঠিকভাবে দিন।');
    return res.redirect('/customer/checkout');
  }

  const clientIp = req.ip || '';
  const blocked = db.get(
    'SELECT * FROM ip_blocks WHERE status = 1 AND (ip_or_phone = ? OR ip_or_phone = ?)',
    cleanPhone,
    clientIp
  );
  if (blocked) {
    req.flash('error', 'দুঃখিত, আপনার নম্বর থেকে বর্তমানে অর্ডার গ্রহণ করা সম্ভব হচ্ছে না। হটলাইনে যোগাযোগ করুন।');
    return res.redirect('/customer/checkout');
  }

  const settings = db.getSettings();
  const insideCharge = Number(settings.inside_dhaka_charge || 60);
  const outsideCharge = Number(settings.outside_dhaka_charge || 120);
  const freeMin = Number(settings.free_shipping_min || 2500);

  const subtotal = cart.reduce((s, i) => s + Number(i.price) * Number(i.qty), 0);
  let shippingCharge = shipping_area === 'ঢাকার বাইরে' ? outsideCharge : insideCharge;
  if (freeMin > 0 && subtotal >= freeMin) shippingCharge = 0;

  const appliedCoupon = req.session.appliedCoupon || null;
  const discount = appliedCoupon ? Number(appliedCoupon.discount || 0) : 0;
  const totalAmount = Math.max(0, subtotal + shippingCharge - discount);

  const inv = generateInvoiceId();
  const trafficSource = detectTrafficSource(req);

  const ordRes = db.run(
    `INSERT INTO orders
    (invoice_id, customer_name, phone, address, shipping_area, shipping_charge, subtotal, discount, coupon_code,
     amount, payment_method, payment_status, trx_id, sender_number, status, traffic_source, order_type, note, is_seen)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, 'website', ?, 0)`,
    inv,
    cleanName,
    cleanPhone,
    cleanAddress,
    shipping_area || 'ঢাকার ভিতরে',
    shippingCharge,
    subtotal,
    discount,
    appliedCoupon ? appliedCoupon.code : '',
    totalAmount,
    payment_method || 'ক্যাশ অন ডেলিভারি',
    trx_id ? 'verification_pending' : 'unpaid',
    trx_id || '',
    sender_number || '',
    trafficSource,
    note || ''
  );

  const orderId = ordRes.lastInsertRowid;
  for (const item of cart) {
    db.run(
      `INSERT INTO order_items (order_id, product_id, product_name, product_image, price, qty, size, color)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      orderId,
      item.product_id,
      item.name,
      item.image,
      Number(item.price),
      Number(item.qty),
      item.size || 'Standard',
      item.color || ''
    );
    db.run(
      'UPDATE products SET stock = MAX(0, stock - ?), sold_count = sold_count + ? WHERE id = ?',
      Number(item.qty),
      Number(item.qty),
      item.product_id
    );
  }

  if (appliedCoupon) {
    db.run('UPDATE coupons SET used_count = used_count + 1 WHERE code = ?', appliedCoupon.code);
  }

  db.run("DELETE FROM incomplete_orders WHERE phone = ? AND status = 'abandoned'", cleanPhone);

  const existingCust = db.get('SELECT id FROM customers WHERE phone = ?', cleanPhone);
  if (!existingCust) {
    db.run(
      'INSERT INTO customers (name, phone, address, ip_address, total_orders) VALUES (?, ?, ?, ?, 1)',
      cleanName,
      cleanPhone,
      cleanAddress,
      clientIp
    );
  } else {
    db.run(
      'UPDATE customers SET total_orders = total_orders + 1, address = ? WHERE id = ?',
      cleanAddress,
      existingCust.id
    );
  }

  req.session.cart = [];
  delete req.session.appliedCoupon;

  try {
    const smsService = require('../services/smsService');
    smsService.sendOrderPlacedSms({
      invoiceNo: inv,
      customerName: cleanName,
      phone: cleanPhone,
      totalAmount: totalAmount,
      deliveryArea: cleanAddress
    });
  } catch (_sErr) {}
  try {
    const capiService = require('../services/facebookCapiService');
    capiService.sendOrderPurchaseEvent({
      invoiceNo: inv,
      totalAmount: totalAmount,
      customerName: cleanName,
      phone: cleanPhone,
      clientIp: req.ip || '',
      userAgent: req.get('user-agent') || '',
      fbp: req.cookies ? req.cookies._fbp : '',
      fbc: req.cookies ? req.cookies._fbc : ''
    });
  } catch (_cErr) {}

  req.session.checkoutLastInvoice = String(inv);
  return res.redirect(`/order-success/${inv}`);
}));

// Remembers, in this browser session only, which order may be viewed and which new account it created.
// Only that browser may set the new account's first password, and only for 30 minutes.
// A first order creates the account. When the ordering browser opens the confirmation,
// it is signed in to that new account only (which contains nothing but this order) and
// taken to account settings to set a password. A guest order never signs in to an
// existing account.
function rememberOrderForSuccess(req, result) {
  req.session.checkoutLastInvoice = String(result.invoiceNo);
  if (result.newAccountId && !req.customerUser?.id) {
    req.session.newAccountSignIn = { customerId: result.newAccountId, invoiceNo: String(result.invoiceNo) };
  }
  if (result.passwordAccountId && !req.customerUser?.id) {
    req.session.passwordSignIn = { customerId: result.passwordAccountId, invoiceNo: String(result.invoiceNo) };
  }
}

// The buyer typed this account's password to place the order, so sign them in to follow it.
async function signInPasswordAccount(req, invoiceNo) {
  const pending = req.session.passwordSignIn;
  if (!pending || pending.invoiceNo !== String(invoiceNo) || req.customerUser?.id) return;
  delete req.session.passwordSignIn;
  const profile = await customerRepo.getProfile(pending.customerId).catch(() => null);
  if (!profile) return;
  const account = { id: Number(profile.id), name: profile.name, phone: profile.phone };
  const consents = await require('../repositories/privacyRepository').listConsents(account.id).catch(() => []);
  const analytics = Number(consents.find((item) => item.consent_key === 'analytics')?.granted) === 1;
  const carried = { ...req.session };
  delete carried.cookie;
  delete carried.flash;
  await new Promise((resolve, reject) => req.session.regenerate((err) => (err ? reject(err) : resolve())));
  Object.assign(req.session, carried, { customerUser: account, analyticsConsent: analytics, analyticsConsentChoice: analytics ? 'accepted' : 'rejected' });
  if (Array.isArray(carried.cart) && carried.cart.length) await customerRepo.mergeCart(account.id, carried.cart).catch((err) => console.error('[cart] could not keep un-ordered lines:', err.message));
  req.session.cart = await customerRepo.listCart(account.id, req.locale).catch(() => carried.cart || []);
  req.customerUser = account;
  req.res.locals.customerUser = account;
}

async function signInNewAccount(req, invoiceNo) {
  const pending = req.session.newAccountSignIn;
  if (!pending || pending.invoiceNo !== String(invoiceNo) || req.customerUser?.id) return false;
  delete req.session.newAccountSignIn;
  const account = await customerRepo.getPasswordlessAccount(pending.customerId);
  if (!account) return false;
  const carried = { ...req.session };
  delete carried.cookie;
  delete carried.flash;
  await new Promise((resolve, reject) => req.session.regenerate((err) => (err ? reject(err) : resolve())));
  Object.assign(req.session, carried, { customerUser: account, customerNeedsPassword: true, welcomeInvoice: pending.invoiceNo });
  if (Array.isArray(carried.cart) && carried.cart.length) await customerRepo.mergeCart(account.id, carried.cart).catch((err) => console.error('[cart] could not keep un-ordered lines:', err.message));
  return true;
}

router.get('/order-success/:invoiceId', asyncHandler(async (req, res) => {
  if (String(req.session.checkoutLastInvoice || '') !== String(req.params.invoiceId || '')) return res.redirect('/');
  if (storefrontRepo.isMysqlMode()) {
    const result = await checkoutRepo.getOrderForSuccess(req.params.invoiceId);
    if (!result) return res.redirect('/');
    await signInPasswordAccount(req, req.params.invoiceId);
    const newlySignedIn = await signInNewAccount(req, req.params.invoiceId);
    // A digital goods order continues on its own page: payment check, chat and delivery.
    const digitalOrder = await require('../db/mysqlPool').createQueryClient(require('../db/mysqlPool').getPool())
      .queryOne("SELECT id FROM orders WHERE invoice_no=? AND fulfilment_type='digital'", [String(req.params.invoiceId)]);
    if (digitalOrder && req.session.customerUser?.id) return res.redirect(`/customer/digital/${Number(digitalOrder.id)}`);
    // New accounts see this confirmation on their account page, next to the password form.
    if (newlySignedIn || req.session.welcomeInvoice === String(req.params.invoiceId)) return res.redirect('/customer/account');
    const { orderStatusLabel, paymentStatusLabel } = require('../utils/orderLabels');
    const english = req.locale === 'en';
    return res.render('store/order-success-mysql', { order: result.order, items: result.items, isEn: english, orderStatusText: orderStatusLabel(result.order.order_status, english), paymentStatusText: paymentStatusLabel(result.order.payment_status, english) });
  }
  const order = db.get(
    `SELECT o.*, COALESCE(os.name, o.status) AS status_label
     FROM orders o
     LEFT JOIN order_statuses os ON os.slug = o.status
     WHERE o.invoice_id = ?`,
    req.params.invoiceId
  );
  if (!order) return res.redirect('/');
  const items = db.all('SELECT * FROM order_items WHERE order_id = ?', order.id);
  return res.render('store/order-success', { order, items });
}));

router.post('/order/:invoiceId/cancel', requireCsrf, asyncHandler(async (req, res) => {
  if (storefrontRepo.isMysqlMode()) {
    if (String(req.session.checkoutLastInvoice || '') !== String(req.params.invoiceId || '')) return res.redirect('/track-order');
    const order = await checkoutRepo.getOrderForCancellation(req.params.invoiceId);
    if (!order) return res.redirect('/track-order');
    try {
      const phase08Repo = require('../repositories/phase08Repository');
      const requestKey = `customer-cancel:${crypto.createHash('sha256').update(`${req.sessionID}:${order.invoice_no}`).digest('hex').slice(0, 48)}`;
      await phase08Repo.transitionOrder(Number(order.id), 'cancelled', 'Customer cancelled before dispatch', { type: 'customer', id: req.customerUser?.id || null, ip: req.ip || '' }, requestKey);
      req.flash('success', `Order #${order.invoice_no} cancelled.`);
    } catch (error) {
      if (error.statusCode === 409) req.flash('error', 'This order can no longer be cancelled online. Contact support.');
      else throw error;
    }
    return res.redirect(`/track-order?q=${encodeURIComponent(order.invoice_no)}`);
  }
  if (String(req.session.checkoutLastInvoice || '') !== String(req.params.invoiceId || '')) return res.redirect('/track-order');
  const order = db.get('SELECT * FROM orders WHERE invoice_id = ?', req.params.invoiceId);
  if (!order) return res.redirect('/track-order');

  if (order.status !== 'pending') {
    req.flash('error', 'এই অর্ডারটি ইতিমধ্যে প্রসেসিংয়ে চলে গেছে, বাতিল করতে হটলাইনে কল করুন।');
    return res.redirect(`/track-order?q=${order.invoice_id}`);
  }

  db.run("UPDATE orders SET status = 'cancelled' WHERE id = ?", order.id);
  const items = db.all('SELECT * FROM order_items WHERE order_id = ?', order.id);
  for (const it of items) {
    if (it.product_id) {
      db.run(
        'UPDATE products SET stock = stock + ?, sold_count = MAX(0, sold_count - ?) WHERE id = ?',
        Number(it.qty || 1),
        Number(it.qty || 1),
        it.product_id
      );
    }
  }
  req.flash('success', `অর্ডার #${order.invoice_id} বাতিল করা হয়েছে।`);
  return res.redirect(`/track-order?q=${order.invoice_id}`);
}));

router.get(['/track-order', '/order-track', '/site/order-track'], asyncHandler(async (req, res) => {
  const query = String(req.query.q || req.query.invoice || '').replace(/[#\s]/g, '').slice(0, 80);
  // Order details are available only in the authenticated, ownership-scoped customer account.
  // A signed-in customer sees the latest orders at once; the search narrows them down.
  let orders = [];
  if (req.session?.customerUser?.id && storefrontRepo.isMysqlMode()) {
    orders = await require('../services/customerOrderTracking').listTrackedOrders(req.session.customerUser.id, { query, locale: req.locale });
  }
  res.render('store/track-order', { query, orders });
}));

router.get('/campaign/:slug', asyncHandler(async (req, res) => {
  const result = await storefrontRepo.getCampaignBySlug(req.params.slug, req.locale);
  if (!result?.campaign) return res.redirect('/');
  let deliveryLocations=[];let campaignCheckoutAvailable=false;let campaignCheckoutKey='';
  if(storefrontRepo.isMysqlMode()){
    const [locations,methods]=await Promise.all([checkoutRepo.listDeliveryLocations(),checkoutRepo.listCheckoutMethods()]);
    deliveryLocations=locations;campaignCheckoutAvailable=Boolean(locations.length&&methods.some(method=>method.code==='cod'));
    campaignCheckoutKey=crypto.randomBytes(24).toString('hex');
    req.session.campaignCheckoutKey=campaignCheckoutKey;
    req.session.campaignCheckoutSlug=String(result.campaign.slug);
  }
  return res.render('store/campaign', { campaign: result.campaign, product: result.product, csrfToken: req.csrfToken(),deliveryLocations,campaignCheckoutAvailable,campaignCheckoutKey,canonicalCampaignCheckout:storefrontRepo.isMysqlMode() });
}));

router.post('/campaign/:slug/order', publicFormLimiter, requireCsrf, asyncHandler(async (req, res) => {
  if (storefrontRepo.isMysqlMode()) {
    const supplied=String(req.body.checkout_request_key||'');
    const expected=String(req.session.campaignCheckoutKey||'');
    const same=supplied.length===expected.length&&expected.length>=32&&crypto.timingSafeEqual(Buffer.from(supplied),Buffer.from(expected));
    if(!same||String(req.session.campaignCheckoutSlug||'')!==String(req.params.slug))throw new (require('../utils/errors').ConflictError)('Campaign checkout session expired. Reload the campaign and try again.');
    const { normalizeBdPhone: normPhoneCamp } = require('../utils/validator');
    const cleanCampPhone = normPhoneCamp(req.body.phone);
    const isCampOtpVerified = Boolean(req.session.orderOtpVerified && req.session.orderOtpPhone === cleanCampPhone);
    const verifiedAccountId=await checkoutAccount.resolveCheckoutAccount({phone:cleanCampPhone,password:req.body.account_password,sessionCustomer:req.customerUser||null,ip:req.ip||''});
    const result=await checkoutRepo.createCampaignOrder({customer_name:req.body.customer_name,phone:req.body.phone,address:req.body.address,delivery_location_id:req.body.delivery_location_id,payment_method:'cod'}, {campaignSlug:req.params.slug,qty:req.body.qty,requestKey:`${req.sessionID}:${supplied}`,locale:req.locale,ip:req.ip||'',sessionSid:req.sessionID,userAgent:req.get('user-agent'),fbp:req.cookies?._fbp,fbc:req.cookies?._fbc,otpVerified:isCampOtpVerified,verifiedAccountId});
    delete req.session.orderOtpVerified; delete req.session.orderOtpPhone;
    rememberOrderForSuccess(req, result);
    delete req.session.campaignCheckoutKey;delete req.session.campaignCheckoutSlug;
    return res.redirect(`/order-success/${encodeURIComponent(result.invoiceNo)}`);
  }
  const campaign = db.get('SELECT * FROM campaigns WHERE slug = ?', req.params.slug);
  if (!campaign) return res.redirect('/');
  const product = db.get('SELECT * FROM products WHERE id = ?', campaign.product_id);

  const { customer_name, phone, address, shipping_area, qty } = req.body;
  const orderQty = Math.max(1, Number(qty || 1));
  const ship = shipping_area === 'ঢাকার বাইরে' ? 120 : 60;
  const subtotal = Number(campaign.offer_price) * orderQty;
  const total = subtotal + ship;
  const inv = generateInvoiceId();

  const ordRes = db.run(
    `INSERT INTO orders
    (invoice_id, customer_name, phone, address, shipping_area, shipping_charge, subtotal, amount,
     payment_method, status, traffic_source, order_type, note, is_seen)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ক্যাশ অন ডেলিভারি', 'pending', 'Landing Page', 'landing', ?, 0)`,
    inv,
    customer_name,
    phone,
    address,
    shipping_area || 'ঢাকার ভিতরে',
    ship,
    subtotal,
    total,
    `Campaign: ${campaign.title}`
  );
  db.run(
    `INSERT INTO order_items (order_id, product_id, product_name, product_image, price, qty, size)
     VALUES (?, ?, ?, ?, ?, ?, 'স্পেশাল প্যাক')`,
    ordRes.lastInsertRowid,
    product ? product.id : 1,
    product ? product.name : campaign.title,
    product ? product.image : campaign.banner_image,
    Number(campaign.offer_price),
    orderQty
  );
  req.session.checkoutLastInvoice = String(inv);
  return res.redirect(`/order-success/${inv}`);
}));

// ============================================================================
// PHASE 05 — BLOGS, CMS POLICIES, ABOUT, FAQ, CONTACT, SUPPORT & SEO ENDPOINTS
// ============================================================================

router.get(
  '/blogs',
  asyncHandler(async (req, res) => {
    const baseUrl = buildBaseUrl(req);
    const blogData = await storefrontRepo.listBlogs({
      locale: req.locale,
      category: req.query.category,
      page: req.query.page,
      perPage: 6,
    });
    res.render('store/page', {
      mode: 'blogs',
      blogs: blogData.items,
      relatedBlogs: [],
      page: null,
      blogPagination: {
        page: blogData.page,
        totalPages: blogData.totalPages,
        baseUrl: buildPaginationBaseUrl('/blogs', req.query),
      },
      pageMeta: {
        title: res.locals.t('common.blogs'),
        description: res.locals.t('store.blogSub'),
        canonicalUrl: `${baseUrl}/blogs`,
        ogType: 'website',
      },
    });
  })
);

router.get(
  '/blog/:slug',
  asyncHandler(async (req, res) => {
    const found = await storefrontRepo.getBlogBySlug(req.params.slug, { locale: req.locale });
    if (!found) return renderStoreNotFound(req, res);

    if (found.blog.product) found.blog.productUrl = safeProductPath(found.blog.product);
    // Everyone reads the post. Comments and reactions are for members only.
    let community = null;
    let commentDraft = '';
    const customer = req.session?.customerUser && req.customerUser !== null ? req.session.customerUser : null;
    if (customer && storefrontRepo.isMysqlMode()) {
      const members = require('../repositories/blogCommunityRepository');
      const state = await members.membership(customer.id);
      if (state.subscribed) community = { blocked: state.blocked, ...(await members.engagement(found.blog.id, customer.id)) };
      commentDraft = req.session.commentDraft || '';
      delete req.session.commentDraft;
    }
    const baseUrl = buildBaseUrl(req);
    return res.render('store/page', {
      mode: 'blog_detail',
      blogs: [],
      community,
      commentDraft,
      isCustomer: Boolean(customer),
      relatedBlogs: found.relatedBlogs,
      page: found.blog,
      pageMeta: {
        title: found.blog.title,
        description: found.blog.summary,
        canonicalUrl: `${baseUrl}/blog/${encodeURIComponent(found.blog.slug)}`,
        ogType: 'article',
        ogImage: found.blog.image.startsWith('http')
          ? found.blog.image
          : `${baseUrl}${found.blog.image}`,
      },
    });
  })
);

router.get(
  '/about',
  asyncHandler(async (req, res) => {
    const baseUrl = buildBaseUrl(req);
    const cms = await storefrontRepo.getCmsPageBySlug('about-us', { locale: req.locale });
    const page = cms || {
      slug: 'about-us',
      title: res.locals.t('store.aboutNav'),
      content: res.locals.t('store.footerTagline'),
    };
    return res.render('store/page', {
      mode: 'cms',
      blogs: [],
      relatedBlogs: [],
      page,
      pageMeta: {
        title: page.title,
        canonicalUrl: `${baseUrl}/about`,
        ogType: 'website',
      },
    });
  })
);

router.get('/faq', (req, res) => {
  const t = res.locals.t;
  const fmt = res.locals.fmt;
  const s = res.locals.siteSettings;
  const baseUrl = buildBaseUrl(req);

  const faqItems = [
    { q: t('store.faqQ1'), a: t('store.faqA1') },
    {
      q: t('store.faqQ2'),
      // The MariaDB checkout charges delivery on every order, so no free-delivery promise there.
      a: t(storefrontRepo.isMysqlMode() ? 'store.faqA2Flat' : 'store.faqA2', {
        insideFee: fmt.bdt(Number(s.inside_dhaka_charge || 60)),
        outsideFee: fmt.bdt(Number(s.outside_dhaka_charge || 120)),
        freeMin: fmt.bdt(Number(s.free_shipping_min || 2500)),
      }),
    },
    { q: t('store.faqQ3'), a: t('store.faqA3') },
    { q: t('store.faqQ4'), a: t('store.faqA4') },
    { q: t('store.faqQ5'), a: t('store.faqA5') },
  ];

  res.render('store/page', {
    mode: 'faq',
    blogs: [],
    relatedBlogs: [],
    page: { title: t('store.faqPageTitle') },
    faqItems,
    pageMeta: {
      title: t('store.faqPageTitle'),
      description: t('store.faqPageSub'),
      canonicalUrl: `${baseUrl}/faq`,
      ogType: 'website',
    },
  });
});

const helpFacts = (res) => {
  const s = res.locals.siteSettings || {};
  const taka = (value, fallback) => res.locals.fmt.bdt(Number(value || fallback));
  return {
    site: s.site_name || 'Mr. Tumi', phone: s.site_phone || '', email: s.site_email || '', address: s.site_address || '',
    inside: taka(s.inside_dhaka_charge, 60), outside: taka(s.outside_dhaka_charge, 120),
  };
};

// Free-shop landing page. Any banner (hero or other slot) can point its link to /demoshop.
router.get('/demoshop', (req, res) => {
  const settings = res.locals.siteSettings || {};
  res.set('Cache-Control', 'public, max-age=300');
  return res.render('store/demoshop', {
    canonicalUrl: `${buildBaseUrl(req)}/demoshop`,
    logoUrl: settings.logo_dark || settings.logo_light || '',
    phone: settings.site_phone || '',
    email: settings.site_email || '',
  });
});

// Public "earn with us" pages. Referral amounts come from the admin settings.
for (const [path, key] of [['/earn', 'earn'], ['/sell-on-mrtumi', 'sell'], ['/reseller-program', 'reseller'], ['/affiliate-program', 'affiliate'], ['/refer-and-earn', 'refer']]) {
  router.get(path, asyncHandler(async (req, res) => {
    const settings = await require('../services/referralService').getReferralSettings();
    const taka = (paisa) => `৳${(Number(paisa || 0) / 100).toLocaleString('en-IN')}`;
    const help = buildEarnPage(key, req.locale === 'en', { referral: { ...settings, rewardLabel: taka(settings.rewardValuePaisa), minLabel: taka(settings.minOrderPaisa) } });
    return res.render('store/help', { help, helpNav: EARN_NAV, helpNavLabel: req.locale === 'en' ? 'Earn with us' : 'আয় করুন', pageTitle: help.title, metaDescription: help.lead, canonicalPath: path });
  }));
}

for (const [path, key] of [['/how-to-buy', 'how-to-buy'], ['/returns-refunds', 'returns'], ['/terms-and-conditions', 'terms']]) {
  router.get(path, (req, res) => {
    const help = buildHelpPage(key, req.locale === 'en', helpFacts(res));
    res.render('store/help', {
      help,
      helpNav: HELP_NAV,
      pageMeta: { title: help.title, description: help.lead, canonicalUrl: `${buildBaseUrl(req)}${path}`, ogType: 'website' },
    });
  });
}
router.get('/terms', (_req, res) => res.redirect(301, '/terms-and-conditions'));

router.get('/contact', (req, res) => {
  const t = res.locals.t;
  const baseUrl = buildBaseUrl(req);
  res.render('store/page', {
    mode: 'contact',
    helpNav: HELP_NAV,
    blogs: [],
    relatedBlogs: [],
    page: { title: t('store.contactPageTitle') },
    pageMeta: {
      title: t('store.contactPageTitle'),
      description: t('store.contactPageSub'),
      canonicalUrl: `${baseUrl}/contact`,
      ogType: 'website',
    },
  });
});

router.get(
  '/page/:slug',
  asyncHandler(async (req, res) => {
    const page = await storefrontRepo.getCmsPageBySlug(req.params.slug, { locale: req.locale });
    if (!page) return renderStoreNotFound(req, res);

    const baseUrl = buildBaseUrl(req);
    return res.render('store/page', {
      mode: 'cms',
      blogs: [],
      relatedBlogs: [],
      page,
      pageMeta: {
        title: page.title,
        canonicalUrl: `${baseUrl}/page/${encodeURIComponent(page.slug)}`,
        ogType: 'website',
      },
    });
  })
);

// ─── Customer Support Assistant, Complaint, Contact, Newsletter, Review & SEO ───
router.post(
  '/api/store-assistant',
  storeAssistantLimiter,
  storeAssistantHourly,
  asyncHandler(async (req, res) => {
    const msg = String(req.body.message || '').trim().slice(0, storeAssistant.MAX_QUESTION);
    const q = msg.toLowerCase();
    const fmt = res.locals.fmt;
    const isEn = req.locale === 'en';

    // AI answer when the owner has switched it on; otherwise, or if it fails, the fixed replies below.
    const answered = await storeAssistant.answer({ question: msg, locale: req.locale, settings: res.locals.siteSettings || {}, facts: helpFacts(res), history: req.session.assistantTurns });
    if (answered) {
      if (answered.turns) req.session.assistantTurns = answered.turns;
      return res.json({ success: true, reply: answered.reply, cards: answered.cards, ai: answered.source === 'ai' });
    }

    if (
      q.includes('দাম') ||
      q.includes('price') ||
      q.includes('প্রোডাক্ট') ||
      q.includes('খুঁজুন') ||
      q.includes('product') ||
      q.includes('gift') ||
      q.includes('গিফট')
    ) {
      const listing = await storefrontRepo.listStorefrontProducts({
        locale: req.locale,
        perPage: 5,
      });
      if (listing.items.length > 0) {
        return res.json({
          success: true,
          reply:
            (isEn ? '🛒 Available Products:\n' : '🛒 আমাদের উপলব্ধ পণ্যসমূহ:\n') +
            listing.items.map((p) => `• ${p.name} — ${fmt.bdt(p.new_price)}`).join('\n'),
        });
      }
    }

    if (q.includes('ট্র্যাক') || q.includes('track')) {
      return res.json({
        success: true,
        reply: isEn
          ? '📦 Sign in to your customer account to view your own orders and delivery status.'
          : '📦 নিজের অর্ডার ও ডেলিভারি অবস্থা দেখতে কাস্টমার অ্যাকাউন্টে সাইন ইন করুন।',
      });
    }

    return res.json({
      success: true,
      reply: isEn
        ? 'Welcome to Mr. Tumi! 😊\nHow can we help you today?\n• Ask for product prices & availability\n• Sign in to view your own order status\n• Visit /contact or use Feedback & Complaint for support.'
        : 'স্বাগতম মি. তুমি-তে! 😊\nআপনি নিচের যেকোনো বিষয়ে জানতে পারেন:\n• পণ্যের দাম ও স্টক তথ্য জানতে নাম লিখুন\n• নিজের অর্ডার দেখতে অ্যাকাউন্টে সাইন ইন করুন\n• সহায়তা বা অভিযোগের জন্য /contact পেজ দেখুন।',
    });
  })
);

router.post(
  '/api/complaint',
  publicFormLimiter,
  messageIpCeiling,
  sameOriginOnly,
  asyncHandler(async (req, res) => {
    const t = res.locals.t;
    const result = await storefrontRepo.submitComplaint({
      name: req.body.name,
      phone: req.body.phone,
      invoiceNo: req.body.invoice_id || req.body.invoice_no,
      details: req.body.details,
    });
    if (!result.ok) {
      return res.status(400).json({ success: false, message: t('store.complaintValidationError') });
    }
    return res.json({ success: true, message: t('store.complaintSuccessMsg') });
  })
);

router.post(
  '/api/contact',
  publicFormLimiter,
  messageIpCeiling,
  sameOriginOnly,
  asyncHandler(async (req, res) => {
    const t = res.locals.t;
    const result = await storefrontRepo.submitContactMessage({
      name: req.body.name,
      phone: req.body.phone,
      email: req.body.email,
      subject: req.body.subject,
      message: req.body.message,
    });
    if (!result.ok) {
      if (wantsJson(req)) {
        return res.status(400).json({ success: false, message: t('store.contactValidationError') });
      }
      req.flash('error', t('store.contactValidationError'));
      return res.redirect(safeReferrer(req, '/contact'));
    }
    if (wantsJson(req)) {
      return res.json({ success: true, message: t('store.contactSuccessMsg') });
    }
    req.flash('success', t('store.contactSuccessMsg'));
    return res.redirect(safeReferrer(req, '/contact'));
  })
);

router.post(
  '/api/newsletter',
  publicFormLimiter,
  messageIpCeiling,
  sameOriginOnly,
  asyncHandler(async (req, res) => {
    const t = res.locals.t;
    const result = await storefrontRepo.subscribeNewsletter(req.body.email_or_phone);
    if (!result.ok) {
      if (wantsJson(req)) return res.status(400).json({ success: false, message: t('store.newsletterInvalidMsg') });
      req.flash('error', t('store.newsletterInvalidMsg'));
      return res.redirect(safeReferrer(req, '/'));
    }
    if (wantsJson(req)) {
      return res.json({ success: true, message: t('store.newsletterSuccessMsg') });
    }
    req.flash('success', t('store.newsletterSuccessMsg'));
    return res.redirect(safeReferrer(req, '/'));
  })
);

router.post(
  '/api/review',
  publicFormLimiter,
  messageIpCeiling,
  sameOriginOnly,
  requireCsrfForAuthenticatedCustomer,
  asyncHandler(async (req, res) => {
    const t = res.locals.t;
    const result = await storefrontRepo.submitProductReview({
      productId: req.body.product_id,
      customerId: req.customerUser ? req.customerUser.id : null,
      customerName: req.body.customer_name,
      rating: req.body.rating,
      comment: req.body.comment,
    });
    if (!result.ok) {
      if (wantsJson(req)) {
        return res.status(400).json({ success: false, message: result.message ? result.message[req.locale === 'en' ? 'en' : 'bn'] : t('store.reviewValidationError') });
      }
      req.flash('error', result.message ? result.message[req.locale === 'en' ? 'en' : 'bn'] : t('store.reviewValidationError'));
      return res.redirect(safeReferrer(req, '/all-products'));
    }
    if (wantsJson(req)) {
      return res.json({ success: true, status: 'pending', message: t('store.reviewSubmittedPending') });
    }
    req.flash('success', t('store.reviewSubmittedPending'));
    return res.redirect(safeReferrer(req, '/'));
  })
);

router.get('/api/recent-verified-order', asyncHandler(async (req, res) => {
  if (storefrontRepo.isMysqlMode()) {
    if (res.locals.siteSettings?.sale_notification_enabled !== '1') return res.json({ enabled: false });
    const notice = await storefrontRepo.getRecentOrderNotice(req.locale);
    if (!notice) return res.json({ enabled: false });
    const en = req.locale === 'en';
    const minutes = notice.minutesAgo;
    const [amount, unit] = minutes < 60 ? [Math.max(1, minutes), en ? 'minutes' : 'মিনিট'] : minutes < 1440 ? [Math.floor(minutes / 60), en ? 'hours' : 'ঘণ্টা'] : [Math.floor(minutes / 1440), en ? 'days' : 'দিন'];
    const number = en ? String(amount) : String(amount).replace(/\d/g, (d) => '০১২৩৪৫৬৭৮৯'[d]);
    return res.json({ enabled: true, customer: en ? `Ordered ${number} ${amount === 1 ? unit.slice(0, -1) : unit} ago` : `${number} ${unit} আগে অর্ডার হয়েছে`, product: notice.name, image: notice.image, url: `/product/${notice.slug}` });
  }
  const s = db.getSettings();
  if (s.sale_notification_enabled === '0') {
    return res.json({ enabled: false });
  }
  const ord = db.get(
    `SELECT o.customer_name, o.address, oi.product_name, oi.product_image, p.slug, p.id AS product_id
     FROM orders o
     JOIN order_items oi ON oi.order_id = o.id
     LEFT JOIN products p ON p.id = oi.product_id
     ORDER BY RANDOM() LIMIT 1`
  );
  if (!ord) return res.json({ enabled: false });
  return res.json({
    enabled: true,
    customer: ord.customer_name,
    location: ord.address,
    product: ord.product_name,
    image: ord.product_image || '/uploads/brand/no-photo.svg',
    url: safeProductPath(ord),
  });
}));

router.get('/robots.txt', (req, res) => {
  const baseUrl = buildBaseUrl(req);
  const txt = [
    'User-agent: *',
    'Allow: /',
    'Disallow: /admin/',
    'Disallow: /vendor/',
    'Disallow: /reseller/',
    'Disallow: /cart',
    'Disallow: /customer/checkout',
    'Disallow: /api/',
    `Sitemap: ${baseUrl}/sitemap.xml`,
    '',
  ].join('\n');
  res.type('text/plain').send(txt);
});

router.get(
  '/sitemap.xml',
  asyncHandler(async (req, res) => {
    const baseUrl = buildBaseUrl(req);
    const entries = await storefrontRepo.getSitemapEntries();
    const urls = [
      `${baseUrl}/`,
      `${baseUrl}/all-products`,
      `${baseUrl}/flash-sales`,
      `${baseUrl}/hot-deals`,
      `${baseUrl}/about`,
      `${baseUrl}/faq`,
      `${baseUrl}/contact`,
      `${baseUrl}/how-to-buy`,
      ...['earn', 'sell-on-mrtumi', 'reseller-program', 'affiliate-program', 'refer-and-earn'].map((slug) => `${baseUrl}/${slug}`),
      `${baseUrl}/returns-refunds`,
      `${baseUrl}/terms-and-conditions`,
      `${baseUrl}/privacy-policy`,
      `${baseUrl}/blogs`,
      ...entries.categories.map((c) => `${baseUrl}/category/${encodeURIComponent(c.slug)}`),
      ...entries.subcategories.map((sc) => `${baseUrl}/subcategory/${encodeURIComponent(sc.slug)}`),
      ...entries.childcategories.map((cc) => `${baseUrl}/childcategory/${encodeURIComponent(cc.slug)}`),
      ...entries.brands.map((b) => `${baseUrl}/brand/${encodeURIComponent(b.slug)}`),
      ...entries.products.map((p) => `${baseUrl}${safeProductPath(p)}`),
      ...((entries.stores || []).map((s) => `${baseUrl}/${encodeURIComponent(s.slug)}`)),
      ...entries.blogs.map((b) => `${baseUrl}/blog/${encodeURIComponent(b.slug)}`),
      ...entries.pages.map((pg) => `${baseUrl}/page/${encodeURIComponent(pg.slug)}`),
    ];
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((u) => `  <url><loc>${escapeXml(u)}</loc></url>`).join('\n')}
</urlset>`;
    res.type('application/xml').send(xml);
  })
);

router.get('/wishlist', (req, res) => res.redirect('/cart'));

// ─── Canonical Root-Level Vendor Storefront (/:slug) ───
// Complaint in front of the delivery person, for a customer who is not signed in.
// The order number and the order's phone number are checked, then an SMS code proves the phone. Only a parcel that is on its way can be complained about here.
const doorOrder = async (invoice, phone) => {
  const { normalizeBdPhone } = require('../utils/validator');
  const mysql = require('../db/mysqlPool');
  const normalized = normalizeBdPhone(phone);
  const clean = String(invoice || '').replace(/[#\s]/g, '').slice(0, 60);
  if (!clean || !/^01[3-9]\d{8}$/.test(normalized)) return null;
  const row = await mysql.queryOne('SELECT id,customer_id,invoice_no,order_status,customer_phone FROM orders WHERE invoice_no=? LIMIT 1', [clean]);
  if (!row || normalizeBdPhone(row.customer_phone) !== normalized) return null;
  return { ...row, phone: normalized };
};
const doorItems = (orderId) => require('../db/mysqlPool').queryAll('SELECT id,product_name,qty FROM order_items WHERE order_id=? ORDER BY id', [orderId]);

router.get('/delivery-complaint', asyncHandler(async (req, res) => {
  delete req.session.doorComplaint;
  return res.render('store/delivery-complaint', { step: 'find', csrfToken: req.csrfToken(), error: '', done: null, order: null, items: [], invoice: String(req.query.invoice || '').slice(0, 60), phone: '' });
}));

router.post('/delivery-complaint/code', publicFormLimiter, requireCsrf, asyncHandler(async (req, res) => {
  const base = { csrfToken: req.csrfToken(), done: null, items: [], invoice: String(req.body.invoice || '').slice(0, 60), phone: String(req.body.phone || '').slice(0, 20) };
  if (!storefrontRepo.isMysqlMode()) return res.status(404).render('store/delivery-complaint', { ...base, step: 'find', order: null, error: '' });
  const order = await doorOrder(req.body.invoice, req.body.phone);
  const isEn = req.locale === 'en';
  if (!order) return res.render('store/delivery-complaint', { ...base, step: 'find', order: null, error: isEn ? 'No order matches this order number and phone number.' : 'এই অর্ডার নম্বর ও ফোন নম্বরে কোনো অর্ডার পাওয়া যায়নি।' });
  if (order.order_status !== 'shipped') return res.render('store/delivery-complaint', { ...base, step: 'find', order: null, error: isEn ? 'A complaint at delivery can be filed only while the parcel is out for delivery. For a delivered order, sign in and use the return form within 24 hours.' : 'ডেলিভারির সময় অভিযোগ শুধু পার্সেল ডেলিভারির পথে থাকলে দেওয়া যায়। ডেলিভারি হয়ে গেলে লগইন করে ২৪ ঘণ্টার মধ্যে রিটার্ন ফর্ম ব্যবহার করুন।' });
  const orderOtpService = require('../services/orderOtpService');
  await orderOtpService.requestCheckoutOtp({ phone: order.phone, sessionSid: req.sessionID, customerId: order.customer_id ? Number(order.customer_id) : null });
  req.session.doorComplaintPending = { orderId: Number(order.id), phone: order.phone, at: Date.now() };
  return res.render('store/delivery-complaint', { ...base, step: 'code', order: { invoice_no: order.invoice_no }, error: '' });
}));

router.post('/delivery-complaint/verify', publicFormLimiter, requireCsrf, asyncHandler(async (req, res) => {
  const base = { csrfToken: req.csrfToken(), done: null, invoice: '', phone: '' };
  const pending = req.session.doorComplaintPending;
  const isEn = req.locale === 'en';
  if (!pending || Date.now() - pending.at > 20 * 60 * 1000) return res.redirect('/delivery-complaint');
  const orderOtpService = require('../services/orderOtpService');
  let result;
  try {
    result = await orderOtpService.verifyCheckoutOtp({ phone: pending.phone, code: req.body.code, sessionSid: req.sessionID, customerId: null });
  } catch (error) {
    return res.render('store/delivery-complaint', { ...base, step: 'code', items: [], order: { invoice_no: '' }, error: error.message });
  }
  if (!result || !result.success) return res.render('store/delivery-complaint', { ...base, step: 'code', items: [], order: { invoice_no: '' }, error: (result && result.message) || (isEn ? 'The code is not correct.' : 'কোডটি ঠিক নয়।') });
  req.session.doorComplaint = { orderId: pending.orderId, at: Date.now() };
  delete req.session.doorComplaintPending;
  const mysql = require('../db/mysqlPool');
  const order = await mysql.queryOne('SELECT id,invoice_no,order_status FROM orders WHERE id=?', [pending.orderId]);
  return res.render('store/delivery-complaint', { ...base, step: 'form', order, items: await doorItems(pending.orderId), error: '' });
}));

router.post('/delivery-complaint/submit', publicFormLimiter, requireCsrf, asyncHandler(async (req, res) => {
  const ok = req.session.doorComplaint;
  const isEn = req.locale === 'en';
  if (!ok || Date.now() - ok.at > 30 * 60 * 1000) return res.redirect('/delivery-complaint');
  const mysql = require('../db/mysqlPool');
  const order = await mysql.queryOne('SELECT id,customer_id,invoice_no,order_status FROM orders WHERE id=?', [ok.orderId]);
  const base = { csrfToken: req.csrfToken(), done: null, invoice: '', phone: '', order, items: await doorItems(ok.orderId) };
  let items;
  try { items = JSON.parse(String(req.body.items_json || '[]')); } catch (_e) { items = []; }
  try {
    if (!order || !order.customer_id) throw new ValidationError(isEn ? 'This order cannot take a complaint here.' : 'এই অর্ডারে এখানে অভিযোগ নেওয়া যাবে না।');
    const claim = String(req.body.claim_type || '');
    if (!['wrong', 'damaged', 'reasonable', 'refusal'].includes(claim)) throw new ValidationError(isEn ? 'Choose what is wrong.' : 'সমস্যা বেছে নিন।');
    const result = await require('../repositories/d7Repository').requestReturn(Number(order.customer_id), Number(order.id), { claimType: claim, reason: req.body.reason, items, evidencePath: '' });
    delete req.session.doorComplaint;
    return res.render('store/delivery-complaint', { ...base, step: 'done', done: { id: result.id, claim }, error: '' });
  } catch (error) {
    const errs = require('../utils/errors');
    if (error instanceof errs.ValidationError || error instanceof errs.ConflictError || error instanceof errs.NotFoundError) {
      return res.render('store/delivery-complaint', { ...base, step: 'form', error: error.message });
    }
    throw error;
  }
}));


router.get(
  '/:slug',
  asyncHandler(async (req, res, next) => {
    const rawSlug = String(req.params.slug || '').trim().toLowerCase();
    if (!rawSlug || !SLUG_REGEX.test(rawSlug) || isReservedRoute(rawSlug)) {
      return next();
    }

    const storeData = await storefrontRepo.getStorefrontVendorStore(rawSlug, {
      locale: req.locale,
      page: req.query.page || 1,
      perPage: req.query.per_page || 12,
      sort: req.query.sort || 'newest',
      q: req.query.q,
      categorySlug: req.query.category,
      minPrice: req.query.min_price,
      maxPrice: req.query.max_price,
      inStockOnly: req.query.in_stock,
    });

    if (!storeData || !storeData.vendor) {
      return renderStoreNotFound(req, res);
    }

    const baseUrl = buildBaseUrl(req);
    const actionPath = `/${encodeURIComponent(rawSlug)}`;
    const paginationBaseUrl = buildPaginationBaseUrl(actionPath, req.query);

    const trusted = env.db.client === 'mysql'
      ? await require('../repositories/vendorTrustSubscriptionRepository').isTrusted(storeData.vendor.id) : false;

    return res.render('store/vendor-store', {
      vendor: { ...storeData.vendor, trusted },
      products: storeData.products,
      totalProducts: storeData.pagination.total,
      page: storeData.pagination.page,
      perPage: storeData.pagination.perPage,
      totalPages: storeData.pagination.totalPages,
      paginationBaseUrl,
      actionPath,
      searchQuery: String(req.query.q || '').trim(),
      sort: storeData.pagination.sort,
      filterState: {
        q: req.query.q || '',
        category: req.query.category || '',
        min_price: req.query.min_price ? String(req.query.min_price).trim() : '',
        max_price: req.query.max_price ? String(req.query.max_price).trim() : '',
        in_stock: req.query.in_stock === '1' || req.query.in_stock === 'true' ? '1' : '',
        sort: storeData.pagination.sort,
      },
      pageMeta: {
        title: `${storeData.vendor.shop_name} - ${res.locals.siteSettings?.site_name || 'Mr. Tumi'}`,
        description: storeData.vendor.tagline || storeData.vendor.description || `${storeData.vendor.shop_name} on Mr. Tumi`,
        canonicalUrl: `${baseUrl}${actionPath}`,
        ogType: 'website',
        ogImage: storeData.vendor.logo_url || undefined,
      },
    });
  })
);

module.exports = router;
