'use strict';

/** Blog community: who may write, what is blocked, reactions, moderation. */
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const MYSQL_HOST = String(process.env.MYSQL_TEST_HOST || '').trim();
if (process.env.MYSQL_TEST_REQUIRED === 'true' && !MYSQL_HOST) throw new Error('MYSQL_TEST_REQUIRED=true, but MYSQL_TEST_HOST was not provided.');
process.env.NODE_ENV = 'test';
process.env.LOG_SILENT = 'true';
if (MYSQL_HOST) {
  process.env.DB_CLIENT = 'mysql';
  process.env.DB_HOST = MYSQL_HOST;
  process.env.DB_PORT = String(process.env.MYSQL_TEST_PORT || 3306);
  process.env.DB_NAME = process.env.MYSQL_TEST_DB || 'mrtumi_test';
  process.env.DB_USER = process.env.MYSQL_TEST_USER || 'mrtumi_test';
  process.env.DB_PASSWORD = process.env.MYSQL_TEST_PASSWORD || 'mrtumi_test_pw';
}
const { getPool, createQueryClient, closePool } = require('../src/db/mysqlPool');
const { resetDisposableMysqlDatabase } = require('../scripts/qa/mysql-test-database');
const community = require('../src/repositories/blogCommunityRepository');
const blogs = require('../src/repositories/adminBlogRepository');
const vendorPortal = require('../src/repositories/vendorPortalRepository');
const storefront = require('../src/repositories/storefrontRepository');

describe('Blog community — MySQL', { skip: !MYSQL_HOST && 'SKIPPED locally: MySQL is required in CI' }, () => {
  let db;
  const ids = {};
  const actor = { id: null, ip: '203.0.113.9', userAgent: 'test' };
  const config = { db: { client: 'mysql' } };
  const count = async (sql, params = []) => Number(Object.values(await db.queryOne(sql, params))[0]);
  const post = { title: 'আমার কেনাকাটার অভিজ্ঞতা', content: 'পণ্য হাতে পেয়েছি, মান ভালো ছিল। দাম ১২০০ টাকা।' };
  const visible = async (slug) => Boolean(await storefront.getBlogBySlug(slug, {}, getPool(), config));

  before(async () => {
    await resetDisposableMysqlDatabase(getPool());
    db = createQueryClient(getPool());
    const customer = async (name, phone) => (await db.execute("INSERT INTO customers(name,phone,password_hash,status) VALUES(?,?,'x',1)", [name, phone])).insertId;
    ids.writer = await customer('রহিম', '01712345601');
    ids.reader = await customer('করিম', '01712345602');
    ids.outsider = await customer('Outsider', '01712345603');
    ids.numberName = await customer('Call 01712345604', '01712345604');
    ids.vendor = (await db.execute("INSERT INTO vendors(shop_name,owner_name,phone,email,password_hash,status,lifecycle_status,slug) VALUES('Shop','Owner','01812345601','v@example.test','x',1,'active','shop-1')")).insertId;
  });
  after(async () => { await closePool(); });

  test('only a subscriber of the account number is a member', async () => {
    assert.equal((await community.membership(ids.writer)).subscribed, false);
    await assert.rejects(() => community.saveMine(ids.writer, post), /Subscribe/);
    // Subscribing another number gives the person who typed it nothing.
    await storefront.subscribeNewsletter('+880 1712-345601', getPool(), config);
    assert.equal((await community.membership(ids.writer)).subscribed, true);
    assert.equal((await community.membership(ids.outsider)).subscribed, false);
    // A number typed in Bangla, and one stored in an older form, still match.
    await storefront.subscribeNewsletter('০১৭১২৩৪৫৬০২', getPool(), config);
    assert.equal((await community.membership(ids.reader)).subscribed, true);
    await db.execute("INSERT INTO newsletter_subscribers(email_or_phone,status) VALUES('+8801712345604',1)");
    assert.equal((await community.membership(ids.numberName)).subscribed, true);
    assert.equal(await count('SELECT COUNT(*) FROM customers'), 4, 'subscribing never creates an account');
  });

  test('contact details are refused in posts and names, and only the attempt is recorded', async () => {
    await assert.rejects(() => community.saveMine(ids.writer, { ...post, content: 'দরকার হলে ০১৭১২-৩৪৫৬৭৮ নম্বরে জানাবেন ভাই' }), /ফোন নম্বর/);
    await assert.rejects(() => community.saveMine(ids.writer, { ...post, title: 'WhatsApp group' }), /যোগাযোগ/);
    await assert.rejects(() => community.saveMine(ids.numberName, post), /ফোন নম্বর/);
    assert.equal(await count('SELECT COUNT(*) FROM blogs'), 0);
    const log = await db.queryAll('SELECT actor_type,surface,reason FROM contact_block_log ORDER BY id');
    assert.deepEqual(log.map((r) => `${r.surface}:${r.reason}`), ['blog_post:phone', 'blog_post:contact', 'profile_name:phone']);
  });

  test('a member post waits for approval, shows the name only, and keeps its link', async () => {
    const saved = await community.saveMine(ids.writer, post);
    assert.equal(saved.reviewRequired, true);
    assert.equal(await visible(saved.slug), false);
    await blogs.reviewBlog(saved.id, 'approve', '', actor);
    const live = await storefront.getBlogBySlug(saved.slug, {}, getPool(), config);
    assert.equal(live.blog.author, 'রহিম');
    assert.ok(!JSON.stringify(live).includes('01712345601'));
    await assert.rejects(() => community.saveMine(ids.reader, post, { id: saved.id }), /not found/);
    await assert.rejects(() => community.getMine(ids.reader, saved.id), /not found/);
    await community.setApproval(false, actor);
    const edited = await community.saveMine(ids.writer, { ...post, title: 'বদলানো শিরোনাম' }, { id: saved.id });
    assert.deepEqual([edited.slug, edited.reviewRequired], [saved.slug, false]);
    await blogs.reviewBlog(saved.id, 'hide', 'Rule', actor);
    assert.equal((await community.saveMine(ids.writer, post, { id: saved.id })).reviewRequired, true, 'a stopped post goes back to the admin');
    await blogs.reviewBlog(saved.id, 'approve', '', actor);
    ids.post = saved;
  });

  test('comments, one reaction each, reports and moderation', async () => {
    const { slug, id } = ids.post;
    await assert.rejects(() => community.addComment(ids.outsider, slug, 'ভালো লেখা'), /Subscribe/);
    await assert.rejects(() => community.react(ids.outsider, slug, 'like'), /Subscribe/);
    const comment = await community.addComment(ids.reader, slug, 'ভালো লেখা');
    await assert.rejects(() => community.addComment(ids.reader, slug, 'inbox me'), /যোগাযোগ/);
    await community.addComment(ids.reader, slug, '০১৭১২');
    await assert.rejects(() => community.addComment(ids.reader, slug, '৩৪৫৬৭৮'), /ফোন নম্বর/, 'a number split over comments');
    await community.react(ids.reader, slug, 'like');
    await community.react(ids.writer, slug, 'dislike');
    let view = await community.engagement(id, ids.reader);
    assert.deepEqual([view.likes, view.dislikes, view.mine], [1, 1, 1]);
    await community.react(ids.reader, slug, 'dislike');
    await community.react(ids.writer, slug, 'dislike');
    view = await community.engagement(id, ids.reader);
    assert.deepEqual([view.likes, view.dislikes, view.mine], [0, 1, -1]);
    // A later name change cannot publish a number.
    await db.execute("UPDATE customers SET name='01712345602' WHERE id=?", [ids.reader]);
    view = await community.engagement(id, ids.writer);
    assert.equal(view.comments[0].name, 'সদস্য');
    assert.ok(!JSON.stringify(view.comments.map((c) => c.name)).includes('017'));
    await db.execute("UPDATE customers SET name='করিম' WHERE id=?", [ids.reader]);
    await community.report(ids.writer, slug, { commentId: comment.id, reason: 'বাজে মন্তব্য' });
    await community.report(ids.writer, slug, { commentId: comment.id });
    let admin = await community.adminOverview();
    assert.equal(admin.reports.length, 1);
    await community.setCommentStatus(comment.id, 'hidden', actor);
    await community.resolveReport(admin.reports[0].id, actor);
    assert.ok(!(await community.engagement(id, ids.writer)).comments.some((c) => c.id === comment.id));
    await community.setBlocked(ids.reader, true, actor);
    await assert.rejects(() => community.addComment(ids.reader, slug, 'আবার লিখছি'), /বন্ধ/);
    await assert.rejects(() => community.saveMine(ids.reader, post), /বন্ধ/);
    admin = await community.adminOverview();
    assert.deepEqual(admin.blocked.map((w) => Number(w.id)), [Number(ids.reader)]);
    // A hidden post accepts nothing.
    await blogs.reviewBlog(id, 'hide', '', actor);
    await assert.rejects(() => community.addComment(ids.writer, slug, 'আরেকটি মন্তব্য'), /not found/);
  });

  test('vendor text is filtered and a vendor post with its own picture is always checked', async () => {
    await blogs.setVendorApproval(false, actor);
    const offer = { title: 'Eid offer', content: 'Ten percent off this week.' };
    assert.equal((await blogs.saveVendorBlog(ids.vendor, offer)).reviewRequired, false);
    assert.equal((await blogs.saveVendorBlog(ids.vendor, { ...offer, uploaded_image: '/uploads/custom/offer.png' })).reviewRequired, true);
    await assert.rejects(() => blogs.saveVendorBlog(ids.vendor, { ...offer, content: 'Order at myshop.com today' }), /লিংক/);
    await assert.rejects(() => vendorPortal.saveProduct(ids.vendor, { name_bn: 'পণ্য', name_en: 'Item', old_price: '100', new_price: '90', stock: '5', description: 'call me 01812345601' }), /লেখা যাবে না/);
    const review = await storefront.submitProductReview({ productId: 999999, customerName: 'x', comment: 'ok', rating: 5 }, getPool(), config);
    assert.equal(review.reason, 'PRODUCT_NOT_FOUND');
  });
});
