'use strict';

/** Public "earn with us" pages. They use the same layout as the help pages. */
const NAV = [
  { key: 'sell', url: '/sell-on-mrtumi', icon: 'fa-store', bn: 'বিক্রেতা হোন', en: 'Become a Seller' },
  { key: 'reseller', url: '/reseller-program', icon: 'fa-people-carry-box', bn: 'রিসেলার / ড্রপশিপিং', en: 'Reseller / Dropshipping' },
  { key: 'affiliate', url: '/affiliate-program', icon: 'fa-link', bn: 'অ্যাফিলিয়েট', en: 'Affiliate' },
  { key: 'refer', url: '/refer-and-earn', icon: 'fa-gift', bn: 'রেফার করে বোনাস', en: 'Refer & Earn' },
];

const button = (url, label, main = false) => ({ url, label, main });

function hub(en) {
  return {
    icon: 'fa-sack-dollar',
    title: en ? 'Earn with Mr. Tumi' : 'Mr. Tumi-র সাথে আয় করুন',
    badge: en ? 'Four ways to earn' : 'আয়ের ৪টি পথ',
    lead: en ? 'Sell your own products, resell ours, share links, or invite friends. Choose the way that suits you.' : 'নিজের পণ্য বিক্রি করুন, আমাদের পণ্য রিসেল করুন, লিংক শেয়ার করুন অথবা বন্ধুদের আমন্ত্রণ জানান। যেটি আপনার সুবিধা সেটি বেছে নিন।',
    cards: [
      ['fa-store', en ? 'Become a Seller' : 'বিক্রেতা (ভেন্ডর) হোন', en ? 'You have your own products and want your own shop page.' : 'আপনার নিজের পণ্য আছে এবং নিজের দোকানের পেজ চান।', '/sell-on-mrtumi'],
      ['fa-people-carry-box', en ? 'Reseller / Dropshipping' : 'রিসেলার / ড্রপশিপিং', en ? 'No stock needed. Take orders from your own customers; we deliver.' : 'পণ্য কিনে রাখতে হয় না। নিজের ক্রেতার অর্ডার নিন, ডেলিভারি আমরা দেব।', '/reseller-program'],
      ['fa-link', en ? 'Affiliate' : 'অ্যাফিলিয়েট', en ? 'Share your link and earn commission on orders that come from it.' : 'নিজের লিংক শেয়ার করুন, সেই লিংকের অর্ডার থেকে কমিশন পান।', '/affiliate-program'],
      ['fa-gift', en ? 'Refer & Earn' : 'রেফার করে বোনাস', en ? 'Invite friends with your referral link and get a bonus.' : 'রেফারেল লিংকে বন্ধুদের আমন্ত্রণ জানিয়ে বোনাস পান।', '/refer-and-earn'],
    ],
    sections: [],
  };
}

function sell(en) {
  return {
    icon: 'fa-store',
    title: en ? 'Become a Seller' : 'বিক্রেতা (ভেন্ডর) হোন',
    badge: en ? 'Your own shop link' : 'নিজের দোকানের লিংক',
    lead: en ? 'Open your shop on Mr. Tumi and sell your products across the country.' : 'Mr. Tumi-তে আপনার দোকান খুলে সারা দেশে পণ্য বিক্রি করুন।',
    actions: [button('/vendor/register', en ? 'Apply to sell' : 'বিক্রেতার আবেদন করুন', true), button('/vendor/login', en ? 'Seller sign in' : 'বিক্রেতা লগইন')],
    highlights: [
      ['good', 'fa-link', en ? 'Shop link' : 'দোকানের লিংক', 'mrtumi.com/your-shop'],
      ['good', 'fa-boxes-stacked', en ? 'Your products' : 'আপনার পণ্য', en ? 'Add products, prices and stock yourself.' : 'পণ্য, দাম ও স্টক নিজেই দিন।'],
      ['good', 'fa-pen-to-square', en ? 'Offer posts' : 'অফার পোস্ট', en ? 'Write blog posts about your products and offers.' : 'নিজের পণ্য ও অফার নিয়ে ব্লগ লিখুন।'],
      ['warn', 'fa-user-shield', en ? 'Checked first' : 'যাচাই হয়', en ? 'Selling starts after admin approval.' : 'অ্যাডমিন অনুমোদনের পর বিক্রি চালু হয়।'],
    ],
    sections: [
      { id: 'steps', icon: 'fa-route', title: en ? 'How to start' : 'শুরু করার ধাপ', steps: en ? [
        ['fa-file-signature', 'Apply', 'Give your shop, owner, address and identity details.'],
        ['fa-mobile-screen', 'Verify your mobile', 'Verify the number you applied with.'],
        ['fa-user-check', 'Approval', 'We check the application and tell you the result.'],
        ['fa-box-open', 'Add products', 'Each product is shown after approval.'],
        ['fa-truck-fast', 'Handle orders', 'See your orders in the seller panel and prepare them.'],
        ['fa-money-bill-wave', 'Get paid', 'Your earnings show in your wallet after the settlement rules are met. Request a withdrawal there.'],
      ] : [
        ['fa-file-signature', 'আবেদন করুন', 'দোকান, মালিক, ঠিকানা ও পরিচয়ের তথ্য দিন।'],
        ['fa-mobile-screen', 'মোবাইল যাচাই', 'যে নম্বরে আবেদন করেছেন সেটি যাচাই করুন।'],
        ['fa-user-check', 'অনুমোদন', 'আমরা আবেদন যাচাই করে ফল জানাব।'],
        ['fa-box-open', 'পণ্য যোগ করুন', 'প্রতিটি পণ্য অনুমোদনের পর সাইটে দেখা যায়।'],
        ['fa-truck-fast', 'অর্ডার সামলান', 'বিক্রেতা প্যানেলে অর্ডার দেখে পণ্য প্রস্তুত করুন।'],
        ['fa-money-bill-wave', 'টাকা বুঝে নিন', 'হিসাব চূড়ান্ত হলে আয় ওয়ালেটে দেখা যায়। সেখান থেকে টাকা তোলার আবেদন করুন।'],
      ] },
      { id: 'need', icon: 'fa-clipboard-list', title: en ? 'What you need' : 'যা যা লাগবে', list: en ? ['Shop name and an English name for your shop link.', 'Mobile number, email and shop address.', 'NID number with front and back images.', 'Trade licence for a business that is not individual.'] : ['দোকানের নাম এবং দোকানের লিংকের জন্য ইংরেজি নাম।', 'মোবাইল নম্বর, ইমেইল ও দোকানের ঠিকানা।', 'NID নম্বর এবং সামনের ও পেছনের ছবি।', 'ব্যক্তিগত ছাড়া অন্য ব্যবসার জন্য ট্রেড লাইসেন্স।'] },
      { id: 'rules', icon: 'fa-scale-balanced', title: en ? 'Important rules' : 'জরুরি নিয়ম', list: en ? ['A commission applies on sales. It is set for your shop.', 'For each product you decide whether affiliates and resellers may earn on it, and how much. That money comes from your share, only when the sale is made through them.', 'Returned goods come to our office first. Collect them at a convenient time.', 'When a justified return is caused by your goods, you pay the return cost.', 'Do not share contact details to deal with customers directly.'] : ['বিক্রিতে কমিশন প্রযোজ্য, যা আপনার দোকানের জন্য ঠিক করা হয়।', 'প্রতিটি পণ্যে অ্যাফিলিয়েট ও রিসেলার আয় করতে পারবে কিনা এবং কত, তা আপনি ঠিক করবেন। সেই টাকা আপনার ভাগ থেকে যায়, শুধু তাদের মাধ্যমে বিক্রি হলে।', 'ফেরত পণ্য আগে আমাদের অফিসে আসে। সুবিধামতো সময়ে নিয়ে যাবেন।', 'আপনার পণ্যের কারণে যৌক্তিক রিটার্ন হলে রিটার্নের খরচ আপনার।', 'ক্রেতার সাথে সরাসরি লেনদেনের জন্য যোগাযোগের তথ্য দেওয়া যাবে না।'] },
    ],
  };
}

function reseller(en) {
  return {
    icon: 'fa-people-carry-box',
    title: en ? 'Reseller / Dropshipping' : 'রিসেলার / ড্রপশিপিং',
    badge: en ? 'No stock needed' : 'পণ্য কিনে রাখতে হয় না',
    lead: en ? 'Sell from your page or to people you know. Place the order here and we deliver to your customer.' : 'আপনার পেজে বা পরিচিতদের কাছে বিক্রি করুন। অর্ডার এখানে দিন, আপনার ক্রেতার কাছে আমরা পৌঁছে দেব।',
    actions: [button('/reseller/register', en ? 'Open a reseller account' : 'রিসেলার অ্যাকাউন্ট খুলুন', true), button('/reseller/login', en ? 'Reseller sign in' : 'রিসেলার লগইন')],
    highlights: [
      ['good', 'fa-warehouse', en ? 'No stock' : 'স্টক লাগে না', en ? 'Choose from the products open to resellers.' : 'রিসেলারদের জন্য চালু পণ্য থেকে বাছুন।'],
      ['good', 'fa-truck-fast', en ? 'We deliver' : 'ডেলিভারি আমাদের', en ? 'The parcel goes to your customer.' : 'পার্সেল যাবে আপনার ক্রেতার কাছে।'],
      ['good', 'fa-chart-line', en ? 'See your earnings' : 'আয় দেখা যায়', en ? 'Orders and earnings show in your panel.' : 'অর্ডার ও আয় আপনার প্যানেলে দেখবেন।'],
      ['warn', 'fa-user-shield', en ? 'Admin approval' : 'অ্যাডমিন অনুমোদন', en ? 'You can place orders after your account is approved.' : 'অ্যাকাউন্ট অনুমোদনের পর অর্ডার দিতে পারবেন।'],
    ],
    sections: [
      { id: 'steps', icon: 'fa-route', title: en ? 'How it works' : 'যেভাবে কাজ করে', steps: en ? [
        ['fa-user-plus', 'Open an account', 'Give your name, shop or page name and mobile number.'],
        ['fa-user-check', 'Get approved', 'An admin reviews and approves your account.'],
        ['fa-magnifying-glass', 'Choose products', 'The panel shows the products and the price rule for each.'],
        ['fa-cart-plus', 'Place the order', 'Enter your customer’s name, mobile number and address.'],
        ['fa-truck-fast', 'We deliver', 'Follow the order status in your panel.'],
        ['fa-money-bill-wave', 'Withdraw', 'Earnings become available after delivery and the waiting period. Request a withdrawal from your wallet.'],
      ] : [
        ['fa-user-plus', 'অ্যাকাউন্ট খুলুন', 'নাম, শপ বা পেজের নাম ও মোবাইল নম্বর দিন।'],
        ['fa-user-check', 'অনুমোদন', 'অ্যাডমিন আপনার অ্যাকাউন্ট দেখে অনুমোদন দেবেন।'],
        ['fa-magnifying-glass', 'পণ্য বাছুন', 'প্যানেলে পণ্য ও প্রতিটির দামের নিয়ম দেখবেন।'],
        ['fa-cart-plus', 'অর্ডার দিন', 'আপনার ক্রেতার নাম, মোবাইল নম্বর ও ঠিকানা লিখুন।'],
        ['fa-truck-fast', 'আমরা পৌঁছে দেব', 'প্যানেলে অর্ডারের অবস্থা দেখুন।'],
        ['fa-money-bill-wave', 'টাকা তুলুন', 'ডেলিভারি ও অপেক্ষার সময় শেষে আয় তোলার যোগ্য হয়। ওয়ালেট থেকে আবেদন করুন।'],
      ] },
      { id: 'approval', icon: 'fa-user-check', title: en ? 'What account approval means' : 'অ্যাকাউন্ট অনুমোদন মানে কী', list: en ? [
        'A new account waits for admin approval.',
        'While waiting, you can sign in, see your panel and look at the products.',
        'You cannot place a customer order until an admin approves the account. Without orders there are no earnings.',
        'After approval, your dashboard shows that you are a verified partner.',
      ] : [
        'নতুন অ্যাকাউন্ট খুললে সেটি অ্যাডমিন অনুমোদনের অপেক্ষায় থাকে।',
        'অপেক্ষার সময় লগইন করতে, প্যানেল ও পণ্য দেখতে পারবেন।',
        'অ্যাডমিন অনুমোদন না দেওয়া পর্যন্ত ক্রেতার অর্ডার দিতে পারবেন না। অর্ডার না হলে আয়ও হয় না।',
        'অনুমোদন হলে ড্যাশবোর্ডে “যাচাইকৃত পার্টনার” লেখা দেখবেন।',
      ] },
      { id: 'money', icon: 'fa-coins', title: en ? 'How your earning is worked out' : 'আয়ের হিসাব কীভাবে', list: en ? [
        'Each product has its own rule, shown in your panel.',
        'Commission rule: you sell at the shop price and earn the stated percentage of it.',
        'Reseller price rule: you get a reseller price and set your own selling price within the allowed limits. The amount above the reseller price is yours, less a platform fee if one applies.',
        'Delivery charge is not part of your earning.',
        'A registration fee may apply. When it does, the amount is shown on the sign-up page.',
      ] : [
        'প্রতিটি পণ্যের নিয়ম আলাদা; প্যানেলে দেখবেন।',
        'কমিশন নিয়ম: দোকানের দামে বিক্রি করবেন, ওই দামের নির্দিষ্ট শতাংশ আপনি পাবেন।',
        'রিসেলার দাম নিয়ম: আপনি একটি রিসেলার দাম পাবেন এবং অনুমোদিত সীমার মধ্যে নিজের দাম ঠিক করবেন। রিসেলার দামের উপরের অংশ আপনার; প্ল্যাটফর্ম ফি থাকলে তা বাদ যাবে।',
        'ডেলিভারি চার্জ আপনার আয়ের অংশ নয়।',
        'রেজিস্ট্রেশন ফি থাকতে পারে। থাকলে সাইন-আপ পাতায় পরিমাণ লেখা থাকবে।',
      ] },
      { id: 'rules', icon: 'fa-scale-balanced', title: en ? 'Important rules' : 'জরুরি নিয়ম', list: en ? ['The minimum withdrawal is ৳100.', 'No earnings remain on a cancelled or returned order.', 'Give correct customer details and take orders only with the customer’s consent.'] : ['সর্বনিম্ন ৳১০০ তোলা যায়।', 'বাতিল বা ফেরত হওয়া অর্ডারে আয় থাকে না।', 'ক্রেতার সঠিক তথ্য দিন এবং তাঁর সম্মতি নিয়েই অর্ডার করুন।'] },
    ],
  };
}

function affiliate(en) {
  return {
    icon: 'fa-link',
    title: en ? 'Affiliate Program' : 'অ্যাফিলিয়েট প্রোগ্রাম',
    badge: en ? 'Earn from your link' : 'লিংক থেকে আয়',
    lead: en ? 'Share Mr. Tumi links. Earn a commission when an order from your link is delivered.' : 'Mr. Tumi-র লিংক শেয়ার করুন। আপনার লিংক থেকে আসা অর্ডার ডেলিভারি হলে কমিশন পাবেন।',
    actions: [button('/affiliate/register', en ? 'Join as an affiliate' : 'অ্যাফিলিয়েট হিসেবে যোগ দিন', true), button('/affiliate/login', en ? 'Affiliate sign in' : 'অ্যাফিলিয়েট লগইন')],
    highlights: [
      ['good', 'fa-percent', en ? 'Rate per product' : 'পণ্যভেদে কমিশন', en ? 'Your dashboard lists the products and their rates.' : 'কোন পণ্যে কত %, ড্যাশবোর্ডে দেখবেন।'],
      ['good', 'fa-tag', en ? 'On the product price' : 'পণ্যের দামের ওপর', en ? 'After any coupon. Delivery charge is not counted.' : 'কুপন ছাড় বাদে। ডেলিভারি চার্জ ধরা হয় না।'],
      ['good', 'fa-calendar-days', en ? '30 days' : '৩০ দিন', en ? 'Your link is remembered in the visitor’s browser.' : 'ভিজিটরের ব্রাউজারে আপনার লিংক মনে রাখা হয়।'],
      ['warn', 'fa-wallet', en ? 'Withdraw from ৳500' : '৳৫০০ থেকে উত্তোলন', 'bKash, Nagad, Rocket, Bank'],
    ],
    sections: [
      { id: 'steps', icon: 'fa-route', title: en ? 'How it works' : 'যেভাবে কাজ করে', steps: en ? [
        ['fa-user-plus', 'Join', 'Open a free affiliate account.'],
        ['fa-link', 'Take your link', 'Copy your link from the dashboard.'],
        ['fa-share-nodes', 'Share', 'Share it on your page, group or channel.'],
        ['fa-money-bill-wave', 'Earn', 'Commission is pending when the order is placed and is added to your balance after delivery.'],
      ] : [
        ['fa-user-plus', 'যোগ দিন', 'বিনামূল্যে অ্যাফিলিয়েট অ্যাকাউন্ট খুলুন।'],
        ['fa-link', 'লিংক নিন', 'ড্যাশবোর্ড থেকে আপনার লিংক কপি করুন।'],
        ['fa-share-nodes', 'শেয়ার করুন', 'আপনার পেজ, গ্রুপ বা চ্যানেলে দিন।'],
        ['fa-money-bill-wave', 'আয় করুন', 'অর্ডার হলে কমিশন অপেক্ষমাণ থাকে, ডেলিভারির পর ব্যালেন্সে যোগ হয়।'],
      ] },
      { id: 'rules', icon: 'fa-scale-balanced', title: en ? 'Important rules' : 'জরুরি নিয়ম', list: en ? ['Each product has its own rate. A product without a rate pays no commission.', 'The rate in force when the order is placed applies to that order.', 'Your own orders earn no commission.', 'No commission remains on a cancelled or returned order.', 'Spam, false claims and fake orders are not allowed; commission may be cancelled.'] : ['প্রতিটি পণ্যের হার আলাদা। যে পণ্যে হার দেওয়া নেই, তাতে কমিশন নেই।', 'অর্ডার করার সময় যে হার থাকে, সেই অর্ডারে সেটিই লাগে।', 'নিজের কেনাকাটায় কমিশন পাওয়া যায় না।', 'বাতিল বা ফেরত হওয়া অর্ডারে কমিশন থাকে না।', 'স্প্যাম, মিথ্যা প্রচার ও ভুয়া অর্ডার নিষিদ্ধ; করলে কমিশন বাতিল হতে পারে।'] },
    ],
  };
}

function refer(en, facts) {
  const r = facts.referral;
  const reward = r.rewardType === 'points'
    ? (en ? `${r.rewardPoints} points` : `${r.rewardPoints} পয়েন্ট`)
    : r.rewardLabel;
  return {
    icon: 'fa-gift',
    title: en ? 'Refer & Earn' : 'রেফার করে বোনাস',
    badge: r.enabled ? (en ? 'Active now' : 'এখন চালু') : (en ? 'Paused now' : 'এখন বন্ধ আছে'),
    lead: r.enabled
      ? (en ? 'Share your referral link. Get a bonus when a qualifying order from it is delivered.' : 'আপনার রেফারেল লিংক শেয়ার করুন। সেই লিংকের যোগ্য অর্ডার ডেলিভারি হলে বোনাস পাবেন।')
      : (en ? 'The referral bonus is paused at the moment. It will be shown here when it starts.' : 'রেফারেল বোনাস এই মুহূর্তে বন্ধ আছে। চালু হলে এখানে জানানো হবে।'),
    actions: [button('/customer/account/referrals', en ? 'See my referral link' : 'আমার রেফারেল লিংক দেখুন', true), button('/customer/register', en ? 'Open an account' : 'অ্যাকাউন্ট খুলুন')],
    highlights: r.enabled ? [
      ['good', 'fa-gift', reward, en ? 'Bonus for each qualifying order.' : 'প্রতিটি যোগ্য অর্ডারে বোনাস।'],
      ['good', 'fa-cart-shopping', r.minLabel, en ? 'Smallest order that earns a bonus.' : 'এত টাকা বা বেশি অর্ডারে বোনাস।'],
      ['good', 'fa-calendar-days', en ? '30 days' : '৩০ দিন', en ? 'The link is remembered in the friend’s browser.' : 'বন্ধুর ব্রাউজারে লিংক মনে রাখা হয়।'],
      ['warn', 'fa-user-slash', en ? 'Not for yourself' : 'নিজের জন্য নয়', en ? 'Your own orders earn no bonus.' : 'নিজের অর্ডারে বোনাস নেই।'],
    ] : [],
    sections: [
      { id: 'steps', icon: 'fa-route', title: en ? 'How it works' : 'যেভাবে কাজ করে', steps: en ? [
        ['fa-right-to-bracket', 'Sign in', 'Open your account and open the referral page.'],
        ['fa-share-nodes', 'Share your link', 'Send it to friends and family.'],
        ['fa-bag-shopping', 'Your friend orders', 'The order is placed through your link.'],
        ['fa-wallet', 'Get the bonus', 'It is added after the order is delivered.'],
      ] : [
        ['fa-right-to-bracket', 'লগইন করুন', 'অ্যাকাউন্টে ঢুকে রেফারেল পেজ খুলুন।'],
        ['fa-share-nodes', 'লিংক শেয়ার করুন', 'বন্ধু ও পরিবারকে পাঠান।'],
        ['fa-bag-shopping', 'বন্ধু অর্ডার করবেন', 'আপনার লিংক থেকে অর্ডার হবে।'],
        ['fa-wallet', 'বোনাস পান', 'অর্ডার ডেলিভারি হওয়ার পর যোগ হয়।'],
      ] },
      { id: 'rules', icon: 'fa-scale-balanced', title: en ? 'Important rules' : 'জরুরি নিয়ম', list: en ? ['A customer’s bonus goes to the Mr. Tumi wallet and can be used on later orders within the checkout limit.', 'No bonus remains on a cancelled or returned order.', 'The amount and conditions can change. The terms at the time of the order apply.'] : ['ক্রেতার বোনাস Mr. Tumi ওয়ালেটে যায়; চেকআউটের সীমা মেনে পরের অর্ডারে ব্যবহার করা যায়।', 'বাতিল বা ফেরত হওয়া অর্ডারে বোনাস থাকে না।', 'বোনাসের পরিমাণ ও শর্ত বদলাতে পারে। অর্ডারের সময়ের শর্ত প্রযোজ্য।'] },
    ],
  };
}

const PAGES = { earn: hub, sell, reseller, affiliate, refer };
function buildEarnPage(key, isEn, facts = {}) {
  return {
    key,
    cta: { title: isEn ? 'Have a question?' : 'কোনো প্রশ্ন আছে?', buttons: [button('/earn', isEn ? 'All ways to earn' : 'আয়ের সব পথ'), button('/contact', isEn ? 'Contact us' : 'যোগাযোগ করুন', true)] },
    ...PAGES[key](isEn, facts),
  };
}

module.exports = { NAV, buildEarnPage };
