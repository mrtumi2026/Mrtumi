'use strict';

/**
 * The blog community. A signed-in customer who subscribed with the account's own mobile number
 * can write, comment and react. Other people only read the published posts.
 * Readers see names only; phone numbers are shown to the admin alone.
 */
const { env } = require('../config/env');
const { getPool, withTransaction, createQueryClient } = require('../db/mysqlPool');
const { ValidationError, NotFoundError, ConflictError } = require('../utils/errors');
const { findContactInfo } = require('../utils/contactGuard');
const { assertNoContact } = require('../services/contactPolicy');
const { normalizeBdPhone } = require('./customerRepository');
const { makeSlug } = require('./adminBlogRepository');

const CUSTOMER_APPROVAL_KEY = 'blog_customer_approval';
const CATEGORY = 'সদস্যদের লেখা';
const MAX_WAITING = 5;
const MAX_COMMENTS_PER_HOUR = 20;

function client() {
  if (env.db.client !== 'mysql') throw new Error('Blog community requires MySQL.');
  return createQueryClient(getPool());
}
function positiveId(value, label = 'ID') {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1) throw new ValidationError(`${label} is invalid.`);
  return id;
}
function text(value, label, min, max) {
  const out = String(value ?? '').replace(/\r\n/g, '\n').trim();
  if (out.length < min || out.length > max) throw new ValidationError(`${label} ${min} থেকে ${max} অক্ষরের মধ্যে লিখুন।`);
  return out;
}
// A name changed after posting must not become a way to publish a number.
const publicName = (name) => (!String(name || '').trim() || findContactInfo(name) ? 'সদস্য' : String(name).trim().slice(0, 120));

// The ways an older subscription may have stored the same number.
const phoneForms = (phone) => [phone, `+88${phone}`, `88${phone}`];

async function membership(customerId, db = null) {
  const q = db || client();
  const row = await q.queryOne('SELECT id,name,phone,status,is_blocked,community_blocked FROM customers WHERE id=?', [positiveId(customerId)]);
  if (!row || Number(row.status) !== 1 || Number(row.is_blocked) === 1) return { subscribed: false, blocked: true, name: '', phone: '' };
  let phone = '';
  try { phone = normalizeBdPhone(row.phone); } catch (_error) { phone = ''; }
  const found = phone ? await q.queryOne('SELECT id FROM newsletter_subscribers WHERE status=1 AND email_or_phone IN (?,?,?) LIMIT 1', phoneForms(phone)) : null;
  return { subscribed: Boolean(found), blocked: Number(row.community_blocked) === 1, name: row.name, phone };
}
async function requireMember(customerId, db = null) {
  const state = await membership(customerId, db);
  if (!state.subscribed) throw new ConflictError('আগে নিজের মোবাইল নম্বর দিয়ে Subscribe করে ব্লগ চালু করুন।');
  return state;
}
async function requireWriter(customerId, db = null) {
  const state = await requireMember(customerId, db);
  if (state.blocked) throw new ConflictError('নিয়ম ভাঙার কারণে আপনার লেখা ও মন্তব্য বন্ধ আছে।');
  return state;
}

async function approvalRequired(db = null) {
  const row = await (db || client()).queryOne('SELECT setting_value FROM settings WHERE setting_key=?', [CUSTOMER_APPROVAL_KEY]);
  return String(row?.setting_value ?? 'on') !== 'off';
}
async function setApproval(required, actor = {}) {
  const value = required ? 'on' : 'off';
  return withTransaction(async (tx) => {
    await tx.execute('INSERT INTO settings(setting_key,setting_value) VALUES(?,?) ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value)', [CUSTOMER_APPROVAL_KEY, value]);
    await audit(tx, actor, 'admin.blog.customer_approval', 0, { value });
    return value;
  });
}
async function audit(tx, actor, action, id, after) {
  await tx.execute("INSERT INTO audit_logs(actor_type,actor_id,action,entity_type,entity_id,after_json,ip_address) VALUES('admin',?,?,'blog',?,?,?)",
    [actor.id || null, action, String(id), JSON.stringify(after), String(actor.ip || '').slice(0, 64)]);
}

// ─── A member's own posts (text only) ───
async function listMine(customerId) {
  return client().queryAll('SELECT id,title,slug,status,review_status,review_note,created_at FROM blogs WHERE customer_id=? ORDER BY id DESC LIMIT 100', [positiveId(customerId)]);
}
async function getMine(customerId, postId) {
  const row = await client().queryOne('SELECT id,title,slug,content,review_status FROM blogs WHERE id=? AND customer_id=?', [positiveId(postId), positiveId(customerId)]);
  if (!row) throw new NotFoundError('Blog post not found.');
  return row;
}
async function saveMine(customerId, input, { id = null } = {}) {
  const owner = positiveId(customerId);
  const state = await requireWriter(owner);
  const title = text(input.title, 'শিরোনাম', 5, 150);
  const content = text(input.content, 'লেখা', 20, 10000);
  await assertNoContact([state.name], { actorType: 'customer', actorId: owner, surface: 'profile_name' });
  await assertNoContact([title, content], { actorType: 'customer', actorId: owner, surface: 'blog_post' });
  return withTransaction(async (tx) => {
    await tx.queryOne('SELECT id FROM customers WHERE id=? FOR UPDATE', [owner]);
    let before = null;
    if (id) {
      before = await tx.queryOne('SELECT id,slug,review_status FROM blogs WHERE id=? AND customer_id=? FOR UPDATE', [positiveId(id), owner]);
      if (!before) throw new NotFoundError('Blog post not found.');
    }
    const needsReview = ['rejected', 'hidden'].includes(before?.review_status) || await approvalRequired(tx);
    const review = needsReview ? 'pending' : 'approved';
    if (needsReview && before?.review_status !== 'pending') {
      const waiting = await tx.queryOne("SELECT COUNT(*) AS n FROM blogs WHERE customer_id=? AND review_status='pending'", [owner]);
      if (Number(waiting.n) >= MAX_WAITING) throw new ConflictError('অনুমোদনের অপেক্ষায় অনেক পোস্ট আছে। আগে সেগুলোর সিদ্ধান্ত হোক।');
    }
    const excerpt = content.replace(/\s+/g, ' ').slice(0, 160);
    const author = publicName(state.name);
    let blogId = before?.id;
    let slug = before?.slug;
    if (before) {
      await tx.execute("UPDATE blogs SET title=?,excerpt=?,content=?,author=?,status=?,review_status=?,review_note='',updated_at=UTC_TIMESTAMP() WHERE id=?",
        [title, excerpt, content, author, needsReview ? 0 : 1, review, before.id]);
    } else {
      slug = makeSlug(title);
      const inserted = await tx.execute("INSERT INTO blogs(title,slug,category,image_url,excerpt,content,author,status,customer_id,review_status) VALUES(?,?,?,'',?,?,?,?,?,?)",
        [title, slug, CATEGORY, excerpt, content, author, needsReview ? 0 : 1, owner, review]);
      blogId = inserted.insertId;
    }
    return { id: Number(blogId), slug, reviewRequired: needsReview };
  });
}

// ─── Comments, like/dislike and reports ───
async function publicPostId(slug, db = null) {
  const row = await (db || client()).queryOne("SELECT id FROM blogs WHERE slug=? AND status=1 AND (vendor_id IS NULL OR EXISTS (SELECT 1 FROM vendors v WHERE v.id=blogs.vendor_id AND v.status=1 AND v.lifecycle_status='active'))", [String(slug || '').slice(0, 191)]);
  if (!row) throw new NotFoundError('Blog post not found.');
  return Number(row.id);
}
async function engagement(blogId, customerId) {
  const id = positiveId(blogId);
  const counts = await client().queryOne('SELECT COALESCE(SUM(reaction=1),0) AS likes,COALESCE(SUM(reaction=-1),0) AS dislikes FROM blog_reactions WHERE blog_id=?', [id]);
  const mine = await client().queryOne('SELECT reaction FROM blog_reactions WHERE blog_id=? AND customer_id=?', [id, positiveId(customerId)]);
  const rows = await client().queryAll(`SELECT c.id,c.body,c.created_at,c.customer_id,u.name FROM blog_comments c JOIN customers u ON u.id=c.customer_id
    WHERE c.blog_id=? AND c.status='visible' ORDER BY c.id DESC LIMIT 200`, [id]);
  return {
    likes: Number(counts.likes), dislikes: Number(counts.dislikes), mine: Number(mine?.reaction || 0),
    comments: rows.reverse().map((row) => ({ id: Number(row.id), body: row.body, createdAt: row.created_at, name: publicName(row.name), own: Number(row.customer_id) === Number(customerId) })),
  };
}
async function addComment(customerId, slug, body) {
  const owner = positiveId(customerId);
  const state = await requireWriter(owner);
  const clean = text(body, 'মন্তব্য', 2, 1000);
  await assertNoContact([state.name], { actorType: 'customer', actorId: owner, surface: 'profile_name' });
  await assertNoContact([clean], { actorType: 'customer', actorId: owner, surface: 'blog_comment' });
  const blogId = await publicPostId(slug);
  return withTransaction(async (tx) => {
    await tx.queryOne('SELECT id FROM customers WHERE id=? FOR UPDATE', [owner]);
    const recent = await tx.queryOne('SELECT COUNT(*) AS n FROM blog_comments WHERE customer_id=? AND created_at > DATE_SUB(NOW(), INTERVAL 1 HOUR)', [owner]);
    if (Number(recent.n) >= MAX_COMMENTS_PER_HOUR) throw new ConflictError('অল্প সময়ে অনেক মন্তব্য হয়েছে। কিছুক্ষণ পরে আবার লিখুন।');
    // Splitting one number over several comments is also blocked.
    const previous = await tx.queryAll('SELECT body FROM blog_comments WHERE customer_id=? AND blog_id=? AND created_at > DATE_SUB(NOW(), INTERVAL 1 HOUR) ORDER BY id DESC LIMIT 4', [owner, blogId]);
    const joined = [...previous.map((row) => row.body).reverse(), clean];
    for (let size = 2; size <= joined.length; size += 1) {
      const tail = joined.slice(-size);
      if (tail.every((part) => part.replace(/\P{Nd}/gu, '').length >= 2 && part.length <= 20)) {
        await assertNoContact([tail.join(' ')], { actorType: 'customer', actorId: owner, surface: 'blog_comment_split' });
      }
    }
    const inserted = await tx.execute('INSERT INTO blog_comments(blog_id,customer_id,body) VALUES(?,?,?)', [blogId, owner, clean]);
    return { id: Number(inserted.insertId), blogId };
  });
}
// Pressing the same button again takes the reaction back.
async function react(customerId, slug, value) {
  const owner = positiveId(customerId);
  const reaction = value === 'like' ? 1 : value === 'dislike' ? -1 : 0;
  if (!reaction) throw new ValidationError('Invalid action.');
  await requireMember(owner);
  const blogId = await publicPostId(slug);
  return withTransaction(async (tx) => {
    const current = await tx.queryOne('SELECT reaction FROM blog_reactions WHERE blog_id=? AND customer_id=? FOR UPDATE', [blogId, owner]);
    if (current && Number(current.reaction) === reaction) await tx.execute('DELETE FROM blog_reactions WHERE blog_id=? AND customer_id=?', [blogId, owner]);
    else await tx.execute('INSERT INTO blog_reactions(blog_id,customer_id,reaction) VALUES(?,?,?) ON DUPLICATE KEY UPDATE reaction=VALUES(reaction)', [blogId, owner, reaction]);
    return { blogId };
  });
}
async function report(customerId, slug, { commentId = 0, reason = '' } = {}) {
  const owner = positiveId(customerId);
  await requireMember(owner);
  const blogId = await publicPostId(slug);
  const target = Number(commentId) ? positiveId(commentId) : 0;
  if (target && !(await client().queryOne('SELECT id FROM blog_comments WHERE id=? AND blog_id=?', [target, blogId]))) throw new NotFoundError('Comment not found.');
  await client().execute("INSERT INTO blog_reports(blog_id,comment_id,customer_id,reason) VALUES(?,?,?,?) ON DUPLICATE KEY UPDATE status='open'",
    [blogId, target, owner, String(reason || '').trim().slice(0, 300)]);
  return { blogId };
}

// ─── Admin ───
async function adminOverview() {
  const db = client();
  const [comments, reports, blocked, attempts, approval] = await Promise.all([
    db.queryAll(`SELECT c.id,c.body,c.status,c.created_at,c.customer_id,u.name,u.phone,u.community_blocked,b.title,b.slug FROM blog_comments c
      JOIN customers u ON u.id=c.customer_id JOIN blogs b ON b.id=c.blog_id ORDER BY c.id DESC LIMIT 100`),
    db.queryAll(`SELECT r.id,r.blog_id,r.comment_id,r.reason,r.created_at,b.title,b.slug,c.body AS comment_body,c.status AS comment_status,u.name AS reporter
      FROM blog_reports r JOIN blogs b ON b.id=r.blog_id LEFT JOIN blog_comments c ON c.id=r.comment_id JOIN customers u ON u.id=r.customer_id WHERE r.status='open' ORDER BY r.id DESC LIMIT 100`),
    db.queryAll("SELECT id,name,IF(phone LIKE 'social-%','Google/Facebook',phone) AS phone FROM customers WHERE community_blocked=1 ORDER BY id DESC LIMIT 200"),
    db.queryAll(`SELECT l.id,l.actor_type,l.actor_id,l.surface,l.reason,l.created_at,u.name AS customer_name,u.phone AS customer_phone,v.shop_name
      FROM contact_block_log l LEFT JOIN customers u ON l.actor_type='customer' AND u.id=l.actor_id LEFT JOIN vendors v ON l.actor_type='vendor' AND v.id=l.actor_id ORDER BY l.id DESC LIMIT 100`),
    approvalRequired(db),
  ]);
  return { comments, reports, blocked, attempts, approvalRequired: approval };
}
async function setCommentStatus(commentId, status, actor = {}) {
  const id = positiveId(commentId);
  if (!['visible', 'hidden'].includes(status)) throw new ValidationError('Invalid action.');
  return withTransaction(async (tx) => {
    const result = await tx.execute('UPDATE blog_comments SET status=? WHERE id=?', [status, id]);
    if (!result.affectedRows) throw new NotFoundError('Comment not found.');
    await audit(tx, actor, 'admin.blog.comment', id, { status });
    return { id, status };
  });
}
async function resolveReport(reportId, actor = {}) {
  const id = positiveId(reportId);
  return withTransaction(async (tx) => {
    const result = await tx.execute("UPDATE blog_reports SET status='resolved' WHERE id=?", [id]);
    if (!result.affectedRows) throw new NotFoundError('Report not found.');
    await audit(tx, actor, 'admin.blog.report_resolved', id, {});
    return { id };
  });
}
async function setBlocked(customerId, blocked, actor = {}) {
  const id = positiveId(customerId);
  return withTransaction(async (tx) => {
    if (!(await tx.queryOne('SELECT id FROM customers WHERE id=? FOR UPDATE', [id]))) throw new NotFoundError('Customer not found.');
    await tx.execute('UPDATE customers SET community_blocked=? WHERE id=?', [blocked ? 1 : 0, id]);
    await audit(tx, actor, 'admin.blog.writer_block', id, { blocked: Boolean(blocked) });
    return { id, blocked: Boolean(blocked) };
  });
}

module.exports = {
  membership, requireMember, approvalRequired, setApproval, listMine, getMine, saveMine,
  publicPostId, engagement, addComment, react, report,
  adminOverview, setCommentStatus, resolveReport, setBlocked,
};
