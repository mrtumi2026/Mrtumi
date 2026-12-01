'use strict';

/** Member blog pages in the customer account, post engagement, and the admin's moderation page. */
const express = require('express');
const { env } = require('../config/env');
const { requireCustomer } = require('../middleware/auth');
const { requireCsrf } = require('../middleware/csrf');
const { createRateLimiter } = require('../middleware/rateLimit');
const { AppError } = require('../utils/errors');
const { localizeError } = require('../utils/bnErrors');
const { asyncHandler } = require('../utils/asyncHandler');
const community = require('../repositories/blogCommunityRepository');
const storefrontRepo = require('../repositories/storefrontRepository');

const router = express.Router();
const writeLimiter = createRateLimiter({ keyPrefix: 'blog_community', windowMs: 10 * 60 * 1000, max: 60 });
const isEn = (req) => req.locale === 'en';
const say = (req, bn, en) => (isEn(req) ? en : bn);
const mysqlOnly = (req, res, next) => (env.db.client === 'mysql' ? next() : res.redirect('/blogs'));
// A message the member can act on; anything else goes to the error page.
function message(req, error) {
  if (!(error instanceof AppError) || error.statusCode >= 500) throw error;
  if (isEn(req) && error.messageEn) return error.messageEn;
  return localizeError(error.message, req.locale);
}
const memberOnly = [requireCustomer, mysqlOnly];
const memberPost = [requireCustomer, mysqlOnly, writeLimiter, requireCsrf];

router.get('/customer/account/blog', ...memberOnly, asyncHandler(async (req, res) => {
  const id = req.session.customerUser.id;
  const state = await community.membership(id);
  const [mine, latest, approvalRequired] = state.subscribed
    ? await Promise.all([community.listMine(id), storefrontRepo.listBlogs({ locale: req.locale, page: 1, perPage: 10 }), community.approvalRequired()])
    : [[], { items: [] }, true];
  // Shown once, on the first page after subscribing.
  const showWarning = state.subscribed && Boolean(req.session.showBlogWarning);
  delete req.session.showBlogWarning;
  return res.render('customer/blog', { isEn: isEn(req), state, mine, latest: latest.items, approvalRequired, showWarning });
}));
// Subscribes the signed-in account's own number; no other number can be given here.
router.post('/customer/account/blog/subscribe', ...memberPost, asyncHandler(async (req, res) => {
  const state = await community.membership(req.session.customerUser.id);
  if (state.phone) {
    await storefrontRepo.subscribeNewsletter(state.phone);
    req.session.showBlogWarning = true;
    req.flash('success', say(req, 'ব্লগ চালু হয়েছে।', 'Blog is now open.'));
  } else req.flash('error', say(req, 'অ্যাকাউন্টে সঠিক মোবাইল নম্বর নেই।', 'Your account has no valid mobile number.'));
  return res.redirect('/customer/account/blog');
}));

const emptyPost = { id: null, title: '', content: '' };
const postForm = async (req, res, post, error = '', status = 200) => res.status(status).render('customer/blog-form', { isEn: isEn(req), post, error, approvalRequired: await community.approvalRequired() });
router.get('/customer/account/blog/new', ...memberOnly, asyncHandler(async (req, res) => {
  const state = await community.membership(req.session.customerUser.id);
  if (!state.subscribed || state.blocked) return res.redirect('/customer/account/blog');
  return postForm(req, res, emptyPost);
}));
router.get('/customer/account/blog/edit/:id', ...memberOnly, asyncHandler(async (req, res) => {
  const state = await community.membership(req.session.customerUser.id);
  if (!state.subscribed || state.blocked) return res.redirect('/customer/account/blog');
  return postForm(req, res, await community.getMine(req.session.customerUser.id, req.params.id));
}));
for (const path of ['/customer/account/blog/new', '/customer/account/blog/edit/:id']) {
  router.post(path, ...memberPost, asyncHandler(async (req, res) => {
    try {
      const saved = await community.saveMine(req.session.customerUser.id, req.body, { id: req.params.id || null });
      req.flash('success', saved.reviewRequired
        ? say(req, 'সংরক্ষণ হয়েছে। অ্যাডমিন অনুমোদন দিলে পোস্টটি প্রকাশ হবে।', 'Saved. The post goes live after the admin approves it.')
        : say(req, 'আপনার পোস্ট প্রকাশ হয়েছে।', 'Your post is live.'));
      return res.redirect('/customer/account/blog');
    } catch (error) {
      // Keep what the member typed.
      const post = { id: req.params.id || null, title: String(req.body.title || '').slice(0, 150), content: String(req.body.content || '').slice(0, 10000) };
      return postForm(req, res, post, message(req, error), 400);
    }
  }));
}

function engagementAction(path, work, done) {
  router.post(`/blog/:slug/${path}`, ...memberPost, asyncHandler(async (req, res) => {
    const back = `/blog/${encodeURIComponent(req.params.slug)}#community`;
    try {
      await work(req);
      if (done) req.flash('success', done(req));
    } catch (error) {
      req.flash('error', message(req, error));
      if (path === 'comment') req.session.commentDraft = String(req.body.body || '').slice(0, 1000);
    }
    return res.redirect(back);
  }));
}
engagementAction('comment', (req) => community.addComment(req.session.customerUser.id, req.params.slug, req.body.body), (req) => say(req, 'মন্তব্য যোগ হয়েছে।', 'Comment added.'));
engagementAction('react', (req) => community.react(req.session.customerUser.id, req.params.slug, req.body.value));
engagementAction('report', (req) => community.report(req.session.customerUser.id, req.params.slug, { commentId: req.body.comment_id, reason: req.body.reason }),
  (req) => say(req, 'রিপোর্ট পাঠানো হয়েছে। অ্যাডমিন দেখবেন।', 'Report sent. The admin will check it.'));

module.exports = router;
