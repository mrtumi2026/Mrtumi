'use strict';

const crypto = require('crypto');
const express = require('express');
const { requireAdmin } = require('../middleware/auth');
const { requireCsrf } = require('../middleware/csrf');
const repo = require('../repositories/phase06Repository');
const { offerFormValues } = require('../services/commissionRules');
const upload = require('../middleware/upload');
const { productPhotos, discardUploads } = require('../middleware/productPhotos');
const csvRepo = require('../repositories/phase06ProductCsvRepository');
const { recordAuditLog } = require('../repositories/auditLogRepository');
const { ConflictError, ValidationError } = require('../utils/errors');
const adminDelete = require('../repositories/adminDeleteRepository');
const facebookPage = require('../services/facebookPageService');
const sizeSets = require('../repositories/sizeSetRepository');
const router = express.Router();
router.use('/admin/phase06', requireAdmin);

function actor(req) {
  return { id: req.adminUser?.id || req.session?.adminUser?.id || null, ip: req.ip || '', userAgent: req.get('user-agent') || '' };
}
function wantsJson(req) { return req.accepts(['html','json']) === 'json' || req.is('application/json'); }
function asyncRoute(fn) { return (req,res,next) => Promise.resolve(fn(req,res,next)).catch(next); }
function parsePhase06ProductMultipart(req,res,next){
  upload.singlePhase06ProductImage()(req,res,(err)=>{
    if(err){
      if(req.file)upload.safeUnlink(req.file.path);
      if(err.name==='MulterError'){
        const message=err.code==='LIMIT_FILE_SIZE'?'Product images must be no larger than 5 MB.':'Upload one product image at a time.';
        return next(new ValidationError(message));
      }
      return next(err);
    }
    requireCsrf(req,res,(csrfError)=>{
      if(csrfError&&req.file)upload.safeUnlink(req.file.path);
      return next(csrfError);
    });
  });
}
// New products and size / colour options may bring a photo per option.
function withProductPhotos(mainField){
  return [productPhotos(mainField),(req,res,next)=>requireCsrf(req,res,(err)=>{
    if(err)discardUploads(req);
    return next(err);
  })];
}
async function saveVariantWithPhoto(req,save){
  try{return await save({photo:req.file?`/uploads/custom/${req.file.filename}`:''});}
  catch(err){discardUploads(req);throw err;}
}
function resolvePhase06ProductImage(req,creating){
  if(req.file)return upload.validateUploadedImageFile(req.file);
  const supplied=String(req.body?.image_url||'').trim();
  return supplied || (creating?'/uploads/brand/no-photo.svg':'');
}
function parseGalleryMultipart(req,res,next){
  upload.array('gallery_images',6)(req,res,(err)=>{
    if(!err)return next();
    if(err.name==='MulterError'){
      const message=err.code==='LIMIT_FILE_SIZE'?'Each gallery image must be within the configured upload size limit.':'Upload no more than 6 gallery images in one request.';
      return next(new ValidationError(message));
    }
    return next(err);
  });
}
function verifyGalleryUploadCsrf(req,res,next){
  requireCsrf(req,res,(err)=>{
    if(err){for(const file of req.files||[])upload.safeUnlink(file.path);return next(err);}
    return next();
  });
}

const CSV_PREVIEW_TTL_MS = 15 * 60 * 1000;
function sha256(value) { return crypto.createHash('sha256').update(String(value),'utf8').digest('hex'); }
function matchingDigest(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)) return false;
  const actualDigest=Buffer.from(sha256(actual),'hex');
  const expectedDigest=Buffer.from(expected,'hex');
  return crypto.timingSafeEqual(actualDigest,expectedDigest);
}
function renderCsvPreview(req,res,preview,csvText,previewId,status=200) {
  return res.status(status).render('admin/phase06-product-import-preview',{
    preview,csvText,previewId,csrfToken:req.csrfToken(),locale:req.locale,
    pageTitle:req.locale==='en'?'Product CSV Import Preview':'পণ্য CSV আমদানি প্রিভিউ',
  });
}

// The product pages show the saved affiliate and reseller offer.
router.use('/admin/phase06', (req, res, next) => { res.locals.offerFormValues = offerFormValues; next(); });

router.get('/admin/phase06', asyncRoute(async (req,res) => {
  const [products, inventory, suppliers, purchases, ledger, taxonomy, inventorySummary] = await Promise.all([
    repo.listProducts(), repo.listInventoryPage(req.query), repo.listSuppliers(), repo.listPurchases(), repo.listStockLedger(req.query), repo.listProductEditOptions(), repo.getInventorySummary(),
  ]);
  res.render('admin/phase06', { products, inventory, suppliers, purchases, ledger, inventorySummary, categories:taxonomy.categories, subcategories:taxonomy.subcategories, childcategories:taxonomy.childcategories, brands:taxonomy.brands,
    pageTitle: req.locale === 'en' ? 'Products, Inventory & Purchasing' : 'পণ্য, ইনভেন্টরি ও পারচেজ', csrfToken: req.csrfToken() });
}));

router.get('/admin/phase06/products/export.csv', asyncRoute(async (req,res) => {
  const exported=await csvRepo.exportProductsCsv();
  await recordAuditLog({actorType:'admin',actorId:actor(req).id,action:'product.csv.export',entityType:'product_csv_export',
    afterState:{rowCount:exported.rowCount,format:'csv'},ipAddress:actor(req).ip,userAgent:actor(req).userAgent});
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Content-Type','text/csv; charset=utf-8');
  res.setHeader('Content-Disposition','attachment; filename="products.csv"');
  return res.send(exported.csv);
}));

router.post('/admin/phase06/products/import/preview', requireCsrf, asyncRoute(async (req,res) => {
  const csvText=req.body?.csv_text;
  if(typeof csvText!=='string')throw new ValidationError('CSV text is required.');
  delete req.session.phase06ProductCsvPreview;
  const preview=await csvRepo.previewProductCsv(csvText);
  let previewId=null;
  if(preview.valid){
    previewId=crypto.randomBytes(32).toString('hex');
    req.session.phase06ProductCsvPreview={tokenHash:sha256(previewId),csvHash:sha256(csvText),createdAt:Date.now(),totalRows:preview.totalRows};
  }
  res.setHeader('Cache-Control','no-store');
  if(wantsJson(req))return res.json({success:preview.valid,previewId,preview});
  return renderCsvPreview(req,res,preview,csvText,previewId);
}));

router.post('/admin/phase06/products/import/commit', requireCsrf, asyncRoute(async (req,res) => {
  const csvText=req.body?.csv_text;
  if(typeof csvText!=='string')throw new ValidationError('CSV text is required.');
  const state=req.session.phase06ProductCsvPreview;
  if(!state||Date.now()-Number(state.createdAt)>CSV_PREVIEW_TTL_MS||!matchingDigest(String(req.body.preview_id||''),state.tokenHash)||!matchingDigest(csvText,state.csvHash)){
    delete req.session.phase06ProductCsvPreview;
    throw new ConflictError('This CSV preview is missing, expired, or does not match the submitted CSV. Preview and validate again.');
  }
  const result=await csvRepo.commitProductCsv(csvText,actor(req));
  res.setHeader('Cache-Control','no-store');
  if(!result.committed){
    delete req.session.phase06ProductCsvPreview;
    const preview={valid:false,totalRows:result.totalRows,errors:result.errors,rows:[]};
    if(wantsJson(req))return res.status(409).json({success:false,committed:false,preview});
    return renderCsvPreview(req,res,preview,csvText,null,409);
  }
  delete req.session.phase06ProductCsvPreview;
  if(wantsJson(req))return res.json({success:true,...result});
  req.flash('success',req.locale==='en'?`${result.updatedCount} product row(s) committed. Stock, variants, barcode, media and product state were preserved.`:`${result.updatedCount}টি পণ্যের সারি সংরক্ষিত হয়েছে। স্টক, ভ্যারিয়েন্ট, বারকোড, মিডিয়া ও পণ্যের অবস্থা অপরিবর্তিত আছে।`);
  return res.redirect('/admin/phase06#product-csv');
}));

router.get('/admin/phase06/products/:id/edit', asyncRoute(async (req,res) => {
  const [product, options, variants, gallery, productSizeSets] = await Promise.all([repo.getProductForEdit(req.params.id), repo.listProductEditOptions(), repo.listProductVariants(req.params.id), repo.getProductGalleryForEdit(req.params.id), sizeSets.listSets()]);
  const { paisaToBdtString } = require('../utils/money');
  res.render('admin/phase06-product-edit', {
    product, categories:options.categories, subcategories:options.subcategories, childcategories:options.childcategories, brands:options.brands, variants, sizeSets:productSizeSets, sizeChart:sizeSets.readChart(product.size_chart_json), galleryPaths:gallery.paths, galleryBlockedCount:gallery.blockedCount, paisaToBdtString,
    pageTitle: req.locale === 'en' ? `Edit ${product.sku}` : `${product.sku} সম্পাদনা`, csrfToken:req.csrfToken(), locale:req.locale,
  });
}));

router.post('/admin/phase06/products/:id', parsePhase06ProductMultipart, asyncRoute(async (req,res) => {
  let result;
  try {
    const input={...req.body,image_url:resolvePhase06ProductImage(req,false)};
    result=await repo.updateProduct(req.params.id,input,actor(req));
  } catch(err) {
    if(req.file)upload.safeUnlink(req.file.path);
    throw err;
  }
  if (wantsJson(req)) return res.json({ success:true, product:result });
  req.flash('success', req.locale === 'en' ? `Product ${result.sku} updated. Stock and variant records were not changed.` : `পণ্য ${result.sku} আপডেট হয়েছে। স্টক ও ভ্যারিয়েন্ট অপরিবর্তিত আছে।`);
  return res.redirect('/admin/phase06');
}));

router.post('/admin/phase06/products/:id/gallery', requireCsrf, asyncRoute(async (req,res) => {
  const gallery = await repo.updateProductGallery(req.params.id, req.body, actor(req));
  if (wantsJson(req)) return res.json({ success:true, gallery });
  req.flash('success', req.locale === 'en' ? 'Gallery order saved. Image files were not changed or deleted.' : 'গ্যালারির ক্রম সংরক্ষিত হয়েছে। কোনো ছবি ফাইল বদলানো বা মুছে ফেলা হয়নি।');
  return res.redirect(`/admin/phase06/products/${req.params.id}/edit#gallery`);
}));

router.post('/admin/phase06/products/:id/gallery/upload',parseGalleryMultipart,verifyGalleryUploadCsrf,asyncRoute(async(req,res)=>{
  const files=req.files||[];
  let gallery;
  try{
    if(!files.length)throw new ValidationError('Choose at least one gallery image to upload.');
    const paths=files.map((file)=>upload.validateUploadedImageFile(file));
    gallery=await repo.appendProductGalleryImages(req.params.id,paths,actor(req));
  }catch(err){for(const file of files)upload.safeUnlink(file.path);throw err;}
  if(wantsJson(req))return res.json({success:true,gallery});
  req.flash('success',req.locale==='en'?`${gallery.addedPaths.length} gallery image(s) uploaded and assigned. Existing files were not deleted.`:`${gallery.addedPaths.length}টি গ্যালারি ছবি আপলোড ও যুক্ত হয়েছে। পুরোনো ফাইল মুছে ফেলা হয়নি।`);
  return res.redirect(`/admin/phase06/products/${gallery.productId}/edit#gallery`);
}));

router.post('/admin/phase06/products/:id/variants', withProductPhotos('variant_photo'), asyncRoute(async (req,res) => {
  const variant = await saveVariantWithPhoto(req, (files) => repo.createProductVariant(req.params.id, req.body, actor(req), files));
  if (wantsJson(req)) return res.status(201).json({ success:true, variant });
  req.flash('success', req.locale === 'en' ? `Variant ${variant.variantSku} created with zero stock.` : `ভ্যারিয়েন্ট ${variant.variantSku} তৈরি হয়েছে; স্টক শূন্য।`);
  return res.redirect(`/admin/phase06/products/${req.params.id}/edit#variants`);
}));

router.post('/admin/phase06/products/:id/variants/:variantId', withProductPhotos('variant_photo'), asyncRoute(async (req,res) => {
  const variant = await saveVariantWithPhoto(req, (files) => repo.updateProductVariant(req.params.id, req.params.variantId, req.body, actor(req), files));
  if (wantsJson(req)) return res.json({ success:true, variant });
  req.flash('success', req.locale === 'en' ? `Variant ${variant.variantSku} updated; inventory references were preserved.` : `ভ্যারিয়েন্ট ${variant.variantSku} আপডেট হয়েছে; ইনভেন্টরি রেফারেন্স অক্ষত আছে।`);
  return res.redirect(`/admin/phase06/products/${req.params.id}/edit#variants`);
}));

router.post('/admin/phase06/products', withProductPhotos('image_file'), asyncRoute(async (req,res) => {
  let created;
  try {
    const input={...req.body,slug:require('../utils/slug').seoSlugFromEnglishName(req.body.name_en),image_url:resolvePhase06ProductImage(req,true),variant_photos:req.variantPhotos};
    // An empty SKU box is filled for the seller.
    if(!String(input.sku||'').trim())input.sku=`MT-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    created=await repo.createProduct(input,actor(req));
  } catch(err) {
    discardUploads(req);
    throw err;
  }
  // Not awaited: a slow or failing Facebook must not delay saving the product.
  if (String(req.body.save_as_draft || '') !== '1') facebookPage.announceProduct(created.id,{settings:res.locals.siteSettings||{},actor:actor(req)});
  if (wantsJson(req)) return res.status(201).json({ success:true, product:created });
  const wasDraft = String(req.body.save_as_draft || '') === '1';
  req.flash('success', req.locale === 'en' ? `Product ${created.product.sku} ${wasDraft ? 'saved as a draft' : 'created'}.` : `পণ্য ${created.product.sku} ${wasDraft ? 'ড্রাফট হিসেবে রাখা হয়েছে' : 'তৈরি হয়েছে'}।`);
  return res.redirect(req.body.return_to === 'easy' ? '/admin/phase06/easy-product' : '/admin/phase06');
}));

router.post('/admin/phase06/products/:id/archive', requireCsrf, asyncRoute(async (req,res) => {
  const result = await repo.archiveProduct(req.params.id, true, actor(req));
  if (wantsJson(req)) return res.json({ success:true, ...result });
  req.flash('success', req.locale === 'en' ? 'Product archived; historical order references retained.' : 'পণ্য আর্কাইভ করা হয়েছে; পুরোনো অর্ডার রেফারেন্স অক্ষত আছে।');
  return res.redirect('/admin/phase06');
}));

router.post('/admin/phase06/products/:id/restore', requireCsrf, asyncRoute(async (req,res) => {
  const result = await repo.archiveProduct(req.params.id, false, actor(req));
  if (wantsJson(req)) return res.json({ success:true, ...result });
  return res.redirect('/admin/phase06');
}));

router.post('/admin/phase06/products/:id/variants/:variantId/stock', requireCsrf, asyncRoute(async (req,res) => {
  const movement=await repo.adjustVariantStock(req.params.id,req.params.variantId,req.body,actor(req));
  if(wantsJson(req))return res.json({success:true,movement});
  req.flash('success',req.locale==='en'?`Variant stock updated: ${movement.previousBalance} → ${movement.balanceAfter}.`:`ভ্যারিয়েন্ট স্টক সমন্বয় হয়েছে: ${movement.previousBalance} → ${movement.balanceAfter}।`);
  return res.redirect(`/admin/phase06/products/${movement.productId}/edit#variants`);
}));

router.post('/admin/phase06/inventory/adjust', requireCsrf, asyncRoute(async (req,res) => {
  const movement = await repo.adjustStock(req.body, actor(req));
  if (wantsJson(req)) return res.json({ success:true, movement });
  req.flash('success', req.locale === 'en' ? `Stock updated: ${movement.previousBalance} → ${movement.balanceAfter}.` : `স্টক সমন্বয় হয়েছে: ${movement.previousBalance} → ${movement.balanceAfter}।`);
  return res.redirect('/admin/phase06');
}));

router.post('/admin/phase06/suppliers', requireCsrf, asyncRoute(async (req,res) => {
  const supplier = await repo.createSupplier(req.body, actor(req));
  if (wantsJson(req)) return res.status(201).json({ success:true, supplier });
  req.flash('success', req.locale === 'en' ? 'Supplier created.' : 'সরবরাহকারী যুক্ত হয়েছে।');
  return res.redirect('/admin/phase06#suppliers');
}));

router.get('/admin/phase06/suppliers/:id/purchases', asyncRoute(async (req,res) => {
  const history=await repo.getSupplierPurchaseHistory(req.params.id,req.query.page||1);
  res.setHeader('Cache-Control','no-store');
  if(wantsJson(req))return res.json({success:true,...history});
  for(const purchase of history.purchases)purchase.receiptFormKey=crypto.randomBytes(24).toString('hex');
  return res.render('admin/phase06-supplier-purchases',{...history,csrfToken:req.csrfToken(),locale:req.locale,
    pageTitle:req.locale==='en'?`Purchase history — ${history.supplier.name}`:`ক্রয় ইতিহাস — ${history.supplier.name}`});
}));

router.get('/admin/phase06/suppliers/:id/edit', asyncRoute(async (req,res) => {
  const supplier=await repo.getSupplierForEdit(req.params.id);
  if(wantsJson(req))return res.json({success:true,supplier});
  return res.render('admin/phase06-supplier-edit',{supplier,csrfToken:req.csrfToken(),locale:req.locale,
    pageTitle:req.locale==='en'?`Edit supplier ${supplier.name}`:`সরবরাহকারী সম্পাদনা: ${supplier.name}`});
}));

router.post('/admin/phase06/suppliers/:id', requireCsrf, asyncRoute(async (req,res) => {
  const supplier=await repo.updateSupplier(req.params.id,req.body,actor(req));
  if(wantsJson(req))return res.json({success:true,supplier});
  req.flash('success',req.locale==='en'?'Supplier details and active status saved. Purchase history and balances were preserved.':'সরবরাহকারীর তথ্য ও সক্রিয় অবস্থা সংরক্ষিত। ক্রয় ইতিহাস ও ব্যালেন্স অপরিবর্তিত।');
  return res.redirect('/admin/phase06#suppliers');
}));

router.post('/admin/phase06/purchases', requireCsrf, asyncRoute(async (req,res) => {
  const purchase = await repo.createPurchase(req.body, actor(req));
  if (wantsJson(req)) return res.status(201).json({ success:true, purchase });
  req.flash('success', req.locale === 'en' ? `Purchase order ${purchase.referenceNo} created as Draft; no stock received.` : `পারচেজ অর্ডার ${purchase.referenceNo} Draft হিসেবে তৈরি হয়েছে; স্টকে যোগ হয়নি।`);
  return res.redirect('/admin/phase06#purchases');
}));

// Delete buttons: remove the record, or explain why it has to stay.
const phase06Delete = (remove, anchor, message) => asyncRoute(async (req,res) => {
  const back=`/admin/phase06#${anchor}`;
  try {
    const result=await remove(req.params.id,actor(req));
    if(wantsJson(req))return res.json({success:true,result});
    req.flash('success',message(result,req.locale==='en'));
  } catch (err) {
    if(wantsJson(req)||!err.statusCode||err.statusCode>=500)throw err;
    req.flash('error',err.message);
  }
  return res.redirect(back);
});
router.post('/admin/phase06/suppliers/:id/delete', requireCsrf, phase06Delete(adminDelete.deleteSupplier,'suppliers',(result,en)=>result.deleted
  ?(en?'The supplier was deleted.':'সরবরাহকারী মুছে ফেলা হয়েছে।')
  :(en?'This supplier has purchase history, so it was made inactive instead of deleted.':'এই সরবরাহকারীর ক্রয় ইতিহাস আছে, তাই মোছার বদলে নিষ্ক্রিয় করা হয়েছে।')));
router.post('/admin/phase06/purchases/:id/delete', requireCsrf, phase06Delete(adminDelete.deletePurchase,'purchases',(_result,en)=>en?'The purchase order was deleted.':'পারচেজ অর্ডার মুছে ফেলা হয়েছে।'));

router.post('/admin/phase06/purchases/:id/receive', requireCsrf, asyncRoute(async (req,res) => {
  const receipt = await repo.receivePurchase(req.params.id, req.body, actor(req));
  if (wantsJson(req)) return res.json({ success:true, receipt });
  req.flash('success', req.locale === 'en' ? `Receipt recorded (${receipt.totalQty} units).` : `রিসিপ্ট রেকর্ড হয়েছে (${receipt.totalQty} ইউনিট)।`);
  const requestedPage=String(req.body.history_page||'1');
  const historyPage=/^[1-9]\d{0,5}$/.test(requestedPage)?Number(requestedPage):1;
  return res.redirect(`/admin/phase06/suppliers/${receipt.supplierId}/purchases?page=${historyPage}`);
}));

router.get('/admin/phase06/inventory.json', asyncRoute(async (_req,res) => {
  const [inventory,summary]=await Promise.all([repo.listInventory(),repo.getInventorySummary()]);
  res.setHeader('Cache-Control','no-store');
  res.json({success:true,summary,inventory});
}));


// ---- Size sets: reusable lists of sizes (with measurements) for products -------------------------------
router.get('/admin/phase06/size-sets', asyncRoute(async (req,res) => {
  const [sets, defaults] = await Promise.all([sizeSets.listSets({ includeArchived: true }), sizeSets.listCategoryDefaults()]);
  const editing = req.query.edit ? sets.find((set) => Number(set.id) === Number(req.query.edit)) || null : null;
  res.render('admin/size-sets', { sets, defaults, editing, pageTitle: req.locale === 'en' ? 'Size sets' : 'সাইজ সেট', csrfToken: req.csrfToken() });
}));
router.post('/admin/phase06/size-sets', requireCsrf, asyncRoute(async (req,res) => {
  await sizeSets.saveSet(req.body);
  req.flash('success', req.locale === 'en' ? 'Size set saved.' : 'সাইজ সেট সংরক্ষণ হয়েছে।');
  res.redirect('/admin/phase06/size-sets');
}));
router.post('/admin/phase06/size-sets/:id/archive', requireCsrf, asyncRoute(async (req,res) => {
  await sizeSets.archiveSet(req.params.id);
  req.flash('success', req.locale === 'en' ? 'Size set hidden. Products keep their sizes.' : 'সেটটি লুকানো হয়েছে। পণ্যের সাইজ অক্ষত আছে।');
  res.redirect('/admin/phase06/size-sets');
}));
router.post('/admin/phase06/size-sets/default', requireCsrf, asyncRoute(async (req,res) => {
  const level = req.body.level === 'subcategory' ? 'subcategory' : 'category';
  await sizeSets.setDefault(level, req.body.target_id, req.body.size_set_id);
  req.flash('success', req.locale === 'en' ? 'Default size set saved.' : 'ডিফল্ট সাইজ সেট সংরক্ষণ হয়েছে।');
  res.redirect('/admin/phase06/size-sets');
}));
// Which set a category (or sub-category) uses by default; the product forms ask for it when a category is picked.
router.get('/admin/phase06/size-sets/for-category', asyncRoute(async (req,res) => {
  const setId = await sizeSets.defaultSetFor(req.query.category_id, req.query.subcategory_id);
  res.set('Cache-Control', 'no-store').json({ setId });
}));
router.post('/admin/phase06/products/:id/size-chart', requireCsrf, asyncRoute(async (req,res) => {
  await sizeSets.saveProductChart(req.params.id, { setId: req.body.size_set_id, chart: req.body.chart });
  req.flash('success', req.locale === 'en' ? 'Size chart saved.' : 'মাপের চার্ট সংরক্ষণ হয়েছে।');
  res.redirect(`/admin/phase06/products/${encodeURIComponent(req.params.id)}/edit#size-chart`);
}));


router.get('/admin/phase06/easy-product', asyncRoute(async (req,res) => {
  const [options, sets, drafts] = await Promise.all([repo.listProductEditOptions(), sizeSets.listSets(), repo.listDraftProducts()]);
  res.render('admin/phase06-easy-product', { categories:options.categories, subcategories:options.subcategories, brands:options.brands, sizeSets:sets, drafts,
    pageTitle: req.locale === 'en' ? 'Add product (easy form)' : 'পণ্য যোগ (সহজ ফর্ম)', csrfToken:req.csrfToken(), locale:req.locale });
}));
router.post('/admin/phase06/products/:id/publish', requireCsrf, asyncRoute(async (req,res) => {
  await repo.publishDraftProduct(req.params.id, actor(req));
  facebookPage.announceProduct(Number(req.params.id),{settings:res.locals.siteSettings||{},actor:actor(req)});
  req.flash('success', req.locale === 'en' ? 'Product published.' : 'পণ্য প্রকাশ হয়েছে।');
  res.redirect('/admin/phase06/easy-product');
}));


// Add sizes (from a set or typed) to a product that already exists: one new option per colour, zero stock.
router.post('/admin/phase06/products/:id/add-sizes', requireCsrf, asyncRoute(async (req,res) => {
  const labels = sizeSets.parseItems([].concat(req.body.sizes || []).join('\n').split(',').join('\n')).map((i) => i.label);
  if (!labels.length) throw new ValidationError('কমপক্ষে একটি সাইজ বাছুন বা লিখুন।');
  const [product, variants] = await Promise.all([repo.getProductForEdit(req.params.id), repo.listProductVariants(req.params.id)]);
  const colours = [...new Set(variants.map((v) => v.color_label || ''))];
  if (!colours.length) colours.push('');
  const have = new Set(variants.map((v) => `${String(v.color_label || '').toLowerCase()}|${String(v.size_label || '').toLowerCase()}`));
  let added = 0;
  for (const colour of colours) {
    for (const label of labels) {
      if (have.has(`${colour.toLowerCase()}|${label.toLowerCase()}`)) continue;
      const sku = `${String(product.sku).slice(0, 60)}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
      await repo.createProductVariant(req.params.id, { variant_sku: sku, size_label: label, color_label: colour, price_bdt: '0' }, actor(req));
      added += 1;
    }
  }
  req.flash('success', req.locale === 'en' ? `${added} option(s) added with zero stock.` : `${added}টি অপশন যোগ হয়েছে (স্টক ০)।`);
  res.redirect(`/admin/phase06/products/${encodeURIComponent(req.params.id)}/edit#variants`);
}));

module.exports = router;
