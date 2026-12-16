'use strict';
const { isSocialPhone } = require('../utils/socialPhone');

const orderRestriction = require('../services/orderRestrictionService');
const crypto=require('crypto');
const mysql=require('../db/mysqlPool');
const {env}=require('../config/env');
const {normalizeBdPhone,requirePositiveInt,requireString}=require('../utils/validator');
const {ValidationError,ConflictError,AccountPasswordError,NotFoundError}=require('../utils/errors');
const lifecycle=require('./phase08Repository');
const settingsRepository=require('./settingsRepository');
const paymentMethodEligibility=require('../services/paymentMethodEligibility');
const {splitSaleUnit}=require('../services/commissionRules');
const {CONSENT_VERSION, EMPTY_ATTRIBUTION, normalizeAttribution}=require('../analytics/attribution');

function localizedText(locale,bnValue,enValue,fallback=''){
  const en=String(enValue||'').trim(),bn=String(bnValue||'').trim();
  if(locale==='en')return en||bn||fallback;
  return bn||en||fallback;
}
function assertMysql(){if(env.db.client!=='mysql')throw new Error('Canonical checkout requires MySQL/InnoDB.');}
function client(){assertMysql();return mysql.createQueryClient(mysql.getPool());}
function asSafeInteger(value,label){const n=Number(value||0);if(!Number.isSafeInteger(n)||n<0)throw new ValidationError(`${label} is outside the supported integer range.`);return n;}
function lineCanonical(line){return{product_id:line.productId,variant_id:line.variantId,qty:line.qty};}
function unitPrice(product,variant,qty){
  const retail=Number(product.sale_price_paisa)>0?Number(product.sale_price_paisa):Number(product.regular_price_paisa);
  const min=Number(product.wholesale_min_qty||0),wholesale=Number(product.wholesale_price_paisa||0);
  if(Number(product.is_wholesale)===1&&product.approval_status==='approved'&&min>=2&&qty>=min&&wholesale>0&&wholesale<retail)return wholesale;
  return variant&&Number(variant.price_paisa)>0?Number(variant.price_paisa):retail;
}
function normalizeLines(cart){
  if(!Array.isArray(cart)||cart.length<1||cart.length>100)throw new ValidationError('Your cart is empty or contains too many items.');
  const map=new Map();
  for(const item of cart){
    if(!item||typeof item!=='object'||Array.isArray(item))throw new ValidationError('Your cart contains an invalid item.');
    const productId=requirePositiveInt(item.product_id??item.productId??item.id,'product ID');
    const variantId=item.variant_id||item.variantId?requirePositiveInt(item.variant_id??item.variantId,'variant ID'):null;
    const qty=requirePositiveInt(item.qty??item.quantity,'quantity',{max:99});
    const k=`${productId}:${variantId||0}`;const prior=map.get(k);
    const next=(prior?.qty||0)+qty;if(next>99)throw new ValidationError('Per-item quantity cannot exceed 99.');
    map.set(k,{productId,variantId,qty:next});
  }
  const lines=[...map.values()].sort((a,b)=>a.productId-b.productId||(a.variantId||0)-(b.variantId||0));
  return lines;
}
async function loadLines(tx,lines,locale='bn',lock=true){
  const products=await tx.queryAll(`SELECT id,sku,name_bn,name_en,image_url,regular_price_paisa,sale_price_paisa,wholesale_price_paisa,wholesale_min_qty,is_wholesale,approval_status,vendor_id,stock_on_hand,stock_reserved,vendor_stock_on_hand,vendor_stock_reserved,status,is_archived,affiliate_rate_bps FROM products WHERE id IN (${lines.map(()=>'?').join(',')}) ORDER BY id ${lock?'FOR UPDATE':''}`,lines.map(x=>x.productId));
  const productMap=new Map(products.map(p=>[Number(p.id),p]));
  const vendorIds=[...new Set(products.map(p=>Number(p.vendor_id)).filter(Boolean))];
  const vendors=vendorIds.length?await tx.queryAll(`SELECT id,lifecycle_status,status,commission_rate_bps FROM vendors WHERE id IN (${vendorIds.map(()=>'?').join(',')}) ORDER BY id ${lock?'FOR UPDATE':''}`,vendorIds):[];
  const vendorMap=new Map(vendors.map(v=>[Number(v.id),v]));
  const variantIds=lines.filter(x=>x.variantId).map(x=>x.variantId);
  const variants=variantIds.length?await tx.queryAll(`SELECT id,product_id,variant_sku,supplier_sku,size_label,color_label,price_paisa,stock_on_hand,stock_reserved,status,image_url FROM product_variants WHERE id IN (${variantIds.map(()=>'?').join(',')}) ORDER BY id ${lock?'FOR UPDATE':''}`,variantIds):[];
  const variantMap=new Map(variants.map(v=>[Number(v.id),v]));
  const result=[];
  for(const line of lines){
    const p=productMap.get(line.productId);if(!p||Number(p.status)!==1||Number(p.is_archived)===1||p.approval_status!=='approved')throw new ConflictError(`Product ${line.productId} is unavailable.`);
    if(p.vendor_id){const owner=vendorMap.get(Number(p.vendor_id));if(!owner||Number(owner.status)!==1||owner.lifecycle_status!=='active')throw new ConflictError(`Product ${line.productId} is unavailable.`);}
    const v=line.variantId?variantMap.get(line.variantId):null;
    if(line.variantId&&(!v||Number(v.product_id)!==line.productId||Number(v.status)!==1))throw new ConflictError(`Variant ${line.variantId} is unavailable.`);
    const price=asSafeInteger(unitPrice(p,v,line.qty),'Unit price');if(price<1)throw new ConflictError(`Product ${line.productId} has no valid sale price.`);
    const pool=p.vendor_id?'vendor':'warehouse';
    const hand=Number(v?v.stock_on_hand:p[pool==='vendor'?'vendor_stock_on_hand':'stock_on_hand']);
    const held=Number(v?v.stock_reserved:p[pool==='vendor'?'vendor_stock_reserved':'stock_reserved']);
    if(!Number.isSafeInteger(hand)||!Number.isSafeInteger(held)||hand-held<line.qty)throw new ConflictError(`Insufficient available stock for product ${line.productId}.`);
    const lineTotalPaisa=price*line.qty;if(!Number.isSafeInteger(lineTotalPaisa))throw new ValidationError('Order line total exceeds the safe calculation range.');
    result.push({...line,product:p,variant:v,vendorCommissionRateBps:Number(vendorMap.get(Number(p.vendor_id))?.commission_rate_bps||0),unitPricePaisa:price,lineTotalPaisa,name:localizedText(locale,p.name_bn,p.name_en,p.sku),image:String(v?.image_url||p.image_url||''),size:String(v?.size_label||''),color:String(v?.color_label||'')});
  }
  return result;
}
// One delivery charge per seller: each vendor ships and books its own courier; Mr. Tumi's own stock counts as one seller.
const{displayColorName}=require('../utils/colorName');
function sellerKeyOf(product){return product&&product.vendor_id?`v${Number(product.vendor_id)}`:'own';}
async function quoteCart(cart,{locale='bn'}={}){
  assertMysql();const lines=normalizeLines(cart);const tx=client();const loaded=await loadLines(tx,lines,locale,false);
  return{items:loaded.map(x=>({product_id:x.productId,variant_id:x.variantId,qty:x.qty,name:x.name,image:x.image,price_paisa:x.unitPricePaisa,price:x.unitPricePaisa/100,size:x.size,color:x.color,seller_key:sellerKeyOf(x.product)})),subtotalPaisa:loaded.reduce((s,x)=>s+x.lineTotalPaisa,0),count:loaded.reduce((s,x)=>s+x.qty,0),sellerCount:new Set(loaded.map(x=>sellerKeyOf(x.product))).size};
}
function fallbackDeliveryLocations(siteSettings={}){
  const chargePaisa=(value,fallback)=>{
    const amount=Number(value||fallback);
    return Number.isFinite(amount)&&amount>=0?Math.round(amount*100):fallback*100;
  };
  return [
    {id:1,division:'Dhaka',district:'Dhaka',upazila:'ঢাকার ভিতরে',delivery_charge_paisa:chargePaisa(siteSettings.inside_dhaka_charge,60)},
    {id:2,division:'All',district:'All',upazila:'ঢাকার বাইরে',delivery_charge_paisa:chargePaisa(siteSettings.outside_dhaka_charge,120)},
  ];
}
async function listDeliveryLocations(){
  assertMysql();
  const locations=await client().queryAll('SELECT id,division,district,upazila,delivery_charge_paisa FROM delivery_locations WHERE status=1 ORDER BY division,district,upazila,id');
  if(locations.length)return locations;
  return fallbackDeliveryLocations(await settingsRepository.getAllSettings());
}
async function listCheckoutMethods(){
  assertMysql();
  const rows = await client().queryAll(
    "SELECT code,name,account_number,instructions,instructions_bn,gateway_type,mode,status,is_active,qr_image_url FROM payment_gateways WHERE status=1 AND (is_active=1 OR is_active IS NULL) AND code IN ('cod','bkash_manual','nagad_manual','rocket_manual','bangla_qr_manual','bangla_qr','bkash','nagad','rocket') ORDER BY id"
  );
  // Display and order creation share one eligibility rule; nothing is synthesized.
  return paymentMethodEligibility.selectCheckoutMethods(rows);
}
function couponAmount(row,subtotal){
  if(!row)return{amount:0,code:''};
  if(Number(row.status)!==1||row.expires_at&&new Date(row.expires_at).getTime()<=Date.now()||row.usage_limit!=null&&Number(row.used_count)>=Number(row.usage_limit)||subtotal<Number(row.min_purchase_paisa||0))throw new ValidationError('Coupon is invalid, expired, exhausted, or below its minimum order amount.');
  const val=asSafeInteger(row.discount_value,'Coupon value');let amount;
  if(row.discount_type==='percent'){if(val>100)throw new ValidationError('Coupon percentage is invalid.');amount=Number((BigInt(subtotal)*BigInt(val))/100n);}
  else if(row.discount_type==='fixed')amount=val;
  else throw new ValidationError('This coupon type is not supported at checkout.');
  if(row.max_discount_paisa!=null)amount=Math.min(amount,asSafeInteger(row.max_discount_paisa,'Coupon maximum discount'));
  return{amount:Math.min(subtotal,amount),code:String(row.code)};
}
/** A price agreed with a seller's AI Manager is a coupon for that one product; it does nothing without it. */
function assertCouponProduct(row,lines){
  if(row&&row.only_product_id&&!lines.some(l=>Number(l.productId)===Number(row.only_product_id)))throw new ValidationError('This coupon is only for the product it was given for. Add that product to your order.');
}
/** How much of one line's unit price the seller gives up for a coupon the seller funded (a bargained price). */
function sellerFundedUnit(row,coupon,item,vendorId){
  if(!row||!row.funded_by_vendor_id||!coupon.amount||Number(row.funded_by_vendor_id)!==Number(vendorId))return 0;
  if(row.only_product_id&&Number(row.only_product_id)!==Number(item.productId))return 0;
  return Math.floor(coupon.amount/Math.max(1,item.qty));
}
async function validateCoupon(code,cart,{locale='bn'}={}){
  assertMysql();const clean=String(code||'').trim().toUpperCase();if(!clean)throw new ValidationError('Enter a coupon code.');
  const lines=normalizeLines(cart);
  return mysql.withTransaction(async tx=>{
    const loaded=await loadLines(tx,lines,locale,false);
    const subtotalPaisa=loaded.reduce((sum,line)=>sum+line.lineTotalPaisa,0);
    if(!Number.isSafeInteger(subtotalPaisa))throw new ValidationError('Order subtotal exceeds the safe calculation range.');
    const row=await tx.queryOne('SELECT code,discount_type,discount_value,min_purchase_paisa,max_discount_paisa,usage_limit,used_count,expires_at,status,funded_by_vendor_id,only_product_id FROM coupons WHERE UPPER(code)=? LIMIT 1',[clean]);
    assertCouponProduct(row,loaded);
    return{...couponAmount(row,subtotalPaisa),subtotalPaisa};
  },{isolationLevel:'REPEATABLE READ'});
}
async function resolveQuickOrderVariant(productId,size,color){
  assertMysql();const id=requirePositiveInt(productId,'product ID');const selectedSize=String(size||'').trim().slice(0,191);const selectedColor=String(color||'').trim().slice(0,191);
  const variants=await client().queryAll('SELECT id,size_label,color_label,status FROM product_variants WHERE product_id=? ORDER BY id',[id]);
  if(!variants.length)return null;
  const matches=variants.filter(v=>Number(v.status)===1).filter(v=>{const vSize=String(v.size_label||'').trim(),vColor=String(v.color_label||'').trim();return(!vSize||vSize===selectedSize)&&(!vColor||vColor===selectedColor||displayColorName(vColor)===displayColorName(selectedColor));});
  if(matches.length!==1)throw new ConflictError('The selected product size/color is no longer available. Refresh the product and choose a valid option.');
  return Number(matches[0].id);
}
async function quoteQuickOrder({productId,qty,size,color,deliveryLocationId,locale='bn'}){
  assertMysql();const variantId=await resolveQuickOrderVariant(productId,size,color);const cartQuote=await quoteCart([{product_id:productId,variant_id:variantId,qty}],{locale});
  const location=await client().queryOne('SELECT id,delivery_charge_paisa FROM delivery_locations WHERE id=? AND status=1',[requirePositiveInt(deliveryLocationId,'delivery location')]);
  if(!location)throw new ValidationError('Select an active, configured delivery location.');
  const shippingPaisa=asSafeInteger(location.delivery_charge_paisa,'Delivery charge');const totalPaisa=cartQuote.subtotalPaisa+shippingPaisa;
  if(!Number.isSafeInteger(totalPaisa))throw new ValidationError('Order total exceeds the supported calculation range.');
  return{variantId,subtotalPaisa:cartQuote.subtotalPaisa,shippingPaisa,totalPaisa,unitPricePaisa:cartQuote.items[0].price_paisa};
}
function normalizeSenderNumber(raw,brand){
  if(brand==='rocket'){const rocket=paymentMethodEligibility.normalizeWalletNumber(raw,'rocket');if(rocket)return rocket;}
  return normalizeBdPhone(raw,'sender mobile number');
}
async function createOrder(input,options={}){
  const {locale='bn',sessionCustomer=null,ip='',requestKey,cart,incompleteOrderId=null,sessionSid='',analyticsConsent=false,attribution=null,clearSavedCart=true,deadlockRetry=0,campaignSlug='',verifiedAccountId=null,digitalMode=false}=options;
  const attributionAllowed=env.analyticsAttributionEnabled&&analyticsConsent===true;
  const attributionData=attributionAllowed?normalizeAttribution(attribution||{}):EMPTY_ATTRIBUTION;
  assertMysql();const name=requireString(input.customer_name,'customer name',{min:2,max:191});const phone=normalizeBdPhone(input.phone);const address=digitalMode?'Digital order - nothing to deliver':requireString(input.address,'shipping address',{min:5,max:2000});const zoneId=digitalMode?0:requirePositiveInt(input.delivery_location_id,'delivery location');const note=String(input.note||'').trim().slice(0,1000);
  const paymentMethod=String(input.payment_method||'cod').trim().toLowerCase();if(!/^[a-z0-9_-]{1,48}$/.test(paymentMethod))throw new ValidationError('Select a valid payment method.');
  const manualBrand=paymentMethod.replace(/^manual_/,'').replace(/_manual$/,'');
  const isManualPayment=paymentMethod!=='cod';
  if(digitalMode&&!isManualPayment)throw new ValidationError('Digital goods are paid in advance. Choose Bangla QR, bKash, Nagad, or Rocket.');
  if(isManualPayment&&!['bangla_qr','bkash','nagad','rocket'].includes(manualBrand))throw new ValidationError('Choose Cash on Delivery, Bangla QR, bKash, Nagad, or Rocket.');
  const trxId=isManualPayment?requireString(input.trx_id,'Transaction ID',{min:4,max:128}).trim():'';
  const senderNumber=isManualPayment?normalizeSenderNumber(input.sender_number,manualBrand):'';
  const recoveryId=incompleteOrderId?requirePositiveInt(incompleteOrderId,'incomplete order ID'):null;
  const campaignKey=campaignSlug?requireString(campaignSlug,'campaign slug',{min:1,max:191}):'';const key=requireString(recoveryId?`incomplete:${recoveryId}`:requestKey,'checkout request key',{min:8,max:100});const lines=normalizeLines(cart);if(campaignKey&&lines.length!==1)throw new ValidationError('Campaign checkout accepts exactly one campaign product.');
  const payload={name,phone,address,zoneId,note,paymentMethod,lines:lines.map(lineCanonical),coupon:String(input.coupon_code||'').trim().toUpperCase(),recoveryId,campaignSlug:campaignKey};
  if(isManualPayment){payload.trxId=trxId;payload.senderNumber=senderNumber;}
  const useWallet=input.use_wallet==='yes';
  if(digitalMode&&useWallet)throw new ValidationError('Wallet money cannot be used for digital goods.');
  if(useWallet)payload.useWallet=true;
  const payloadHash=crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  try {
  // Keep the result: the notifications below must run after the order has committed.
  const result=await mysql.withTransaction(async tx=>{
    const replay=await tx.queryOne('SELECT id,invoice_no,checkout_request_hash FROM orders WHERE idempotency_key=?',[key]);
    if(replay){if(replay.checkout_request_hash!==payloadHash)throw new ConflictError('This checkout request key was already used with different order details.');return{id:Number(replay.id),invoiceNo:replay.invoice_no,replayed:true};}
    const blocked=await tx.queryOne('SELECT id FROM ip_blocks WHERE status=1 AND ip_or_phone IN (?,?) LIMIT 1 FOR UPDATE',[phone,String(ip||'').slice(0,64)]);
    if(blocked)throw new ConflictError('This phone number or IP address is blocked from placing orders.');
    const gateway=await tx.queryOne("SELECT code,gateway_type,mode,status,is_active,account_number,instructions,instructions_bn,qr_image_url FROM payment_gateways WHERE (code=? OR code=REPLACE(?,'_manual','') OR code=CONCAT(?,'_manual')) AND status=1 AND (is_active=1 OR is_active IS NULL) LIMIT 1 FOR UPDATE",[paymentMethod,paymentMethod,paymentMethod]);
    if(!gateway || (isManualPayment && !['bangla_qr','bkash','nagad','rocket'].includes(manualBrand)))throw new ConflictError('This payment method is not active or is not supported at checkout.');
    // Same rule as listCheckoutMethods(): disabled, incomplete or forged methods are rejected.
    paymentMethodEligibility.assertCheckoutMethodAllowed(gateway,paymentMethod);
    const zone=digitalMode?{id:null,division:'',district:'',upazila:'',delivery_charge_paisa:0}:await tx.queryOne('SELECT id,division,district,upazila,delivery_charge_paisa FROM delivery_locations WHERE id=? AND status=1 FOR UPDATE',[zoneId]);
    if(!zone)throw new ValidationError('Select an active, configured delivery location.');
    let recovery=null;
    if(recoveryId){
      const sessionHash=crypto.createHmac('sha256',env.sessionSecret).update(String(sessionSid||'')).digest('hex');
      recovery=await tx.queryOne('SELECT id,status,phone,session_sid,consent_withdrawn_at FROM incomplete_orders WHERE id=? FOR UPDATE',[recoveryId]);
      if(!recovery||recovery.session_sid!==sessionHash||recovery.consent_withdrawn_at||!['abandoned','contacted','recovery_started'].includes(recovery.status)||recovery.phone!==phone)throw new ConflictError('This saved checkout record is not available for this session and phone.');
    }
    let campaign=null;
    if(campaignKey){
      campaign=await tx.queryOne("SELECT id,slug,title,product_id,offer_price_paisa,publish_state,status,free_delivery FROM campaigns WHERE slug=? FOR UPDATE",[campaignKey]);
      if(!campaign||Number(campaign.status)!==1||campaign.publish_state!=='published')throw new ConflictError('This campaign is not active.');
      if(Number(campaign.product_id)!==lines[0].productId)throw new ConflictError('The campaign product changed; reload the campaign and try again.');
    }
    const items=await loadLines(tx,lines,locale,true);
    // Digital goods and ordinary goods never share an order, and a seller with an unresolved problem cannot sell.
    const digitalGoods=require('../services/digitalGoodsService');
    const digitalIds=await digitalGoods.digitalProductIds(tx,items.map(x=>x.productId));
    if(digitalMode){
      if(items.length!==1||!digitalIds.has(Number(items[0].productId)))throw new ConflictError('This order is not a digital goods order.');
    }else if(digitalIds.size>0)throw new ConflictError('Digital goods are bought with the Buy now button on the product page.');
    for(const item of items){if(item.product&&item.product.vendor_id)await digitalGoods.assertSellerCanSell(tx,'vendor',item.product.vendor_id);}
    await orderRestriction.assertOrderAllowed(tx,{phone,ip,items,locale});
    if(digitalMode){
      await digitalGoods.assertDigitalOrderAllowed(tx,{phone,ip,productId:items[0].productId});
    }
    if(campaign){const offer=asSafeInteger(campaign.offer_price_paisa,'Campaign offer price');if(offer<1)throw new ConflictError('This campaign has no valid offer price.');items[0].unitPricePaisa=offer;items[0].lineTotalPaisa=offer*items[0].qty;if(!Number.isSafeInteger(items[0].lineTotalPaisa))throw new ValidationError('Campaign line total exceeds the safe calculation range.');}
    const subtotal=items.reduce((s,x)=>s+x.lineTotalPaisa,0);if(!Number.isSafeInteger(subtotal))throw new ValidationError('Order subtotal exceeds the safe calculation range.');
    // The admin can switch on free delivery for one campaign.
    const chargePerSeller=campaign&&Number(campaign.free_delivery)===1?0:asSafeInteger(zone.delivery_charge_paisa,'Delivery charge');
    const sellerCount=new Set(items.map(x=>sellerKeyOf(x.product))).size||1;
    const shipping=chargePerSeller*sellerCount;if(!Number.isSafeInteger(shipping))throw new ValidationError('Delivery charge exceeds the supported calculation range.');
    let coupon={amount:0,code:''};const couponCode=String(input.coupon_code||'').trim().toUpperCase();
    let couponRow=null;
    if(couponCode){const row=await tx.queryOne('SELECT code,discount_type,discount_value,min_purchase_paisa,max_discount_paisa,usage_limit,used_count,expires_at,status,funded_by_vendor_id,only_product_id FROM coupons WHERE UPPER(code)=? FOR UPDATE',[couponCode]);couponRow=row;assertCouponProduct(row,items);coupon=couponAmount(row,subtotal);}
    let customerId=null;
    if(sessionCustomer?.id){const customer=await tx.queryOne('SELECT id,phone,status,is_blocked FROM customers WHERE id=? FOR UPDATE',[requirePositiveInt(sessionCustomer.id,'customer ID')]);const socialOnly=Boolean(customer)&&isSocialPhone(customer.phone);if(!customer||Number(customer.status)!==1||Number(customer.is_blocked)===1||(!socialOnly&&normalizeBdPhone(customer.phone)!==phone))throw new ConflictError('Sign in with an account matching the delivery phone, or continue as a guest.');
      // A Google or Facebook account has no number of its own, but may not use a number that has a password account.
      if(socialOnly&&await tx.queryOne("SELECT id FROM customers WHERE phone=? AND password_hash<>'' AND status=1 AND is_blocked=0 LIMIT 1",[phone]))throw new ConflictError('This mobile number already has an account. Open My account and join your older account first.');
      customerId=Number(customer.id);}
    // A number that already has a password account can only be used by someone who knows that password.
    let linkedByPassword=false;
    if(!customerId){
      const owner=await tx.queryOne("SELECT id FROM customers WHERE phone=? AND password_hash<>'' AND status=1 AND is_blocked=0 LIMIT 1",[phone]);
      if(owner?.id){
        if(Number(verifiedAccountId)!==Number(owner.id))throw new AccountPasswordError(require('../services/checkoutAccountService').REQUIRED_MESSAGE);
        customerId=Number(owner.id);linkedByPassword=true;
      }
    }
    let walletUsed=0;
    if(useWallet){
      if(!customerId)throw new ConflictError('Sign in to your account to pay part of the order from your wallet.');
      const walletService=require('../services/customerWalletService');
      walletUsed=walletService.maxUsablePaisa({subtotalPaisa:subtotal,couponPaisa:coupon.amount,balancePaisa:await walletService.lockBalancePaisaTx(tx,customerId),percent:await walletService.getMaxPercent(tx)});
      if(walletUsed<1)throw new ConflictError('No wallet balance can be used on this order. Untick the wallet option and try again.');
    }
    // Wallet money is stored as part of the discount, so total is the cash still to be paid.
    const discount=coupon.amount+walletUsed;
    const total=subtotal+shipping-discount;if(!Number.isSafeInteger(total)||total<0)throw new ValidationError('Order total is invalid.');
    const settingsRows=await tx.queryAll("SELECT setting_key,setting_value FROM settings WHERE setting_key IN ('otp_mode','advance_payment_mode','advance_payment_value','advance_min_order_paisa','advance_max_order_paisa')");
    const settings=Object.fromEntries(settingsRows.map(x=>[x.setting_key,x.setting_value]));
    let isOtpVerified=Boolean(options.otpVerified);
    if(settings.otp_mode==='on'&&!isOtpVerified){
      if(options.sessionSid){
        const sidHash=crypto.createHash('sha256').update(String(options.sessionSid)).digest('hex');
        const verifiedRow=await tx.queryOne("SELECT id FROM order_otps WHERE phone=? AND (session_hash=? OR session_hash='') AND verified_at IS NOT NULL AND order_id IS NULL ORDER BY id DESC LIMIT 1",[phone,sidHash]);
        if(verifiedRow)isOtpVerified=true;
      }
      if(!isOtpVerified&&customerId){
        // A verified account number only covers orders to that same number.
        const custVerified=await tx.queryOne("SELECT phone,phone_verified_at FROM customers WHERE id=? AND status=1",[customerId]);
        let ownPhone='';try{ownPhone=normalizeBdPhone(custVerified?.phone);}catch{ownPhone='';}
        if(custVerified?.phone_verified_at&&ownPhone===phone)isOtpVerified=true;
      }
      if(!isOtpVerified){
        throw new ConflictError('অর্ডার সম্পন্ন করতে প্রথমে আপনার মোবাইলে পাঠানো ওটিপি (OTP) কোড ভেরিফাই করুন।');
      }
    }
    const policy=lifecycle.validateAdvancePolicy({mode:settings.advance_payment_mode||'off',value:Number(settings.advance_payment_value||0),minimumPaisa:settings.advance_min_order_paisa||0,maximumPaisa:settings.advance_max_order_paisa||null});
    const advance=lifecycle.calculateAdvance(total,policy);
    if(advance>0)throw new ConflictError('An advance is required by the current policy, but no verified payment provider is configured; checkout is paused rather than marking an unconfirmed payment paid.');
    const invoice=`MT-${crypto.randomBytes(12).toString('hex').toUpperCase()}`;
    // A guest's first order creates their account. It has no password yet, so nobody can sign in to it
    // until the person who placed this order sets one. An existing account is never linked or changed
    // here, because the typed phone number is not proof of ownership.
    let accountCreated=false;
    if(!customerId){
      const made=await tx.execute("INSERT IGNORE INTO customers (name,phone,password_hash,address,phone_verified_at) VALUES (?,?,'',?,IF(?=1,UTC_TIMESTAMP(),NULL))",[name,phone,address,isOtpVerified?1:0]);
      if(Number(made?.affectedRows)===1&&Number(made.insertId)>0){
        customerId=Number(made.insertId);accountCreated=true;
        await tx.execute("INSERT INTO audit_logs (actor_type,actor_id,action,entity_type,entity_id,before_json,after_json,ip_address,user_agent) VALUES ('system',NULL,'customer.account.auto_created','customer',?,NULL,?,?, '')",[String(customerId),JSON.stringify({source:'first_order',password_set:false}),String(ip||'').slice(0,64)]);
      }
    }
    if(isManualPayment){
      // The database key is per gateway; one Send Money must not pay twice through another method or a reseller deposit.
      const usedTrx=await tx.queryOne("SELECT id FROM order_payments WHERE UPPER(provider_trx_id)=? AND status<>'rejected' LIMIT 1",[trxId.toUpperCase()])
        ||await tx.queryOne("SELECT id FROM reseller_transactions WHERE tx_type IN ('deposit','registration_fee') AND UPPER(trx_id)=? AND status<>'rejected' LIMIT 1",[trxId.toUpperCase()]);
      if(usedTrx)throw new ValidationError('এই Transaction ID আগেই ব্যবহার করা হয়েছে। সঠিক TrxID দিন।');
    }
    const zoneLabel=digitalMode?'Digital':[zone.division,zone.district,zone.upazila].filter(v=>v&&String(v).toLowerCase()!=='all').join(' / ');
    const orderChannel=campaign?'campaign':'storefront';const trafficSource=campaign?`Campaign:${campaign.slug}`:attributionData.platformSource;const customerNote=note||(campaign?`Campaign: ${campaign.title}`:null);
    const codDue=isManualPayment?0:total;
    const paymentStatus=isManualPayment?'pending_verification':'unpaid';
    const order=await tx.execute(`INSERT INTO orders (invoice_no,idempotency_key,checkout_request_hash,customer_id,customer_name,customer_phone,shipping_address,division,district,upazila,shipping_zone,subtotal_paisa,discount_paisa,shipping_paisa,total_paisa,advance_required_paisa,paid_paisa,cod_due_paisa,coupon_code,payment_method,payment_status,order_status,order_channel,traffic_source,utm_source,utm_medium,utm_campaign,analytics_consent_at,analytics_consent_version,client_ip,customer_note,fulfilment_type,consent_accepted_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,UTC_TIMESTAMP())`,[invoice,key,payloadHash,customerId,name,phone,address,zone.division,zone.district,zone.upazila,zoneLabel,subtotal,discount,shipping,total,0,0,codDue,coupon.code,paymentMethod,paymentStatus,'pending',orderChannel,trafficSource,attributionData.utmSource,attributionData.utmMedium,attributionData.utmCampaign,attributionAllowed?new Date():null,attributionAllowed?CONSENT_VERSION:null,String(ip||'').slice(0,64),customerNote,digitalMode?'digital':'physical']);
    if(isManualPayment)await tx.execute("INSERT INTO order_payments (order_id,gateway_code,provider_trx_id,sender_number,amount_paisa,payment_purpose,status) VALUES (?,?,?,?,?,'full','pending_verification')",[order.insertId,gateway.code,trxId,senderNumber,total]);
    if(walletUsed>0)await require('../services/customerWalletService').spendTx(tx,{customerId,orderId:Number(order.insertId),invoiceNo:invoice,amountPaisa:walletUsed});
    // The affiliate must be known before the lines are saved: each line's price snapshot is permanent.
    const affiliateService=require('../services/affiliateService');
    const affiliate=options.affiliateCode?await affiliateService.findAffiliateForOrder(options.affiliateCode,{buyerPhone:phone,buyerIp:ip,tx}):null;
    let affiliateBasePaisa=0,affiliateCommissionPaisa=0;
    const vendorSubOrders=new Map();
    for(const item of items){
      const insertedItem=await tx.execute('INSERT INTO order_items (order_id,product_id,variant_id,vendor_id,product_name,product_image,unit_price_paisa,qty,line_total_paisa,size_label,color_label) VALUES (?,?,?,?,?,?,?,?,?,?,?)',[order.insertId,item.productId,item.variantId,item.product.vendor_id||null,item.name,item.image,item.unitPricePaisa,item.qty,item.lineTotalPaisa,item.size,item.color]);
      if(item.variantId&&item.variant&&item.variant.supplier_sku)await tx.execute('UPDATE order_items SET supplier_sku=? WHERE id=?',[String(item.variant.supplier_sku).slice(0,80),insertedItem.insertId]);
      const vendorId=item.product.vendor_id?Number(item.product.vendor_id):null;
      const bps=vendorId?Number(item.vendorCommissionRateBps):0;
      if(!Number.isSafeInteger(bps)||bps<0||bps>10000)throw new ConflictError('Vendor commission configuration is invalid.');
      const affiliateRateBps=affiliate?Number(item.product.affiliate_rate_bps||0):0;
      const split=splitSaleUnit({unitPricePaisa:item.unitPricePaisa,vendorCommissionBps:bps,affiliateRateBps,couponPaisa:coupon.amount,subtotalPaisa:subtotal,isVendor:Boolean(vendorId)});
      // A bargained price comes out of the seller's share, never out of MR.TUMI's commission.
      const feeUnit=split.feeUnit,entitlementUnit=Math.max(0,split.vendorEntitlementUnit-sellerFundedUnit(couponRow,coupon,item,vendorId));
      if(split.affiliateUnit>0){
        await tx.execute('INSERT INTO order_item_affiliate_shares(order_item_id,order_id,affiliate_id,quantity,rate_bps,base_unit_paisa,commission_unit_paisa) VALUES(?,?,?,?,?,?,?)',[insertedItem.insertId,order.insertId,affiliate.id,item.qty,affiliateRateBps,split.affiliateBaseUnit,split.affiliateUnit]);
        affiliateBasePaisa+=split.affiliateBaseUnit*item.qty;
        affiliateCommissionPaisa+=split.affiliateUnit*item.qty;
      }
      await tx.execute('INSERT INTO order_price_snapshots(order_item_id,vendor_id,reseller_id,quantity,customer_unit_price_paisa,vendor_entitlement_unit_paisa,reseller_margin_unit_paisa,marketplace_revenue_unit_paisa) VALUES(?,?,NULL,?,?,?,0,?)',[insertedItem.insertId,vendorId,item.qty,item.unitPricePaisa,entitlementUnit,feeUnit]);
      if(vendorId){
        const current=vendorSubOrders.get(vendorId)||{vendorId,items:[],entitlementPaisa:0,feePaisa:0,customerSubtotalPaisa:0};
        current.items.push({orderItemId:Number(insertedItem.insertId),quantity:item.qty});
        current.entitlementPaisa+=entitlementUnit*item.qty;
        current.feePaisa+=feeUnit*item.qty;
        current.customerSubtotalPaisa+=item.lineTotalPaisa;
        vendorSubOrders.set(vendorId,current);
      }
    }
    const subOrders=[...vendorSubOrders.values()].sort((a,b)=>a.vendorId-b.vendorId);
    const vendorSubtotal=subOrders.reduce((sum,subOrder)=>sum+subOrder.customerSubtotalPaisa,0);
    let allocatedCod=0;
    for(let index=0;index<subOrders.length;index++){
      const subOrder=subOrders[index];
      // Each seller's parcel carries that seller's own delivery charge; the discount is shared by product value.
      let subOrderCodDue=subtotal>0?Number((BigInt(subOrder.customerSubtotalPaisa)*BigInt(subtotal-discount))/BigInt(subtotal))+chargePerSeller:0;
      if(index===subOrders.length-1&&vendorSubtotal===subtotal)subOrderCodDue=total-allocatedCod;
      allocatedCod+=subOrderCodDue;
      const vendorOrderNo=`${invoice}-${subOrder.vendorId}`;
      const insertedSubOrder=await tx.execute('INSERT INTO vendor_sub_orders(order_id,vendor_id,vendor_order_no,status,cod_due_paisa,vendor_entitlement_paisa,marketplace_fee_paisa,net_payable_paisa) VALUES(?,?,?,\'order_placed\',?,?,?,?)',[order.insertId,subOrder.vendorId,vendorOrderNo,subOrderCodDue,subOrder.entitlementPaisa,subOrder.feePaisa,subOrder.entitlementPaisa]);
      for(const item of subOrder.items)await tx.execute('INSERT INTO vendor_sub_order_items(vendor_sub_order_id,order_item_id,quantity) VALUES(?,?,?)',[insertedSubOrder.insertId,item.orderItemId,item.quantity]);
    }
    await require('./orderCostSnapshot').recordOrderCostsTx(tx,Number(order.insertId));
    await require('../services/digitalGoodsService').stampWarranty(tx,Number(order.insertId));
    await tx.execute("INSERT INTO order_status_history (order_id,from_status,to_status,note,changed_by_user_id) VALUES (?,'','pending','Customer checkout submitted',NULL)",[order.insertId]);
    // Reserve only after the durable order and lines exist, in this same transaction.
    await lifecycle.reserveOrderInventoryTx(tx,Number(order.insertId),{type:'system'});
    if(coupon.code)await tx.execute('UPDATE coupons SET used_count=used_count+1 WHERE code=?',[coupon.code]);
    const referralCode = options.referralCode || null;
    if (referralCode && accountCreated) {
      try {
        await require('../services/customerReferralService').attachReferral({ code: referralCode, customerId, phone, ip, exceptOrderId: Number(order.insertId), tx });
      } catch (_refErr) {}
    }
    if (referralCode) {
      try {
        const referralService = require('../services/referralService');
        await referralService.recordReferralOrderPending({
          orderId: order.insertId,
          orderTotalPaisa: total,
          referralCode,
          refereePhone: phone,
          refereeCustomerId: customerId,
          tx,
        });
      } catch (_refErr) {}
    }
    // Not wrapped in try/catch: the vendor's share above already excludes this commission, so
    // the order and the affiliate's commission must be saved together or not at all.
    if(affiliate)await affiliateService.recordOrderAffiliatePending({orderId:Number(order.insertId),affiliate,basePaisa:affiliateBasePaisa,commissionPaisa:affiliateCommissionPaisa,tx});
    if(customerId){
      await tx.execute('UPDATE customers SET total_orders=total_orders+1,address=? WHERE id=?',[address,customerId]);
      // A password-verified guest keeps whatever was already saved in that account's cart.
      if(clearSavedCart&&!linkedByPassword){
        // The order, inventory reservation, and saved-cart clear must commit or roll back together.
        // Cart mutations acquire the same customer lock, so this clear cannot race a line-scoped write.
        await tx.execute('DELETE FROM customer_cart_items WHERE customer_id=?',[customerId]);
      }
    }
    if(recovery){
      await tx.execute("UPDATE incomplete_orders SET status='recovered',recovered_order_id=? WHERE id=? AND consent_withdrawn_at IS NULL",[order.insertId,recoveryId]);
      await tx.execute("INSERT INTO incomplete_order_history (incomplete_order_id,from_status,to_status,reason) VALUES (?,?,'recovered','Customer placed order through the same checkout session')",[recoveryId,recovery.status]);
      await tx.execute("INSERT INTO audit_logs (actor_type,actor_id,action,entity_type,entity_id,before_json,after_json,ip_address,user_agent) VALUES ('customer',NULL,'checkout.recovery.recovered','incomplete_order',?,?,?,?,'')",[String(recoveryId),JSON.stringify({status:recovery.status}),JSON.stringify({status:'recovered',orderId:Number(order.insertId)}),String(ip||'').slice(0,64)]);
    }
    await tx.execute(`INSERT INTO audit_logs (actor_type,actor_id,action,entity_type,entity_id,before_json,after_json,ip_address,user_agent) VALUES ('system',NULL,'checkout.order.created','order',?,NULL,?,?, '')`,[String(order.insertId),JSON.stringify({invoiceNo:invoice,totalPaisa:total,walletUsedPaisa:walletUsed,status:'pending',paymentStatus:'unpaid',reservation:'active'}),String(ip||'').slice(0,64)]);
    if(isOtpVerified){
      await tx.execute("UPDATE orders SET otp_status='verified' WHERE id=?",[order.insertId]);
      await tx.execute("UPDATE order_otps SET order_id=? WHERE phone=? AND order_id IS NULL AND verified_at IS NOT NULL",[order.insertId,phone]);
    }
    // Account squatting guard: only let the orderer sign in to (and set the first password on) a
    // freshly auto-created account when THIS order's phone was OTP-verified. Without a verified code
    // the typed phone is not proof of ownership, so a stranger must not be handed the account.
    return{id:Number(order.insertId),invoiceNo:invoice,replayed:false,newAccountId:(accountCreated&&isOtpVerified)?customerId:null,passwordAccountId:linkedByPassword?customerId:null,totalPaisa:total,walletUsedPaisa:walletUsed,paidPaisa:0,codDuePaisa:codDue,paymentStatus};
  });
  if (result && !result.replayed) {
    try {
      const smsService = require('../services/smsService');
      smsService.sendOrderPlacedSms({
        orderId: result.id,
        invoiceNo: result.invoiceNo,
        customerName: input.customer_name,
        phone: input.phone,
        totalAmount: (Number(result.totalPaisa || 0) / 100).toFixed(0),
        deliveryArea: input.address
      });
    } catch (_smsErr) {
      // Non-blocking SMS trigger
    }
    try {
      const pushService = require('../services/pushNotificationService');
      pushService.notifyPartnerNewOrder({
        orderId: result.id,
        invoiceNo: result.invoiceNo,
        totalBdt: (Number(result.totalPaisa || 0) / 100).toFixed(0)
      });
    } catch (_pushErr) {}
    try {
      const capiService = require('../services/facebookCapiService');
      capiService.sendOrderPurchaseEvent({
        orderId: result.id,
        invoiceNo: result.invoiceNo,
        totalAmount: (Number(result.totalPaisa || 0) / 100).toFixed(2),
        customerName: input.customer_name,
        phone: input.phone,
        clientIp: options.ip || '',
        userAgent: options.userAgent || '',
        fbp: options.fbp || '',
        fbc: options.fbc || ''
      });
    } catch (_capiErr) {
      // Non-blocking CAPI trigger
    }
  }
  return result;
  } catch(err) {
    if(err.code==='DB_DUPLICATE_ENTRY'||err.mysqlCode==='ER_LOCK_DEADLOCK'){
      const replay=await client().queryOne('SELECT id,invoice_no,checkout_request_hash FROM orders WHERE idempotency_key=?',[key]);
      if(replay){if(replay.checkout_request_hash!==payloadHash)throw new ConflictError('This checkout request key was already used with different order details.');return{id:Number(replay.id),invoiceNo:replay.invoice_no,replayed:true};}
      if(err.mysqlCode==='ER_LOCK_DEADLOCK'&&deadlockRetry<1)return createOrder(input,{...options,deadlockRetry:deadlockRetry+1});
    }
    throw err;
  }
}
async function createCampaignOrder(input={},options={}){
  assertMysql();
  const slug=requireString(options.campaignSlug,'campaign slug',{min:1,max:191});
  const qty=requirePositiveInt(options.qty,'quantity',{max:99});
  const row=await client().queryOne("SELECT product_id,publish_state,status FROM campaigns WHERE slug=? LIMIT 1",[slug]);
  if(!row||Number(row.status)!==1||row.publish_state!=='published'||!row.product_id)throw new ConflictError('This campaign is not active or has no linked product.');
  const sessionKey=requireString(options.requestKey,'campaign request key',{min:16,max:100});
  const requestKey=`campaign:${crypto.createHash('sha256').update(slug).digest('hex').slice(0,16)}:${crypto.createHash('sha256').update(sessionKey).digest('hex').slice(0,32)}`;
  return createOrder(input,{...options,requestKey,cart:[{product_id:Number(row.product_id),qty}],campaignSlug:slug,clearSavedCart:false});
}
async function getOrderForCancellation(invoiceNo){
  assertMysql();
  const value=requireString(invoiceNo,'invoice number',{min:8,max:40});
  return client().queryOne('SELECT id,invoice_no,order_status FROM orders WHERE invoice_no=? LIMIT 1',[value]);
}
async function getOrderForSuccess(invoiceNo){
  assertMysql();const db=client();const order=await db.queryOne('SELECT id,invoice_no,customer_name,total_paisa,paid_paisa,cod_due_paisa,order_status,payment_status,created_at FROM orders WHERE invoice_no=?',[requireString(invoiceNo,'invoice number',{min:8,max:40})]);
  if(!order)return null;order.wallet_used_paisa=await require('../services/customerWalletService').getOrderWalletUsedPaisa(order.id,db);const items=await db.queryAll('SELECT oi.product_id,oi.product_name,oi.qty,oi.unit_price_paisa,oi.line_total_paisa,oi.size_label,oi.color_label,v.fb_pixel_id AS seller_pixel_id FROM order_items oi LEFT JOIN vendors v ON v.id=oi.vendor_id WHERE oi.order_id=? ORDER BY oi.id',[order.id]);return{order,items};
}
module.exports={assertCouponProduct,sellerFundedUnit,normalizeLines,unitPrice,quoteCart,fallbackDeliveryLocations,listDeliveryLocations,listCheckoutMethods,couponAmount,validateCoupon,resolveQuickOrderVariant,quoteQuickOrder,createOrder,getOrderForSuccess,getOrderForCancellation,createCampaignOrder};
