'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { findContactInfo, findContactMatch, ContactBlockedError } = require('../src/utils/contactGuard');

test('phone numbers are caught however they are written', () => {
  for (const text of ['01712345678', 'আমার ০১৭১২৩৪৫৬৭৮', '+880 1712-345678', '0 1 7 1 2 3 4 5 6 7 8', '017.12.34.56.78', '০১৭১২ ৩৪৫ ৬৭৮',
    'o1712345678', '０１７１２３４５６７８', '017\u200b12345678', '1712345678', '029887766 9', 'zero one seven one two three four five',
    'শূন্য এক সাত এক দুই তিন চার পাঁচ', 'জিরো ওয়ান সেভেন 12345678', 'shunno ek sat ek dui tin char', '017❤️123❤️45678', '01712\n345678']) {
    assert.equal(findContactInfo(text), 'phone', text);
  }
});

test('email, links, handles and invitations to talk outside the site are caught', () => {
  for (const [text, reason] of [
    ['mail me rahim@gmail.com', 'email'], ['rahim (at) gmail dot com', 'email'], ['follow @rahim_shop', 'email'],
    ['https://example.test/x', 'link'], ['www.myshop.com', 'link'], ['দেখুন myshop.com', 'link'], ['wa.me/880', 'link'], ['myshop ডট কম', 'link'],
    ['WhatsApp এ আসুন', 'contact'], ['হোয়াটসঅ্যাপ করেন', 'contact'], ['imo তে আছি', 'contact'], ['ইমো আছে', 'contact'], ['ফেসবুকে পেজ আছে', 'contact'],
    ['ইনবক্স করুন', 'contact'], ['আমাকে কল করুন', 'contact'], ['আমার নাম্বার নিন', 'contact'], ['সরাসরি যোগাযোগ করুন', 'contact'], ['call me today', 'contact'],
  ]) assert.equal(findContactInfo(text), reason, text);
});

test('ordinary shopping text is allowed', () => {
  for (const text of ['দাম ১২০০ টাকা, আগে ছিল ১৫০০ টাকা।', '২০২৬-১১-২৯ তারিখ থেকে অফার', '৫০০ গ্রাম ও ১ কেজি প্যাক', 'এক দুই দিনের মধ্যে ডেলিভারি', 'Price 100, 250, 500 and 1000 taka',
    'ভালো মোবাইল ফোন কভার', 'ইমোশনাল গল্প', 'One of the best products, two sizes.', 'ব্যাটারি 5000 mAh, 6.5 inch, 8/128 GB', 'খুব ভালো লেগেছে। ধন্যবাদ!', 'Open at 10.30 am. Use it daily.', 'তিন চার বার ধুলেও রং যায় না']) {
    assert.equal(findContactInfo(text), '', text);
  }
});

test('article wording that only looks like contact text is allowed, and a refusal names the words', () => {
  for (const text of ['সকল দিন সমান বিক্রি হয় না।', 'নকল দেন না এমন দোকানে ক্রেতা ফেরেন।', 'People leave the cart. Online stores lose sales.',
    'Fix the checkout. Shop owners should test it. Page speed matters too.', 'অনেকে cart-এ পণ্য রেখে চলে যান. Store বদলান না।']) {
    assert.equal(findContactInfo(text), '', text);
  }
  for (const [text, reason] of [['myshop . com এ আসুন', 'link'], ['myshop. com', 'link'], ['আমাকে কল দিন', 'contact'], ['(ফোন করুন)', 'contact']]) assert.equal(findContactInfo(text), reason, text);
  const match = findContactMatch('ভালো লেখা। আরও জানতে আমাদের সাথে যোগাযোগ করুন আজই।');
  assert.equal(match.reason, 'contact');
  assert.match(new ContactBlockedError(match.reason, match).message, /সমস্যার শব্দ: “যোগাযোগ করুন”/);
});
