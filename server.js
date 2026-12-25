'use strict';

const path = require('path');
const express = require('express');
const { env } = require('./src/config/env');
const db = require('./src/db/database');
const mysqlPool = require('./src/db/mysqlPool');
const { logger } = require('./src/utils/logger');
const { sendError } = require('./src/utils/apiResponse');
const sessionManager = require('./src/middleware/sessionManager');
const { attachCsrfToken } = require('./src/middleware/csrf');
const { i18nMiddleware } = require('./src/middleware/i18n');
const { attachRequestId, wantsJsonResponse, createErrorHandler } = require('./src/middleware/errorHandler');
const { attachGlobals } = require('./src/middleware/auth');
const { legacyAdminRbac, legacyAdminCsrf } = require('./src/middleware/legacyAdminRbac');
const { legacyAdminAudit } = require('./src/middleware/legacyAdminAudit');
const { recordErrorLog } = require('./src/repositories/auditLogRepository');
const { computeAssetVersion } = require('./src/utils/assetVersion');
const { setStaticCacheHeaders } = require('./src/utils/staticCache');

const isPassenger = typeof PhusionPassenger !== 'undefined' || Boolean(process.env.PASSENGER_APP_ENV) || Boolean(process.env.PHUSION_PASSENGER);
const isDirectStartup = require.main === module || isPassenger;

if (isDirectStartup && env.isDevelopment) {
  throw new Error('DEPLOYMENT STARTUP ERROR: direct server.js startup refuses development defaults; use `npm run dev` locally or configure production and use app.js.');
}
if (isDirectStartup && env.isTest && process.env.APP_ALLOW_TEST_STARTUP !== 'true') {
  throw new Error('DEPLOYMENT STARTUP ERROR: NODE_ENV=test cannot start server.js without the explicit test-only APP_ALLOW_TEST_STARTUP=true flag.');
}

const localeRoutes = require('./src/routes/locale');
const apiFoundationRoutes = require('./src/routes/apiFoundation');
const adminAuthRoutes = require('./src/routes/adminAuth');
const adminDashboardRoutes = require('./src/routes/adminDashboard');
const adminAccessRoutes = require('./src/routes/adminAccess');
const adminPrivacyRoutes = require('./src/routes/adminPrivacy');
const adminOrdersRoutes = require('./src/routes/adminOrders');
const adminCatalogRoutes = require('./src/routes/adminCatalog');
const adminOperationsRoutes = require('./src/routes/adminOperations');
const adminSettingsRoutes = require('./src/routes/adminSettings');
const adminMysqlModuleRoutes = require('./src/routes/adminMysqlModules');
const phase06Routes = require('./src/routes/phase06');
const vendorPanelRoutes = require('./src/routes/vendorPanel');
const vendorOnboardingRoutes = require('./src/routes/vendorOnboarding');
const resellerPanelRoutes = require('./src/routes/resellerPanel');
const { partnerDueNotice } = require('./src/middleware/partnerDueNotice');
const affiliatePanelRoutes = require('./src/routes/affiliatePanel');
const signupLeadRoutes = require('./src/routes/signupLeads');
const digitalOrderRoutes = require('./src/routes/digitalOrders');
const adminResellerCommerceRoutes = require('./src/routes/adminResellerCommerce');
const adminAffiliateRoutes = require('./src/routes/adminAffiliates');
const storefrontRoutes = require('./src/routes/storefront');
const customerAccountRoutes = require('./src/routes/customerAccount');
const blogCommunityRoutes = require('./src/routes/blogCommunity');
const phase08AdminRoutes = require('./src/routes/phase08Admin');
const d7AdminRoutes = require('./src/routes/d7Admin');
const paymentRoutes = require('./src/routes/paymentRoutes');
const logisticsRoutes = require('./src/routes/logisticsRoutes');
const adminTestDataRoutes = require('./src/routes/adminTestData');
const { createSecurityHeaders } = require('./src/middleware/securityHeaders');
const { corsMiddleware } = require('./src/middleware/corsConfig');
const { sanitizeRequestMiddleware } = require('./src/middleware/validator');

let compression;
try {
  compression = require('compression');
} catch {
  compression = null;
}

// Initialize local SQLite prototype ONLY in non-production when DB_CLIENT=sqlite.
// Production strictly uses MySQL via versioned migrations (`npm run migrate:up`).
if (!env.isProduction && env.db.client === 'sqlite') {
  db.initializeDatabase();
}

const { renderView } = require('./src/utils/viewEngine');

const app = express();

app.disable('x-powered-by');
app.set('trust proxy', env.trustProxy);
app.engine('ejs', renderView);
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.locals.mysqlCheckoutEnabled = env.db.client === 'mysql';

// Security Headers (Helmet CSP, HSTS, X-Content-Type-Options)
app.use(createSecurityHeaders());

// Allow embedding in Arena live preview iframes in non-production environments
if (!env.isProduction) {
  app.use((_req, res, next) => {
    res.removeHeader('X-Frame-Options');
    next();
  });
}

// CORS & Webhook Bypass
app.use(corsMiddleware);

// HTTP Response Compression
if (compression) {
  app.use(compression());
}
app.use(attachRequestId);
// Refuse `/ADMIN/...`-style spellings so the lower-case permission checks below always apply.
app.use(require('./src/middleware/canonicalPortalPath').canonicalPortalPath);
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
// Meta signs the exact bytes it sends, so the AI কর্মচারী webhook keeps them for the signature check.
app.use(express.json({ limit: '10mb', verify: (req, _res, buf) => { if (req.originalUrl.startsWith('/webhooks/meta')) req.rawBody = Buffer.from(buf); } }));
app.use(sanitizeRequestMiddleware);
// Older return evidence was saved below /uploads/custom. Keep those files out of
// public static responses without deleting customer evidence or changing history.
app.use('/uploads/custom', async (req, res, next) => {
  if (env.db.client !== 'mysql' || !/\.(?:jpe?g|png|webp|gif)$/i.test(req.path)) return next();
  const filename = path.basename(req.path);
  if (!filename || filename === '.' || filename === '..') return next();
  try {
    const legacyEvidence = await mysqlPool.queryOne(
      'SELECT id FROM customer_return_requests WHERE evidence_path IN (?, ?) LIMIT 1',
      [`/uploads/custom/${filename}`, `uploads/custom/${filename}`]
    );
    if (legacyEvidence) return res.sendStatus(404);
    return next();
  } catch (error) {
    logger.error('Unable to verify legacy customer evidence access', { code: error.code || 'DB_QUERY_FAILED' });
    return res.sendStatus(503);
  }
});
app.locals.assetV = computeAssetVersion();
app.use(express.static(path.join(__dirname, 'public'), { setHeaders: setStaticCacheHeaders }));
// Keep uploaded admin images reachable when UPLOAD_DIR points outside the disposable app release.
// The default local path is also under public/, so this is only a fallback there.
app.use('/uploads/custom', express.static(path.join(env.uploadDir, 'custom'), { index: false, setHeaders: setStaticCacheHeaders }));

// Courier status reports: signed server-to-server calls without a session.
app.use(require('./src/routes/courierWebhook'));
// Facebook Page comments for the sellers' AI কর্মচারী: signed by Meta, no session.
app.use(require('./src/routes/sellerAiEmployee').webhook);

// Database-backed sessions + CSRF token binding + Bilingual i18n (`bn` default, `en` switch)
app.use(sessionManager);
app.use(attachCsrfToken);
app.use(i18nMiddleware);

// Locale switcher (`/locale/:lang`) & Health/API foundation endpoints
app.use(localeRoutes);
app.use(apiFoundationRoutes);

// Portal template globals (settings, categories, actors, RBAC helpers)
app.use(attachGlobals);
app.use(partnerDueNotice);
// Fail closed on every authenticated legacy admin route, and require CSRF on all admin writes.
// Route modules retain their local auth/permission checks and response behavior.
app.use(legacyAdminRbac);
app.use(legacyAdminCsrf);
app.use(legacyAdminAudit);

// Mount modular portal routes
app.use(require('./src/middleware/resellerCenterNav'));
app.use(adminAuthRoutes);
app.use(adminDashboardRoutes);
app.use(adminAccessRoutes);
app.use(adminPrivacyRoutes);
app.use(adminOrdersRoutes);
app.use(adminCatalogRoutes);
app.use(adminMysqlModuleRoutes);
app.use(adminOperationsRoutes);
app.use(adminSettingsRoutes);
app.use(phase06Routes);
app.use(phase08AdminRoutes);
app.use(d7AdminRoutes);
app.use(require('./src/routes/partnerRecovery'));
app.use(vendorOnboardingRoutes);
// Before the vendor panel: a newly registered seller (still pending) can already hire and train the AI কর্মচারী.
app.use(require('./src/routes/sellerAiEmployee'));
app.use(vendorPanelRoutes);
app.use(resellerPanelRoutes);
app.use(affiliatePanelRoutes);
app.use(signupLeadRoutes);
app.use(digitalOrderRoutes);
app.use(adminResellerCommerceRoutes);
app.use(adminAffiliateRoutes);
app.use(customerAccountRoutes);
app.use(blogCommunityRoutes);
app.use(paymentRoutes);
app.use(logisticsRoutes);
app.use(adminTestDataRoutes);
app.use(storefrontRoutes);

// 404 Handler (JSON envelope for API paths, HTML/redirects for portal paths)
app.use((req, res) => {
  if (wantsJsonResponse(req)) {
    return sendError(res, {
      statusCode: 404,
      code: 'NOT_FOUND',
      message: `Route ${req.method} ${req.path} not found.`,
    });
  }
  if (req.path.startsWith('/admin')) return res.redirect('/admin/dashboard');
  if (req.path.startsWith('/vendor')) return res.redirect('/vendor/dashboard');
  if (req.path.startsWith('/reseller')) return res.redirect('/reseller/dashboard');
  return res.status(404).render('store/page', {
    mode: 'cms',
    blogs: [],
    page: {
      title: req.locale === 'en' ? '404 — Page Not Found' : '৪০৪ - পেজটি খুঁজে পাওয়া যায়নি',
      content:
        req.locale === 'en'
          ? 'Sorry, the page you requested could not be found. Return to the home page to browse our products.'
          : 'দুঃখিত, আপনি যে পেজটি খুঁজছেন তা পাওয়া যায়নি। হোম পেজে ফিরে আমাদের পণ্যগুলো দেখুন।',
    },
  });
});

// Centralized Error Handler
app.use(createErrorHandler({ persistErrorLog: recordErrorLog }));

function startServer(port = env.port, host = env.host) {
  // AI কর্মচারী: sellers' Pages are checked for new comments every 2 minutes.
  require('./src/services/sellerBot/employee').startPolling();
  return app.listen(port, host, () => {
    logger.info('HTTP server listening', {
      appName: env.appName,
      environment: env.nodeEnv,
      dbClient: env.db.client,
      url: `http://${host}:${port}`,
    });
  });
}

if (require.main === module) {
  startServer();
}

module.exports = Object.assign(app, { app, startServer });
