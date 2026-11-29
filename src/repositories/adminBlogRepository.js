'use strict';

const crypto = require('crypto');
const { env } = require('../config/env');
const { getPool, withTransaction, createQueryClient } = require('../db/mysqlPool');
const { ValidationError, NotFoundError, ConflictError } = require('../utils/errors');
const logger = require('../utils/logger');
const { assertNoContact } = require('../services/contactPolicy');

function client() {
  if (env.db.client !== 'mysql') throw new Error('Admin blog repository requires MySQL.');
  return createQueryClient(getPool());
}
function boundedText(raw, field, max, { required = false } = {}) {
  const value = String(raw ?? '').trim();
  if (required && !value) throw new ValidationError(`${field} is required.`);
  if (value.length > max) throw new ValidationError(`${field} must not exceed ${max} characters.`);
  return value;
}
function makeSlug(title) {
  const base = title.toLowerCase().trim().replace(/\s+/g, '-').replace(/[^\p{L}\p{M}\p{N}-]+/gu, '').replace(/-+/g, '-').replace(/^-|-$/g, '') || 'post';
  return `${base.slice(0, 170)}-${crypto.randomBytes(5).toString('hex')}`;
}
async function insertAudit(tx, actor, action, id, beforeState, afterState) {
  const audit = (value) => value == null ? null : JSON.stringify(logger.redactValue(value));
  await tx.execute(`INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,before_json,after_json,ip_address,user_agent)
    VALUES('admin',?,?,?,?,?,?,?,?)`, [actor.id, action, 'blog', String(id), audit(beforeState), audit(afterState), String(actor.ip || '').slice(0,64), String(actor.userAgent || '').slice(0,255)]);
}
const VENDOR_APPROVAL_KEY = 'blog_vendor_approval';
const MAX_WAITING_PER_VENDOR = 10;

async function listBlogs() {
  return client().queryAll(`SELECT b.id,b.title,b.slug,b.category,b.image_url AS image,b.excerpt,b.content,b.author,b.status,b.created_at,
      b.vendor_id,b.review_status,b.review_note,b.updated_at,v.shop_name,b.customer_id,c.name AS customer_name,c.phone AS customer_phone
    FROM blogs b LEFT JOIN vendors v ON v.id=b.vendor_id LEFT JOIN customers c ON c.id=b.customer_id ORDER BY (b.review_status='pending') DESC, b.id DESC`);
}
function positiveId(id, label = 'Blog ID') {
  const value = Number(id);
  if (!Number.isSafeInteger(value) || value < 1) throw new ValidationError(`${label} is invalid.`);
  return value;
}
async function getBlog(id) {
  const row = await client().queryOne('SELECT id,title,slug,category,image_url AS image,excerpt,content,status,vendor_id,product_id,review_status,review_note FROM blogs WHERE id=?', [positiveId(id)]);
  if (!row) throw new NotFoundError('Blog post not found.');
  return row;
}
async function listVendorBlogs(vendorId) {
  return client().queryAll('SELECT id,title,slug,category,image_url AS image,status,review_status,review_note,created_at,updated_at FROM blogs WHERE vendor_id=? ORDER BY id DESC', [positiveId(vendorId, 'Vendor ID')]);
}
async function getVendorBlog(vendorId, id) {
  const row = await getBlog(id);
  // Another vendor's post must look as if it did not exist.
  if (Number(row.vendor_id || 0) !== positiveId(vendorId, 'Vendor ID')) throw new NotFoundError('Blog post not found.');
  return row;
}
async function listVendorPublicProducts(vendorId) {
  return client().queryAll("SELECT id,name_bn,name_en FROM products WHERE vendor_id=? AND approval_status='approved' AND status=1 ORDER BY id DESC LIMIT 300", [positiveId(vendorId, 'Vendor ID')]);
}

const DEFAULT_IMAGE = '/uploads/banner/banner-1.jpg';
function postFields(input) {
  const image = boundedText(input.image, 'Image', 500);
  if (image && !/^(\/uploads\/|https:\/\/)[^\s"'<>\\]+$/.test(image)) throw new ValidationError('ছবির ঠিকানা /uploads/ অথবা https:// দিয়ে শুরু হতে হবে।');
  return {
    title: boundedText(input.title, 'Title', 255, { required: true }),
    category: boundedText(input.category || 'কেনাকাটা ও টিপস', 'Category', 100),
    image: image || DEFAULT_IMAGE,
    excerpt: boundedText(input.excerpt, 'Excerpt', 20000),
    content: boundedText(input.content, 'Content', 500000, { required: true }),
  };
}

async function createBlog(input, actor = {}) {
  const { title, category, image, excerpt, content } = postFields(input);
  const hidden = input.hidden === 'yes';
  const slug = makeSlug(title);
  try {
    return await withTransaction(async (tx) => {
      const status = hidden ? 0 : 1;
      const result = await tx.execute('INSERT INTO blogs(title,slug,category,image_url,excerpt,content,status,review_status) VALUES(?,?,?,?,?,?,?,?)', [title,slug,category,image,excerpt,content,status,hidden ? 'hidden' : 'approved']);
      await insertAudit(tx, actor, 'admin.blog.created', result.insertId, null, { slug, status, fields: ['title','category','image_url','excerpt','content'] });
      return { id: result.insertId, slug, status };
    });
  } catch (error) {
    if (error.code === 'DB_DUPLICATE_ENTRY') throw new ConflictError('A blog with the generated slug already exists. Please retry.');
    throw error;
  }
}

// The address (slug) never changes on edit, so shared links keep working.
async function updateBlog(id, input, actor = {}) {
  const blogId = positiveId(id);
  const f = postFields(input);
  return withTransaction(async (tx) => {
    const before = await tx.queryOne('SELECT id,slug,status,review_status FROM blogs WHERE id=? FOR UPDATE', [blogId]);
    if (!before) throw new NotFoundError('Blog post not found.');
    await tx.execute('UPDATE blogs SET title=?,category=?,image_url=?,excerpt=?,content=?,updated_at=UTC_TIMESTAMP() WHERE id=?', [f.title, f.category, f.image, f.excerpt, f.content, blogId]);
    await insertAudit(tx, actor, 'admin.blog.updated', blogId, { slug: before.slug }, { slug: before.slug, fields: ['title','category','image_url','excerpt','content'] });
    return { id: blogId, slug: before.slug, status: Number(before.status) };
  });
}

async function vendorApprovalRequired(db = null) {
  const row = await (db || client()).queryOne('SELECT setting_value FROM settings WHERE setting_key=?', [VENDOR_APPROVAL_KEY]);
  return String(row?.setting_value ?? 'on') !== 'off';
}
async function setVendorApproval(required, actor = {}) {
  const value = required ? 'on' : 'off';
  return withTransaction(async (tx) => {
    await tx.execute('INSERT INTO settings(setting_key,setting_value) VALUES(?,?) ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value)', [VENDOR_APPROVAL_KEY, value]);
    await insertAudit(tx, actor, 'admin.blog.vendor_approval', 0, null, { value });
    return value;
  });
}

// With approval on, a new or edited vendor post waits for the admin. With approval off it is
// published at once. A post the admin rejected or hid always goes back to the admin.
async function saveVendorBlog(vendorId, input, { id = null } = {}) {
  const owner = positiveId(vendorId, 'Vendor ID');
  const productId = String(input.product_id || '').trim() ? positiveId(input.product_id, 'Product ID') : null;
  await assertNoContact([input.title, input.category, input.excerpt, input.content], { actorType: 'vendor', actorId: owner, surface: 'blog_post' });
  return withTransaction(async (tx) => {
    const vendor = await tx.queryOne('SELECT id,shop_name,status,lifecycle_status FROM vendors WHERE id=? FOR UPDATE', [owner]);
    if (!vendor || Number(vendor.status) !== 1 || vendor.lifecycle_status !== 'active') throw new ConflictError('Only an active vendor can post.');
    let before = null;
    if (id) {
      before = await tx.queryOne('SELECT id,slug,image_url,review_status,vendor_id FROM blogs WHERE id=? FOR UPDATE', [positiveId(id)]);
      if (!before || Number(before.vendor_id || 0) !== owner) throw new NotFoundError('Blog post not found.');
    }
    // Vendors may only upload a picture; they cannot point the page at another address.
    const f = postFields({ ...input, image: input.uploaded_image || before?.image_url || '' });
    if (productId && !(await tx.queryOne("SELECT id FROM products WHERE id=? AND vendor_id=? AND approval_status='approved'", [productId, owner]))) {
      throw new ValidationError('নিজের অনুমোদিত পণ্যই বেছে নিতে পারবেন।');
    }
    const wasStopped = ['rejected', 'hidden'].includes(before?.review_status);
    // Text inside a picture cannot be checked automatically.
    const ownPicture = f.image !== DEFAULT_IMAGE;
    const needsReview = wasStopped || ownPicture || await vendorApprovalRequired(tx);
    const review = needsReview ? 'pending' : 'approved';
    const status = needsReview ? 0 : 1;
    if (needsReview && before?.review_status !== 'pending') {
      const waiting = await tx.queryOne("SELECT COUNT(*) AS n FROM blogs WHERE vendor_id=? AND review_status='pending'", [owner]);
      if (Number(waiting.n) >= MAX_WAITING_PER_VENDOR) throw new ConflictError('অনুমোদনের অপেক্ষায় অনেক পোস্ট আছে। আগে সেগুলোর সিদ্ধান্ত হোক।');
    }
    const author = String(vendor.shop_name || 'Vendor').slice(0, 120);
    let blogId = before?.id;
    let slug = before?.slug;
    if (before) {
      await tx.execute("UPDATE blogs SET title=?,category=?,image_url=?,excerpt=?,content=?,product_id=?,author=?,status=?,review_status=?,review_note='',updated_at=UTC_TIMESTAMP() WHERE id=?",
        [f.title, f.category, f.image, f.excerpt, f.content, productId, author, status, review, before.id]);
    } else {
      slug = makeSlug(f.title);
      const inserted = await tx.execute('INSERT INTO blogs(title,slug,category,image_url,excerpt,content,author,status,vendor_id,product_id,review_status) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        [f.title, slug, f.category, f.image, f.excerpt, f.content, author, status, owner, productId, review]);
      blogId = inserted.insertId;
    }
    await tx.execute("INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,after_json) VALUES('vendor',?,?,'blog',?,?)",
      [owner, before ? 'vendor.blog.updated' : 'vendor.blog.created', String(blogId), JSON.stringify({ slug, review })]);
    return { id: Number(blogId), slug, reviewRequired: needsReview };
  });
}

const REVIEW_ACTIONS = Object.freeze({
  approve: { status: 1, review: 'approved' },
  reject: { status: 0, review: 'rejected' },
  hide: { status: 0, review: 'hidden' },
});
async function reviewBlog(id, action, note, actor = {}) {
  const blogId = positiveId(id);
  const target = Object.prototype.hasOwnProperty.call(REVIEW_ACTIONS, action) ? REVIEW_ACTIONS[action] : null;
  if (!target) throw new ValidationError('Invalid action.');
  const text = boundedText(note, 'Note', 500);
  if (action === 'reject' && text.length < 3) throw new ValidationError('বাতিলের কারণ লিখুন।');
  return withTransaction(async (tx) => {
    const before = await tx.queryOne('SELECT id,slug,status,review_status FROM blogs WHERE id=? FOR UPDATE', [blogId]);
    if (!before) throw new NotFoundError('Blog post not found.');
    if (action === 'reject' && before.review_status !== 'pending') throw new ConflictError('শুধু অপেক্ষমাণ পোস্ট বাতিল করা যায়।');
    await tx.execute('UPDATE blogs SET status=?,review_status=?,review_note=? WHERE id=?', [target.status, target.review, text, blogId]);
    await insertAudit(tx, actor, `admin.blog.${action}`, blogId, { review: before.review_status, status: Number(before.status) }, { review: target.review, status: target.status });
    return { id: blogId, ...target };
  });
}
async function pendingBlogCount() {
  const row = await client().queryOne("SELECT COUNT(*) AS n FROM blogs WHERE review_status='pending'");
  return Number(row?.n || 0);
}
async function deleteBlog(id, actor = {}) {
  const blogId = Number(id);
  if (!Number.isSafeInteger(blogId) || blogId < 1) throw new ValidationError('Blog ID is invalid.');
  return withTransaction(async (tx) => {
    const before = await tx.queryOne('SELECT id,slug,status FROM blogs WHERE id=? FOR UPDATE', [blogId]);
    if (!before) throw new NotFoundError('Blog post not found.');
    const deleted = await tx.execute('DELETE FROM blogs WHERE id=?', [blogId]);
    if (deleted.affectedRows !== 1) throw new NotFoundError('Blog post no longer exists.');
    await insertAudit(tx, actor, 'admin.blog.deleted', blogId, { slug: before.slug, status: Number(before.status) }, null);
    return { id: blogId, deleted: true };
  });
}

module.exports = {
  listBlogs, getBlog, createBlog, updateBlog, deleteBlog, makeSlug, reviewBlog, pendingBlogCount,
  vendorApprovalRequired, setVendorApproval, listVendorBlogs, getVendorBlog, listVendorPublicProducts, saveVendorBlog,
};
