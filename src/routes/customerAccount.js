'use strict';
const express = require('express');
const bcrypt = require('bcryptjs');
const { asyncHandler } = require('../utils/asyncHandler');
const { safeReferrer } = require('../utils/urlSecurity');
const { createRateLimiter, createLoginRateLimiters } = require('../middleware/rateLimit');
const { registerIpCeiling } = require('../middleware/publicSubmitGuard');
const { requireCustomer } = require('../middleware/auth');
const { requireCsrf } = require('../middleware/csrf');
const customers = require('../repositories/customerRepository');
const privacy = require('../repositories/privacyRepository');
const customerRecoveryService = require('../services/customerRecoveryService');
const { env } = require('../config/env');
const { ValidationError, ConflictError } = require('../utils/errors');
const { formatBdt } = require('../utils/money');
const { localizeError } = require('../utils/bnErrors');
const d7 = require('../repositories/d7Repository');
const upload = require('../middleware/upload');
const customerReturnEvidence = require('../middleware/customerReturnEvidence');
const fs = require('node:fs');
const path = require('node:path');
const phase08 = require('../repositories/phase08Repository');
const { privacyRequestReference } = require('../utils/privacyReference');
const social = require('../repositories/customerSocialRepository');
const socialLogin = require('../services/socialLoginService');
const { logger } = require('../utils/logger');
const router = express.Router();
const socialLimiter = createRateLimiter({ keyPrefix: 'customer-social-login', windowMs: 15 * 60 * 1000, max: 40 });
const customerLoginLimiters = createLoginRateLimiters({ keyPrefix: 'customer-login', identifierFields: ['phone'], windowMs: 15 * 60 * 1000, maxPerIp: 2000, maxPerIpAccount: 10 });
const registerLimiter = createRateLimiter({ keyPrefix: 'customer-register', windowMs: 60 * 60 * 1000, max: 5 });
const isEn = (req) => req.locale === 'en';
const { orderStatusLabel: statusLabel, paymentMethodLabel, paymentStatusLabel } = require('../utils/orderLabels');
function formPage(req, res, title, error = '', extras = {}) { return res.status(error ? 400 : 200).render('customer/account-form', { title, error: error ? localizeError(error, req.locale) : '', isEn: isEn(req), customer: req.session.customerUser || null, socialProviders: socialLogin.readyProviders(res.locals.siteSettings || {}), ...extras }); }
async function signInCustomer(req, customer) {
  const guestCart = Array.isArray(req.session.cart) ? req.session.cart : [];
  const cartUnselected = req.session.cartUnselected || [];
  const locale = req.session.locale;
  await new Promise((resolve, reject) => req.session.regenerate((err) => err ? reject(err) : resolve()));
  req.session.customerUser = customer;
  delete req.session.socialFlow;
  if (locale) req.session.locale = locale;
  req.session.cartUnselected = cartUnselected;
  const consentState = env.db.client === 'mysql' ? await privacy.listConsents(customer.id) : [];
  const analyticsConsent = consentState.find((item) => item.consent_key === 'analytics');
  req.session.analyticsConsent = Number(analyticsConsent?.granted) === 1;
  req.session.analyticsConsentChoice = req.session.analyticsConsent ? 'accepted' : 'rejected';
  await customers.mergeCart(customer.id, guestCart);
  req.session.cart = await customers.listCart(customer.id, req.locale);
}
function evidenceDate(value, locale) { return dateLabel(value, locale); }
function auditEvidence(req) { return { ip: req.ip || '', userAgent: req.get('user-agent') || '' }; }
// ─── Google / Facebook sign-in ───
router.get('/auth/:provider/start', socialLimiter, asyncHandler(async (req, res, next) => {
  const config = socialLogin.readConfig(req.params.provider, res.locals.siteSettings || {});
  if (!config?.ready) return next();
  if (req.session.customerUser?.id) return res.redirect('/customer/account');
  const { flow, url } = socialLogin.begin(config);
  // Only a known page may be named, so the link can never send anyone to another site.
  if (req.query.next === 'checkout') flow.next = 'checkout';
  req.session.socialFlow = flow;
  return res.redirect(url);
}));
router.get('/auth/:provider/callback', socialLimiter, asyncHandler(async (req, res, next) => {
  const config = socialLogin.readConfig(req.params.provider, res.locals.siteSettings || {});
  if (!config?.ready) return next();
  if (req.session.customerUser?.id) return res.redirect('/customer/account');
  const flow = req.session.socialFlow;
  delete req.session.socialFlow;
  const failed = () => {
    req.flash('error', isEn(req) ? `${config.label} sign-in did not finish. Try again, or use your phone number and password.` : `${config.label} দিয়ে লগইন সম্পন্ন হয়নি। আবার চেষ্টা করুন, অথবা ফোন নম্বর ও পাসওয়ার্ড দিন।`);
    return res.redirect('/customer/login');
  };
  if (!socialLogin.stateMatches(flow, config.provider, req.query.state) || req.query.error) return failed();
  let identity;
  try {
    identity = await socialLogin.identify(config, req.query.code, flow);
  } catch (error) {
    logger.warn('Social sign-in failed', { provider: config.provider, message: String(error.message).slice(0, 160) });
    return failed();
  }
  // One click: a known sign-in opens its account, a new one gets an account made for it.
  // An email address is never used to open an account that already exists.
  let customer = await social.findCustomer(config.provider, identity.id);
  const isNew = !customer;
  if (isNew) {
    try {
      customer = await social.createAccount(config.provider, identity, auditEvidence(req));
    } catch (error) {
      if (!error.statusCode || error.statusCode >= 500) throw error;
      return failed();
    }
  }
  const destination = flow.next === 'checkout' ? '/customer/checkout' : '/customer/account';
  await signInCustomer(req, customer);
  if (isNew) req.flash('success', isEn(req) ? `Welcome! Your account is ready. Next time, just tap ${config.label}.` : `স্বাগতম! আপনার অ্যাকাউন্ট তৈরি হয়েছে। পরেরবার শুধু ${config.label} বাটনে চাপ দিলেই হবে।`);
  return res.redirect(destination);
}));
// A new Google or Facebook account whose owner already had one: the old password proves it.
router.post('/customer/account/social/join', requireCustomer, ...customerLoginLimiters, requireCsrf, asyncHandler(async (req, res) => {
  const current = req.session.customerUser.id;
  const back = (message) => { req.flash('error', message); return res.redirect('/customer/account#join-account'); };
  let older = null;
  try { older = await customers.authenticateCustomer(req.body.phone, req.body.password); } catch (err) { if (err.code !== 'VALIDATION_ERROR') throw err; }
  if (!older) return back(isEn(req) ? 'Phone or password is incorrect.' : 'ফোন নম্বর অথবা পাসওয়ার্ড সঠিক নয়।');
  try {
    await social.joinOlderAccount(current, older.id, auditEvidence(req));
  } catch (error) {
    if (!error.statusCode || error.statusCode >= 500) throw error;
    return back(error.message);
  }
  req.session.cartUnselected = req.session.cartUnselected || [];
  await signInCustomer(req, older);
  req.flash('success', isEn(req) ? 'Joined. Your older account is open, and one tap will open it from now on.' : 'যুক্ত হয়েছে। আপনার পুরোনো অ্যাকাউন্ট খুলেছে, এখন থেকে এক চাপেই এটি খুলবে।');
  return res.redirect('/customer/account');
}));
router.post('/customer/account/social/unlink', requireCustomer, requireCsrf, asyncHandler(async (req, res) => {
  if (await social.unlink(req.session.customerUser.id, String(req.body.provider || ''), auditEvidence(req))) {
    req.flash('success', isEn(req) ? 'That sign-in was removed. Use your phone number and password.' : 'লগইন সংযোগটি সরানো হয়েছে। ফোন নম্বর ও পাসওয়ার্ড দিয়ে লগইন করবেন।');
  }
  return res.redirect('/customer/account');
}));
router.get('/data-deletion', (req, res) => res.render('store/data-deletion', { title: isEn(req) ? 'How to delete your data' : 'আপনার তথ্য কীভাবে মুছবেন', isEn: isEn(req) }));
router.get('/customer/register', asyncHandler(async (req, res) => {
  const policy = env.db.client === 'mysql' ? await privacy.getCurrentPolicy(req.locale) : { version: 'legacy' };
  return formPage(req, res, isEn(req) ? 'Create account' : 'অ্যাকাউন্ট তৈরি করুন', '', { policyVersion: policy.version });
}));
router.post('/customer/register', registerLimiter, registerIpCeiling, requireCsrf, asyncHandler(async (req, res) => {
  if (req.body.privacy_notice_acknowledged !== 'yes' || !req.body.privacy_policy_version) {
    const policy = await privacy.getCurrentPolicy(req.locale);
    return formPage(req, res, isEn(req) ? 'Create account' : 'অ্যাকাউন্ট তৈরি করুন', isEn(req) ? 'Review and acknowledge the privacy notice to continue.' : 'চালিয়ে যেতে গোপনীয়তা নীতিটি পড়ে সম্মতি নিশ্চিত করুন।', { policyVersion: policy.version });
  }
  const guestCart = Array.isArray(req.session.cart) ? req.session.cart : [];
  const cartUnselected = req.session.cartUnselected || [];
  const title = isEn(req) ? 'Create account' : 'অ্যাকাউন্ট তৈরি করুন';
  let account;
  try {
    account = await customers.registerCustomer({ ...req.body, policyVersion: req.body.privacy_policy_version, evidence: { ip: req.ip || '', userAgent: req.get('user-agent') || '' } });
  } catch (err) {
    if (!(err instanceof ValidationError)) throw err;
    return formPage(req, res, title, err.message, { policyVersion: req.body.privacy_policy_version });
  }
  try {
    const refCode = req.session.referralCode || req.cookies?.mrtumi_ref;
    if (refCode && env.db.client === 'mysql') await require('../services/customerReferralService').attachReferral({ code: refCode, customerId: account.id, phone: account.phone, ip: req.ip || '' });
  } catch (_refErr) { /* a referral problem must never block sign-up */ }
  await new Promise((resolve, reject) => req.session.regenerate((err) => err ? reject(err) : resolve()));
  req.session.customerUser = account;
  req.session.cartUnselected = cartUnselected;
  req.session.analyticsConsent = false;
  req.session.analyticsConsentChoice = '';
  await customers.mergeCart(account.id, guestCart);
  req.session.cart = await customers.listCart(account.id, req.locale);
  return res.redirect('/customer/account');
}));
router.get('/customer/login', (req, res) => {
  // A signed-in customer is never asked to sign in again.
  if (req.session?.customerUser?.id) return res.redirect('/customer/account');
  return formPage(req, res, isEn(req) ? 'Customer login' : 'কাস্টমার লগইন');
});
router.post('/customer/login', ...customerLoginLimiters, requireCsrf, asyncHandler(async (req, res) => {
  let customer = null;
  try { customer = await customers.authenticateCustomer(req.body.phone, req.body.password); } catch (err) { if (err.code !== 'VALIDATION_ERROR') throw err; }
  if (!customer) return formPage(req, res, isEn(req) ? 'Customer login' : 'কাস্টমার লগইন', isEn(req) ? 'Phone or password is incorrect.' : 'ফোন নম্বর অথবা পাসওয়ার্ড সঠিক নয়।');
  await signInCustomer(req, customer);
  return res.redirect('/customer/account');
}));
router.post('/customer/logout', requireCsrf, asyncHandler(async (req, res) => {
  await new Promise((resolve, reject) => req.session.destroy((error) => error ? reject(error) : resolve()));
  res.clearCookie('mrtumi_sid', { path: '/', httpOnly: true, sameSite: 'lax', secure: env.isProduction });
  return res.redirect('/customer/login');
}));
const walletUsedFor = (orderId) => (require('../config/env').env.db.client === 'mysql'
  ? require('../services/customerWalletService').getOrderWalletUsedPaisa(orderId) : Promise.resolve(0));
function moneyLabel(paisa, locale) {
  const value = Number(paisa);
  if (!Number.isSafeInteger(value) || value < 0) return locale === 'en' ? 'Unavailable' : 'উপলভ্য নয়';
  return formatBdt(value, { locale });
}
function dateLabel(value, locale) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return String(value || '');
  return new Intl.DateTimeFormat(locale === 'en' ? 'en-BD' : 'bn-BD', { timeZone: 'Asia/Dhaka', dateStyle: 'medium', timeStyle: 'short' }).format(date);
}
router.post('/customer/account/profile', requireCustomer, requireCsrf, asyncHandler(async (req, res) => {
  await customers.updateProfile(req.session.customerUser.id, req.body, auditEvidence(req));
  req.flash('success', isEn(req) ? 'Your profile was updated.' : 'আপনার প্রোফাইল আপডেট হয়েছে।');
  return res.redirect('/customer/account');
}));
router.post('/customer/account/password', requireCustomer, requireCsrf, asyncHandler(async (req, res) => {
  if (req.body.new_password !== req.body.confirm_password) throw new ValidationError(isEn(req) ? 'New password confirmation does not match.' : 'নতুন পাসওয়ার্ড নিশ্চিতকরণ মেলেনি।');
  await customers.changePassword(req.session.customerUser.id, req.body, req.sessionID, auditEvidence(req));
  req.flash('success', isEn(req) ? 'Password changed. Other signed-in sessions were revoked.' : 'পাসওয়ার্ড পরিবর্তিত হয়েছে। অন্য সক্রিয় সেশন বন্ধ করা হয়েছে।');
  return res.redirect('/customer/account');
}));

router.get('/customer/account', requireCustomer, asyncHandler(async (req, res) => {
  const id = req.session.customerUser.id;
  const [profile, addresses, consents, consentHistory, requests, acceptances, consentOptions] = await Promise.all([
    customers.getProfile(id), customers.listAddresses(id), privacy.listConsents(id), privacy.listConsentHistory(id), privacy.listCustomerRequests(id), privacy.listPolicyAcceptances(id), privacy.getEnabledConsentOptions(req.locale),
  ]);
  const mysqlMode = env.db.client === 'mysql';
  const needsPassword = mysqlMode && Boolean(await customers.getPasswordlessAccount(id));
  if (!needsPassword) delete req.session.customerNeedsPassword; else req.session.customerNeedsPassword = true;
  res.locals.customerNeedsPassword = needsPassword;
  const policy = needsPassword ? await privacy.getCurrentPolicy(req.locale) : null;
  // The first visit after a first order also confirms that order (and fires the purchase pixel once).
  let welcome = null;
  let welcomeItems = [];
  if (req.session.welcomeInvoice) {
    const welcomeResult = await require('../repositories/checkoutRepository').getOrderForSuccess(req.session.welcomeInvoice);
    welcome = welcomeResult?.order || null;
    welcomeItems = welcomeResult?.items || [];
    delete req.session.welcomeInvoice;
  }
  const walletBalancePaisa = mysqlMode ? await require('../services/customerWalletService').getBalancePaisa(id) : 0;
  const walletDuePaisa = mysqlMode ? await require('../repositories/partnerDuesRepository').getDuePaisa('customer', id) : 0;
  const referralProgress = mysqlMode ? await require('../services/customerReferralService').getRefereeProgress(id).catch(() => null) : null;
  const blogMember = mysqlMode ? await require('../repositories/blogCommunityRepository').membership(id) : null;
  // A tracking problem must never break the account page.
  const latestOrder = mysqlMode
    ? (await require('../services/customerOrderTracking').listTrackedOrders(id, { locale: req.locale, limit: 1 }).catch(() => []))[0] || null
    : null;
  const socialLinks = await social.listForCustomer(id);
  const socialOnly = Boolean(profile.socialOnly);
  const canJoinAccount = socialOnly && await social.canJoinOlderAccount(id);
  return res.render('customer/account', { referralProgress, socialLinks, socialOnly, canJoinAccount, latestOrder, blogMember, walletBalancePaisa, walletDuePaisa, profile, addresses, consents, consentHistory, requests, acceptances, consentOptions, needsPassword, welcome, welcomeItems, policyVersion: policy?.version || '', isEn: isEn(req) });
}));

router.post('/customer/account/set-password', requireCustomer, requireCsrf, asyncHandler(async (req, res) => {
  const english = isEn(req);
  if (req.body.privacy_notice_acknowledged !== 'yes' || !req.body.privacy_policy_version) {
    req.flash('error', english ? 'Accept the privacy notice to set your password.' : 'পাসওয়ার্ড দিতে গোপনীয়তা নীতিতে সম্মতি দিন।');
    return res.redirect('/customer/account#set-password');
  }
  let account;
  try {
    account = await customers.setInitialPassword(req.session.customerUser.id, { password: req.body.password, confirmation: req.body.password_confirmation, policyVersion: req.body.privacy_policy_version, evidence: auditEvidence(req) });
  } catch (error) {
    if (!error.statusCode || error.statusCode >= 500) throw error;
    req.flash('error', error.message);
    return res.redirect('/customer/account#set-password');
  }
  const locale = req.session.locale;
  const cart = req.session.cart;
  const cartUnselected = req.session.cartUnselected || [];
  await new Promise((resolve, reject) => req.session.regenerate((err) => (err ? reject(err) : resolve())));
  Object.assign(req.session, { customerUser: account, locale, cart: cart || [], cartUnselected });
  req.flash('success', english ? 'Password saved. Next time, sign in with your mobile number and this password.' : 'পাসওয়ার্ড সংরক্ষণ হয়েছে। পরের বার মোবাইল নম্বর ও এই পাসওয়ার্ড দিয়ে লগইন করবেন।');
  return res.redirect('/customer/account');
}));

router.get('/customer/account/referrals', requireCustomer, asyncHandler(async (req, res) => {
  const referralService = require('../services/referralService');
  const baseUrl = `${req.protocol}://${req.get('host')}`;
  const referralStats = await referralService.getCustomerWalletAndReferralStats(req.session.customerUser.id, baseUrl);
  return res.render('customer/referral', {
    referralStats,
    isEn: isEn(req),
    customer: req.session.customerUser || null,
  });
}));

router.get('/privacy-policy', asyncHandler(async (req, res) => {
  if (env.db.client !== 'mysql') return res.redirect('/page/privacy-policy');
  const policy = await privacy.getCurrentPolicy(req.locale);
  return res.render('store/privacy-policy', { policy, isEn: isEn(req) });
}));

router.get('/customer/account/privacy/data', requireCustomer, asyncHandler(async (req, res) => {
  const id = req.session.customerUser.id;
  const [profile, addresses, history, acceptances, consents, requests] = await Promise.all([
    customers.getProfile(id), customers.listAddresses(id), customers.listOrders(id, req.query.page || 1), privacy.listPolicyAcceptances(id), privacy.listConsentHistory(id), privacy.listCustomerRequests(id),
  ]);
  return res.json({ data: { profile, addresses, order_history: history, policy_acceptances: acceptances, consent_history: consents, privacy_requests: requests } });
}));

router.get('/customer/account/privacy-requests', requireCustomer, asyncHandler(async (req, res) => {
  const [requests, options, consents, history, acceptances, policy] = await Promise.all([
    privacy.listCustomerRequests(req.session.customerUser.id), privacy.getEnabledConsentOptions(req.locale), privacy.listConsents(req.session.customerUser.id), privacy.listConsentHistory(req.session.customerUser.id), privacy.listPolicyAcceptances(req.session.customerUser.id), privacy.getCurrentPolicy(req.locale),
  ]);
  return res.render('customer/privacy-requests', { requests, options, consents, history, acceptances, policy, isEn: isEn(req) });
}));

router.post('/customer/account/privacy-requests', requireCustomer, requireCsrf, asyncHandler(async (req, res) => {
  const requestedData = Object.fromEntries(Object.entries({ name: req.body.correct_name, email: req.body.correct_email, phone: req.body.correct_phone }).filter(([, value]) => typeof value === 'string' && value.trim()));
  const requestId = await privacy.createPrivacyRequest(req.session.customerUser.id, { request_type: req.body.request_type, customer_message: req.body.customer_message, consent_key: req.body.consent_key, requested_data: requestedData }, { ip: req.ip || '', userAgent: req.get('user-agent') || '' });
  const reference = privacyRequestReference(requestId);
  req.flash('success', isEn(req) ? `Request received. Your Request ID is ${reference}.` : `অনুরোধ জমা হয়েছে। আপনার Request ID: ${reference}`);
  return res.redirect('/customer/account/privacy-requests#request-center');
}));

router.post('/customer/account/privacy-requests/:id/cancel', requireCustomer, requireCsrf, asyncHandler(async (req, res) => {
  await privacy.cancelCustomerRequest(req.session.customerUser.id, req.params.id, { ip: req.ip || '', userAgent: req.get('user-agent') || '' });
  return res.redirect('/customer/account/privacy-requests');
}));

router.post('/customer/account/privacy/accept-policy', requireCustomer, requireCsrf, asyncHandler(async (req,res)=>{
  if(req.body.acknowledged!=='yes') throw new ValidationError('Policy acknowledgement is required.');
  await privacy.recordPolicyAcceptance(req.session.customerUser.id,String(req.body.policy_version||''),{ip:req.ip||'',userAgent:req.get('user-agent')||''},null,'policy_update');
  return res.redirect('/customer/account/privacy-requests');
}));

router.post('/customer/account/privacy/consents', requireCustomer, requireCsrf, asyncHandler(async (req, res) => {
  const key=String(req.body.consent_key||''), action=String(req.body.action||'');
  await privacy.setConsent(req.session.customerUser.id,key,action,{ip:req.ip||'',userAgent:req.get('user-agent')||''});
  if(key==='analytics'){
    req.session.analyticsConsent=action==='grant';
    req.session.analyticsConsentChoice=action==='grant'?'accepted':'withdrawn';
    if(action!=='grant')delete req.session.analyticsAttribution;
  }
  return res.redirect('/customer/account/privacy-requests');
}));

const recoveryLimiter = createRateLimiter({ keyPrefix: 'customer-recovery', windowMs: 60 * 60 * 1000, max: 5 });
const resetLimiter = createRateLimiter({ keyPrefix: 'customer-recovery-reset', windowMs: 15 * 60 * 1000, max: 10 });

router.get('/customer/recovery', asyncHandler(async (req, res) => {
  const status = await customerRecoveryService.getRecoveryProviderStatus();
  const flashError = (res.locals.flash && res.locals.flash.type === 'error') ? res.locals.flash.message : '';
  return res.render('customer/recovery', {
    isEn: isEn(req),
    csrfToken: req.csrfToken ? req.csrfToken() : (res.locals.csrfToken || ''),
    status,
    submitted: req.query.submitted === '1',
    error: flashError || '',
    customer: req.session.customerUser || null,
  });
}));

router.post('/customer/recovery', recoveryLimiter, requireCsrf, asyncHandler(async (req, res) => {
  const status = await customerRecoveryService.getRecoveryProviderStatus();
  if (!status.enabled) {
    return res.status(503).render('customer/recovery', {
      isEn: isEn(req),
      csrfToken: req.csrfToken ? req.csrfToken() : (res.locals.csrfToken || ''),
      status,
      submitted: false,
      error: isEn(req) ? 'Account recovery is currently disabled.' : 'অ্যাকাউন্ট পুনরুদ্ধার বর্তমানে বন্ধ রয়েছে।',
      customer: req.session.customerUser || null,
    });
  }

  const channel = String(req.body.channel || 'phone').toLowerCase();
  const identifier = String(req.body.identifier || '').trim();

  // Issue recovery through customerRepository
  // Anti-enumeration: Returns accepted: true regardless of whether the account exists
  await customers.issueCustomerRecovery(
    identifier,
    channel,
    customerRecoveryService.deliverRecoveryMessage
  );

  // Remember the typed number so the code screen does not ask for it again.
  if (channel === 'phone') {
    try { req.session.recoveryPhone = customers.normalizeBdPhone(identifier); } catch (_error) { delete req.session.recoveryPhone; }
  }

  return res.redirect('/customer/recovery?submitted=1');
}));

router.get('/customer/recovery/reset', (req, res) => {
  // Defense-in-depth: if token was passed in query parameter, sanitize to session and redirect
  // so the token is NEVER exposed in the URL bar, browser history, or server access logs!
  if (req.query.token) {
    req.session.pendingRecoveryToken = String(req.query.token).trim();
    return res.redirect('/customer/recovery/reset');
  }

  const prefilledToken = req.session.pendingRecoveryToken || '';
  delete req.session.pendingRecoveryToken;
  const flashError = (res.locals.flash && res.locals.flash.type === 'error') ? res.locals.flash.message : '';

  return res.render('customer/recovery-reset', {
    isEn: isEn(req),
    csrfToken: req.csrfToken ? req.csrfToken() : (res.locals.csrfToken || ''),
    prefilledToken,
    prefilledPhone: prefilledToken ? '' : (req.session.recoveryPhone || ''),
    error: flashError || '',
    customer: req.session.customerUser || null,
  });
});

router.post('/customer/recovery/reset', resetLimiter, requireCsrf, asyncHandler(async (req, res) => {
  const token = String(req.body.recovery_token || '').trim();
  const password = String(req.body.password || '');
  const confirmPassword = String(req.body.confirm_password || '');
  const phone = String(req.body.phone || '').trim().slice(0, 20);
  const isSmsCode = /^\d{6}$/.test(token);
  res.locals.prefilledPhone = phone;

  if (!token) {
    return res.status(400).render('customer/recovery-reset', {
      isEn: isEn(req),
      csrfToken: req.csrfToken ? req.csrfToken() : (res.locals.csrfToken || ''),
      prefilledToken: '',
      error: isEn(req) ? 'Recovery code is required.' : 'রিকভারি কোড প্রদান করা আবশ্যক।',
      customer: req.session.customerUser || null,
    });
  }

  if (password.length < 10 || password.length > 72) {
    return res.status(400).render('customer/recovery-reset', {
      isEn: isEn(req),
      csrfToken: req.csrfToken ? req.csrfToken() : (res.locals.csrfToken || ''),
      prefilledToken: token,
      error: isEn(req) ? 'Password must contain 10–72 characters.' : 'পাসওয়ার্ড অবশ্যই ১০ থেকে ৭২ অক্ষরের মধ্যে হতে হবে।',
      customer: req.session.customerUser || null,
    });
  }

  if (password !== confirmPassword) {
    return res.status(400).render('customer/recovery-reset', {
      isEn: isEn(req),
      csrfToken: req.csrfToken ? req.csrfToken() : (res.locals.csrfToken || ''),
      prefilledToken: token,
      error: isEn(req) ? 'Passwords do not match.' : 'পাসওয়ার্ড দুটি মেলেনি।',
      customer: req.session.customerUser || null,
    });
  }

  if (isSmsCode && !phone) {
    return res.status(400).render('customer/recovery-reset', {
      isEn: isEn(req),
      csrfToken: req.csrfToken ? req.csrfToken() : (res.locals.csrfToken || ''),
      prefilledToken: token,
      error: isEn(req) ? 'Enter the mobile number that received the 6-digit code.' : '৬ সংখ্যার কোডটি যে মোবাইল নম্বরে এসেছে সেটি লিখুন।',
      customer: req.session.customerUser || null,
    });
  }

  try {
    if (isSmsCode) await customers.consumeCustomerPhoneOtp(phone, token, password);
    else await customers.consumeCustomerRecoveryToken(token, password);
  } catch (err) {
    if (err instanceof ValidationError) {
      const locked = /^Too many wrong codes/.test(err.message);
      return res.status(400).render('customer/recovery-reset', {
        isEn: isEn(req),
        csrfToken: req.csrfToken ? req.csrfToken() : (res.locals.csrfToken || ''),
        prefilledToken: '',
        error: locked
          ? (isEn(req) ? err.message : 'অনেকবার ভুল কোড দেওয়া হয়েছে। এক ঘণ্টা পর নতুন কোড নিন।')
          : (isEn(req) ? 'Recovery code is invalid, expired, or already used.' : 'রিকভারি কোডটি সঠিক নয়, মেয়াদোত্তীর্ণ বা ইতিমধ্যে ব্যবহৃত হয়েছে।'),
        customer: req.session.customerUser || null,
      });
    }
    throw err;
  }

  await new Promise((resolve, reject) => req.session.regenerate((err) => err ? reject(err) : resolve()));
  req.flash('success', isEn(req) ? 'Password reset successfully. Please log in with your new password.' : 'পাসওয়ার্ড সফলভাবে পরিবর্তন করা হয়েছে। নতুন পাসওয়ার্ড দিয়ে লগইন করুন।');
  return res.redirect('/customer/login');
}));
router.get('/customer/account/orders', requireCustomer, asyncHandler(async (req, res) => {
  const history = await customers.listOrders(req.session.customerUser.id, req.query.page || 1);
  const orders = history.orders.map((order) => ({ ...order, totalLabel: moneyLabel(order.total_paisa, req.locale), dateLabel: dateLabel(order.created_at, req.locale), statusLabel: statusLabel(order.order_status, isEn(req)) }));
  return res.render('customer/orders', { ...history, orders, isEn: isEn(req) });
}));
router.get('/customer/account/orders/:id', requireCustomer, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.sendStatus(404);
  const details = await customers.getOrderSelfServiceDetails(req.session.customerUser.id, id);
  if (details.order.fulfilment_type === 'digital') return res.redirect(`/customer/digital/${id}`);
  const walletUsedPaisa = await walletUsedFor(id);
  const order = { ...details.order, walletUsedPaisa, walletLabel: moneyLabel(walletUsedPaisa, req.locale), statusLabel: statusLabel(details.order.order_status, isEn(req)), paymentMethodLabel: paymentMethodLabel(details.order.payment_method, isEn(req)), paymentStatusLabel: paymentStatusLabel(details.order.payment_status, isEn(req)), subtotalLabel: moneyLabel(details.order.subtotal_paisa, req.locale), discountLabel: moneyLabel(Math.max(0, Number(details.order.discount_paisa) - walletUsedPaisa), req.locale), shippingLabel: moneyLabel(details.order.shipping_paisa, req.locale), totalLabel: moneyLabel(details.order.total_paisa, req.locale), paidLabel: moneyLabel(details.order.paid_paisa || 0, req.locale), dateLabel: dateLabel(details.order.created_at, req.locale) };
  const items = details.items.map((item) => ({ ...item, unitPriceLabel: moneyLabel(item.unit_price_paisa, req.locale), lineTotalLabel: moneyLabel(item.line_total_paisa, req.locale) }));
  const tracking = details.tracking[0] || ((details.order.courier_code || details.order.courier_tracking_id) ? { courier_code: details.order.courier_code, tracking_code: details.order.courier_tracking_id, consignment_id: '', courier_status: '' } : null);
  const shipments = (details.shipments || []).map((shipment) => ({ ...shipment, deliveryStatusLabel: statusLabel(shipment.delivery_status, isEn(req)), bookingStatusLabel: shipment.booking_status ? statusLabel(shipment.booking_status, isEn(req)) : '', pickedUpLabel: shipment.picked_up_at ? dateLabel(shipment.picked_up_at, req.locale) : '', deliveredLabel: shipment.delivered_at ? dateLabel(shipment.delivered_at, req.locale) : '' }));
  const d7Settings = await d7.getSettings();
  let cancelStates = ['pending', 'confirmed', 'processing'];
  try { const parsed = JSON.parse(d7Settings.d7_cancel_states || JSON.stringify(cancelStates)); if (Array.isArray(parsed)) cancelStates = parsed; } catch (_error) { cancelStates = []; }
  const canCancel = cancelStates.includes(details.order.order_status) && details.cancellations.length === 0;
  const refunds = details.refunds.map((refund) => ({ ...refund, amountLabel: moneyLabel(refund.amount_paisa, req.locale), statusLabel: statusLabel(refund.status, isEn(req)), history: details.refundEvents.filter((event) => Number(event.refund_id) === Number(refund.id)).map((event) => ({ ...event, fromLabel: statusLabel(event.from_status, isEn(req)), toLabel: statusLabel(event.to_status, isEn(req)), dateLabel: evidenceDate(event.created_at, req.locale) })) }));
  const reservedRefundStates = new Set(['requested', 'pending', 'approved', 'processing', 'succeeded', 'completed']);
  const reservedRefundPaisa = details.refunds.filter((refund) => reservedRefundStates.has(String(refund.status))).reduce((sum, refund) => sum + Number(refund.amount_paisa || 0), 0);
  const holdback = await require('../repositories/returnLogisticsRepository').refundHoldbackTx(require('../db/mysqlPool').createQueryClient(require('../db/mysqlPool').getPool()), { id, order_status: details.order.order_status, shipping_paisa: details.order.shipping_paisa });
  const refundRemainingPaisa = Math.max(0, Number(details.order.paid_paisa || 0) - reservedRefundPaisa - holdback.totalPaisa);
  const holdbackNote = holdback.totalPaisa ? { delivery: moneyLabel(holdback.deliveryPaisa, req.locale), fee: holdback.feePaisa ? moneyLabel(holdback.feePaisa, req.locale) : '' } : null;
  // Only cash actually received (paid_paisa) can be refunded, whatever the payment method.
  const refundable = phase08.REFUNDABLE_ORDER_STATES.includes(details.order.order_status) && !details.order.reseller_id && refundRemainingPaisa > 0;
  const refundRequestKey = require('node:crypto').randomBytes(24).toString('hex');
  const returns = details.returns.map((item) => ({ ...item, costLabel: moneyLabel(item.pickup_cost_paisa || 0, req.locale), evidenceFiles: evidenceFilesOf(item.evidence_path), evidenceAvailable: evidenceFilesOf(item.evidence_path).length > 0, statusLabel: statusLabel(item.status, isEn(req)), dateLabel: evidenceDate(item.created_at, req.locale), history: details.returnEvents.filter((event) => Number(event.return_request_id) === Number(item.id) && !/^(item_|handback_)/.test(String(event.to_status))).map((event) => ({ ...event, fromLabel: statusLabel(event.from_status, isEn(req)), toLabel: statusLabel(event.to_status, isEn(req)), dateLabel: evidenceDate(event.created_at, req.locale) })) }));
  // Ownership was checked by getOrderSelfServiceDetails above.
  const parcels = await require('../services/courierTrackingService').safeOrderParcels(id, { locale: req.locale });
  const { reachedStep } = require('../services/customerOrderTracking');
  const orderStatus = String(details.order.order_status || '');
  const progress = { invoiceNo: order.invoice_no, createdAt: details.order.created_at, total: Number(details.order.total_paisa || 0) / 100, statusLabel: order.statusLabel, stopped: ['cancelled', 'failed', 'returned'].includes(orderStatus), step: reachedStep(orderStatus, parcels) };
  return res.render('customer/order-detail', { progress, parcels, order, items, statusHistory: details.statusHistory.map((event) => ({ ...event, statusLabel: statusLabel(event.to_status, isEn(req)), dateLabel: evidenceDate(event.created_at, req.locale) })), tracking, shipments, canCancel, cancellations: details.cancellations.map((item) => ({ ...item, statusLabel: statusLabel(item.status, isEn(req)), dateLabel: evidenceDate(item.created_at, req.locale) })), returns, refunds, refundRemainingPaisa, refundRemainingLabel: moneyLabel(refundRemainingPaisa, req.locale), refundable, refundRequestKey, holdbackNote, isEn: isEn(req) });
}));
router.get('/customer/account/orders/:id/invoice', requireCustomer, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.sendStatus(404);
  const { order: rawOrder, items: rawItems } = await customers.getOrderDetails(req.session.customerUser.id, id);
  const walletUsedPaisa = await walletUsedFor(id);
  const order = { ...rawOrder, walletUsedPaisa, walletLabel: moneyLabel(walletUsedPaisa, req.locale), dateLabel: dateLabel(rawOrder.created_at, req.locale), subtotalLabel: moneyLabel(rawOrder.subtotal_paisa, req.locale), discountLabel: moneyLabel(Math.max(0, Number(rawOrder.discount_paisa) - walletUsedPaisa), req.locale), shippingLabel: moneyLabel(rawOrder.shipping_paisa, req.locale), totalLabel: moneyLabel(rawOrder.total_paisa, req.locale) };
  const items = rawItems.map((item) => ({ ...item, unitPriceLabel: moneyLabel(item.unit_price_paisa, req.locale), lineTotalLabel: moneyLabel(item.line_total_paisa, req.locale) }));
  return res.render('customer/invoice', { order, items, isEn: isEn(req) });
}));
router.post('/customer/account/addresses', requireCustomer, requireCsrf, asyncHandler(async (req, res) => {
  await customers.saveAddress(req.session.customerUser.id, req.body, { ip:req.ip||'', userAgent:req.get('user-agent')||'' });
  return res.redirect('/customer/account');
}));
router.post('/customer/account/addresses/:id', requireCustomer, requireCsrf, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.sendStatus(404);
  await customers.updateAddress(req.session.customerUser.id, id, req.body, auditEvidence(req));
  req.flash('success', isEn(req) ? 'Address updated.' : 'ঠিকানা আপডেট হয়েছে।');
  return res.redirect('/customer/account');
}));
router.post('/customer/account/addresses/:id/default', requireCustomer, requireCsrf, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.sendStatus(404);
  await customers.setDefaultAddress(req.session.customerUser.id, id, auditEvidence(req));
  req.flash('success', isEn(req) ? 'Default address updated.' : 'ডিফল্ট ঠিকানা আপডেট হয়েছে।');
  return res.redirect('/customer/account');
}));
router.post('/customer/account/addresses/:id/delete', requireCustomer, requireCsrf, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.sendStatus(404);
  await customers.deleteAddress(req.session.customerUser.id, id, { ip:req.ip||'', userAgent:req.get('user-agent')||'' });
  return res.redirect('/customer/account');
}));

router.post('/customer/account/orders/:id/cancel', requireCustomer, requireCsrf, asyncHandler(async (req,res)=>{
  await d7.cancelOrder(req.params.id,req.session.customerUser.id,req.body.reason||'Customer requested cancellation',{ip:req.ip||'',userAgent:req.get('user-agent')||''});
  req.flash('success',isEn(req)?'Your pre-dispatch cancellation was recorded.':'ডিসপ্যাচের আগের বাতিলের অনুরোধ গ্রহণ করা হয়েছে।');
  return res.redirect(`/customer/account/orders/${encodeURIComponent(req.params.id)}`);
}));
// A return can carry up to 3 photos and 1 video; only keys with the expected private-storage shape are offered.
function evidenceFilesOf(value) {
  return customerReturnEvidence.splitKeys(value)
    .map((key, n) => ({ key, n, video: customerReturnEvidence.isVideoKey(key) }))
    .filter((file) => /^return-evidence\/[A-Za-z0-9-]+\.(?:jpg|jpeg|png|webp|gif|mp4|webm|mov)$/i.test(file.key));
}
function requireCsrfAfterEvidenceUpload(req, res, next) {
  return requireCsrf(req, res, (error) => {
    if (error) customerReturnEvidence.removeAllUploaded(req);
    return next(error);
  });
}
// A failed upload (too many or wrong files) must clean up what was already saved.
function acceptEvidenceUpload(req, res, next) {
  return customerReturnEvidence.multi(req, res, (error) => {
    if (error) { customerReturnEvidence.removeAllUploaded(req); return next(error); }
    return next();
  });
}

router.post('/customer/account/orders/:id/returns', requireCustomer, acceptEvidenceUpload, requireCsrfAfterEvidenceUpload, asyncHandler(async(req,res)=>{
  let evidencePath='';
  let persisted=false;
  try {
    evidencePath=customerReturnEvidence.evidenceKeys(req);
    let items;try{items=JSON.parse(String(req.body.items_json||'[]'));}catch{throw new ValidationError('Return items are invalid.');}
    const result=await d7.requestReturn(req.session.customerUser.id,req.params.id,{claimType:req.body.claim_type,reason:req.body.reason,items,evidencePath});
    persisted=true;
    req.flash('success',isEn(req)?`Return request #${result.id} submitted for review.`:`রিটার্ন অনুরোধ #${result.id} পর্যালোচনার জন্য জমা হয়েছে।`);
    return res.redirect(`/customer/account/orders/${encodeURIComponent(req.params.id)}`);
  } catch(error) { if(!persisted)customerReturnEvidence.removeAllUploaded(req); throw error; }
}));
router.get('/customer/account/returns/:id/evidence', requireCustomer, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.sendStatus(404);
  const evidence = await customers.getReturnEvidence(req.session.customerUser.id, id);
  if (!evidence || !evidence.evidence_path) return res.sendStatus(404);
  const keys = customerReturnEvidence.splitKeys(evidence.evidence_path);
  const index = Math.max(0, Number.parseInt(req.query.n, 10) || 0);
  if (!keys[index]) return res.sendStatus(404);
  let fullPath;
  try { fullPath = customerReturnEvidence.resolveEvidencePath(keys[index]); } catch (_error) { return res.sendStatus(404); }
  if (!fs.existsSync(fullPath)) return res.sendStatus(404);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', `attachment; filename="return-evidence-${id}-${index + 1}${path.extname(fullPath)}"`);
  return new Promise((resolve, reject) => res.sendFile(fullPath, (error) => error ? reject(error) : resolve()));
}));
router.get('/customer/account/returns', requireCustomer, asyncHandler(async (req, res) => {
  const rows = await d7.listCustomerReturns(req.session.customerUser.id);
  const returns = rows.map((item) => ({ ...item, statusLabel: statusLabel(item.status, isEn(req)), dateLabel: evidenceDate(item.created_at, req.locale), evidenceFiles: evidenceFilesOf(item.evidence_path), evidenceAvailable: evidenceFilesOf(item.evidence_path).length > 0 }));
  return res.render('customer/returns', { returns, isEn: isEn(req) });
}));
router.post('/customer/account/orders/:id/refunds', requireCustomer, requireCsrf, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  // The form sends taka; API clients may still send paisa.
  const taka = String(req.body.amount_taka || '').trim();
  const amountRaw = taka ? (/^\d{1,9}(\.\d{1,2})?$/.test(taka) ? String(Math.round(Number(taka) * 100)) : '') : String(req.body.amount_paisa || '');
  const amount = Number(amountRaw);
  if (!Number.isSafeInteger(id) || id < 1 || !/^[1-9][0-9]*$/.test(amountRaw) || !Number.isSafeInteger(amount)) throw new ValidationError('Order ID or refund amount is invalid.');
  const requestKey = String(req.body.request_key || '');
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(requestKey)) throw new ValidationError('Refresh the page and submit the refund request again.');
  await customers.getOrderDetails(req.session.customerUser.id, id); // 404 for another customer's order
  const result = await phase08.requestRefund(id, amount, req.body.reason, requestKey, { id: null, type: 'customer' });
  req.flash('success', isEn(req) ? `Refund request #${result.id} ${result.replayed ? 'was already received' : 'was submitted'}. After approval the money is added to your wallet.` : `রিফান্ড অনুরোধ #${result.id} ${result.replayed ? 'আগেই জমা হয়েছে' : 'জমা হয়েছে'}। অনুমোদন হলে টাকা আপনার ওয়ালেটে যোগ হবে।`);
  return res.redirect(`/customer/account/orders/${encodeURIComponent(id)}`);
}));
function wantsJson(req) {
  return req.xhr || (req.headers.accept && req.headers.accept.includes("application/json")) || req.is("application/json");
}

// There is no separate wishlist: items are kept in the cart and ticked when ordering.
router.get("/customer/account/wishlist", (req, res) => res.redirect("/cart"));

router.post("/customer/account/wishlist/add", requireCsrf, asyncHandler(async (req, res) => {
  const productId = parseInt(req.body.product_id, 10);
  if (!productId || isNaN(productId)) {
    if (wantsJson(req)) return res.status(400).json({ success: false, message: "Invalid product ID" });
    req.flash("error", isEn(req) ? "Invalid product" : "পণ্যটি সঠিক নয়");
    return res.redirect(safeReferrer(req, "/customer/account/wishlist"));
  }
  if (!Array.isArray(req.session.wishlist)) {
    req.session.wishlist = [];
  }
  if (!req.session.wishlist.includes(productId)) {
    req.session.wishlist.push(productId);
  }
  if (wantsJson(req)) {
    return res.json({ success: true, count: req.session.wishlist.length, inWishlist: true });
  }
  req.flash("success", isEn(req) ? "Added to wishlist" : "পছন্দের তালিকায় যোগ হয়েছে");
  return res.redirect(safeReferrer(req, "/customer/account/wishlist"));
}));

router.post("/customer/account/wishlist/remove", requireCsrf, asyncHandler(async (req, res) => {
  const productId = parseInt(req.body.product_id, 10);
  if (Array.isArray(req.session.wishlist) && productId) {
    req.session.wishlist = req.session.wishlist.filter((id) => Number(id) !== Number(productId));
  }
  if (wantsJson(req)) {
    return res.json({ success: true, count: (req.session.wishlist || []).length, inWishlist: false });
  }
  req.flash("success", isEn(req) ? "Removed from wishlist" : "পছন্দের তালিকা থেকে সরানো হয়েছে");
  return res.redirect(safeReferrer(req, "/customer/account/wishlist"));
}));

module.exports = router;
