'use strict';

const { env } = require('../config/env');
const { getPool, createQueryClient, withTransaction } = require('../db/mysqlPool');
const { recordAuditLog } = require('./auditLogRepository');
const { ConflictError, NotFoundError, ValidationError } = require('../utils/errors');
const { offerFromRow, readOfferInput, assertOfferFits, sameOffer, retailPaisa, OFFER_UPDATE_SQL, offerParams } = require('../services/commissionRules');

const TAXONOMY = Object.freeze({
  categories:{table:'categories',name:'Category',join:'',select:'c.id,c.name_bn AS name,c.name_bn,c.name_en,c.slug,c.icon,c.sort_order,c.status,COUNT(p.id) AS product_count',from:'categories c LEFT JOIN products p ON p.category_id=c.id',group:'GROUP BY c.id,c.name_bn,c.name_en,c.slug,c.icon,c.sort_order,c.status',order:'c.sort_order ASC,c.id ASC'},
  subcategories:{table:'subcategories',name:'Subcategory',join:' JOIN categories c ON c.id=s.category_id',select:'s.id,s.category_id,s.name_bn AS name,s.name_bn,s.name_en,s.slug,s.status,c.name_bn AS category_name',from:'subcategories s',group:'',order:'s.id DESC'},
  childcategories:{table:'childcategories',name:'Childcategory',join:' JOIN subcategories s ON s.id=ch.subcategory_id',select:'ch.id,ch.subcategory_id,ch.name_bn AS name,ch.name_bn,ch.name_en,ch.slug,ch.status,s.name_bn AS subcategory_name',from:'childcategories ch',group:'',order:'ch.id DESC'},
  brands:{table:'brands',name:'Brand',join:'',select:'id,name_bn AS name,name_bn,name_en,slug,status',from:'brands',group:'',order:'id DESC'},
  colors:{table:'colors',name:'Color',join:'',select:'id,name_bn AS name,name_bn,name_en,hex_code,status',from:'colors',group:'',order:'id DESC'},
  sizes:{table:'sizes',name:'Size',join:'',select:'id,name_bn AS name,name_bn,name_en,status',from:'sizes',group:'',order:'id DESC'},
});

function client(pool=null){
  if(env.db.client!=='mysql'&&!pool)throw new Error('Admin catalog repository requires MySQL.');
  return createQueryClient(pool||getPool());
}
function taxonomyType(value){
  const key=String(value||'');
  if(!Object.hasOwn(TAXONOMY,key))throw new ValidationError('Unsupported catalog record type.');
  return key;
}
function text(value,label,max,{required=false}={}){
  if(value!==undefined&&value!==null&&typeof value!=='string'&&typeof value!=='number')throw new ValidationError(`${label} must be text.`);
  const result=String(value??'').trim();
  if(required&&!result)throw new ValidationError(`${label} is required.`);
  if(result.length>max)throw new ValidationError(`${label} must not exceed ${max} characters.`);
  return result;
}
function id(value,label){
  const parsed=Number(value);
  if(!Number.isSafeInteger(parsed)||parsed<=0)throw new ValidationError(`${label} must be a positive integer.`);
  return parsed;
}
function slug(value,fallback){
  const out=String(value||fallback||'').trim().toLowerCase().replace(/\s+/g,'-').replace(/[^\p{L}\p{N}-]+/gu,'').replace(/^-+|-+$/g,'');
  if(!out||out.length>191)throw new ValidationError('Slug must contain 1 to 191 letters, numbers, or hyphens.');
  return out;
}
function modeFilter(mode){
  const value=String(mode||'all');
  if(!['all','inhouse','vendor','pending','wholesale'].includes(value))throw new ValidationError('Unsupported catalog product filter.');
  return value;
}

async function listProducts({mode='all',search=''}={}, {pool=null}={}){
  mode=modeFilter(mode);
  const q=text(search,'Search',120);
  const where=['p.is_archived=0'];const params=[];
  if(mode==='inhouse')where.push('p.vendor_id IS NULL');
  if(mode==='vendor')where.push('p.vendor_id IS NOT NULL');
  if(mode==='pending'){where.push('p.vendor_id IS NOT NULL');where.push("p.approval_status='pending'");}
  if(mode==='wholesale')where.push('(p.is_wholesale=1 OR p.wholesale_price_paisa>0)');
  if(q){where.push("(p.name_bn LIKE ? ESCAPE '!' OR p.name_en LIKE ? ESCAPE '!' OR p.sku LIKE ? ESCAPE '!')");const escaped=q.replace(/[!%_]/g,c=>`!${c}`);params.push(`%${escaped}%`,`%${escaped}%`,`%${escaped}%`);}
  return client(pool).queryAll(`SELECT p.id,p.vendor_id,p.sku AS code,p.slug,p.name_bn AS name,p.image_url AS image,
      CAST(p.regular_price_paisa/100 AS DECIMAL(20,2)) AS old_price,CAST(p.sale_price_paisa/100 AS DECIMAL(20,2)) AS new_price,
      CAST(p.wholesale_price_paisa/100 AS DECIMAL(20,2)) AS wholesale_price,p.wholesale_min_qty,
      CASE WHEN p.vendor_id IS NULL THEN p.stock_on_hand ELSE p.vendor_stock_on_hand END AS stock,p.is_flash_sale,p.is_hot_deal,p.is_wholesale,p.approval_status,p.status,
      p.affiliate_rate_bps,p.reseller_mode,p.reseller_rate_bps,p.reseller_price_paisa,
      c.name_bn AS category_name,v.shop_name AS vendor_name,v.commission_rate_bps AS vendor_commission_bps
    FROM products p LEFT JOIN categories c ON c.id=p.category_id LEFT JOIN vendors v ON v.id=p.vendor_id
    WHERE ${where.join(' AND ')} ORDER BY p.id DESC LIMIT 1000`,params);
}

async function listTaxonomy(typeInput,{pool=null}={}){
  const type=taxonomyType(typeInput);const spec=TAXONOMY[type];
  const sql=`SELECT ${spec.select} FROM ${spec.from}${spec.join?spec.join:''} ${spec.group} ORDER BY ${spec.order} LIMIT 2000`;
  return client(pool).queryAll(sql);
}

async function validateParent(type,input,tx){
  if(type==='subcategories'){
    const parent=id(input.category_id,'Parent category');
    if(!await tx.queryOne('SELECT id FROM categories WHERE id=? AND status=1 FOR UPDATE',[parent]))throw new ValidationError('Selected category does not exist or is inactive.');
    return {parentColumn:'category_id',parentId:parent};
  }
  if(type==='childcategories'){
    const parent=id(input.subcategory_id,'Parent subcategory');
    if(!await tx.queryOne('SELECT s.id FROM subcategories s JOIN categories c ON c.id=s.category_id WHERE s.id=? AND s.status=1 AND c.status=1 FOR UPDATE',[parent]))throw new ValidationError('Selected subcategory or its parent category does not exist or is inactive.');
    return {parentColumn:'subcategory_id',parentId:parent};
  }
  return null;
}
async function createTaxonomy(typeInput,input={},actor={}, {pool=null}={}){
  const type=taxonomyType(typeInput);const spec=TAXONOMY[type];
  const name=text(input.name,`${spec.name} name`,191,{required:true});
  const nameEn=text(input.name_en||'',`${spec.name} English name`,191);
  const hasSlug=['categories','subcategories','childcategories','brands'].includes(type);
  const entrySlug=hasSlug?slug(input.slug,name):'';
  const metadata={name_bn:name,name_en:nameEn,...(hasSlug?{slug:entrySlug}:{})};
  let icon='';let sortOrder=0;let hex='#dc2626';
  if(type==='categories'){
    icon=text(input.icon||'🍒','Category icon',120);const raw=input.sort_order===undefined||input.sort_order===''?'1':input.sort_order;sortOrder=Number(raw);
    if(!Number.isSafeInteger(sortOrder)||sortOrder<0||sortOrder>2147483647)throw new ValidationError('Sort order must be a non-negative whole number.');
    metadata.icon=icon;metadata.sort_order=sortOrder;
  }
  if(type==='colors'){
    hex=text(input.hex_code||'#dc2626','Color code',16);
    if(!/^#[0-9a-fA-F]{6}$/.test(hex))throw new ValidationError('Color code must be a six-digit hexadecimal color.');
    metadata.hex_code=hex;
  }
  try{
    return await withTransaction(async tx=>{
      const parent=await validateParent(type,input,tx);
      let result;
      if(parent){
        const columns=[parent.parentColumn,'name_bn','name_en','slug'];
        const values=[parent.parentId,name,nameEn,entrySlug];
        result=await tx.execute(`INSERT INTO ${spec.table}(${columns.join(',')}) VALUES(?,?,?,?)`,values);
        metadata[parent.parentColumn]=parent.parentId;
      }else if(type==='categories'){
        result=await tx.execute('INSERT INTO categories(name_bn,name_en,slug,icon,sort_order) VALUES(?,?,?,?,?)',[name,nameEn,entrySlug,icon,sortOrder]);
      }else if(type==='brands'){
        result=await tx.execute('INSERT INTO brands(name_bn,name_en,slug) VALUES(?,?,?)',[name,nameEn,entrySlug]);
      }else if(type==='colors'){
        result=await tx.execute('INSERT INTO colors(name_bn,name_en,hex_code) VALUES(?,?,?)',[name,nameEn,hex]);
      }else{
        result=await tx.execute('INSERT INTO sizes(name_bn,name_en) VALUES(?,?)',[name,nameEn]);
      }
      const created={id:Number(result.insertId),...metadata};
      await recordAuditLog({actorType:'admin',actorId:actor.id||null,action:`catalog.${type}.create`,entityType:type,entityId:created.id,afterState:metadata,ipAddress:actor.ip||'',userAgent:actor.userAgent||''},tx);
      return created;
    },{pool:pool||getPool()});
  }catch(error){if(error.code==='DB_DUPLICATE_ENTRY')throw new ConflictError(`A ${spec.name.toLowerCase()} with this slug already exists.`);throw error;}
}

async function toggleProductStatus(idInput,actor={}, {pool=null}={}){
  const productId=id(idInput,'Product');
  return withTransaction(async tx=>{
    const before=await tx.queryOne('SELECT id,status,is_archived FROM products WHERE id=? FOR UPDATE',[productId]);
    if(!before)throw new NotFoundError('Product not found.');
    if(Number(before.is_archived))throw new ValidationError('Archived products must be restored before changing status.');
    const status=Number(before.status)?0:1;
    await tx.execute('UPDATE products SET status=? WHERE id=?',[status,productId]);
    await recordAuditLog({actorType:'admin',actorId:actor.id||null,action:'product.status.toggle',entityType:'product',entityId:productId,beforeState:{status:Number(before.status)},afterState:{status},ipAddress:actor.ip||'',userAgent:actor.userAgent||''},tx);
    return {id:productId,status};
  },{pool:pool||getPool()});
}
async function listReviews(filter='all',{pool=null}={}){
  if(!['all','pending'].includes(filter))throw new ValidationError('Unsupported review filter.');
  const where=filter==='pending'?"WHERE r.status='pending'":'';
  return client(pool).queryAll(`SELECT r.id,r.product_id,r.customer_id,r.customer_name,r.rating,r.comment,r.status,r.created_at,p.name_bn AS product_name
    FROM reviews r LEFT JOIN products p ON p.id=r.product_id ${where} ORDER BY r.id DESC LIMIT 2000`);
}
async function listReviewProductOptions({pool=null}={}){
  return client(pool).queryAll('SELECT id,name_bn AS name,name_en FROM products WHERE status=1 AND is_archived=0 ORDER BY id ASC LIMIT 2000');
}
async function createReview(input={},actor={}, {pool=null}={}){
  const productId=id(input.product_id,'Product');const customerName=text(input.customer_name,'Customer name',191,{required:true});
  const rating=Number(input.rating??5);if(!Number.isSafeInteger(rating)||rating<1||rating>5)throw new ValidationError('Review rating must be a whole number from 1 to 5.');
  const comment=text(input.comment,'Review comment',5000,{required:true});
  return withTransaction(async tx=>{
    const product=await tx.queryOne('SELECT id FROM products WHERE id=? AND status=1 AND is_archived=0 FOR UPDATE',[productId]);
    if(!product)throw new ValidationError('Selected product does not exist or is inactive.');
    const result=await tx.execute("INSERT INTO reviews(product_id,customer_name,rating,comment,status) VALUES(?,?,?,?,'approved')",[productId,customerName,rating,comment]);
    await recordAuditLog({actorType:'admin',actorId:actor.id||null,action:'catalog.review.create',entityType:'review',entityId:result.insertId,afterState:{productId,customerName,rating,commentLength:comment.length,status:'approved'},ipAddress:actor.ip||'',userAgent:actor.userAgent||''},tx);
    return {id:Number(result.insertId),product_id:productId,customer_name:customerName,rating,status:'approved'};
  },{pool:pool||getPool()});
}
async function approveReview(idInput,actor={}, {pool=null}={}){
  const reviewId=id(idInput,'Review');
  return withTransaction(async tx=>{
    const before=await tx.queryOne('SELECT id,status FROM reviews WHERE id=? FOR UPDATE',[reviewId]);
    if(!before)throw new NotFoundError('Review not found.');
    if(before.status==='approved')return {id:reviewId,status:'approved',replayed:true};
    await tx.execute("UPDATE reviews SET status='approved' WHERE id=?",[reviewId]);
    await recordAuditLog({actorType:'admin',actorId:actor.id||null,action:'catalog.review.approve',entityType:'review',entityId:reviewId,beforeState:{status:before.status},afterState:{status:'approved'},ipAddress:actor.ip||'',userAgent:actor.userAgent||''},tx);
    return {id:reviewId,status:'approved',replayed:false};
  },{pool:pool||getPool()});
}

// `offerInput` carries the affiliate and reseller fields of the approval form: the admin sees the
// vendor's rates and may change them while approving. Fields that were not sent stay as they are.
async function approvePendingVendorProduct(idInput,actor={}, {pool=null,reviewVersion=null,offerInput=null}={}){
  const productId=id(idInput,'Product');
  return withTransaction(async tx=>{
    const before=await tx.queryOne('SELECT p.id,p.vendor_id,p.approval_status,p.status,p.is_archived,p.regular_price_paisa,p.sale_price_paisa,p.affiliate_rate_bps,p.reseller_mode,p.reseller_rate_bps,p.reseller_price_paisa,v.status AS vendor_status,v.lifecycle_status,v.commission_rate_bps FROM products p JOIN vendors v ON v.id=p.vendor_id WHERE p.id=? FOR UPDATE',[productId]);
    if(!before)throw new NotFoundError('Product not found.');
    if(!before.vendor_id||before.approval_status!=='pending')throw new ConflictError('Only pending vendor products can be approved.');
    if(Number(before.vendor_status)!==1||before.lifecycle_status!=='active')throw new ConflictError('Products cannot be approved for inactive vendors.');
    if(Number(before.is_archived))throw new ValidationError('Archived products cannot be approved.');
    if(reviewVersion!==null&&reviewVersion!==undefined&&reviewVersion!==''&&Number(reviewVersion)!==await require('./vendorProductReview').currentVersionTx(tx,productId))throw new ConflictError('ভেন্ডর পণ্যটি আবার বদলেছেন। পেজটি রিফ্রেশ করে নতুন তথ্য দেখে অনুমোদন দিন।');
    const vendorOffer=offerFromRow(before);
    const offer=readOfferInput(offerInput||{},before);
    assertOfferFits(offer,{retail:retailPaisa(before),vendorCommissionBps:Number(before.commission_rate_bps||0)});
    await tx.execute("UPDATE products SET approval_status='approved',approval_rejection_reason='',status=1 WHERE id=?",[productId]);
    const offerChanged=!sameOffer(vendorOffer,offer);
    if(offerChanged)await tx.execute(OFFER_UPDATE_SQL,offerParams(offer,productId));
    await require('./vendorProductReview').recordApprovalTx(tx,productId,Number(before.vendor_id));
    await recordAuditLog({actorType:'admin',actorId:actor.id||null,action:'product.vendor.approve',entityType:'product',entityId:productId,beforeState:{approval_status:before.approval_status,status:Number(before.status),...(offerChanged?{offer:vendorOffer}:{})},afterState:{approval_status:'approved',status:1,...(offerChanged?{offer}:{})},ipAddress:actor.ip||'',userAgent:actor.userAgent||''},tx);
    return {id:productId,status:1,approval_status:'approved'};
  },{pool:pool||getPool()});
}

async function rejectPendingVendorProduct(idInput,reasonInput,actor={}, {pool=null}={}){
  const productId=id(idInput,'Product'),reason=String(reasonInput||'').trim();
  if(reason.length<5||reason.length>1000)throw new ValidationError('A rejection reason of 5–1000 characters is required.');
  return withTransaction(async tx=>{
    const before=await tx.queryOne('SELECT id,vendor_id,approval_status,status FROM products WHERE id=? FOR UPDATE',[productId]);
    if(!before)throw new NotFoundError('Product not found.');
    if(!before.vendor_id||before.approval_status!=='pending')throw new ConflictError('Only pending vendor products can be rejected.');
    await tx.execute("UPDATE products SET approval_status='rejected',approval_rejection_reason=?,status=0 WHERE id=?",[reason,productId]);
    await recordAuditLog({actorType:'admin',actorId:actor.id||null,action:'product.vendor.reject',entityType:'product',entityId:productId,beforeState:{approval_status:before.approval_status,status:Number(before.status)},afterState:{approval_status:'rejected',status:0,reason},ipAddress:actor.ip||'',userAgent:actor.userAgent||''},tx);
    return{id:productId,status:0,approval_status:'rejected',reason};
  },{pool:pool||getPool()});
}


// The "Digital Goods" category is fixed: its products are sold by the digital goods rules, so it cannot be
// renamed, switched off or deleted from the admin screens.
async function assertNotDigitalCategory(tx, type, recordId, action) {
  if (type !== 'categories') return;
  const row = await tx.queryOne('SELECT is_digital FROM categories WHERE id=?', [recordId]);
  if (row && Number(row.is_digital) === 1) {
    throw new ValidationError(`The Digital Goods category is fixed and cannot be ${action}.`);
  }
}

async function updateTaxonomy(typeInput, idInput, input = {}, actor = {}, { pool = null } = {}) {
  const type = taxonomyType(typeInput);
  const spec = TAXONOMY[type];
  const recordId = id(idInput, spec.name);
  const name = text(input.name, `${spec.name} name`, 191, { required: true });
  const nameEn = text(input.name_en || '', `${spec.name} English name`, 191);
  const hasSlug = ['categories', 'subcategories', 'childcategories', 'brands'].includes(type);
  const entrySlug = hasSlug ? slug(input.slug, name) : '';
  const metadata = { name_bn: name, name_en: nameEn, ...(hasSlug ? { slug: entrySlug } : {}) };

  let icon = '';
  let sortOrder = 0;
  let hex = '#dc2626';

  if (type === 'categories') {
    icon = text(input.icon || '🍒', 'Category icon', 120);
    const raw = input.sort_order === undefined || input.sort_order === '' ? '1' : input.sort_order;
    sortOrder = Number(raw);
    if (!Number.isSafeInteger(sortOrder) || sortOrder < 0 || sortOrder > 2147483647) {
      throw new ValidationError('Sort order must be a non-negative whole number.');
    }
    metadata.icon = icon;
    metadata.sort_order = sortOrder;
  }
  if (type === 'colors') {
    hex = text(input.hex_code || '#dc2626', 'Color code', 16);
    if (!/^#[0-9a-fA-F]{6}$/.test(hex)) {
      throw new ValidationError('Color code must be a six-digit hexadecimal color.');
    }
    metadata.hex_code = hex;
  }

  try {
    return await withTransaction(async (tx) => {
      const before = await tx.queryOne(`SELECT * FROM ${spec.table} WHERE id=? FOR UPDATE`, [recordId]);
      if (!before) throw new NotFoundError(`${spec.name} not found.`);
      await assertNotDigitalCategory(tx, type, recordId, 'renamed');

      const parent = await validateParent(type, input, tx);
      if (parent) {
        metadata[parent.parentColumn] = parent.parentId;
        await tx.execute(
          `UPDATE ${spec.table} SET ${parent.parentColumn}=?, name_bn=?, name_en=?, slug=? WHERE id=?`,
          [parent.parentId, name, nameEn, entrySlug, recordId]
        );
      } else if (type === 'categories') {
        await tx.execute(
          'UPDATE categories SET name_bn=?, name_en=?, slug=?, icon=?, sort_order=? WHERE id=?',
          [name, nameEn, entrySlug, icon, sortOrder, recordId]
        );
      } else if (type === 'brands') {
        await tx.execute(
          'UPDATE brands SET name_bn=?, name_en=?, slug=? WHERE id=?',
          [name, nameEn, entrySlug, recordId]
        );
      } else if (type === 'colors') {
        await tx.execute(
          'UPDATE colors SET name_bn=?, name_en=?, hex_code=? WHERE id=?',
          [name, nameEn, hex, recordId]
        );
      } else {
        await tx.execute(
          'UPDATE sizes SET name_bn=?, name_en=? WHERE id=?',
          [name, nameEn, recordId]
        );
      }

      const updated = { id: recordId, ...metadata };
      await recordAuditLog(
        {
          actorType: 'admin',
          actorId: actor.id || null,
          action: `catalog.${type}.update`,
          entityType: type,
          entityId: recordId,
          beforeState: before,
          afterState: metadata,
          ipAddress: actor.ip || '',
          userAgent: actor.userAgent || '',
        },
        tx
      );
      return updated;
    }, { pool: pool || getPool() });
  } catch (error) {
    if (error.code === 'DB_DUPLICATE_ENTRY') {
      throw new ConflictError(`A ${spec.name.toLowerCase()} with this slug already exists.`);
    }
    throw error;
  }
}

async function toggleTaxonomyStatus(typeInput, idInput, actor = {}, { pool = null } = {}) {
  const type = taxonomyType(typeInput);
  const spec = TAXONOMY[type];
  const recordId = id(idInput, spec.name);
  return withTransaction(async (tx) => {
    const before = await tx.queryOne(`SELECT id, status FROM ${spec.table} WHERE id=? FOR UPDATE`, [recordId]);
    if (!before) throw new NotFoundError(`${spec.name} not found.`);
    await assertNotDigitalCategory(tx, type, recordId, 'switched off');
    const status = Number(before.status) ? 0 : 1;
    await tx.execute(`UPDATE ${spec.table} SET status=? WHERE id=?`, [status, recordId]);
    await recordAuditLog(
      {
        actorType: 'admin',
        actorId: actor.id || null,
        action: `catalog.${type}.toggleStatus`,
        entityType: type,
        entityId: recordId,
        beforeState: { status: Number(before.status) },
        afterState: { status },
        ipAddress: actor.ip || '',
        userAgent: actor.userAgent || '',
      },
      tx
    );
    return { id: recordId, status };
  }, { pool: pool || getPool() });
}

async function deleteTaxonomy(typeInput, idInput, actor = {}, { pool = null } = {}) {
  const type = taxonomyType(typeInput);
  const spec = TAXONOMY[type];
  const recordId = id(idInput, spec.name);

  return withTransaction(async (tx) => {
    const before = await tx.queryOne(`SELECT * FROM ${spec.table} WHERE id=? FOR UPDATE`, [recordId]);
    if (!before) throw new NotFoundError(`${spec.name} not found.`);
    await assertNotDigitalCategory(tx, type, recordId, 'deleted');

    if (type === 'categories') {
      const subRow = await tx.queryOne('SELECT COUNT(*) AS total FROM subcategories WHERE category_id=?', [recordId]);
      const prodRow = await tx.queryOne('SELECT COUNT(*) AS total FROM products WHERE category_id=?', [recordId]);
      const subCount = Number(subRow?.total || 0);
      const prodCount = Number(prodRow?.total || 0);
      if (subCount > 0 || prodCount > 0) {
        const parts = [];
        if (prodCount > 0) parts.push(`${prodCount} product(s)`);
        if (subCount > 0) parts.push(`${subCount} subcategory(s)`);
        throw new ConflictError(
          `Cannot delete category "${before.name_bn}": ${parts.join(' and ')} are linked to it. Deactivate this category instead to hide it from the storefront.`
        );
      }
    } else if (type === 'subcategories') {
      const childRow = await tx.queryOne('SELECT COUNT(*) AS total FROM childcategories WHERE subcategory_id=?', [recordId]);
      const prodRow = await tx.queryOne('SELECT COUNT(*) AS total FROM products WHERE subcategory_id=?', [recordId]);
      const childCount = Number(childRow?.total || 0);
      const prodCount = Number(prodRow?.total || 0);
      if (childCount > 0 || prodCount > 0) {
        const parts = [];
        if (prodCount > 0) parts.push(`${prodCount} product(s)`);
        if (childCount > 0) parts.push(`${childCount} childcategory(s)`);
        throw new ConflictError(
          `Cannot delete subcategory "${before.name_bn}": ${parts.join(' and ')} are linked to it. Deactivate this subcategory instead.`
        );
      }
    } else if (type === 'childcategories') {
      const prodRow = await tx.queryOne('SELECT COUNT(*) AS total FROM products WHERE childcategory_id=?', [recordId]);
      const prodCount = Number(prodRow?.total || 0);
      if (prodCount > 0) {
        throw new ConflictError(
          `Cannot delete child category "${before.name_bn}": ${prodCount} product(s) are linked to it. Deactivate this child category instead.`
        );
      }
    } else if (type === 'brands') {
      const prodRow = await tx.queryOne('SELECT COUNT(*) AS total FROM products WHERE brand_id=?', [recordId]);
      const prodCount = Number(prodRow?.total || 0);
      if (prodCount > 0) {
        throw new ConflictError(
          `Cannot delete brand "${before.name_bn}": ${prodCount} product(s) are linked to it. Deactivate this brand instead.`
        );
      }
    } else if (type === 'colors') {
      const variantRow = await tx.queryOne('SELECT COUNT(*) AS total FROM product_variants WHERE color_label=? OR color_label=?', [before.name_bn, before.name_en || before.name_bn]);
      const varCount = Number(variantRow?.total || 0);
      if (varCount > 0) {
        throw new ConflictError(
          `Cannot delete color "${before.name_bn}": ${varCount} product variant(s) are linked to it. Deactivate this color instead.`
        );
      }
    } else if (type === 'sizes') {
      const variantRow = await tx.queryOne('SELECT COUNT(*) AS total FROM product_variants WHERE size_label=? OR size_label=?', [before.name_bn, before.name_en || before.name_bn]);
      const varCount = Number(variantRow?.total || 0);
      if (varCount > 0) {
        throw new ConflictError(
          `Cannot delete size "${before.name_bn}": ${varCount} product variant(s) are linked to it. Deactivate this size instead.`
        );
      }
    }

    await tx.execute(`DELETE FROM ${spec.table} WHERE id=?`, [recordId]);
    await recordAuditLog(
      {
        actorType: 'admin',
        actorId: actor.id || null,
        action: `catalog.${type}.delete`,
        entityType: type,
        entityId: recordId,
        beforeState: before,
        afterState: null,
        ipAddress: actor.ip || '',
        userAgent: actor.userAgent || '',
      },
      tx
    );
    return { id: recordId, deleted: true };
  }, { pool: pool || getPool() });
}

module.exports={listProducts,listTaxonomy,createTaxonomy,updateTaxonomy,toggleTaxonomyStatus,deleteTaxonomy,toggleProductStatus,approvePendingVendorProduct,rejectPendingVendorProduct,listReviews,listReviewProductOptions,createReview,approveReview};
