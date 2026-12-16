const express = require('express');
const { offerFormValues } = require('../services/commissionRules');
const { AppError } = require('../utils/errors');
const { localizeError } = require('../utils/bnErrors');
const path = require('path');
const bcrypt = require('bcryptjs');
// Compared against when the account doesn't exist, so a wrong email takes as long as a wrong password.
const DUMMY_BCRYPT_HASH = bcrypt.hashSync(require('crypto').randomBytes(16).toString('hex'), 12);
const db = require('../db/database');
const { requireVendor } = require('../middleware/auth');
const { requireCsrf } = require('../middleware/csrf');
const { createRateLimiter, createLoginRateLimiters } = require('../middleware/rateLimit');
const { revokeActorSessions } = require('../repositories/sessionRepository');
const upload = require('../middleware/upload');
const { hideBuyer } = require('../utils/hideBuyer');
const { productPhotos, discardUploads } = require('../middleware/productPhotos');
const { env } = require('../config/env');
const vendorPortal = require('../repositories/vendorPortalRepository');
const { generateSafeProductSlug } = require('../utils/slug');
const partnerWithdrawalRepository = require('../repositories/partnerWithdrawalRepository');
const bdCourierFraudService = require('../services/bdCourierFraudService');
const mysqlActive = () => env.db.client === 'mysql';

/** True only when the caller asked for JSON. A browser form or page visit also accepts "any type", so it gets a page. */
function wantsJson(req) { return req.accepts(['html', 'json']) === 'json' || Boolean(req.is('application/json')); }

const router = express.Router();
const vendorAuthLimiters = createLoginRateLimiters({ keyPrefix: 'vendor_auth', identifierFields: ['identifier'], windowMs: 15 * 60 * 1000, maxPerIp: 2000, maxPerIpAccount: 8 });

function establishVendorSession(req, vendor, callback) {
  const preserved = { cart: Array.isArray(req.session.cart) ? req.session.cart : [], locale: req.session.locale };
  req.session.regenerate((error) => {
    if (error) return callback(error);
    Object.assign(req.session, preserved);
    req.session.vendorUser = { id: Number(vendor.id), shop_name: vendor.shop_name, owner_name: vendor.owner_name, phone: vendor.phone, email: vendor.email };
    req.session.save(callback);
  });
}

function requireCsrfAndCleanupUploadedFile(req, res, next) {
  return requireCsrf(req, res, (error) => {
    if (error) {
      if (req.file && req.file.path) upload.safeUnlink(req.file.path);
      discardUploads(req);
    }
    return next(error);
  });
}

function makeSlug(str) {
  return (
    String(str || '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, '-')
      .replace(/[^\p{L}\p{N}-]+/gu, '') +
    '-' +
    Math.floor(100 + Math.random() * 900)
  );
}

// ─── Public Vendor Auth Routes ───
router.get('/vendor', (req, res) => {
  return res.redirect(req.session && req.session.vendorUser ? '/vendor/dashboard' : '/vendor/login');
});

const VENDOR_STOPPED_STATES = ['suspended', 'deactivated'];

// One sentence for each reason a vendor cannot go further, in the language of the page.
function vendorAccessMessage(locale, state) {
  const messages = {
    wrong: ['Vendor email/mobile or password is incorrect.', 'ভেন্ডর ইমেইল/মোবাইল অথবা পাসওয়ার্ড সঠিক নয়।'],
    suspended: ['Your shop is suspended. Contact Mr. Tumi support for your orders and payments.', 'আপনার দোকান সাময়িকভাবে স্থগিত করা হয়েছে। অর্ডার ও পাওনা টাকার বিষয়ে Mr. Tumi সাপোর্টে যোগাযোগ করুন।'],
    deactivated: ['Your shop account is closed. Contact Mr. Tumi support for your orders and payments.', 'আপনার দোকানের অ্যাকাউন্ট বন্ধ করা হয়েছে। অর্ডার ও পাওনা টাকার বিষয়ে Mr. Tumi সাপোর্টে যোগাযোগ করুন।'],
    ended: ['You were signed out. Sign in again.', 'আপনাকে লগআউট করা হয়েছে। আবার লগইন করুন।'],
    rejected: ['Your application was not approved. Update your details and apply again.', 'আপনার আবেদন অনুমোদন হয়নি। তথ্য ঠিক করে আবার আবেদন করুন।'],
    locked: ['This page opens after your verification is finished and the admin approves your shop. See what is left below.', 'যাচাই শেষ হয়ে অ্যাডমিন আপনার দোকান সক্রিয় করলে এই পাতাটি খুলবে। কী কী বাকি আছে তা নিচে দেখুন।'],
  };
  const pair = messages[state] || messages.locked;
  return locale === 'en' ? pair[0] : pair[1];
}

router.get('/vendor/login', (req, res) => {
  if (req.session && req.session.vendorUser) {
    return res.redirect('/vendor/dashboard');
  }
  const ended = Boolean(req.session && req.session.vendorSessionEnded);
  if (ended) delete req.session.vendorSessionEnded;
  res.render('vendor/auth', { mode: 'login', error: ended ? vendorAccessMessage(req.locale, 'ended') : null });
});

router.post('/vendor/login', ...vendorAuthLimiters, requireCsrf, async (req, res, next) => {
  const identifier = String(req.body.identifier || '').trim();
  const password = String(req.body.password || '');

  if (mysqlActive()) {
    try {
      const { queryOne } = require('../db/mysqlPool');
      const vendor = await queryOne('SELECT id,shop_name,owner_name,phone,email,password_hash,status,lifecycle_status FROM vendors WHERE (email=? OR phone=?) ORDER BY status DESC LIMIT 1', [identifier, identifier]);
      // A missing account still costs one bcrypt check, so response time does not reveal which emails exist.
      const passwordOk = await bcrypt.compare(password, vendor && vendor.password_hash ? vendor.password_hash : DUMMY_BCRYPT_HASH);
      if (!vendor || !vendor.password_hash || !passwordOk) {
        return res.status(400).render('vendor/auth', { mode: 'login', error: vendorAccessMessage(req.locale, 'wrong') });
      }
      // The reason is shown only to someone who has just proved the password.
      const stopped = VENDOR_STOPPED_STATES.includes(vendor.lifecycle_status);
      if (stopped || Number(vendor.status) !== 1) {
        const state = vendor.lifecycle_status === 'suspended' ? 'suspended' : 'deactivated';
        return res.status(403).render('vendor/auth', { mode: 'login', error: vendorAccessMessage(req.locale, state) });
      }
      const english = req.locale === 'en';
      return establishVendorSession(req, vendor, (error) => {
        if (error) return next(error);
        req.flash('success', english ? `Welcome, ${vendor.shop_name}!` : `স্বাগতম, ${vendor.shop_name}!`);
        return res.redirect(vendor.lifecycle_status === 'active' ? '/vendor/orders' : '/vendor/onboarding');
      });
    } catch (error) { return next(error); }
  }

  const vendor = db.get(
    'SELECT * FROM vendors WHERE email = ? OR phone = ? LIMIT 1',
    identifier,
    identifier
  );
  if (!vendor || !vendor.status) {
    return res.render('vendor/auth', {
      mode: 'login',
      error: 'ভেন্ডর ইমেইল/মোবাইল অথবা পাসওয়ার্ড সঠিক নয়। আবার চেষ্টা করুন.',
    });
  }

  const valid = Boolean(vendor.password_hash) && await bcrypt.compare(password, vendor.password_hash);

  if (!valid) {
    return res.render('vendor/auth', {
      mode: 'login',
      error: 'ভেন্ডর ইমেইল/মোবাইল অথবা পাসওয়ার্ড সঠিক নয়। আবার চেষ্টা করুন.',
    });
  }

  return establishVendorSession(req, vendor, (error) => {
    if (error) return next(error);
    req.flash('success', `স্বাগতম, ${vendor.shop_name}!`);
    return res.redirect('/vendor/dashboard');
  });
});

router.get('/vendor/register', (req, res) => {
  if (req.session && req.session.vendorUser) {
    return res.redirect('/vendor/dashboard');
  }
  // A seller referral link lands here: remember the code for 10 days like any other referral link.
  const rawRef = typeof req.query.ref === 'string' ? req.query.ref.trim() : '';
  if (rawRef && rawRef.length <= 32) {
    if (req.session) req.session.referralCode = rawRef;
    res.cookie('mrtumi_ref', rawRef, { maxAge: 10 * 24 * 60 * 60 * 1000, httpOnly: true, sameSite: 'lax', secure: require('../config/env').env.isProduction });
    try { require('../services/referralService').trackClick(rawRef); } catch (_) {}
  }
  res.render('vendor/auth', { mode: 'register', error: null });
});

router.post('/vendor/register', requireCsrf, async (req, res, next) => {
  const { shop_name, owner_name, phone, email, address, password } = req.body;
  if (mysqlActive()) {
    try {
      const vendor=await vendorPortal.register({shop_name,owner_name,phone,email,address,password,ip:req.ip||''});
      try { const refCode=req.session?.referralCode||req.cookies?.mrtumi_ref; if(refCode) await require('../services/vendorReferralService').attachReferral({vendorId:vendor.id,code:refCode,ip:req.ip||''}); } catch(_refError) { /* a referral problem must never block sign-up */ }
      return establishVendorSession(req,vendor,error=>{ if(error)return next(error); req.flash('success','ভেন্ডর অ্যাকাউন্ট তৈরি হয়েছে। পণ্য যোগ করা যাবে; অ্যাডমিন পর্যালোচনা শেষে পণ্য প্রকাশিত হবে।'); return res.redirect('/vendor/products'); });
    } catch(error) { if(error.code==='DB_DUPLICATE_ENTRY'||error.code==='VALIDATION_ERROR') return res.status(400).render('vendor/auth',{mode:'register',error:localizeError(error.message,req.locale)}); return next(error); }
  }
  if (!shop_name || !owner_name || !phone || !password) {
    return res.render('vendor/auth', {
      mode: 'register',
      error: 'শপের নাম, মালিকের নাম, মোবাইল এবং পাসওয়ার্ড আবশ্যক।',
    });
  }

  const exists = db.get('SELECT id FROM vendors WHERE phone = ?', phone.trim());
  if (exists) {
    return res.render('vendor/auth', {
      mode: 'register',
      error: 'এই মোবাইল নম্বর দিয়ে ইতিমধ্যে একটি ভেন্ডর অ্যাকাউন্ট রয়েছে। লগইন করুন।',
    });
  }

  const hash = bcrypt.hashSync(password, 10);
  const result = db.run(
    `INSERT INTO vendors (shop_name, owner_name, phone, email, address, commission_rate, balance, password_hash, verified, status)
     VALUES (?, ?, ?, ?, ?, 10, 0, ?, 0, 1)`,
    shop_name.trim(),
    owner_name.trim(),
    phone.trim(),
    (email || '').trim(),
    (address || '').trim(),
    hash
  );

  const newVendor = db.get('SELECT * FROM vendors WHERE id = ?', result.lastInsertRowid);
  req.session.vendorUser = {
    id: newVendor.id,
    shop_name: newVendor.shop_name,
    owner_name: newVendor.owner_name,
    phone: newVendor.phone,
    email: newVendor.email,
  };
  req.flash('success', 'ভেন্ডর অ্যাকাউন্ট সফলভাবে তৈরি হয়েছে! অ্যাডমিন ভেরিফিকেশনের পর শপ ভেরিফায়েড ব্যাজ পাবে।');
  res.redirect('/vendor/dashboard');
});

router.post('/vendor/logout', requireCsrf, (req, res) => {
  delete req.session.vendorUser;
  res.redirect('/vendor/login');
});

// ─── Protected Vendor Portal Routes ───
router.use('/vendor', requireVendor, async (req,res,next)=>{
  if(!mysqlActive())return next();
  try{
    const vendor=await require('../db/mysqlPool').queryOne('SELECT status,lifecycle_status FROM vendors WHERE id=?',[req.session.vendorUser.id]);
    if(!vendor||Number(vendor.status)!==1){req.flash('error',vendorAccessMessage(req.locale,'deactivated'));return res.redirect('/vendor/login');}
    if(req.method==='GET')res.locals.vendorReturnsWaiting=await require('../repositories/returnLogisticsRepository').vendorWaitingCount(req.session.vendorUser.id);
    if(vendor.lifecycle_status==='active')return next();
    // Suspended and deactivated vendors lose their session in the auth middleware, so they get no portal page.
    req.flash('error',vendorAccessMessage(req.locale,vendor.lifecycle_status==='rejected'?'rejected':'locked'));return res.redirect('/vendor/onboarding');
  }catch(error){return next(error);}
});

router.get('/vendor/dashboard', (req, res) => {
  if(mysqlActive())return res.redirect('/vendor/onboarding');
  const vendor = db.get('SELECT * FROM vendors WHERE id = ?', req.session.vendorUser.id);
  const totalProducts = db.get('SELECT COUNT(*) AS c FROM products WHERE vendor_id = ?', vendor.id).c;
  const approvedProducts = db.get(
    "SELECT COUNT(*) AS c FROM products WHERE vendor_id = ? AND approval_status = 'approved'",
    vendor.id
  ).c;
  const pendingProducts = db.get(
    "SELECT COUNT(*) AS c FROM products WHERE vendor_id = ? AND approval_status = 'pending'",
    vendor.id
  ).c;

  const orderLines = db.all(
    `SELECT oi.price, oi.qty, o.status AS order_status
     FROM order_items oi
     JOIN products p ON p.id = oi.product_id
     JOIN orders o ON o.id = oi.order_id
     WHERE p.vendor_id = ?
     ORDER BY o.id DESC`,
    vendor.id
  );

  const grossSales = orderLines
    .filter((l) => l.order_status !== 'cancelled')
    .reduce((s, l) => s + Number(l.price) * Number(l.qty), 0);
  const netEstimated = Math.round(grossSales * (1 - Number(vendor.commission_rate || 10) / 100));

  const pendingWithdrawals = db.get(
    "SELECT COALESCE(SUM(amount), 0) AS s FROM vendor_withdrawals WHERE vendor_id = ? AND status = 'pending'",
    vendor.id
  ).s;

  const myProducts = db.all(
    `SELECT p.*, c.name AS category_name
     FROM products p
     LEFT JOIN categories c ON c.id = p.category_id
     WHERE p.vendor_id = ?
     ORDER BY p.id DESC LIMIT 6`,
    vendor.id
  );

  res.render('vendor/dashboard', {
    vendor,
    totalProducts,
    approvedProducts,
    pendingProducts,
    totalOrders: orderLines.length,
    grossSales,
    netEstimated,
    pendingWithdrawals,
    recentOrderLines: orderLines.slice(0, 8),
    myProducts,
  });
});

// ─── Vendor Referral Program ───
router.get('/vendor/referrals', async (req, res, next) => {
  try {
    const referralService = require('../services/referralService');
    const baseUrl = `${req.protocol}://${req.get('host')}`;
    const vendorId = req.session.vendorUser.id;
    const referralStats = await referralService.getVendorReferralStats(vendorId, baseUrl);
    return res.render('vendor/referrals', {
      vendor: req.session.vendorUser,
      referralStats,
    });
  } catch (err) {
    return next(err);
  }
});

// ─── Vendor Products Management ───
function shownError(error, locale) {
  return locale === 'en' ? (error.messageEn || error.message) : localizeError(error.message, locale);
}

async function rejectedProductForm(req, res, next, error) {
  if (!(error instanceof AppError) || error.statusCode !== 400) return next(error);
  try {
    const sql = require('../db/mysqlPool');
    const vendorId = req.session.vendorUser.id;
    const [categories, brands, rows] = await Promise.all([
      sql.queryAll('SELECT id,name_bn AS name,status FROM categories WHERE status=1 ORDER BY sort_order,id'),
      sql.queryAll('SELECT id,name_bn AS name,status FROM brands WHERE status=1 ORDER BY id'),
      req.params.id ? vendorPortal.listProducts(vendorId) : [],
    ]);
    const product = req.params.id ? rows.find((row) => Number(row.id) === Number(req.params.id)) : null;
    if (req.params.id && !product) return next(error);
    const draft = {};
    for (const key of ['name', 'name_en', 'category_id', 'brand_id', 'old_price', 'new_price', 'wholesale_price', 'stock', 'unit_label', 'is_returnable', 'description',
      'affiliate_percent', 'reseller_mode', 'reseller_percent', 'reseller_price_bdt', 'sell_mode', 'variant_size', 'variant_color', 'variant_price', 'variant_stock']) {
      const typed = req.body[key];
      // The size / colour rows arrive as one list per column.
      if (typeof typed === 'string' || (key.startsWith('variant_') && Array.isArray(typed))) draft[key] = typed;
    }
    const variants = product ? await vendorPortal.listVariants(vendorId, req.params.id) : [];
    return res.status(400).render('vendor/product-form', { product, categories, brands, variants, draft, formError: shownError(error, req.locale) });
  } catch (renderError) { return next(renderError); }
}

// The offer example on the product form needs the vendor's present marketplace commission.
router.use('/vendor/products', async (req, res, next) => {
  res.locals.offerFormValues = offerFormValues;
  if (!mysqlActive() || !req.session?.vendorUser?.id) return next();
  try {
    const row = await require('../db/mysqlPool').queryOne('SELECT commission_rate_bps FROM vendors WHERE id=?', [req.session.vendorUser.id]);
    res.locals.vendorMarketPct = Number(row?.commission_rate_bps || 0) / 100;
    return next();
  } catch (error) { return next(error); }
});

router.get('/vendor/products', async (req, res, next) => {
  const vendorId = req.session.vendorUser.id;
  if (mysqlActive()) { try { return res.render('vendor/products', { products: await vendorPortal.listProducts(vendorId) }); } catch (error) { return next(error); } }
  const products = db.all(
    `SELECT p.*, c.name AS category_name
     FROM products p
     LEFT JOIN categories c ON c.id = p.category_id
     WHERE p.vendor_id = ?
     ORDER BY p.id DESC`,
    vendorId
  );
  res.render('vendor/products', { products });
});

router.get('/vendor/products/create', async (_req, res, next) => {
  if (mysqlActive()) { try { const sql = require('../db/mysqlPool'); const [categories, brands] = await Promise.all([sql.queryAll('SELECT id,name_bn AS name,status FROM categories WHERE status=1 ORDER BY sort_order,id'), sql.queryAll('SELECT id,name_bn AS name,status FROM brands WHERE status=1 ORDER BY id')]); return res.render('vendor/product-form', { product: null, categories, brands, variants: [] }); } catch (error) { return next(error); } }
  const categories = db.all('SELECT * FROM categories WHERE status = 1 ORDER BY sort_order ASC');
  const brands = db.all('SELECT * FROM brands WHERE status = 1');
  res.render('vendor/product-form', { product: null, categories, brands });
});

router.post('/vendor/products/create', productPhotos('image'), requireCsrfAndCleanupUploadedFile, async (req, res, next) => {
  if (mysqlActive()) { try { await vendorPortal.saveProduct(req.session.vendorUser.id, { ...req.body, slug: require('../utils/slug').seoSlugFromEnglishName(req.body.name_en), image_url: req.file ? `/uploads/custom/${req.file.filename}` : req.body.image_url, variant_photos: req.variantPhotos }); req.flash('success', 'Product submitted for review.'); return res.redirect('/vendor/products'); } catch (error) { discardUploads(req); return rejectedProductForm(req, res, next, error); } }
  const vendor = db.get('SELECT * FROM vendors WHERE id = ?', req.session.vendorUser.id);
  const b = req.body;
  const imgPath = req.file ? `/uploads/custom/${req.file.filename}` : '/uploads/brand/no-photo.svg';
  const code = `VP${Math.floor(1000 + Math.random() * 9000)}`;
  const approval = vendor && vendor.verified ? 'approved' : 'pending';

  db.run(
    `INSERT INTO products
    (name, slug, code, category_id, brand_id, vendor_id, old_price, new_price, purchase_price, wholesale_price, wholesale_min_qty,
     stock, sizes, colors, image, short_desc, description, approval_status, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    b.name.trim(),
    generateSafeProductSlug(b.slug || b.name, b.name_en, code),
    code,
    Number(b.category_id || 1),
    Number(b.brand_id || 1),
    vendor.id,
    Number(b.old_price || 0),
    Number(b.new_price || 0),
    Number(b.purchase_price || 0),
    Number(b.wholesale_price || 0),
    Number(b.wholesale_min_qty || 0),
    Number(b.stock || 50),
    b.sizes || '১ কেজি',
    b.colors || '',
    imgPath,
    b.short_desc || '',
    b.description || '',
    approval
  );

  req.flash(
    'success',
    approval === 'approved'
      ? 'প্রোডাক্ট সফলভাবে যোগ হয়েছে এবং স্টোরফ্রন্টে লাইভ হয়েছে!'
      : 'প্রোডাক্ট জমা হয়েছে! অ্যাডমিন অনুমোদনের পর স্টোরফ্রন্টে প্রদর্শিত হবে।'
  );
  res.redirect('/vendor/products');
});

router.get('/vendor/products/edit/:id', async (req, res, next) => {
  if (mysqlActive()) { try { const sql = require('../db/mysqlPool'); const product = (await vendorPortal.listProducts(req.session.vendorUser.id)).find(row => Number(row.id) === Number(req.params.id)); if (!product) return res.redirect('/vendor/products'); const [categories, brands] = await Promise.all([sql.queryAll('SELECT id,name_bn AS name,status FROM categories WHERE status=1 ORDER BY sort_order,id'), sql.queryAll('SELECT id,name_bn AS name,status FROM brands WHERE status=1 ORDER BY id')]); return res.render('vendor/product-form', { product, categories, brands, variants: await vendorPortal.listVariants(req.session.vendorUser.id, req.params.id) }); } catch (error) { return next(error); } }
  const product = db.get(
    'SELECT * FROM products WHERE id = ? AND vendor_id = ?',
    req.params.id,
    req.session.vendorUser.id
  );
  if (!product) return res.redirect('/vendor/products');
  const categories = db.all('SELECT * FROM categories WHERE status = 1 ORDER BY sort_order ASC');
  const brands = db.all('SELECT * FROM brands WHERE status = 1');
  res.render('vendor/product-form', { product, categories, brands });
});

router.post('/vendor/products/edit/:id', upload.single('image'), requireCsrfAndCleanupUploadedFile, upload.requireRealImage, async (req, res, next) => {
  if (mysqlActive()) { try { const saved = await vendorPortal.saveProduct(req.session.vendorUser.id, { ...req.body, image_url: req.file ? `/uploads/custom/${req.file.filename}` : req.body.image_url }, { id: req.params.id }); req.flash('success', saved.reviewRequired ? (req.locale === 'en' ? 'Changes saved. The product returns to the shop after the admin approves it.' : 'পরিবর্তন সংরক্ষণ হয়েছে। অ্যাডমিন অনুমোদন দিলে পণ্যটি আবার দোকানে দেখা যাবে।') : (req.locale === 'en' ? 'Product updated.' : 'পণ্য হালনাগাদ হয়েছে।')); return res.redirect('/vendor/products'); } catch (error) { return rejectedProductForm(req, res, next, error); } }
  const existing = db.get(
    'SELECT * FROM products WHERE id = ? AND vendor_id = ?',
    req.params.id,
    req.session.vendorUser.id
  );
  if (!existing) return res.redirect('/vendor/products');

  const b = req.body;
  const imgPath = req.file ? `/uploads/custom/${req.file.filename}` : existing.image;

  db.run(
    `UPDATE products
     SET name = ?, category_id = ?, brand_id = ?, old_price = ?, new_price = ?, wholesale_price = ?, wholesale_min_qty = ?,
         stock = ?, sizes = ?, colors = ?, image = ?, short_desc = ?, description = ?, status = ?
     WHERE id = ? AND vendor_id = ?`,
    b.name.trim(),
    Number(b.category_id || existing.category_id),
    Number(b.brand_id || existing.brand_id),
    Number(b.old_price || 0),
    Number(b.new_price || existing.new_price),
    Number(b.wholesale_price || 0),
    Number(b.wholesale_min_qty || 0),
    Number(b.stock || 0),
    b.sizes || existing.sizes,
    b.colors || '',
    imgPath,
    b.short_desc || '',
    b.description || '',
    b.status === '0' ? 0 : 1,
    existing.id,
    req.session.vendorUser.id
  );

  req.flash('success', 'প্রোডাক্ট তথ্য আপডেট করা হয়েছে!');
  res.redirect('/vendor/products');
});

router.post('/vendor/products/:id/inventory', requireCsrf, async (req, res, next) => {
  if (mysqlActive()) { try { await vendorPortal.adjustInventory(req.session.vendorUser.id, req.params.id, req.body.quantity, req.body.reason); req.flash('success', 'Inventory adjusted and recorded.'); return res.redirect('/vendor/products'); } catch (error) { return next(error); } }
  req.flash('error', 'Inventory ledger operation is unavailable in legacy mode.'); return res.redirect('/vendor/products');
});

router.post('/vendor/products/:id/status', requireCsrf, async (req, res, next) => {
  if (mysqlActive()) { try { await vendorPortal.setProductStatus(req.session.vendorUser.id, req.params.id, req.body.status); req.flash('success', 'Product status updated.'); return res.redirect('/vendor/products'); } catch (error) { return next(error); } }
  if (req.body.status === '0') db.run('UPDATE products SET status=0 WHERE id=? AND vendor_id=?', req.params.id, req.session.vendorUser.id); else db.run('UPDATE products SET status=1 WHERE id=? AND vendor_id=?', req.params.id, req.session.vendorUser.id);
  return res.redirect('/vendor/products');
});

// productPhotos has already checked the file and named it safely.
const uploadedPhoto = (req) => (req.file ? `/uploads/custom/${req.file.filename}` : '');

router.post('/vendor/products/:id/variants', productPhotos('variant_photo'), requireCsrfAndCleanupUploadedFile, async (req, res, next) => {
  if (!mysqlActive()) return res.status(409).send('Variant management requires MySQL.');
  try { await vendorPortal.saveVariant(req.session.vendorUser.id, req.params.id, req.body, { photo: uploadedPhoto(req) }); req.flash('success', req.locale === 'en' ? 'Variant saved. A change to its name, option or price needs admin approval before the product shows again.' : 'ভ্যারিয়েন্ট সংরক্ষণ হয়েছে। নাম, অপশন বা দাম বদলে থাকলে অ্যাডমিন অনুমোদনের পর পণ্যটি আবার দেখা যাবে।'); return res.redirect(`/vendor/products/edit/${req.params.id}`); } catch (error) { discardUploads(req); return next(error); }
});
router.post('/vendor/products/:id/variants/:variantId', productPhotos('variant_photo'), requireCsrfAndCleanupUploadedFile, async (req, res, next) => {
  if (!mysqlActive()) return res.status(409).send('Variant management requires MySQL.');
  try { await vendorPortal.saveVariant(req.session.vendorUser.id, req.params.id, req.body, { variantId: req.params.variantId, photo: uploadedPhoto(req) }); req.flash('success', req.locale === 'en' ? 'Variant saved. A change to its name, option or price needs admin approval before the product shows again.' : 'ভ্যারিয়েন্ট সংরক্ষণ হয়েছে। নাম, অপশন বা দাম বদলে থাকলে অ্যাডমিন অনুমোদনের পর পণ্যটি আবার দেখা যাবে।'); return res.redirect(`/vendor/products/edit/${req.params.id}`); } catch (error) { discardUploads(req); return next(error); }
});

router.post('/vendor/products/delete/:id', requireCsrf, async (req, res, next) => {
  if (mysqlActive()) { try { await vendorPortal.setProductStatus(req.session.vendorUser.id, req.params.id, 0); req.flash('success', 'Product deactivated.'); return res.redirect('/vendor/products'); } catch (error) { return next(error); } }
  db.run('DELETE FROM products WHERE id = ? AND vendor_id = ?', req.params.id, req.session.vendorUser.id);
  req.flash('success', 'প্রোডাক্ট মুছে ফেলা হয়েছে।');
  res.redirect('/vendor/products');
});

// ─── Vendor Courier Fraud Check ───
const hideBuyerOrders = (result) => (result ? { ...result, storeOrders: [] } : result);
// A check is used only by the form (POST with CSRF), so a link or a refresh of the page cannot spend one.
async function vendorFraudPage(req, res, next) {
  try {
    const submitted = req.method === 'POST';
    const phone = submitted ? String(req.body.phone || '').trim().slice(0, 20) : '';
    const cleaned = bdCourierFraudService.cleanPhone(phone);
    const quotaRepository = require('../repositories/vendorFraudCheckRepository');
    // BD Courier first (the store has BD Courier's permission for its vendors), then the store's own record.
    // A vendor's check is used only when BD Courier answers; a saved answer or a failed call costs nothing.
    const vendorId = req.session.vendorUser.id;
    const credits = mysqlActive() ? {
      hasCredit: async () => (await quotaRepository.getBalance(vendorId)).total > 0,
      reserve: async () => {
        const hold = await quotaRepository.reserveCheck(vendorId, cleaned);
        return { allowed: hold.allowed, release: () => quotaRepository.releaseCheck(vendorId, hold.id) };
      }
    } : null;
    const checked = submitted ? await bdCourierFraudService.checkPhoneFraud(phone, { forVendor: true, credits }) : null;
    const limitReached = Boolean(checked && checked.limitReached);
    // Delivery counts help a vendor judge a risky number; other people's orders and names stay private.
    const result = checked && !limitReached ? hideBuyerOrders(checked) : null;
    const quota = mysqlActive() ? await quotaRepository.getBalance(vendorId) : null;
    let vendor = req.session.vendorUser;
    if (mysqlActive()) {
      const sql = require('../db/mysqlPool');
      const vRow = await sql.queryOne('SELECT id,shop_name,owner_name,commission_rate_bps/100 AS commission_rate,balance_paisa FROM vendors WHERE id=? AND status=1', [req.session.vendorUser.id]);
      if (vRow) {
        vendor = { ...vendor, ...vRow, balance: (Number(vRow.balance_paisa || 0) / 100).toFixed(2) };
      }
    } else {
      const vRow = db.get('SELECT * FROM vendors WHERE id = ?', req.session.vendorUser.id);
      if (vRow) vendor = { ...vendor, ...vRow };
    }
    return res.render('vendor/fraud-check', {
      title: req.locale === 'bn' ? 'কুরিয়ার ফ্রড চেক' : 'Courier Fraud Check',
      phone,
      result,
      quota,
      limitReached,
      freeChecks: quotaRepository.FREE_CHECKS,
      checksPerOrder: quotaRepository.CHECKS_PER_ORDER,
      vendorUser: vendor,
      vendor
    });
  } catch (error) {
    return next(error);
  }
}
// Failed calls use no check, so the number of requests is limited too: each one can call BD Courier.
const vendorFraudLimiter = createRateLimiter({ keyPrefix: 'vendor_fraud_check', windowMs: 60 * 60 * 1000, max: 40, keyGenerator: (req) => String(req.session.vendorUser.id) });
router.get('/vendor/fraud-check', vendorFraudPage);
router.post('/vendor/fraud-check', requireCsrf, vendorFraudLimiter, vendorFraudPage);

// ─── Vendor Orders ───
/** Timelines of this vendor's own parcels that already have a courier request or booking (newest orders first). */
async function vendorParcels(orderLines, vendorId, locale) {
  const tracking = require('../services/courierTrackingService');
  const orderIds = [...new Set(orderLines.filter((line) => line.vendor_sub_order_id && (line.courier_request_status || line.booking_status)).map((line) => Number(line.order_id)))].slice(0, 30);
  const result = {};
  for (const orderId of orderIds) {
    for (const parcel of await tracking.safeOrderParcels(orderId, { locale, vendorId })) result[parcel.subOrderId] = parcel;
  }
  return result;
}

router.get('/vendor/orders', async (req, res, next) => {
  if (mysqlActive()) { try { const vendor = await require('../db/mysqlPool').queryOne('SELECT id,shop_name,owner_name,commission_rate_bps/100 AS commission_rate FROM vendors WHERE id=? AND status=1', [req.session.vendorUser.id]); if (!vendor) return res.redirect('/vendor/login'); const orderLines = await vendorPortal.listOrderItems(vendor.id); return res.render('vendor/orders', { vendor, orderLines, parcelBySubOrder: await vendorParcels(orderLines, vendor.id, req.locale) }); } catch (error) { return next(error); } }
  const vendor = db.get('SELECT * FROM vendors WHERE id = ?', req.session.vendorUser.id);
  const orderLines = db.all(
    `SELECT oi.*, o.id AS order_id, o.invoice_id,
            o.status AS order_status, o.courier_name, o.courier_tracking_id, o.created_at
     FROM order_items oi
     JOIN products p ON p.id = oi.product_id
     JOIN orders o ON o.id = oi.order_id
     WHERE p.vendor_id = ?
     ORDER BY o.id DESC`,
    vendor.id
  );
  res.render('vendor/orders', { vendor, orderLines });
});

router.get('/vendor/order-items/:itemId', async (req, res, next) => {
  if (!mysqlActive()) return res.status(404).send('Not found');
  try { return res.json({ item: await vendorPortal.getOrderItem(req.session.vendorUser.id, req.params.itemId) }); } catch (error) { return next(error); }
});

// Multi-courier quote comparison and recommendation for vendor
router.get('/vendor/sub-orders/:subOrderId/courier-quotes', async (req, res, next) => {
  if (!mysqlActive()) { return res.status(400).json({ error: 'Requires MySQL workflow' }); }
  try {
    const courierRepo = require('../repositories/courierIntegrationRepository');
    const quotes = await courierRepo.getShipmentQuotesAndRecommendation({
      subOrderId: req.params.subOrderId,
      actor: { vendorId: req.session.vendorUser.id }
    });
    return res.json({ success: true, data: hideBuyer(quotes) });
  } catch (error) { return next(error); }
});

// Vendor submits courier booking request to Admin approval queue
router.post('/vendor/sub-orders/:subOrderId/request-courier-booking', requireCsrf, async (req, res, next) => {
  try {
    const approvalRepo = require('../repositories/vendorCourierApprovalRepository');
    const result = await approvalRepo.createBookingRequest({
      subOrderId: req.params.subOrderId,
      vendorId: req.session.vendorUser.id,
      courierCode: req.body.courier_code,
      note: req.body.note,
      idempotencyKey: req.body.idempotency_key,
    });

    if (wantsJson(req) && !req.body.redirect) {
      return res.json({ success: true, data: hideBuyer(result.request), idempotentReplay: result.idempotentReplay });
    }

    req.flash('success', 'কুরিয়ার বুকিং অনুরোধ সফলভাবে জমা দেওয়া হয়েছে। অ্যাডমিন অনুমোদনের পর ট্র্যাকিং আইডি প্রদান করা হবে।');
    return res.redirect('/vendor/orders');
  } catch (error) {
    if (wantsJson(req) && !req.body.redirect) {
      return res.status(error.statusCode || 400).json({ success: false, error: error.message });
    }
    req.flash('error', error.message);
    return res.redirect('/vendor/orders');
  }
});

// Multi-courier tracking sync for vendor
router.post('/vendor/sub-orders/:subOrderId/track-sync', requireCsrf, async (req, res, next) => {
  if (!mysqlActive()) { req.flash('error', 'Requires MySQL workflow.'); return res.redirect('/vendor/orders'); }
  try {
    const courierRepo = require('../repositories/courierIntegrationRepository');
    const result = await courierRepo.syncShipmentTracking({
      subOrderId: req.params.subOrderId,
      actor: { vendorId: req.session.vendorUser.id }
    });
    if (wantsJson(req) && !req.body.redirect) {
      return res.json({ success: true, data: hideBuyer(result) });
    }
    req.flash('success', 'কুরিয়ার ট্র্যাকিং স্ট্যাটাস আপডেট করা হয়েছে।');
    return res.redirect('/vendor/orders');
  } catch (error) { return next(error); }
});

// Multi-courier booking reconciliation for vendor
router.post('/vendor/sub-orders/:subOrderId/reconcile-booking', requireCsrf, async (req, res, next) => {
  if (!mysqlActive()) { req.flash('error', 'Requires MySQL workflow.'); return res.redirect('/vendor/orders'); }
  try {
    const courierRepo = require('../repositories/courierIntegrationRepository');
    const result = await courierRepo.reconcileBookingResult({
      subOrderId: req.params.subOrderId,
      actor: { vendorId: req.session.vendorUser.id }
    });
    if (wantsJson(req) && !req.body.redirect) {
      return res.json({ success: true, data: hideBuyer(result) });
    }
    req.flash(result.outcome === 'unknown_error' ? 'error' : 'success', result.message || 'কুরিয়ার বুকিং রিকনসিলিয়েশন সম্পন্ন হয়েছে।');
    return res.redirect('/vendor/orders');
  } catch (error) { return next(error); }
});

// Ambiguous shipments query for vendor (strictly isolated to vendor's sub-orders)
router.get('/vendor/fulfillment/ambiguous-shipments', async (req, res, next) => {
  if (!req.session?.vendorUser?.id) {
    return res.status(401).json({ error: 'UNAUTHENTICATED', message: 'Vendor login required.' });
  }
  if (!mysqlActive()) {
    return res.status(503).json({ error: 'MYSQL_REQUIRED', message: 'Fulfillment operations require MySQL.' });
  }
  try {
    const courierRepo = require('../repositories/courierIntegrationRepository');
    const result = await courierRepo.listAmbiguousShipments({
      status: req.query.status,
      courierCode: req.query.courier,
      olderThanMinutes: req.query.olderThanMinutes,
      search: req.query.search,
      page: req.query.page,
      limit: req.query.limit,
      actor: { vendorId: req.session.vendorUser.id }
    });
    return res.json({ success: true, data: hideBuyer(result.shipments), pagination: result.pagination });
  } catch (error) { return next(error); }
});

// Multi-courier delivery & fulfillment analytics for vendor (strictly isolated to vendor)
router.get('/vendor/fulfillment/analytics', async (req, res, next) => {
  if (!req.session?.vendorUser?.id) {
    return res.status(401).json({ error: 'UNAUTHENTICATED', message: 'Vendor login required.' });
  }
  if (!mysqlActive()) {
    return res.status(503).json({ error: 'MYSQL_REQUIRED', message: 'Fulfillment operations require MySQL.' });
  }
  try {
    const courierRepo = require('../repositories/courierIntegrationRepository');
    const analytics = await courierRepo.getDeliveryAnalytics({
      vendorId: req.session.vendorUser.id,
      fromDate: req.query.from_date || null,
      toDate: req.query.to_date || null,
      actor: { vendorId: req.session.vendorUser.id }
    });
    return res.json({ success: true, analytics });
  } catch (error) { return next(error); }
});

// Independent vendor sub-order fulfillment; a vendor can only mutate its own sub-orders.
router.post('/vendor/sub-orders/:subOrderId/booking-result', requireCsrf, async (req,res,next) => {
  if(!mysqlActive()){req.flash('error','Shipment booking records require the MySQL workflow.');return res.redirect('/vendor/orders');}
  try { await require('../repositories/vendorOrderRepository').recordBookingResult({subOrderId:req.params.subOrderId,courierCode:req.body.courier_code,trackingReference:req.body.tracking_reference,resultCode:req.body.result_code,note:req.body.note,actor:{vendorId:req.session.vendorUser.id}}); req.flash('success','Courier booking result recorded; this does not confirm pickup.'); return res.redirect('/vendor/orders'); } catch(error){return next(error);}
});
router.post('/vendor/sub-orders/:subOrderId/handover', requireCsrf, async (req,res,next) => {
  if(!mysqlActive()){req.flash('error','Shipment handover requires the MySQL workflow.');return res.redirect('/vendor/orders');}
  try { await require('../repositories/vendorOrderRepository').recordPhysicalHandover({subOrderId:req.params.subOrderId,note:req.body.note,actor:{vendorId:req.session.vendorUser.id}}); req.flash('success','Physical courier handover recorded.'); return res.redirect('/vendor/orders'); } catch(error){return next(error);}
});
router.post('/vendor/sub-orders/:subOrderId/status', requireCsrf, async (req, res, next) => {
  if (!mysqlActive()) { req.flash('error', 'Sub-order fulfillment is only available through the MySQL workflow.'); return res.redirect('/vendor/orders'); }
  try {
    await require('../repositories/vendorOrderRepository').transitionSubOrder({
      subOrderId: req.params.subOrderId,
      toStatus: req.body.to_status,
      carrier: req.body.carrier,
      trackingCode: req.body.tracking_code,
      note: req.body.note,
      actor: { vendorId: req.session.vendorUser.id },
    });
    req.flash('success', 'Vendor sub-order status updated.');
    return res.redirect('/vendor/orders');
  } catch (error) { return next(error); }
});

// Explicitly scoped item fulfillment; parent-order status is derived in the repository from all lines.
router.post('/vendor/order-items/:itemId/fulfillment', requireCsrf, async (req, res, next) => {
  if (!mysqlActive()) { req.flash('error', 'Item fulfillment is only available through the MySQL workflow.'); return res.redirect('/vendor/orders'); }
  try { await vendorPortal.transitionOrderItem(req.session.vendorUser.id, req.params.itemId, req.body.fulfillment_status, { note: req.body.note }); req.flash('success', 'Order item fulfillment updated.'); return res.redirect('/vendor/orders'); } catch (error) { if (error.statusCode === 404) { req.flash('error', 'Order item not found.'); return res.redirect('/vendor/orders'); } return next(error); }
});

// Legacy parent-order endpoint remains fail-closed in every database mode.
router.post('/vendor/orders/mark-ready/:orderId', requireCsrf, (req, res) => {
  req.flash('error', 'অর্ডারের স্ট্যাটাস পরিবর্তন নীতিমালা অনুমোদিত না হওয়া পর্যন্ত বন্ধ রয়েছে।');
  return res.redirect('/vendor/orders');
});

// ─── Vendor Wallet & Withdrawals ───
// ─── Trusted vendor subscription ───
const trustSubscriptions = require('../repositories/vendorTrustSubscriptionRepository');

router.get('/vendor/subscription', async (req, res, next) => {
  if (!mysqlActive()) return res.redirect('/vendor/dashboard');
  try {
    const checkout = require('../repositories/checkoutRepository');
    const [view, methods] = await Promise.all([trustSubscriptions.getVendorView(req.session.vendorUser.id), checkout.listCheckoutMethods()]);
    // The same wallet numbers that customers pay to at checkout.
    const wallets = methods.map((m) => ({ ...m, brand: String(m.code).replace(/^manual_/, '').replace(/_manual$/, '') }))
      .filter((m) => trustSubscriptions.METHODS.includes(m.brand));
    return res.render('vendor/subscription', { ...view, wallets });
  } catch (error) { return next(error); }
});

router.post('/vendor/subscription', requireCsrf, async (req, res, next) => {
  if (!mysqlActive()) return res.redirect('/vendor/dashboard');
  try {
    await trustSubscriptions.submitRequest(req.session.vendorUser.id, req.body, { type: 'vendor', id: req.session.vendorUser.id, ip: req.ip, userAgent: req.get('user-agent') });
    req.flash('success', req.locale === 'en' ? 'Your payment was sent for approval.' : 'আপনার পেমেন্ট অনুমোদনের জন্য পাঠানো হয়েছে।');
  } catch (error) {
    if (!(error instanceof AppError) || error.statusCode >= 500) return next(error);
    req.flash('error', localizeError(error.message, req.locale));
  }
  return res.redirect('/vendor/subscription');
});

// ─── Blog posts about the vendor's own products and offers ───
const blogs = require('../repositories/adminBlogRepository');
const emptyVendorPost = { id: null, title: '', category: '', image: '', excerpt: '', content: '', product_id: null };
async function renderVendorBlogForm(req, res, post, formError = '') {
  const [products, approvalRequired] = await Promise.all([blogs.listVendorPublicProducts(req.session.vendorUser.id), blogs.vendorApprovalRequired()]);
  return res.status(formError ? 400 : 200).render('vendor/blog-form', { post, products, approvalRequired, formError });
}
router.get('/vendor/blogs', async (req, res, next) => {
  try {
    const [rows, approvalRequired] = mysqlActive() ? await Promise.all([blogs.listVendorBlogs(req.session.vendorUser.id), blogs.vendorApprovalRequired()]) : [[], true];
    return res.render('vendor/blogs', { rows, approvalRequired });
  } catch (error) { return next(error); }
});
router.get('/vendor/blogs/create', async (req, res, next) => {
  try { return await renderVendorBlogForm(req, res, emptyVendorPost); } catch (error) { return next(error); }
});
router.get('/vendor/blogs/edit/:id', async (req, res, next) => {
  try { return await renderVendorBlogForm(req, res, await blogs.getVendorBlog(req.session.vendorUser.id, req.params.id)); } catch (error) { return next(error); }
});
for (const path of ['/vendor/blogs/create', '/vendor/blogs/edit/:id']) {
  router.post(path, upload.single('image_file'), requireCsrfAndCleanupUploadedFile, upload.requireRealImage, async (req, res, next) => {
    try {
      const saved = await blogs.saveVendorBlog(req.session.vendorUser.id, { ...req.body, uploaded_image: req.file ? `/uploads/custom/${req.file.filename}` : '' }, { id: req.params.id || null });
      req.flash('success', saved.reviewRequired
        ? (req.locale === 'en' ? 'Saved. The post goes live after the admin approves it.' : 'সংরক্ষণ হয়েছে। অ্যাডমিন অনুমোদন দিলে পোস্টটি প্রকাশ হবে।')
        : (req.locale === 'en' ? 'Your post is live.' : 'আপনার পোস্ট প্রকাশ হয়েছে।'));
      return res.redirect('/vendor/blogs');
    } catch (error) {
      if (req.file) upload.safeUnlink(req.file.path);
      if (!(error instanceof AppError) || error.statusCode !== 400) return next(error);
      try {
        // Show the form again with what was typed, so nothing has to be written twice.
        const stored = req.params.id ? await blogs.getVendorBlog(req.session.vendorUser.id, req.params.id) : emptyVendorPost;
        const { title = '', category = '', excerpt = '', content = '', product_id = null } = req.body;
        return await renderVendorBlogForm(req, res, { ...stored, title, category, excerpt, content, product_id }, shownError(error, req.locale));
      } catch (renderError) { return next(renderError); }
    }
  });
}

// ─── Returned goods: the vendor collects them from the company ───
const returnLogistics = require('../repositories/returnLogisticsRepository');
router.get('/vendor/returns', async (req, res, next) => {
  try {
    const rows = mysqlActive() ? await returnLogistics.listVendorReturns(req.session.vendorUser.id) : [];
    return res.render('vendor/returns', { rows });
  } catch (error) { return next(error); }
});
for (const action of ['collected', 'problem']) {
  router.post(`/vendor/returns/:itemId/${action}`, requireCsrf, async (req, res, next) => {
    try {
      await returnLogistics.recordHandback(req.params.itemId, action, { by: 'vendor', vendorId: req.session.vendorUser.id, note: req.body.note });
      req.flash('success', action === 'collected'
        ? (req.locale === 'en' ? 'Saved: you have received the product.' : 'সংরক্ষণ হয়েছে: পণ্য আপনি পেয়েছেন।')
        : (req.locale === 'en' ? 'Your problem was sent to the admin.' : 'আপনার সমস্যাটি অ্যাডমিনকে জানানো হয়েছে।'));
      return res.redirect('/vendor/returns');
    } catch (error) { return next(error); }
  });
}

router.get('/vendor/withdrawals', async (req, res, next) => {
  if (mysqlActive()) {
    try {
      const {queryOne}=require('../db/mysqlPool');
      const [row,withdrawals,payoutAccounts]=await Promise.all([queryOne('SELECT id,shop_name,owner_name,phone,email,balance_paisa/100 AS balance,lifecycle_status,payout_verified_at FROM vendors WHERE id=? AND status=1',[req.session.vendorUser.id]),partnerWithdrawalRepository.listVendorWithdrawals(req.session.vendorUser.id),require('../repositories/vendorOnboardingRepository').listPayoutAccounts(req.session.vendorUser.id)]);
      if(!row){req.flash('error','ভেন্ডর অ্যাকাউন্ট পাওয়া যায়নি।');return res.redirect('/vendor/login');}
      return res.render('vendor/withdrawals',{vendor:row,withdrawals,payoutAccounts});
    } catch(error){return next(error);}
  }
  const vendor = db.get('SELECT * FROM vendors WHERE id = ?', req.session.vendorUser.id);
  const withdrawals = db.all(
    'SELECT * FROM vendor_withdrawals WHERE vendor_id = ? ORDER BY id DESC',
    vendor.id
  );
  res.render('vendor/withdrawals', { vendor, withdrawals });
});

router.post('/vendor/withdrawals/request', requireCsrf, async (req, res, next) => {
  if (mysqlActive()) {
    try {
      await partnerWithdrawalRepository.requestVendorWithdrawal(req.session.vendorUser.id, { amount: req.body.amount, payoutAccountId: req.body.payout_account_id }, { ip: req.ip, userAgent: req.get('user-agent') });
      req.flash('success', 'উইথড্র রিকোয়েস্ট অ্যাডমিনের কাছে পাঠানো হয়েছে।');
      return res.redirect('/vendor/withdrawals');
    } catch (error) {
      if (['CONFLICT', 'NOT_FOUND'].includes(error.code) || error instanceof TypeError || error instanceof RangeError) { req.flash('error', error.message); return res.redirect('/vendor/withdrawals'); }
      return next(error);
    }
  }
  const vendor = db.get('SELECT * FROM vendors WHERE id = ?', req.session.vendorUser.id);
  const amount = Number(req.body.amount || 0);
  const method = String(req.body.method || 'bKash').trim();
  const accountNumber = String(req.body.account_number || '').trim();
  const note = String(req.body.note || '').trim();

  if (amount < 100 || !accountNumber) {
    req.flash('error', 'ন্যূনতম ৳১০০ এবং সঠিক অ্যাকাউন্ট নম্বর দিন।');
    return res.redirect('/vendor/withdrawals');
  }
  if (amount > Number(vendor.balance || 0)) {
    req.flash('error', 'আপনার ওয়ালেটে পর্যাপ্ত ব্যালেন্স নেই।');
    return res.redirect('/vendor/withdrawals');
  }

  db.run('UPDATE vendors SET balance = balance - ? WHERE id = ?', amount, vendor.id);
  db.run(
    "INSERT INTO vendor_withdrawals (vendor_id, amount, method, account_number, note, status) VALUES (?, ?, ?, ?, ?, 'pending')",
    vendor.id,
    amount,
    method,
    accountNumber,
    note
  );
  req.flash('success', `৳${amount} উইথড্র রিকোয়েস্ট সফলভাবে অ্যাডমিনের কাছে পাঠানো হয়েছে!`);
  res.redirect('/vendor/withdrawals');
});

// ─── Vendor Shop Profile ───
router.get('/vendor/profile', async (req, res, next) => {
  if (mysqlActive()) {
    try {
      const vendor = await require('../repositories/vendorOnboardingRepository').getVendorProfile(req.session.vendorUser.id);
      return res.render('vendor/profile', {
        vendor,
        mysqlMode: true,
        geoData: require('../utils/bangladeshGeo').getGeoData(),
        csrfToken: req.csrfToken ? req.csrfToken() : ''
      });
    } catch (error) {
      return next(error);
    }
  }
  const vendor = db.get('SELECT * FROM vendors WHERE id = ?', req.session.vendorUser.id) || {};
  if (vendor && !vendor.slug) vendor.slug = `store-${vendor.id}`;
  if (vendor && !vendor.logo_url) vendor.logo_url = '/uploads/default/store-logo.svg';
  res.render('vendor/profile', { vendor, mysqlMode: false, csrfToken: req.csrfToken ? req.csrfToken() : '' });
});

router.post('/vendor/profile', upload.single('logo'), requireCsrfAndCleanupUploadedFile, upload.requireRealImage, async (req, res, next) => {
  const vendorId = req.session.vendorUser.id;
  const logoUrl = req.file ? `/uploads/custom/${path.basename(req.file.path)}` : undefined;

  if (mysqlActive()) {
    try {
      const payload = { ...req.body };
      if (logoUrl) payload.logo_url = logoUrl;

      await require('../repositories/vendorOnboardingRepository').updateVendorProfile(
        vendorId,
        payload,
        {
          type: 'vendor',
          id: vendorId,
          sessionId: req.sessionID,
          currentPassword: req.body.current_password,
          ip: req.ip,
          userAgent: req.get('user-agent')
        }
      );
      req.flash('success', 'Vendor store profile and branding updated successfully.');
      return res.redirect('/vendor/profile');
    } catch (error) {
      if (req.file && req.file.path) upload.safeUnlink(req.file.path);
      if (error.code === 'VALIDATION_ERROR' || error.code === 'CONFLICT') {
        req.flash('error', req.locale === 'en' && error.messageEn ? error.messageEn : error.message);
        return res.redirect('/vendor/profile');
      }
      return next(error);
    }
  }

  // SQLite fallback mode
  const { shop_name, owner_name, phone, email, address, new_password, slug, tagline, description } = req.body;
  const currentVendor = db.get('SELECT password_hash FROM vendors WHERE id=?', vendorId);
  if (new_password && (!currentVendor || !currentVendor.password_hash || !req.body.current_password || !await bcrypt.compare(String(req.body.current_password), currentVendor.password_hash))) {
    if (req.file && req.file.path) upload.safeUnlink(req.file.path);
    req.flash('error', 'বর্তমান পাসওয়ার্ড সঠিক নয়।');
    return res.redirect('/vendor/profile');
  }

  const { validateVendorSlug, slugifyText } = require('../utils/vendorSlug');
  let cleanSlug = slug ? slugifyText(slug) : `store-${vendorId}`;
  if (slug) {
    const check = validateVendorSlug(cleanSlug);
    if (!check.valid) {
      if (req.file && req.file.path) upload.safeUnlink(req.file.path);
      req.flash('error', check.error);
      return res.redirect('/vendor/profile');
    }
  }

  try {
    db.run(
      'UPDATE vendors SET shop_name = ?, slug = ?, tagline = ?, description = ?, owner_name = ?, phone = ?, email = ?, address = ? WHERE id = ?',
      shop_name.trim(),
      cleanSlug,
      (tagline || '').trim(),
      (description || '').trim(),
      owner_name.trim(),
      phone.trim(),
      (email || '').trim(),
      (address || '').trim(),
      vendorId
    );
    if (logoUrl) {
      db.run('UPDATE vendors SET logo_url = ? WHERE id = ?', logoUrl, vendorId);
    }
  } catch (_e) {
    // Graceful fallback if SQLite schema differs
    db.run(
      'UPDATE vendors SET shop_name = ?, owner_name = ?, phone = ?, email = ?, address = ? WHERE id = ?',
      shop_name.trim(),
      owner_name.trim(),
      phone.trim(),
      (email || '').trim(),
      (address || '').trim(),
      vendorId
    );
  }

  if (new_password && new_password.trim().length >= 6) {
    const hash = bcrypt.hashSync(new_password.trim(), 10);
    db.run('UPDATE vendors SET password_hash = ? WHERE id = ?', hash, vendorId);
    await revokeActorSessions('vendor', vendorId, req.sessionID);
  }
  req.flash('success', 'শপ প্রোফাইল সফলভাবে আপডেট হয়েছে!');
  res.redirect('/vendor/profile');
});

module.exports = router;
