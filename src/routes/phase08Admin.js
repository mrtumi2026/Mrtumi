'use strict';

const express=require('express');
const crypto=require('crypto');
const {requireAdmin}=require('../middleware/auth');
const {requireCsrf}=require('../middleware/csrf');
const {requirePermission}=require('../middleware/rbac');
const {asyncHandler}=require('../utils/asyncHandler');
const repo=require('../repositories/phase08Repository');
const {ValidationError}=require('../utils/errors');
const adminDelete=require('../repositories/adminDeleteRepository');
const router=express.Router();
router.use('/admin/phase08',requireAdmin);
function actor(req){return{id:req.adminUser?.id||req.session?.adminUser?.id||null,permissions:req.adminUser?.permissions||req.session?.adminUser?.permissions||[],roleSlug:req.adminUser?.role_slug||req.session?.adminUser?.role_slug||'',ip:req.ip||'',userAgent:req.get('user-agent')||''};}
function isEn(req){return req.locale==='en';}
function wantsJson(req){return req.is('application/json')||String(req.headers.accept||'').includes('application/json')||req.xhr;}
function idempotencyId(){return crypto.randomUUID();}

router.get('/admin/phase08',requirePermission('orders.manage'),(_req,res)=>res.redirect('/admin/phase08/orders'));
router.get('/admin/phase08/orders',requirePermission('orders.manage'),asyncHandler(async(req,res)=>{
  const [data,history]=await Promise.all([repo.listOrders({search:req.query.q,status:req.query.status,page:req.query.page,limit:25}),req.query.id?repo.listOrderHistory(req.query.id):Promise.resolve([])]);
  res.render('admin/phase08-orders',{...data,history,transitions:repo.TRANSITIONS,isEn:isEn(req),query:String(req.query.q||''),status:String(req.query.status||''),csrfToken:req.csrfToken(),rows:data.rows.map(row=>({...row,requestKey:idempotencyId()}))});
}));
router.get('/admin/phase08/orders/:id/otp',requirePermission('orders.manage'),asyncHandler(async(req,res)=>{
  const summary=await repo.getOrderOtpStatus(req.params.id);
  return res.json({success:true,...summary});
}));
router.post('/admin/phase08/orders/:id/status',requirePermission('orders.manage'),requireCsrf,asyncHandler(async(req,res)=>{
  const result=await repo.transitionOrder(req.params.id,req.body.status,req.body.reason,actor(req),req.body.request_key||req.get('Idempotency-Key'));
  if(wantsJson(req))return res.json({success:true,...result});
  req.flash('success',isEn(req)?`Order status updated to ${result.to}.`:`অর্ডার স্ট্যাটাস ${result.to} করা হয়েছে।`);
  return res.redirect('/admin/phase08/orders');
}));
router.get('/admin/phase08/refunds',requirePermission('refunds.review'),asyncHandler(async(req,res)=>{
  const [data,history]=await Promise.all([repo.listRefunds({search:req.query.q,status:req.query.status,page:req.query.page,limit:25}),req.query.id?repo.listRefundHistory(req.query.id):Promise.resolve([])]);
  const walletDue=(await repo.listWalletRefundDue()).map(row=>({...row,requestKey:idempotencyId()}));
  const resellerDue=(await repo.listWalletRefundDue(50,{resellerOrders:true})).map(row=>({...row,requestKey:idempotencyId()}));
  res.render('admin/phase08-refunds',{...data,walletDue,resellerDue,history,isEn:isEn(req),query:String(req.query.q||''),status:String(req.query.status||''),csrfToken:req.csrfToken(),rows:data.rows.map(row=>({...row,decisionKey:idempotencyId()}))});
}));
router.post('/admin/phase08/refunds/:id/decision',requirePermission('refunds.review'),requireCsrf,asyncHandler(async(req,res)=>{
  const byHand=req.body.status==='paid_by_hand';
  const result=await repo.transitionRefund(req.params.id,byHand?'approved':req.body.status,req.body.reason,actor(req),req.body.request_key||req.get('Idempotency-Key'),{paidByHand:byHand});
  if(wantsJson(req))return res.json({success:true,...result});
  if(result.paidByHand)req.flash('success',isEn(req)?'Recorded as paid by hand. Nothing was added to the wallet.':'হাতে ফেরত দেওয়া হিসেবে রেকর্ড হয়েছে। ওয়ালেটে কোনো টাকা যোগ হয়নি।');
  else if(result.paidToWallet)req.flash('success',isEn(req)?'Refund approved and added to the customer wallet.':'রিফান্ড অনুমোদন হয়েছে এবং টাকা ক্রেতার ওয়ালেটে যোগ হয়েছে।');
  else if(result.status==='approved')req.flash('success',isEn(req)?'Refund approved. This is a reseller order: nothing was added to a wallet, so return the money yourself.':'রিফান্ড অনুমোদন হয়েছে। এটি রিসেলার অর্ডার: কোনো ওয়ালেটে টাকা যায়নি, টাকাটি আপনাকে নিজে ফেরত দিতে হবে।');
  else req.flash('success',isEn(req)?`Refund request ${result.status}.`:(result.status==='rejected'?'রিফান্ড অনুরোধ বাতিল হয়েছে।':'রিফান্ড অনুরোধ অনুমোদন হয়েছে।'));
  return res.redirect('/admin/phase08/refunds');
}));
// Returns the received cash of a returned or cancelled order to the buyer's wallet.
router.post('/admin/phase08/refunds/order/:id/wallet',requirePermission('refunds.review'),requireCsrf,asyncHandler(async(req,res)=>{
  const taka=String(req.body.amount_taka||'').trim();
  if(!/^\d{1,9}(\.\d{1,2})?$/.test(taka)||Number(taka)<=0)throw new ValidationError('Enter a valid refund amount in taka.');
  const key=String(req.body.request_key||'');
  const request=await repo.requestRefund(req.params.id,Math.round(Number(taka)*100),req.body.reason,key,actor(req));
  await repo.transitionRefund(request.id,'approved',req.body.reason,actor(req),`${key}-decide`);
  req.flash('success',isEn(req)?'The money was added to the customer wallet.':'টাকা ক্রেতার ওয়ালেটে যোগ হয়েছে।');
  return res.redirect('/admin/phase08/refunds');
}));
// Records money the admin already returned by hand (reseller orders, or a buyer paid by bKash or Nagad).
router.post('/admin/phase08/refunds/order/:id/manual',requirePermission('refunds.review'),requireCsrf,asyncHandler(async(req,res)=>{
  const taka=String(req.body.amount_taka||'').trim();
  if(!/^\d{1,9}(\.\d{1,2})?$/.test(taka)||Number(taka)<=0)throw new ValidationError('Enter a valid refund amount in taka.');
  const key=String(req.body.request_key||'');
  const request=await repo.requestRefund(req.params.id,Math.round(Number(taka)*100),req.body.reason,key,actor(req));
  const result=await repo.transitionRefund(request.id,'approved',req.body.reason,actor(req),`${key}-decide`,{paidByHand:req.body.paid_by_hand==='1'});
  req.flash('success',result.paidToWallet?(isEn(req)?'The money was added to the customer wallet.':'টাকা ক্রেতার ওয়ালেটে যোগ হয়েছে।'):(isEn(req)?'The refund you made by hand is recorded.':'হাতে ফেরত দেওয়া টাকা রেকর্ড হয়েছে।'));
  return res.redirect('/admin/phase08/refunds');
}));
// Delete buttons: remove the record, or explain why it has to stay.
const deleteRoute=(remove,back,bn,en)=>asyncHandler(async(req,res)=>{
  try{await remove(req.params.id,{id:req.adminUser?.id||null,ip:req.ip||'',userAgent:req.get('user-agent')||''});req.adminDomainAudit=true;req.flash('success',isEn(req)?en:bn);}
  catch(err){if(!err.statusCode||err.statusCode>=500)throw err;req.flash('error',err.message);}
  return res.redirect(back);
});
router.post('/admin/phase08/refunds/:id/delete',requirePermission('refunds.review'),requireCsrf,deleteRoute(adminDelete.deleteRefundRequest,'/admin/phase08/refunds','রিফান্ড অনুরোধটি মুছে ফেলা হয়েছে।','The refund request was deleted.'));
router.post('/admin/phase08/incomplete/:id/delete',requirePermission('checkout.recovery.manage'),requireCsrf,deleteRoute(adminDelete.deleteIncompleteCheckout,'/admin/phase08/incomplete','অসম্পূর্ণ চেকআউট রেকর্ডটি মুছে ফেলা হয়েছে।','The incomplete checkout record was deleted.'));

router.get('/admin/phase08/incomplete',requirePermission('checkout.recovery.view'),asyncHandler(async(req,res)=>{
  const [data,captureMode]=await Promise.all([repo.listIncompleteCheckouts({search:req.query.q,status:req.query.status,page:req.query.page,limit:25}),repo.getRecoveryCaptureMode()]);
  res.render('admin/phase08-incomplete',{...data,captureMode,transitions:repo.INCOMPLETE_STATES,isEn:isEn(req),query:String(req.query.q||''),status:String(req.query.status||''),csrfToken:req.csrfToken()});
}));
router.post('/admin/phase08/incomplete/mode',requirePermission('settings.manage'),requireCsrf,asyncHandler(async(req,res)=>{
  await repo.saveRecoveryCaptureMode(req.body.recovery_capture_mode,actor(req));
  req.adminDomainAudit=true;
  req.flash('success',isEn(req)?'The saving rule for unfinished orders was updated.':'অসম্পূর্ণ অর্ডার সেভ করার নিয়ম পরিবর্তন হয়েছে।');
  return res.redirect('/admin/phase08/incomplete');
}));
router.post('/admin/phase08/incomplete/:id/status',requirePermission('checkout.recovery.manage'),requireCsrf,asyncHandler(async(req,res)=>{
  const result=await repo.transitionIncompleteCheckout(req.params.id,req.body.status,req.body.reason,actor(req),req.body.recovered_order_id||null);
  if(wantsJson(req))return res.json({success:true,...result});
  req.flash('success',isEn(req)?'The record status was updated.':'রেকর্ডের স্ট্যাটাস পরিবর্তন হয়েছে।');
  return res.redirect('/admin/phase08/incomplete');
}));
// The form is in taka; the stored policy stays in paisa. Older paisa fields are still accepted.
function advanceInTaka(body){
  const paisa=(value)=>{const text=String(value??'').trim();return text===''?'':Math.round(Number(text)*100);};
  const out={...body};
  if(body.advance_amount!==undefined)out.advance_payment_value=body.advance_payment_mode==='percent'?Number(body.advance_amount):paisa(body.advance_amount);
  if(body.advance_min_order_taka!==undefined)out.advance_min_order_paisa=paisa(body.advance_min_order_taka)||0;
  if(body.advance_max_order_taka!==undefined)out.advance_max_order_paisa=paisa(body.advance_max_order_taka);
  return out;
}
router.get('/admin/phase08/settings',requirePermission('settings.manage'),asyncHandler(async(req,res)=>res.render('admin/phase08-settings',{settings:await repo.getPhase08Settings(),isEn:isEn(req),csrfToken:req.csrfToken()})));
router.post('/admin/phase08/settings',requirePermission('settings.manage'),requireCsrf,asyncHandler(async(req,res)=>{
  await repo.savePhase08Settings(advanceInTaka(req.body),actor(req));
  if(wantsJson(req))return res.json({success:true});
  req.flash('success',isEn(req)?'Checkout verification and advance payment rules saved. This setting does not send SMS.':'অর্ডার যাচাই ও অগ্রিম পেমেন্টের নিয়ম সংরক্ষণ হয়েছে। এই সেটিং SMS পাঠায় না।');
  return res.redirect('/admin/phase08/settings');
}));
module.exports=router;
