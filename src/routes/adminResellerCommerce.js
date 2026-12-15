'use strict';

const express = require('express');
const { requireAdmin } = require('../middleware/auth');
const { requireCsrf } = require('../middleware/csrf');
const { requirePermission } = require('../middleware/rbac');
const { env } = require('../config/env');
const repo = require('../repositories/adminResellerCommerceRepository');
const settlementRepo = require('../repositories/partnerSettlementRepository');
const regFeeRepo = require('../repositories/resellerRegFeeRepository');
const { offerFormValues } = require('../services/commissionRules');
const { asyncHandler } = require('../utils/asyncHandler');

const router = express.Router();
const actor = (req) => ({ id: req.adminUser?.id || null, ip: req.ip || '', userAgent: req.get('user-agent') || '' });
router.use('/admin/reseller-commerce', requireAdmin, requirePermission('resellers.manage'));
// The product pages show the saved affiliate and reseller offer.
router.use('/admin/reseller-commerce', (req, res, next) => { res.locals.offerFormValues = offerFormValues; next(); });
router.use('/admin/reseller-bonus', requireAdmin, requirePermission('resellers.manage'));
router.use('/admin/reseller-center', requireAdmin, requirePermission('resellers.manage'));
router.use('/admin/partner-quality', requireAdmin, requirePermission('resellers.manage'));
const write = (handler) => [requireCsrf, asyncHandler(handler)];

router.get('/admin/reseller-center', asyncHandler(async (req, res) => {
  if (env.db.client !== 'mysql') return res.status(503).render('admin/error', { message: 'Reseller Center requires MySQL.' });
  res.render('admin/reseller-center', { overview: await require('../repositories/resellerCenterRepository').getOverview() });
}));

router.get('/admin/reseller-commerce', asyncHandler(async (req, res) => {
  if (env.db.client !== 'mysql') return res.status(503).render('admin/error', { message: 'Reseller commerce administration requires MySQL.' });
  const settings = await repo.getCommerceSettings();
  const releaseDays = await settlementRepo.releaseWaitDays(settings.return_window_days);
  const [regFee, regFeeStatuses] = await Promise.all([regFeeRepo.getRegFeeSettings(), regFeeRepo.listRegFeeStatuses()]);
  const [products, resellers, subOrders, codShipments, wallets, settlements, withdrawals, audit, ownEarnings] = await Promise.all([
    repo.listProducts({ search: String(req.query.product || '').slice(0, 80) }), repo.listResellers(),
    repo.listVendorSubOrders(), repo.listCodShipments(), repo.getWalletSummary(),
    repo.previewMaturedSettlements(releaseDays), repo.listWithdrawalRequests(),
    repo.listAuditTrail({ orderId: req.query.orderId || '', resellerId: req.query.resellerId || '', reference: req.query.reference || '' }),
    settlementRepo.listOwnProductResellerEarnings({ returnWindowDays: releaseDays }),
  ]);
  res.render('admin/reseller-commerce', { title: 'Reseller Commerce Operations', regFee, regFeeStatuses, settings, releaseDays, products, resellers, subOrders, codShipments, wallets, settlements, withdrawals, audit, ownEarnings,
    query: req.query });
}));

router.get('/admin/partner-quality', asyncHandler(async (req, res) => {
  if (env.db.client !== 'mysql') return res.status(503).render('admin/error', { message: 'Quality reports require MySQL.' });
  const mysql = require('../db/mysqlPool');
  const quality = require('../services/partnerQualityService');
  const db = mysql.createQueryClient(mysql.getPool());
  await quality.refreshFlags(db);
  const [flags, board] = await Promise.all([quality.listFlags(db), quality.allQuality(db)]);
  res.render('admin/partner-quality', { flags, board, limit: quality.RETURN_LIMIT });
}));
router.post('/admin/partner-quality/:id/decide', ...write(async (req, res) => {
  const mysql = require('../db/mysqlPool');
  const quality = require('../services/partnerQualityService');
  const db = mysql.createQueryClient(mysql.getPool());
  const ok = await quality.decideFlag(db, Number(req.params.id), String(req.body.decision || ''), req.body.note, actor(req).id);
  const en = req.locale === 'en';
  req.session.flash = { type: ok ? 'success' : 'danger', message: ok ? (en ? 'Saved. The bonus follows your decision at the next cycle.' : 'সেভ হয়েছে। পরের বোনাস চক্রে আপনার সিদ্ধান্ত অনুযায়ী বোনাস চলবে।') : (en ? 'Flag not found.' : 'ফ্ল্যাগ পাওয়া যায়নি।') };
  res.redirect('/admin/partner-quality');
}));

router.post('/admin/reseller-commerce/settings', ...write(async (req, res) => {
  await repo.updateCommerceSettings(req.body, actor(req));
  req.session.flash = { type: 'success', message: req.locale === 'en' ? 'Reseller pricing settings saved.' : 'রিসেলার দামের সেটিং সেভ হয়েছে।' }; res.redirect('/admin/reseller-commerce#pricing');
}));
router.post('/admin/reseller-commerce/reg-fee', ...write(async (req, res) => {
  await regFeeRepo.saveRegFeeSettings(req.body, actor(req));
  req.session.flash = { type: 'success', message: req.locale === 'en' ? 'Registration fee setting saved.' : 'রেজিস্ট্রেশন ফি-র সেটিং সেভ হয়েছে।' }; res.redirect('/admin/reseller-commerce#partners');
}));
router.post('/admin/reseller-commerce/resellers/:id/reg-fee', ...write(async (req, res) => {
  await regFeeRepo.decideRegFee(req.params.id, req.body.action, actor(req));
  req.session.flash = { type: 'success', message: req.locale === 'en' ? 'Registration fee updated.' : 'রেজিস্ট্রেশন ফি আপডেট হয়েছে।' }; res.redirect('/admin/reseller-commerce#partners');
}));
router.post('/admin/reseller-commerce/products/:id/eligibility', ...write(async (req, res) => {
  await repo.setProductEligibility(req.params.id, req.body, actor(req));
  req.session.flash = { type: 'success', message: req.locale === 'en' ? 'Product eligibility updated.' : 'পণ্যের রিসেলার নিয়ম আপডেট হয়েছে।' }; res.redirect('/admin/reseller-commerce#pricing');
}));
router.post('/admin/reseller-commerce/resellers/:id/status', ...write(async (req, res) => {
  await repo.setResellerStatus(req.params.id, req.body.action, actor(req));
  req.session.flash = { type: 'success', message: req.locale === 'en' ? 'Reseller status updated.' : 'রিসেলারের অবস্থা আপডেট হয়েছে।' }; res.redirect('/admin/reseller-commerce#partners');
}));
// Branding review: the form is multipart so the admin can upload the logo file directly.
// Multer parses the body first, so the CSRF token is checked after it and an unused upload is removed on any failure.
const brandingUpload = require('../middleware/upload');
const dropLogoFile = (req) => { if (req.file && req.file.path) brandingUpload.safeUnlink(req.file.path); };
router.post('/admin/reseller-commerce/resellers/:id/branding', brandingUpload.single('logo_file'),
  (req, res, next) => requireCsrf(req, res, (error) => { if (error) dropLogoFile(req); next(error); }),
  (req, res, next) => (req.file ? brandingUpload.requireRealImage(req, res, (error) => { if (error) dropLogoFile(req); next(error); }) : next()),
  asyncHandler(async (req, res) => {
    const logoUrl = req.file ? `/uploads/custom/${req.file.filename}` : String(req.body.logo_url || '').trim();
    try {
      await repo.reviewBranding(req.params.id, { action: req.body.action, shopName: req.body.shop_name, logoUrl, note: req.body.note }, actor(req));
    } catch (error) { dropLogoFile(req); throw error; }
    req.session.flash = { type: 'success', message: req.locale === 'en' ? 'Co-branding review saved.' : 'কো-ব্র্যান্ডিং সিদ্ধান্ত সেভ হয়েছে।' }; res.redirect('/admin/reseller-commerce#partners');
  }));
router.post('/admin/reseller-commerce/settlements/release-matured', ...write(async (req, res) => {
  const settings = await repo.getCommerceSettings();
  const result = await settlementRepo.processMaturedSettlements({ returnWindowDays: await settlementRepo.releaseWaitDays(settings.return_window_days), actor: actor(req) });
  try { await require('../repositories/resellerBonusRepository').runCycle({ actor: actor(req) }); } catch (_bonusError) { /* bonuses are retried on the next release */ }
  req.session.flash = { type: 'success', message: req.locale === 'en'
    ? `Released ${result.releasedCount} matured sub-orders (${result.maturedCount} eligible) and ${result.ownOrderReleasedCount} own-product reseller earnings.`
    : `টাকা ছাড় হয়েছে: ভেন্ডর সাব-অর্ডার ${result.releasedCount}টি (যোগ্য ছিল ${result.maturedCount}টি), রিসেলারের নিজস্ব পণ্যের আয় ${result.ownOrderReleasedCount}টি।` };
  res.redirect('/admin/reseller-commerce#wallets');
}));
router.post('/admin/reseller-commerce/reseller-orders/:id/confirm-payment', ...write(async (req, res) => {
  try {
    await settlementRepo.confirmResellerOrderPayment({ orderId: req.params.id, reference: req.body.reference, actor: actor(req) });
    req.session.flash = { type: 'success', message: req.locale === 'en' ? 'Money received was recorded for the reseller order.' : 'রিসেলার অর্ডারের টাকা পাওয়া রেকর্ড হয়েছে।' };
  } catch (error) {
    if (!error.statusCode || error.statusCode >= 500) throw error;
    req.session.flash = { type: 'error', message: error.message };
  }
  res.redirect('/admin/reseller-commerce#wallets');
}));
router.post('/admin/reseller-commerce/withdrawals/:type/:id', ...write(async (req, res) => {
  await repo.decideWithdrawal({ partnerType: req.params.type, requestId: req.params.id, decision: req.body.decision, reason: req.body.reason }, actor(req));
  req.session.flash = { type: 'success', message: req.locale === 'en' ? 'Withdrawal decision recorded.' : 'টাকা তোলার সিদ্ধান্ত সংরক্ষণ হয়েছে।' }; res.redirect('/admin/reseller-commerce#wallets');
}));

router.get('/admin/reseller-bonus', asyncHandler(async (req, res) => {
  if (env.db.client !== 'mysql') return res.status(503).render('admin/error', { message: 'Reseller bonuses require MySQL.' });
  const overview = await require('../repositories/resellerBonusRepository').adminOverview();
  const flash = req.session.flash || null; delete req.session.flash;
  res.render('admin/reseller-bonus', { ...overview, flash, levelNames: require('../repositories/resellerBonusRepository').LEVEL_NAMES });
}));
router.post('/admin/reseller-bonus/settings', ...write(async (req, res) => {
  try {
    await require('../repositories/resellerBonusRepository').saveConfig(req.body, actor(req));
    req.session.flash = { type: 'success', message: 'বোনাস সেটিংস সেভ হয়েছে।' };
  } catch (error) {
    if (!error.statusCode || error.statusCode >= 500) throw error;
    req.session.flash = { type: 'error', message: error.message };
  }
  res.redirect('/admin/reseller-bonus');
}));
router.post('/admin/reseller-bonus/run', ...write(async (req, res) => {
  const r = await require('../repositories/resellerBonusRepository').runCycle({ actor: actor(req) });
  req.session.flash = { type: 'success', message: r.skipped ? 'বোনাস বন্ধ আছে, তাই কিছু দেওয়া হয়নি।' : `বোনাস দেওয়া হয়েছে ${r.paid}টি (মোট ৳${(r.paidPaisa / 100).toFixed(2)}), ফেরত নেওয়া ${r.reversed}টি।` };
  res.redirect('/admin/reseller-bonus');
}));

module.exports = router;
