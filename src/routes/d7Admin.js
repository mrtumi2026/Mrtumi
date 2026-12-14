'use strict';
const express=require('express');
const {requireAdmin}=require('../middleware/auth');
const {requirePermission,hasPermission}=require('../middleware/rbac');
const {AuthorizationError}=require('../utils/errors');
const {requireCsrf}=require('../middleware/csrf');
const {asyncHandler}=require('../utils/asyncHandler');
const d7=require('../repositories/d7Repository');
const logistics=require('../repositories/returnLogisticsRepository');
const mysql=require('../db/mysqlPool');
const {bdtToPaisa}=require('../utils/money');
const router=express.Router();
router.use('/admin/d7',requireAdmin);
const actor=req=>({id:req.adminUser?.id||req.session?.adminUser?.id||null,ip:req.ip||'',userAgent:req.get('user-agent')||''});
const isEn=req=>req.locale==='en';
// The screens ask for taka; the ledgers keep whole paisa. Anything that is not a plain amount is left for the repository to refuse.
// 12.5 on screen is 1250 basis points in the table.
function percentToBps(body){if(body.commission_percent===undefined)return body.commission_rate_bps;const text=String(body.commission_percent).trim();return /^\d{1,3}(\.\d{1,2})?$/.test(text)?Math.round(Number(text)*100):Number.NaN;}
function takaField(body,from,to){if(body[from]===undefined)return body;const text=String(body[from]).trim();return {...body,[to]:/^\d{1,11}(\.\d{1,2})?$/.test(text)?bdtToPaisa(text):'invalid'};}
function requireSettlementAccess(req,_res,next){const user=req.adminUser||req.session?.adminUser;if(hasPermission(user,'settlements.prepare')||hasPermission(user,'settlements.approve'))return next();return next(new AuthorizationError());}
router.get('/admin/d7/returns',requirePermission('returns.review'),asyncHandler(async(req,res)=>{const rows=await d7.listReturns(String(req.query.status||''));for(const row of rows)row.items=await d7.listReturnItems(row.id);const attention=await logistics.adminAttentionCounts();res.render('admin/d7-returns',{attention,rows,status:String(req.query.status||''),isEn:isEn(req),csrfToken:req.csrfToken()});}));
router.post('/admin/d7/returns/:id/decision',requirePermission('returns.review'),requireCsrf,asyncHandler(async(req,res)=>{await d7.decideReturn(req.params.id,req.body.status,req.body.note,actor(req),{pickupMethod:req.body.pickup_method,courier:req.body.pickup_courier,tracking:req.body.pickup_tracking,feePayer:req.body.fee_payer,costTaka:req.body.pickup_cost,refundPercent:req.body.refund_percent});req.flash('success',req.locale === 'en' ? 'Return decision recorded.' : 'রিটার্নের সিদ্ধান্ত সংরক্ষণ হয়েছে।');res.redirect('/admin/d7/returns');}));
router.post('/admin/d7/returns/:id/items/:itemId/inspect',requirePermission('returns.review'),requireCsrf,asyncHandler(async(req,res)=>{await d7.inspectReturnItem(req.params.id,req.params.itemId,req.body.disposition,actor(req),{keepPartnerMoney:req.body.keep_partner_money==='yes',keepReason:req.body.keep_reason});req.flash('success',req.locale === 'en' ? 'Inspection and disposition recorded.' : 'পরীক্ষার ফল সংরক্ষণ হয়েছে।');res.redirect('/admin/d7/returns');}));
router.post('/admin/d7/returns/:id/pickup',requirePermission('returns.review'),requireCsrf,asyncHandler(async(req,res)=>{await logistics.updatePickup(req.params.id,{pickupMethod:req.body.pickup_method,courier:req.body.pickup_courier,tracking:req.body.pickup_tracking,feePayer:req.body.fee_payer,costTaka:req.body.pickup_cost},actor(req));req.flash('success','রিটার্ন সংগ্রহের তথ্য সংরক্ষণ হয়েছে।');res.redirect('/admin/d7/returns');}));
router.post('/admin/d7/returns/items/:itemId/handback',requirePermission('returns.review'),requireCsrf,asyncHandler(async(req,res)=>{await logistics.recordHandback(req.params.itemId,'collected',{by:'admin',actor:actor(req)});req.flash('success','ভেন্ডর পণ্য নিয়ে গেছেন বলে সংরক্ষণ হয়েছে।');res.redirect('/admin/d7/returns');}));
router.get('/admin/d7/settings',requirePermission('settings.manage'),asyncHandler(async(req,res)=>{
  const db=mysql.createQueryClient(mysql.getPool());const [settings,categories,vendors]=await Promise.all([d7.getSettings(),d7.listCategoryPolicies(),db.queryAll('SELECT id,shop_name,commission_rate_bps FROM vendors WHERE status=1 ORDER BY shop_name')]);
  res.render('admin/d7-settings',{settings,categories,vendors,isEn:isEn(req),csrfToken:req.csrfToken()});
}));
router.post('/admin/d7/settings',requirePermission('settings.manage'),requireCsrf,asyncHandler(async(req,res)=>{await d7.saveSettings(takaField(req.body,'refund_approval_limit_bdt','refund_approval_limit_paisa'),actor(req));req.flash('success', req.locale === 'en' ? 'D7 policy configuration saved. Refund execution remains disabled without a supported provider.' : 'সেটিং সংরক্ষণ হয়েছে। অনলাইনে টাকা ফেরত পাঠানো বন্ধই থাকছে।');res.redirect('/admin/d7/settings');}));
router.post('/admin/d7/settings/categories/:id',requirePermission('settings.manage'),requireCsrf,asyncHandler(async(req,res)=>{await d7.saveCategoryPolicy(req.params.id,req.body.eligible,req.body.window_days,actor(req));res.redirect('/admin/d7/settings');}));
router.post('/admin/d7/settings/vendors/:id/commission',requirePermission('settings.manage'),requireCsrf,asyncHandler(async(req,res)=>{
  const rate=d7.validateCommissionBps(percentToBps(req.body));const db=mysql.createQueryClient(mysql.getPool());
  await mysql.withTransaction(async tx=>{const vendor=await tx.queryOne('SELECT id,commission_rate_bps FROM vendors WHERE id=? FOR UPDATE',[req.params.id]);if(!vendor)throw Object.assign(new Error('Vendor not found.'),{status:404});await tx.execute('UPDATE vendors SET commission_rate_bps=? WHERE id=?',[rate,vendor.id]);await tx.execute('INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,before_json,after_json,ip_address,user_agent) VALUES(?,?,?,?,?,?,?,?,?)',['admin',actor(req).id,'vendor.commission.updated','vendor',String(vendor.id),JSON.stringify({commissionRateBps:Number(vendor.commission_rate_bps)}),JSON.stringify({commissionRateBps:rate}),actor(req).ip,actor(req).userAgent]);});
  res.redirect('/admin/d7/settings');
}));
router.get('/admin/d7/settlements',requireSettlementAccess,asyncHandler(async(req,res)=>{const db=mysql.createQueryClient(mysql.getPool());const [rows,vendors,adjustments]=await Promise.all([d7.listSettlements(),db.queryAll('SELECT id,shop_name FROM vendors WHERE status=1 ORDER BY shop_name'),d7.listAdjustments()]);res.render('admin/d7-settlements',{rows,vendors,adjustments,isEn:isEn(req),csrfToken:req.csrfToken(),canPrepare:hasPermission(req.adminUser,'settlements.prepare'),canApprove:hasPermission(req.adminUser,'settlements.approve')});}));
router.post('/admin/d7/settlements/prepare',requirePermission('settlements.prepare'),requireCsrf,asyncHandler(async(req,res)=>{await d7.prepareSettlement(req.body.vendor_id,req.body.period_start,req.body.period_end,actor(req));req.flash('success', req.locale === 'en' ? 'Settlement snapshot prepared.' : 'হিসাব তৈরি হয়েছে।');res.redirect('/admin/d7/settlements');}));
router.post('/admin/d7/settlements/adjustments',requirePermission('settlements.prepare'),requireCsrf,asyncHandler(async(req,res)=>{await d7.createAdjustment(req.body.vendor_id,takaField(req.body,'amount_bdt','amount_paisa'),actor(req));req.flash('success', req.locale === 'en' ? 'Adjustment submitted pending independent approval.' : 'সমন্বয় জমা হয়েছে, আলাদা অনুমোদন লাগবে।');res.redirect('/admin/d7/settlements');}));
router.post('/admin/d7/settlements/adjustments/:id/decision',requirePermission('settlements.approve'),requireCsrf,asyncHandler(async(req,res)=>{await d7.decideAdjustment(req.params.id,req.body.status,req.body.note,actor(req));req.flash('success', req.locale === 'en' ? 'Adjustment decision recorded.' : 'সমন্বয়ের সিদ্ধান্ত সংরক্ষণ হয়েছে।');res.redirect('/admin/d7/settlements');}));
router.post('/admin/d7/settlements/:id/approve',requirePermission('settlements.approve'),requireCsrf,asyncHandler(async(req,res)=>{await d7.approveSettlement(req.params.id,actor(req));req.flash('success', req.locale === 'en' ? 'Settlement approved; no payout was sent.' : 'হিসাব অনুমোদন হয়েছে; কোনো টাকা পাঠানো হয়নি।');res.redirect('/admin/d7/settlements');}));

// The photos and video a customer attached are kept outside the public folder; staff open them here.
router.get('/admin/d7/returns/:id/evidence/:n',requirePermission('returns.review'),asyncHandler(async(req,res)=>{
  const evidenceStore=require('../middleware/customerReturnEvidence');
  const id=Number(req.params.id),n=Number(req.params.n);
  if(!Number.isSafeInteger(id)||id<1||!Number.isSafeInteger(n)||n<0)return res.sendStatus(404);
  const row=await require('../db/mysqlPool').queryOne('SELECT evidence_path FROM customer_return_requests WHERE id=?',[id]);
  const key=evidenceStore.splitKeys(row&&row.evidence_path)[n];
  if(!key)return res.sendStatus(404);
  let fullPath;try{fullPath=evidenceStore.resolveEvidencePath(key);}catch(_e){return res.sendStatus(404);}
  if(!require('fs').existsSync(fullPath))return res.sendStatus(404);
  res.setHeader('Cache-Control','private, no-store');res.setHeader('X-Content-Type-Options','nosniff');
  return res.sendFile(fullPath);
}));

module.exports=router;
