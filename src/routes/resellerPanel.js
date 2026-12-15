const express = require('express');
const crypto = require('node:crypto');
const resellerOrderRepository = require('../repositories/resellerOrderRepository');
const checkoutRepository = require('../repositories/checkoutRepository');
const { bdtToPaisa } = require('../utils/money');
const settingsRepository = require('../repositories/settingsRepository');
const bcrypt = require('bcryptjs');
const db = require('../db/database');
const { requireReseller } = require('../middleware/auth');
const { requireCsrf } = require('../middleware/csrf');
const { createRateLimiter, createLoginRateLimiters } = require('../middleware/rateLimit');
const { registerIpCeiling } = require('../middleware/publicSubmitGuard');
const { revokeActorSessions } = require('../repositories/sessionRepository');
const { env } = require('../config/env');
const resellerPortal = require('../repositories/resellerPortalRepository');
const { getPool, createQueryClient } = require('../db/mysqlPool');
const referralService = require('../services/referralService');
const regFeeRepo = require('../repositories/resellerRegFeeRepository');
const partnerWithdrawalRepository = require('../repositories/partnerWithdrawalRepository');
const phase08Repository = require('../repositories/phase08Repository');
const mysqlActive = () => env.db.client === 'mysql';

function activeResellerSession(req) { return req.resellerUser !== undefined ? req.resellerUser : req.session && req.session.resellerUser; }

function rotateResellerSession(req, reseller, callback) {
  const preserved = { cart: Array.isArray(req.session.cart) ? req.session.cart : [], locale: req.session.locale };
  req.session.regenerate((error) => {
    if (error) return callback(error);
    Object.assign(req.session, preserved);
    if (reseller) req.session.resellerUser = reseller;
    req.session.save(callback);
  });
}

const router = express.Router();
const resellerAuthLimiters = createLoginRateLimiters({ keyPrefix: 'reseller_auth', identifierFields: ['identifier'], windowMs: 15 * 60 * 1000, maxPerIp: 2000, maxPerIpAccount: 8 });

function generateInvoiceId() {
  for (let i = 0; i < 10; i++) {
    const code = String(Math.floor(10000 + Math.random() * 90000));
    const exists = db.get('SELECT id FROM orders WHERE invoice_id = ?', code);
    if (!exists) return code;
  }
  return String(Date.now()).slice(-6);
}

// ─── Public Reseller Auth Routes ───
router.get('/reseller', (req, res) => {
  if (!activeResellerSession(req) && req.session) delete req.session.resellerUser;
  return res.redirect(activeResellerSession(req) ? '/reseller/dashboard' : '/reseller/login');
});

router.get('/reseller/login', (req, res) => {
  if (activeResellerSession(req)) return res.redirect('/reseller/dashboard');
  if (req.session) delete req.session.resellerUser;
  res.render('reseller/auth', { mode: 'login', error: null });
});

router.post('/reseller/login', ...resellerAuthLimiters, requireCsrf, async (req, res, next) => {
  const identifier = String(req.body.identifier || '').trim();
  if (mysqlActive()) { try { const reseller = await resellerPortal.authenticate(identifier, req.body.password); if (!reseller) return res.status(401).render('reseller/auth', { mode: 'login', error: 'রিসেলার লগইন তথ্য সঠিক নয় অথবা অ্যাকাউন্ট নিষ্ক্রিয়।' }); return rotateResellerSession(req, reseller, error => { if (error) return next(error); req.flash('success', `স্বাগতম রিসেলার প্যানেলে, ${reseller.name}!`); return res.redirect('/reseller/dashboard'); }); } catch (error) { return next(error); } }
  const password = String(req.body.password || '');

  const reseller = db.get(
    'SELECT * FROM resellers WHERE email = ? OR phone = ? LIMIT 1',
    identifier,
    identifier
  );
  if (!reseller || !reseller.status) {
    return res.render('reseller/auth', {
      mode: 'login',
      error: 'রিসেলার ইমেইল/মোবাইল অথবা পাসওয়ার্ড সঠিক নয়। আবার চেষ্টা করুন।',
    });
  }

  const valid = Boolean(reseller.password_hash) && await bcrypt.compare(password, reseller.password_hash);

  if (!valid) {
    return res.render('reseller/auth', {
      mode: 'login',
      error: 'রিসেলার ইমেইল/মোবাইল অথবা পাসওয়ার্ড সঠিক নয়। আবার চেষ্টা করুন।'
    });
  }

  const sessionUser = {
    id: reseller.id,
    name: reseller.name,
    shop_name: reseller.shop_name,
    phone: reseller.phone,
    email: reseller.email,
  };
  return rotateResellerSession(req, sessionUser, error => {
    if (error) return next(error);
    req.flash('success', `স্বাগতম রিসেলার প্যানেলে, ${reseller.name}!`);
    return res.redirect('/reseller/dashboard');
  });
});

router.get('/reseller/register', async (req, res, next) => {
  if (activeResellerSession(req)) return res.redirect('/reseller/dashboard');
  if (req.session) delete req.session.resellerUser;
  try {
    const regFee = mysqlActive() ? await regFeeRepo.getRegFeeSettings() : null;
    const refCode = typeof req.query.ref === 'string' ? req.query.ref.trim().slice(0, 32) : '';
    const teamCode = typeof req.query.team === 'string' ? req.query.team.trim().slice(0, 16) : '';
    const bonusRepo = require('../repositories/resellerBonusRepository');
    const refValid = Boolean(mysqlActive() && ((refCode && await resellerPortal.findReferrerId(createQueryClient(getPool()), refCode)) || (teamCode && await bonusRepo.findTeamByCode(null, teamCode))));
    return res.render('reseller/auth', { mode: 'register', error: null, regFee, refCode, teamCode, refValid });
  } catch (error) { return next(error); }
});

router.post('/reseller/register', registerIpCeiling, requireCsrf, async (req, res, next) => {
  const { name, shop_name, phone, email, password, ref, team } = req.body;
  if (mysqlActive()) { try { const reseller = await resellerPortal.register({ name, shop_name, phone, email, password, ref, team }); const fee = Number(reseller.registration_fee_paisa || 0); delete reseller.registration_fee_paisa; return rotateResellerSession(req, reseller, error => { if (error) return next(error); req.flash('success', fee ? `রিসেলার অ্যাকাউন্ট তৈরি হয়েছে। রেজিস্ট্রেশন ফি ৳${fee / 100} জমা দিন; ফি ও যাচাই শেষ হলে অর্ডার করতে পারবেন।` : (reseller.referred ? 'রিসেলার অ্যাকাউন্ট তৈরি হয়েছে। রেফারেলের জন্য রেজিস্ট্রেশন ফি লাগবে না। যাচাইকরণের পর আর্থিক সুবিধা চালু হবে।' : 'রিসেলার অ্যাকাউন্ট তৈরি হয়েছে। যাচাইকরণের পর আর্থিক সুবিধা চালু হবে।')); return res.redirect(fee ? '/reseller/registration-fee' : '/reseller/dashboard'); }); } catch (error) { return next(error); } }
  if (!name || !phone || !password) {
    return res.render('reseller/auth', {
      mode: 'register',
      error: 'নাম, মোবাইল নম্বর এবং পাসওয়ার্ড আবশ্যক।',
    });
  }

  const exists = db.get('SELECT id FROM resellers WHERE phone = ?', phone.trim());
  if (exists) {
    return res.render('reseller/auth', {
      mode: 'register',
      error: 'এই মোবাইল নম্বরে ইতিমধ্যে রিসেলার অ্যাকাউন্ট রয়েছে। লগইন করুন।',
    });
  }

  const hash = bcrypt.hashSync(password, 10);
  const result = db.run(
    `INSERT INTO resellers (name, shop_name, phone, email, balance, deposit_amount, password_hash, verified, status)
     VALUES (?, ?, ?, ?, 0, 0, ?, 0, 1)`,
    name.trim(),
    (shop_name || '').trim(),
    phone.trim(),
    (email || '').trim(),
    hash
  );

  const newReseller = db.get('SELECT * FROM resellers WHERE id = ?', result.lastInsertRowid);
  const sessionUser = {
    id: newReseller.id,
    name: newReseller.name,
    shop_name: newReseller.shop_name,
    phone: newReseller.phone,
    email: newReseller.email,
  };
  return rotateResellerSession(req, sessionUser, error => {
    if (error) return next(error);
    req.flash('success', 'রিসেলার অ্যাকাউন্ট তৈরি হয়েছে! এখন পাইকারি ক্যাটালগ থেকে অর্ডার প্লেস করতে পারবেন।');
    return res.redirect('/reseller/dashboard');
  });
});

router.post('/reseller/logout', requireCsrf, (req, res, next) => {
  // regenerate() only changes the session id, so the signed-in reseller must be removed first.
  delete req.session.resellerUser;
  return rotateResellerSession(req, null, error => { if (error) return next(error); return res.redirect('/reseller/login'); });
});

// ─── Protected Reseller Portal Routes ───
router.use('/reseller', (req, res, next) => {
  if (mysqlActive()) {
    res.locals.allowOrderCreation = true;
    res.locals.allowFinancialMutations = true;
  }
  next();
}, requireReseller);

router.get('/reseller/dashboard', async (req, res, next) => {
  if (mysqlActive()) {
    try {
      const id = req.session.resellerUser.id;
      const origin = `${req.protocol}://${req.get('host')}`;
      const [reseller, summary, orders, hotProducts, regFeeStatus, refInfo, referredCount] = await Promise.all([
        resellerPortal.getProfile(id),
        resellerPortal.getDashboardSummary(id),
        resellerPortal.listOrders(id, { page: 1, perPage: 8 }),
        resellerPortal.listPublicProducts(),
        regFeeRepo.getRegFeeStatus(id),
        referralService.getOrCreateReferralCode('reseller', id, origin),
        resellerPortal.countReferred(id)
      ]);
      const bonus = await require('../repositories/resellerBonusRepository').getResellerSummary(id).catch(() => null);
      const quality = await require('../services/partnerQualityService').resellerQuality(require('../db/mysqlPool').createQueryClient(require('../db/mysqlPool').getPool()), id).catch(() => null);
      return res.render('reseller/dashboard', {
        regFeeStatus,
        bonus,
        quality,
        origin,
        resellerReferral: { link: refInfo.code ? `${origin}/reseller/register?ref=${encodeURIComponent(refInfo.code)}` : '', code: refInfo.code || '', count: referredCount },
        reseller,
        totalOrders: Number(summary.total_orders || 0),
        deliveredCount: Number(summary.delivered_orders || 0),
        pendingCount: Number(summary.pending_orders || 0),
        totalEstimatedProfit: (Number(summary.total_earned_paisa || 0) / 100).toFixed(2),
        recentOrders: orders.orders,
        hotProducts: hotProducts.slice(0, 6),
        allowOrderCreation: true,
        recordedMargin: true,
        canonicalDashboard: true
      });
    } catch (error) { return next(error); }
  }
  const reseller = db.get('SELECT * FROM resellers WHERE id = ?', req.session.resellerUser.id);
  const myOrders = db.all(
    `SELECT o.*, COALESCE(os.name, o.status) AS status_label, COALESCE(os.badge_class, 'sb-1') AS badge_class
     FROM orders o
     LEFT JOIN order_statuses os ON os.slug = o.status
     WHERE o.reseller_id = ?
     ORDER BY o.id DESC`,
    reseller.id
  );

  const deliveredOrders = myOrders.filter((o) => o.status === 'completed');
  const pendingOrders = myOrders.filter((o) => o.status === 'pending' || o.status === 'processing');
  const totalEstimatedProfit = myOrders
    .filter((o) => o.status !== 'cancelled')
    .reduce((s, o) => s + Number(o.reseller_profit || 0), 0);

  const hotProducts = db.all(
    `SELECT p.*, c.name AS category_name,
            CASE WHEN p.wholesale_price > 0 THEN p.wholesale_price ELSE 0 END AS reseller_cost
     FROM products p
     LEFT JOIN categories c ON c.id = p.category_id
     WHERE p.status = 1
     ORDER BY p.sold_count DESC, p.id ASC LIMIT 6`
  );

  res.render('reseller/dashboard', {
    canonicalDashboard: false,
    reseller,
    totalOrders: myOrders.length,
    deliveredCount: deliveredOrders.length,
    pendingCount: pendingOrders.length,
    totalEstimatedProfit,
    recentOrders: myOrders.slice(0, 8),
    hotProducts,
  });
});

// ─── Reseller Wholesale Product Catalog ───
router.post('/reseller/team/create', requireCsrf, async (req, res, next) => {
  if (!mysqlActive()) return res.redirect('/reseller/dashboard');
  try {
    await require('../repositories/resellerBonusRepository').createTeam(req.session.resellerUser.id, req.body.team_name);
    req.flash('success', 'টিম তৈরি হয়েছে। এবার টিমের লিংক শেয়ার করুন।');
  } catch (error) {
    if (!error.statusCode || error.statusCode >= 500) return next(error);
    req.flash('error', error.message);
  }
  return res.redirect('/reseller/dashboard');
});

router.get('/reseller/kit', async (req, res, next) => {
  if (!mysqlActive()) return res.redirect('/reseller/dashboard');
  try {
    const products = await resellerPortal.listPublicProducts();
    return res.render('reseller/kit', { products: products.slice(0, 60), origin: `${req.protocol}://${req.get('host')}` });
  } catch (error) { return next(error); }
});

router.get('/reseller/products', async (req, res, next) => {
  const q = String(req.query.q || '').trim();
  if (mysqlActive()) { try { const products=await resellerPortal.listPublicProducts(q); return res.render('reseller/products',{products,searchQuery:q,allowOrderCreation:true,canonicalCatalog:true}); } catch(error) { return next(error); } }
  const products = db.all(
    `SELECT p.*, c.name AS category_name,
            CASE WHEN p.wholesale_price > 0 THEN p.wholesale_price ELSE 0 END AS reseller_cost
     FROM products p
     LEFT JOIN categories c ON c.id = p.category_id
     WHERE p.status = 1 AND (? = '' OR p.name LIKE ? OR c.name LIKE ?)
     ORDER BY p.id ASC`,
    q,
    `%${q}%`,
    `%${q}%`
  );
  res.render('reseller/products', { products, searchQuery: q, canonicalCatalog: false });
});

// Quote returns only reseller-facing totals; vendor entitlement and fee inputs remain private.
router.get('/reseller/orders/quote', async (req,res,next)=>{
  if(!mysqlActive())return res.status(409).json({error:'Secure quote is unavailable.'});
  try{
    const mode=String(req.query.pricing_mode||'');
    const sellingUnitPricePaisa=mode==='reseller_price'?bdtToPaisa(req.query.selling_unit_price):null;
    const quote=await resellerOrderRepository.quote({productId:req.query.product_id,variantId:req.query.variant_id||null,mode,quantity:req.query.qty,sellingUnitPricePaisa});
    return res.json({productAmountPaisa:quote.productAmountPaisa,resellerEarningPaisa:quote.resellerEarningPaisa});
  }catch(error){if(['VALIDATION_ERROR','NOT_FOUND','CONFLICT'].includes(error.code)||error instanceof TypeError||error instanceof RangeError||error instanceof SyntaxError)return res.status(400).json({error:'Current price is not eligible.'});return next(error);}
});

// ─── Reseller Dropship Order Builder ───
router.get('/reseller/orders/create', async (req, res, next) => {
  if (mysqlActive()) { try { const products=await resellerPortal.listPublicProducts(''); const selectedId=Number(req.query.product_id||products[0]?.id||0); const settings=await settingsRepository.getAllSettings(); return res.render('reseller/order-create',{products,selectedId,insideCharge:Number(settings.inside_dhaka_charge||60),outsideCharge:Number(settings.outside_dhaka_charge||120),requestKey:crypto.randomBytes(24).toString('hex'),canonicalOrder:true}); } catch(error){return next(error);} }
  const products = db.all(
    `SELECT p.*,
            CASE WHEN p.wholesale_price > 0 THEN p.wholesale_price ELSE 0 END AS reseller_cost
     FROM products p
     WHERE p.status = 1 AND p.stock > 0
     ORDER BY p.id ASC`
  );
  const selectedId = Number(req.query.product_id || (products[0] ? products[0].id : 0));
  const settings = db.getSettings();
  res.render('reseller/order-create', {
    products,
    selectedId,
    insideCharge: Number(settings.inside_dhaka_charge || 60),
    outsideCharge: Number(settings.outside_dhaka_charge || 120),
  });
});

router.post('/reseller/orders/create', requireCsrf, async (req, res, next) => {
  if (mysqlActive()) { try { const settings=await settingsRepository.getAllSettings(); const area=String(req.body.shipping_area||''); const fee=area==='ঢাকার ভিতরে'?Number(settings.inside_dhaka_charge||60):area==='ঢাকার বাইরে'?Number(settings.outside_dhaka_charge||120):NaN; const result=await resellerOrderRepository.create(req.body,{resellerId:req.session.resellerUser.id,shippingPaisa:Math.round(fee*100),ip:req.ip}); req.flash('success',result.replayed?'এই অর্ডার আগেই জমা হয়েছে।':'রিসেলার অর্ডার তৈরি হয়েছে; লাভ ডেলিভারি সম্পন্ন হলে ওয়ালেটে যোগ হবে।'); return res.redirect(result.digital?`/reseller/digital/${result.id}`:'/reseller/orders'); } catch(error){ if(['CONFLICT','NOT_FOUND','VALIDATION_ERROR'].includes(error.code)||error instanceof TypeError||error instanceof RangeError){req.flash('error',error.message);return res.redirect('/reseller/orders/create');} return next(error);} }
  const reseller = db.get('SELECT * FROM resellers WHERE id = ?', req.session.resellerUser.id);
  const {
    product_id,
    qty,
    size,
    selling_unit_price,
    customer_name,
    phone,
    address,
    shipping_area,
    note,
  } = req.body;

  const prod = db.get(
    `SELECT p.*,
            CASE WHEN p.wholesale_price > 0 THEN p.wholesale_price ELSE 0 END AS reseller_cost
     FROM products p WHERE p.id = ? AND p.status = 1`,
    Number(product_id)
  );
  if (!prod) {
    req.flash('error', 'পণ্য নির্বাচন সঠিক নয়।');
    return res.redirect('/reseller/orders/create');
  }

  const orderQty = Math.max(1, Number(qty || 1));
  const unitCost = Number(prod.reseller_cost);
  const sellUnit = Math.max(unitCost, Number(selling_unit_price || prod.new_price));
  const profit = Math.max(0, (sellUnit - unitCost) * orderQty);

  const settings = db.getSettings();
  const ship =
    shipping_area === 'ঢাকার বাইরে'
      ? Number(settings.outside_dhaka_charge || 120)
      : Number(settings.inside_dhaka_charge || 60);

  const subtotal = sellUnit * orderQty;
  const totalAmount = subtotal + ship;
  const inv = generateInvoiceId();

  const ordRes = db.run(
    `INSERT INTO orders
    (invoice_id, reseller_id, reseller_profit, customer_name, phone, address, shipping_area, shipping_charge,
     subtotal, discount, amount, payment_method, status, traffic_source, order_type, note, is_seen)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'Cash On Delivery', 'pending', 'Reseller', 'reseller', ?, 0)`,
    inv,
    reseller.id,
    profit,
    customer_name.trim(),
    phone.trim(),
    address.trim(),
    shipping_area || 'ঢাকার ভিতরে',
    ship,
    subtotal,
    totalAmount,
    `[Reseller: ${reseller.shop_name || reseller.name}] ${note || ''}`.trim()
  );

  db.run(
    `INSERT INTO order_items (order_id, product_id, product_name, product_image, price, qty, size)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ordRes.lastInsertRowid,
    prod.id,
    prod.name,
    prod.image,
    sellUnit,
    orderQty,
    size || (prod.sizes ? prod.sizes.split(',')[0].trim() : '১ কেজি')
  );

  db.run(
    'UPDATE products SET stock = MAX(0, stock - ?), sold_count = sold_count + ? WHERE id = ?',
    orderQty,
    orderQty,
    prod.id
  );

  req.flash('success', `রিসেলার অর্ডার #${inv} প্লেস হয়েছে! ডেলিভারি শেষে আপনার ওয়ালেটে লাভ ৳${profit} যুক্ত হবে।`);
  res.redirect('/reseller/orders');
});

router.get('/reseller/orders/:id', async (req, res, next) => {
  if (!mysqlActive()) return res.redirect('/reseller/orders');
  try {
    const data = await resellerPortal.getOrderDetails(req.session.resellerUser.id, req.params.id);
    if (data.order && data.order.fulfilment_type === 'digital') return res.redirect(`/reseller/digital/${data.order.id}`);
    return res.render('reseller/order-detail', { ...data, order: data.order, items: data.items, allowOrderCreation: true });
  } catch (error) {
    if (error.statusCode === 404 || error.code === 'NOT_FOUND') {
      return res.status(404).render('reseller/unsupported-operation', { message: 'অর্ডার পাওয়া যায়নি।' });
    }
    return next(error);
  }
});

router.post('/reseller/orders/:id/cancel', requireCsrf, async (req, res, next) => {
  if (!mysqlActive()) return res.redirect('/reseller/orders');
  const resellerId = req.session.resellerUser.id;
  const orderId = Number(req.params.id);
  const note = String(req.body.reason || 'Cancelled by reseller').trim().slice(0, 255);
  const reason = note.length >= 3 ? note : 'Cancelled by reseller';
  try {
    const data = await resellerPortal.getOrderDetails(resellerId, orderId);
    if (data.order.status !== 'pending') {
      req.flash('error', 'শুধুমাত্র অপেক্ষমাণ (pending) অর্ডার বাতিল করা সম্ভব।');
      return res.redirect(`/reseller/orders/${orderId}`);
    }
    const requestKey = `reseller-cancel:${orderId}:${crypto.randomBytes(12).toString('hex')}`;
    await phase08Repository.transitionOrder(
      orderId,
      'cancelled',
      reason,
      { id: resellerId, type: 'reseller' },
      requestKey
    );
    req.flash('success', `অর্ডার #${data.order.invoice_id} সফলভাবে বাতিল করা হয়েছে।`);
    return res.redirect(`/reseller/orders/${orderId}`);
  } catch (error) {
    if (['CONFLICT', 'NOT_FOUND', 'VALIDATION_ERROR'].includes(error.code) || error instanceof TypeError || error instanceof RangeError) {
      req.flash('error', error.message);
      return res.redirect(`/reseller/orders/${orderId}`);
    }
    return next(error);
  }
});

router.get('/reseller/orders', async (req, res, next) => {
  if (mysqlActive()) {
    try {
      const result = await resellerPortal.listOrders(req.session.resellerUser.id, {
        page: req.query.page || 1,
        perPage: 20,
        status: req.query.status || '',
        search: req.query.q || ''
      });
      return res.render('reseller/orders', { ...result, orders: result.orders, canonicalOrders: true, allowOrderCreation: true });
    } catch (error) { return next(error); }
  }
  const orders = db.all(
    `SELECT o.*, COALESCE(os.name, o.status) AS status_label, COALESCE(os.badge_class, 'sb-1') AS badge_class
     FROM orders o
     LEFT JOIN order_statuses os ON os.slug = o.status
     WHERE o.reseller_id = ?
     ORDER BY o.id DESC`,
    req.session.resellerUser.id
  );
  res.render('reseller/orders', { orders, canonicalOrders: false });
});

// ─── Reseller Deposits & Withdrawals ───
router.get('/reseller/transactions', async (req,res,next)=>{
  if(!mysqlActive()) return res.redirect('/reseller/deposits');
  try{const id=req.session.resellerUser.id;const [reseller,result]=await Promise.all([resellerPortal.getProfile(id),resellerPortal.listTransactions(id,req.query.type||'',{page:req.query.page||1})]);return res.render('reseller/wallet',{mode:'history',reseller,transactions:result.transactions,pagination:result,canonicalWallet:true,transactionType:result.type});}catch(error){return next(error);}
});
// Only the shop's own configured manual wallets (the same ones customers pay to) accept deposits.
const depositMethods = async () => (await checkoutRepository.listCheckoutMethods()).filter((method) => method.code !== 'cod');
const depositLimiter = createRateLimiter({ keyPrefix: 'reseller-deposit', windowMs: 60 * 60 * 1000, max: 10 });

// ─── Registration fee ───
router.get('/reseller/registration-fee', async (req, res, next) => {
  if (!mysqlActive()) return res.redirect('/reseller/dashboard');
  try {
    const [status, methods] = await Promise.all([regFeeRepo.getRegFeeStatus(req.session.resellerUser.id), depositMethods()]);
    if (!status.feePaisa) return res.redirect('/reseller/dashboard');
    return res.render('reseller/reg-fee', { status, methods });
  } catch (error) { return next(error); }
});

router.post('/reseller/registration-fee', requireCsrf, depositLimiter, async (req, res, next) => {
  if (!mysqlActive()) return res.redirect('/reseller/dashboard');
  try {
    await resellerPortal.createRegFeePayment(req.session.resellerUser.id, req.body, { methods: await depositMethods() });
    req.flash('success', 'ফি-র তথ্য জমা হয়েছে। অ্যাডমিন টাকা মিলিয়ে অনুমোদন করবেন।');
  } catch (error) {
    if (!error.statusCode || error.statusCode >= 500) return next(error);
    req.flash('error', error.message);
  }
  return res.redirect('/reseller/registration-fee');
});

router.get('/reseller/deposits', async (req, res, next) => {
  if (mysqlActive()) { try { const id=req.session.resellerUser.id; const [reseller,result,methods]=await Promise.all([resellerPortal.getProfile(id),resellerPortal.listTransactions(id,'deposit',{page:req.query.page||1}),depositMethods()]); return res.render('reseller/wallet',{mode:'deposit',reseller,transactions:result.transactions,pagination:result,canonicalWallet:true,depositMethods:methods}); } catch(error) { return next(error); } }
  const reseller = db.get('SELECT * FROM resellers WHERE id = ?', req.session.resellerUser.id);
  const transactions = db.all(
    "SELECT * FROM reseller_transactions WHERE reseller_id = ? AND type = 'deposit' ORDER BY id DESC",
    reseller.id
  );
  res.render('reseller/wallet', { mode: 'deposit', reseller, transactions, canonicalWallet: false });
});

router.post('/reseller/deposits/create', requireCsrf, depositLimiter, async (req, res, next) => {
  if (mysqlActive()) {
    try {
      await resellerPortal.createDepositRequest(req.session.resellerUser.id, req.body, { methods: await depositMethods() });
      req.flash('success', 'ডিপোজিটের তথ্য জমা হয়েছে। অ্যাডমিন টাকা যাচাই করে অনুমোদন করলে ব্যালেন্সে যোগ হবে।');
    } catch (error) {
      if (!error.statusCode || error.statusCode >= 500) return next(error);
      req.flash('error', error.message);
    }
    return res.redirect('/reseller/deposits');
  }
  const resellerId = req.session.resellerUser.id;
  const amount = Number(req.body.amount || 0);
  const method = String(req.body.method || 'bKash').trim();
  const trxId = String(req.body.trx_id || '').trim();

  if (amount < 100 || !trxId) {
    req.flash('error', 'ন্যূনতম ৳১০০ এবং সঠিক TrxID প্রদান করুন।');
    return res.redirect('/reseller/deposits');
  }

  db.run(
    "INSERT INTO reseller_transactions (reseller_id, type, amount, method, trx_id, status) VALUES (?, 'deposit', ?, ?, ?, 'pending')",
    resellerId,
    amount,
    method,
    trxId
  );
  req.flash('success', `৳${amount} ডিপোজিট রিকোয়েস্ট জমা হয়েছে! অ্যাডমিন অনুমোদন করলে ব্যালেন্সে যোগ হবে।`);
  res.redirect('/reseller/deposits');
});

router.get('/reseller/withdrawals', async (req, res, next) => {
  if (mysqlActive()) { try { const id=req.session.resellerUser.id; const [reseller,result]=await Promise.all([resellerPortal.getProfile(id),resellerPortal.listTransactions(id,'withdrawal',{page:req.query.page||1})]); const withdrawFee=await require('../repositories/resellerBonusRepository').withdrawFeeFor(id); return res.render('reseller/wallet',{mode:'withdrawal',reseller,transactions:result.transactions,pagination:result,canonicalWallet:true,withdrawFee}); } catch(error) { return next(error); } }
  const reseller = db.get('SELECT * FROM resellers WHERE id = ?', req.session.resellerUser.id);
  const transactions = db.all(
    "SELECT * FROM reseller_transactions WHERE reseller_id = ? AND type = 'withdrawal' ORDER BY id DESC",
    reseller.id
  );
  res.render('reseller/wallet', { mode: 'withdrawal', reseller, transactions, canonicalWallet: false });
});

router.post('/reseller/withdrawals/create', requireCsrf, async (req, res, next) => {
  if (mysqlActive()) {
    try {
      await partnerWithdrawalRepository.requestResellerWithdrawal(req.session.resellerUser.id, { amount: req.body.amount, method: req.body.method, accountNumber: req.body.trx_id }, { ip: req.ip, userAgent: req.get('user-agent') });
      req.flash('success', 'উইথড্র রিকোয়েস্ট অ্যাডমিনের কাছে পাঠানো হয়েছে।');
      return res.redirect('/reseller/withdrawals');
    } catch (error) {
      if (['CONFLICT', 'NOT_FOUND'].includes(error.code) || error instanceof TypeError || error instanceof RangeError) { req.flash('error', error.message); return res.redirect('/reseller/withdrawals'); }
      return next(error);
    }
  }
  const reseller = db.get('SELECT * FROM resellers WHERE id = ?', req.session.resellerUser.id);
  const amount = Number(req.body.amount || 0);
  const method = String(req.body.method || 'bKash').trim();
  const accountNo = String(req.body.trx_id || '').trim();

  if (amount < 100 || !accountNo) {
    req.flash('error', 'ন্যূনতম ৳১০০ এবং বিকাশ/নগদ অ্যাকাউন্ট নম্বর দিন।');
    return res.redirect('/reseller/withdrawals');
  }
  if (amount > Number(reseller.balance || 0)) {
    req.flash('error', 'আপনার কমিশন ব্যালেন্সে পর্যাপ্ত টাকা নেই।');
    return res.redirect('/reseller/withdrawals');
  }

  db.run('UPDATE resellers SET balance = balance - ? WHERE id = ?', amount, reseller.id);
  db.run(
    "INSERT INTO reseller_transactions (reseller_id, type, amount, method, trx_id, status) VALUES (?, 'withdrawal', ?, ?, ?, 'pending')",
    reseller.id,
    amount,
    method,
    accountNo
  );
  req.flash('success', `৳${amount} কমিশন উইথড্র রিকোয়েস্ট পাঠানো হয়েছে!`);
  res.redirect('/reseller/withdrawals');
});

// ─── Reseller Profile ───
router.get('/reseller/profile', async (req, res, next) => {
  if (mysqlActive()) { try { return res.render('reseller/profile', { reseller: await resellerPortal.getProfile(req.session.resellerUser.id), canonicalProfile: true }); } catch (error) { return next(error); } }
  const reseller = db.get('SELECT * FROM resellers WHERE id = ?', req.session.resellerUser.id);
  res.render('reseller/profile', { reseller });
});

// Co-branding: the reseller submits the shop name and logo shown on parcels; an admin reviews it.
const brandingUpload = require('../middleware/upload');
const dropBrandingFile = (req) => { if (req.file && req.file.path) brandingUpload.safeUnlink(req.file.path); };
router.post('/reseller/profile/branding', brandingUpload.single('logo_file'),
  (req, res, next) => requireCsrf(req, res, (error) => { if (error) dropBrandingFile(req); next(error); }),
  (req, res, next) => (req.file ? brandingUpload.requireRealImage(req, res, (error) => { if (error) dropBrandingFile(req); next(error); }) : next()),
  async (req, res, next) => {
    try {
      if (!mysqlActive()) { dropBrandingFile(req); req.flash('error', 'ব্র্যান্ডিং শুধু MySQL মোডে চলে।'); return res.redirect('/reseller/profile'); }
      await resellerPortal.submitBranding(req.session.resellerUser.id, { shopName: req.body.shop_name, logoUrl: req.file ? `/uploads/custom/${req.file.filename}` : '' });
      req.flash('success', 'আপনার দোকানের নাম ও লোগো অনুমোদনের জন্য পাঠানো হয়েছে।');
      return res.redirect('/reseller/profile');
    } catch (error) {
      dropBrandingFile(req);
      if (['CONFLICT', 'VALIDATION_ERROR'].includes(error.code)) { req.flash('error', error.message); return res.redirect('/reseller/profile'); }
      return next(error);
    }
  });

router.post('/reseller/profile', requireCsrf, async (req, res, next) => {
  const { name, shop_name, phone, email, new_password } = req.body;
  if (mysqlActive()) { try { const updated = await resellerPortal.updateProfile(req.session.resellerUser.id, { name, shop_name, email, new_password }, { sessionId:req.sessionID, currentPassword:req.body.current_password }); const current = await resellerPortal.getProfile(updated.id); const sessionUser = { id: current.id, name: current.name, shop_name: current.shop_name, phone: current.phone, email: current.email }; return rotateResellerSession(req, sessionUser, error => { if (error) return next(error); req.flash('success', 'রিসেলার প্রোফাইল আপডেট হয়েছে।'); return res.redirect('/reseller/profile'); }); } catch (error) { if (['CONFLICT','VALIDATION_ERROR'].includes(error.code)) { req.flash('error',error.message); return res.redirect('/reseller/profile'); } return next(error); } }
  const rId = req.session.resellerUser.id;
  const currentReseller = db.get('SELECT password_hash FROM resellers WHERE id=?', rId);
  if (new_password && (!currentReseller || !currentReseller.password_hash || !req.body.current_password || !await bcrypt.compare(String(req.body.current_password), currentReseller.password_hash))) {
    req.flash('error', 'বর্তমান পাসওয়ার্ড সঠিক নয়।');
    return res.redirect('/reseller/profile');
  }
  db.run(
    'UPDATE resellers SET name = ?, shop_name = ?, phone = ?, email = ? WHERE id = ?',
    name.trim(),
    (shop_name || '').trim(),
    phone.trim(),
    (email || '').trim(),
    rId
  );
  if (new_password && new_password.trim().length >= 6) {
    const hash = bcrypt.hashSync(new_password.trim(), 10);
    db.run('UPDATE resellers SET password_hash = ? WHERE id = ?', hash, rId);
    await revokeActorSessions('reseller', rId, req.sessionID);
  }
  req.flash('success', 'রিসেলার প্রোফাইল আপডেট হয়েছে!');
  res.redirect('/reseller/profile');
});

module.exports = router;
