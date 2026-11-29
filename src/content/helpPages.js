'use strict';

/** Text of the customer help pages. Every entry has a Bangla and an English form. */
const NAV = [
  { key: 'how-to-buy', url: '/how-to-buy', icon: 'fa-bag-shopping', bn: 'কীভাবে কিনবেন', en: 'How to Buy' },
  { key: 'returns', url: '/returns-refunds', icon: 'fa-rotate-left', bn: 'রিটার্ন ও রিফান্ড', en: 'Returns & Refunds' },
  { key: 'contact', url: '/contact', icon: 'fa-headset', bn: 'যোগাযোগ করুন', en: 'Contact Us' },
  { key: 'terms', url: '/terms-and-conditions', icon: 'fa-file-contract', bn: 'শর্তাবলি', en: 'Terms & Conditions' },
];

function howToBuy(en, f) {
  return en ? {
    title: 'How to Buy', lead: 'Order in a few steps. No advance payment is needed with Cash on Delivery.',
    sections: [
      { id: 'steps', title: 'Place your order', steps: [
        ['fa-magnifying-glass', 'Find the product', 'Use the search box or open a category from the menu.'],
        ['fa-list-check', 'Choose size and quantity', 'Open the product, pick the size or colour and the quantity. You can order two sizes of the same product together.'],
        ['fa-cart-plus', 'Add to cart', 'Add it to the cart and keep shopping, or order straight away with the quick order button.'],
        ['fa-location-dot', 'Fill in delivery details', 'At checkout write your name, mobile number and full address, then choose your delivery area.'],
        ['fa-user-lock', 'Your account', 'Your first order creates an account with your mobile number. If the number already has an account, enter its password.'],
        ['fa-wallet', 'Choose payment', 'Pay with Cash on Delivery. When bKash, Nagad or Rocket is shown at checkout, send the money to the number shown and enter the transaction ID. We confirm it after checking.'],
        ['fa-circle-check', 'Confirm', 'Press confirm and keep your invoice number.'],
        ['fa-box-open', 'Receive and check', 'Check the product in front of the delivery person. With Cash on Delivery, check first and then pay. If something is wrong, hand it back right away.'],
      ] },
      { id: 'delivery', title: 'Delivery charge and time', table: { head: ['Area', 'Charge', 'Expected time'], rows: [['Inside Dhaka', f.inside, '24–72 hours'], ['Outside Dhaka', f.outside, '48–96 hours']] }, note: 'The charge shown at checkout applies. A campaign may offer free delivery. Weather, strikes or the courier can cause delay.' },
      { id: 'track', title: 'Track or cancel', list: ['Sign in and open your account to see the order status.', 'You can cancel from your account before the product is sent.', 'After it is sent, call the hotline.'] },
      { id: 'safe', title: 'Stay safe', list: ['We never ask for your PIN, password or OTP.', 'Send money only to a number shown on the checkout page.'] },
    ],
  } : {
    title: 'কীভাবে কিনবেন', lead: 'কয়েকটি ধাপে অর্ডার করুন। ক্যাশ অন ডেলিভারিতে অগ্রিম টাকা লাগে না।',
    sections: [
      { id: 'steps', title: 'অর্ডার করার ধাপ', steps: [
        ['fa-magnifying-glass', 'পণ্য খুঁজুন', 'সার্চ বক্সে লিখুন অথবা মেনু থেকে ক্যাটাগরি খুলুন।'],
        ['fa-list-check', 'সাইজ ও পরিমাণ বাছুন', 'পণ্যের পেজে সাইজ বা রং এবং পরিমাণ ঠিক করুন। একই পণ্যের দুই সাইজ একসাথে নেওয়া যায়।'],
        ['fa-cart-plus', 'কার্টে যোগ করুন', 'কার্টে রেখে আরও কেনাকাটা করুন, অথবা দ্রুত অর্ডার বোতামে সরাসরি অর্ডার দিন।'],
        ['fa-location-dot', 'ডেলিভারির তথ্য দিন', 'চেকআউটে নাম, মোবাইল নম্বর ও পূর্ণ ঠিকানা লিখে ডেলিভারি এরিয়া বাছুন।'],
        ['fa-user-lock', 'আপনার অ্যাকাউন্ট', 'প্রথম অর্ডারে আপনার মোবাইল নম্বর দিয়ে অ্যাকাউন্ট তৈরি হয়। নম্বরটিতে আগে থেকে অ্যাকাউন্ট থাকলে পাসওয়ার্ড দিন।'],
        ['fa-wallet', 'পেমেন্ট বাছুন', 'ক্যাশ অন ডেলিভারিতে টাকা দিন। চেকআউটে বিকাশ, নগদ বা রকেট থাকলে দেখানো নম্বরে টাকা পাঠিয়ে ট্রানজেকশন আইডি লিখুন। আমরা যাচাই করে নিশ্চিত করব।'],
        ['fa-circle-check', 'অর্ডার নিশ্চিত করুন', 'নিশ্চিত বোতাম চাপুন এবং ইনভয়েস নম্বরটি রেখে দিন।'],
        ['fa-box-open', 'পণ্য দেখে নিন', 'ডেলিভারি ম্যানের সামনেই পণ্য দেখে মিলিয়ে নিন। ক্যাশ অন ডেলিভারিতে আগে দেখুন, তারপর টাকা দিন। সমস্যা থাকলে তখনই ফিরিয়ে দিন।'],
      ] },
      { id: 'delivery', title: 'ডেলিভারি চার্জ ও সময়', table: { head: ['এলাকা', 'চার্জ', 'সম্ভাব্য সময়'], rows: [['ঢাকার ভিতরে', f.inside, '২৪–৭২ ঘণ্টা'], ['ঢাকার বাইরে', f.outside, '৪৮–৯৬ ঘণ্টা']] }, note: 'চেকআউটে দেখানো চার্জই প্রযোজ্য। কোনো ক্যাম্পেইনে ডেলিভারি ফ্রি থাকতে পারে। আবহাওয়া, হরতাল বা কুরিয়ারের কারণে দেরি হতে পারে।' },
      { id: 'track', title: 'অর্ডার দেখা ও বাতিল', list: ['লগইন করে আপনার অ্যাকাউন্টে অর্ডারের অবস্থা দেখুন।', 'পণ্য পাঠানোর আগে অ্যাকাউন্ট থেকেই অর্ডার বাতিল করা যায়।', 'পাঠানোর পর হটলাইনে কল করুন।'] },
      { id: 'safe', title: 'নিরাপদ থাকুন', list: ['আমরা কখনো আপনার PIN, পাসওয়ার্ড বা OTP চাই না।', 'শুধু চেকআউট পেজে দেখানো নম্বরেই টাকা পাঠান।'] },
    ],
  };
}

function returns(en, f) {
  return en ? {
    title: 'Returns & Refunds', lead: 'Returns are completely free. You pay no return charge.',
    badge: 'Free return',
    tabs: [['how', 'fa-box', 'How to return'], ['policy', 'fa-circle-info', 'Return policy'], ['refund', 'fa-money-bill-transfer', 'Refund policy']],
    sections: [
      { id: 'how', title: 'How to return a product', steps: [
        ['fa-right-to-bracket', 'Sign in', 'Open your account and open the order.'],
        ['fa-rotate-left', 'Send a return request', 'In the return form choose the product, quantity and reason.'],
        ['fa-camera', 'Add proof', 'Attach a clear photo. For a video, send it on WhatsApp.'],
        ['fa-user-check', 'We review it', 'We approve the request, or reject it and tell you why. You can follow the status in your account.'],
        ['fa-truck-ramp-box', 'Free collection', 'After approval we arrange to collect the product and contact you. Pack it with everything that came with it. Do not pay any courier charge.'],
        ['fa-clipboard-check', 'Check and refund', 'We check the returned product and then refund you.'],
      ], note: `Need help? Call or WhatsApp ${f.phone}.` },
      { id: 'policy', title: 'Return policy', list: [
        'Check the product at delivery. With Cash on Delivery, check first and then pay. If there is a problem, hand it back to the delivery person right away.',
        'Wrong, damaged, broken, expired or missing items, or any other problem: complain within 24 hours of receiving the product, with a photo or video. We tell you the refund decision after checking.',
        'The seller or Mr. Tumi decides whether each product can be returned. It is shown on the product page.',
        'A product that cannot be returned is not taken back for a change of mind. A wrong, damaged, expired or missing item can still be reported within 24 hours.',
        'A returnable product can be requested back within 24 hours of delivery, unused, undamaged and with its original packet.',
      ], subTitle: 'Not accepted for return', subList: ['Damage caused by the customer.', 'Opened or used food and personal-use products, unless wrong, damaged or expired.', 'Requests made after the time limit.'] },
      { id: 'refund', title: 'Refund policy', list: [
        'No return charge is taken from you.',
        'After approval and checking, the money is returned within 3–7 working days.',
        'You get it by bKash, Nagad or Rocket, or in your Mr. Tumi wallet.',
        'If a paid order is cancelled, the money goes to your Mr. Tumi wallet.',
      ] },
    ],
  } : {
    title: 'রিটার্ন ও রিফান্ড', lead: 'পণ্য ফেরত সম্পূর্ণ ফ্রি। ফেরতের জন্য আপনাকে কোনো চার্জ দিতে হবে না।',
    badge: 'ফ্রি রিটার্ন',
    tabs: [['how', 'fa-box', 'কীভাবে ফেরত দেবেন'], ['policy', 'fa-circle-info', 'রিটার্ন পলিসি'], ['refund', 'fa-money-bill-transfer', 'রিফান্ড পলিসি']],
    sections: [
      { id: 'how', title: 'পণ্য ফেরত দেওয়ার ধাপ', steps: [
        ['fa-right-to-bracket', 'লগইন করুন', 'আপনার অ্যাকাউন্টে ঢুকে অর্ডারটি খুলুন।'],
        ['fa-rotate-left', 'ফেরতের আবেদন করুন', 'রিটার্ন ফর্মে পণ্য, পরিমাণ ও কারণ বেছে লিখুন।'],
        ['fa-camera', 'প্রমাণ দিন', 'পরিষ্কার ছবি যোগ করুন। ভিডিও থাকলে WhatsApp-এ পাঠান।'],
        ['fa-user-check', 'আমরা যাচাই করব', 'আবেদন অনুমোদন করব, অথবা কারণসহ বাতিল করব। অ্যাকাউন্টে অবস্থা দেখতে পারবেন।'],
        ['fa-truck-ramp-box', 'ফ্রি সংগ্রহ', 'অনুমোদনের পর আমরা পণ্য সংগ্রহের ব্যবস্থা করে আপনার সাথে যোগাযোগ করব। পণ্যের সাথে পাওয়া সবকিছু প্যাক করে রাখুন। কোনো কুরিয়ার চার্জ দেবেন না।'],
        ['fa-clipboard-check', 'পরীক্ষা ও টাকা ফেরত', 'ফেরত আসা পণ্য পরীক্ষা করে আপনার টাকা ফেরত দেব।'],
      ], note: `সাহায্য লাগলে ${f.phone} নম্বরে কল বা WhatsApp করুন।` },
      { id: 'policy', title: 'রিটার্ন পলিসি', list: [
        'ডেলিভারির সময় পণ্য দেখে নিন। ক্যাশ অন ডেলিভারিতে আগে দেখুন, তারপর টাকা দিন। সমস্যা থাকলে তখনই ডেলিভারি ম্যানের কাছে ফিরিয়ে দিন।',
        'ভুল, নষ্ট, ভাঙা, মেয়াদোত্তীর্ণ বা কম পণ্য পেলে, অথবা অন্য সমস্যা থাকলে, পণ্য পাওয়ার ২৪ ঘণ্টার মধ্যে ছবি বা ভিডিওসহ অভিযোগ করুন। যাচাইয়ের পর রিফান্ডের সিদ্ধান্ত জানানো হবে।',
        'কোন পণ্যে রিটার্ন আছে তা বিক্রেতা বা Mr. Tumi ঠিক করে। পণ্যের পেজে তা লেখা থাকে।',
        'যে পণ্যে রিটার্ন নেই, সেটি মত বদলের কারণে ফেরত নেওয়া হয় না। তবে ভুল, নষ্ট, মেয়াদোত্তীর্ণ বা কম পণ্যের অভিযোগ ২৪ ঘণ্টার মধ্যে করা যায়।',
        'যে পণ্যে রিটার্ন আছে, সেটি ডেলিভারির ২৪ ঘণ্টার মধ্যে অব্যবহৃত, অক্ষত ও আসল প্যাকেটসহ ফেরত দেওয়ার আবেদন করা যায়।',
      ], subTitle: 'যেসব ক্ষেত্রে রিটার্ন হবে না', subList: ['গ্রাহকের কারণে নষ্ট হওয়া পণ্য।', 'খোলা বা ব্যবহার করা খাদ্য ও ব্যক্তিগত ব্যবহারের পণ্য (নষ্ট, ভুল বা মেয়াদোত্তীর্ণ না হলে)।', 'নির্ধারিত সময় পার হওয়া আবেদন।'] },
      { id: 'refund', title: 'রিফান্ড পলিসি', list: [
        'ফেরতের জন্য আপনার কাছ থেকে কোনো চার্জ কাটা হয় না।',
        'অনুমোদন ও যাচাইয়ের পর ৩–৭ কার্যদিবসে টাকা ফেরত দেওয়া হয়।',
        'বিকাশ, নগদ, রকেট অথবা আপনার Mr. Tumi ওয়ালেটে টাকা পাবেন।',
        'টাকা দেওয়া অর্ডার বাতিল হলে টাকা আপনার Mr. Tumi ওয়ালেটে যায়।',
      ] },
    ],
  };
}

function terms(en, f) {
  const s = (id, title, paragraphs) => ({ id, title, paragraphs });
  return en ? {
    title: 'Terms & Conditions', lead: 'These terms apply when you use this site or place an order.', toc: true,
    sections: [
      s('intro', '1. Who we are', [`${f.site} is an online marketplace. Address: ${f.address}. Hotline and WhatsApp: ${f.phone}. Email: ${f.email}. We sell our own products, and products of approved sellers (vendors) may also be listed.`]),
      s('accept', '2. Accepting these terms', ['By ordering on this site or using an account, you accept these terms, the Return Policy and the Privacy Policy.']),
      s('account', '3. Your account', ['Your first order may create an account with your mobile number. If you already have an account, you need its password to order. Keeping the password secret is your responsibility. A forgotten password is recovered with an OTP.']),
      s('info', '4. Correct information', ['Give your correct name, mobile number and address. An order may be cancelled if wrong information prevents delivery.']),
      s('product', '5. Products, prices and stock', ['The colour or packet may differ slightly from the picture. The price shown when you order applies. If stock runs out or a price is clearly wrong, we may tell you and cancel the order. Any advance payment is returned.']),
      s('payment', '6. Payment', ['Cash on Delivery is available. When bKash, Nagad or Rocket is enabled at checkout, send the money to the number we show and give the transaction ID. The payment is accepted after we check it. We never ask for your PIN, password or OTP.']),
      s('delivery', '7. Delivery', [`The delivery charge is ${f.inside} inside Dhaka and ${f.outside} outside Dhaka. The charge shown at checkout applies. The conditions and duration of a free delivery offer are stated with the offer. Expected time: 24–72 hours in Dhaka and 48–96 hours outside Dhaka. Weather, strikes or the courier can cause delay.`]),
      s('cancel', '8. Cancelling an order', ['You can cancel from your account before the product is sent (pending, confirmed or processing). After it is sent, call the hotline. We may cancel false or suspicious orders. Repeatedly refusing parcels may limit future orders.']),
      s('returns', '9. Returns and refunds', ['Returns are free. The details are in our Returns & Refunds policy.']),
      s('offers', '10. Coupons, offers and wallet', ['Each offer has its own conditions and duration. There is a limit on how much wallet balance can be used on one order, applied at checkout. Offers or commission may be cancelled when fraud is found.']),
      s('partners', '11. Vendors, resellers and affiliates', ['Separate approval and rules apply to them.']),
      s('banned', '12. Prohibited use', ['False orders, using another person’s information, trying to break the security of the site, and spam are not allowed.']),
      s('changes', '13. Changes and complaints', ['These terms may be updated when needed. The terms in force when you ordered apply to that order. To complain, use the hotline or the contact page.']),
    ],
  } : {
    title: 'শর্তাবলি', lead: 'এই সাইট ব্যবহার বা অর্ডার করলে নিচের শর্তগুলো প্রযোজ্য হবে।', toc: true,
    sections: [
      s('intro', '১. আমরা কে', [`${f.site} একটি অনলাইন মার্কেটপ্লেস। ঠিকানা: ${f.address}। হটলাইন ও WhatsApp: ${f.phone}। ইমেইল: ${f.email}। এখানে আমাদের নিজস্ব পণ্যের পাশাপাশি অনুমোদিত বিক্রেতাদের (ভেন্ডর) পণ্যও থাকতে পারে।`]),
      s('accept', '২. শর্ত মেনে নেওয়া', ['এই সাইটে অর্ডার করলে বা অ্যাকাউন্ট ব্যবহার করলে এই শর্তাবলি, রিটার্ন পলিসি ও গোপনীয়তা নীতি প্রযোজ্য হবে।']),
      s('account', '৩. অ্যাকাউন্ট', ['প্রথম অর্ডারে আপনার মোবাইল নম্বর দিয়ে অ্যাকাউন্ট তৈরি হতে পারে। আগে থেকে অ্যাকাউন্ট থাকলে অর্ডার করতে পাসওয়ার্ড লাগবে। পাসওয়ার্ড গোপন রাখা আপনার দায়িত্ব। পাসওয়ার্ড ভুলে গেলে OTP দিয়ে উদ্ধার করা হয়।']),
      s('info', '৪. সঠিক তথ্য', ['নাম, মোবাইল নম্বর ও ঠিকানা সঠিক দিতে হবে। ভুল তথ্যের কারণে ডেলিভারি না হলে অর্ডার বাতিল হতে পারে।']),
      s('product', '৫. পণ্য, দাম ও স্টক', ['ছবির রং বা প্যাকেট বাস্তবে সামান্য ভিন্ন হতে পারে। অর্ডারের সময় দেখানো দাম প্রযোজ্য। স্টক শেষ হলে বা দাম স্পষ্টত ভুল দেখালে আমরা আপনাকে জানিয়ে অর্ডার বাতিল করতে পারি। অগ্রিম টাকা দেওয়া থাকলে তা ফেরত দেওয়া হবে।']),
      s('payment', '৬. পেমেন্ট', ['ক্যাশ অন ডেলিভারি আছে। চেকআউটে চালু থাকলে বিকাশ, নগদ বা রকেটেও টাকা দেওয়া যায়। তখন আমাদের দেখানো নম্বরে টাকা পাঠিয়ে ট্রানজেকশন আইডি দিতে হয়, এবং আমরা যাচাই করার পর পেমেন্ট গ্রহণ হয়। আমরা কখনো আপনার PIN, পাসওয়ার্ড বা OTP চাই না।']),
      s('delivery', '৭. ডেলিভারি', [`ডেলিভারি চার্জ ঢাকার ভিতরে ${f.inside}, বাইরে ${f.outside}। চেকআউটে দেখানো চার্জই প্রযোজ্য। ফ্রি ডেলিভারি অফার থাকলে তার শর্ত ও মেয়াদ অফারের সাথে জানানো হবে। সম্ভাব্য সময়: ঢাকায় ২৪–৭২ ঘণ্টা, ঢাকার বাইরে ৪৮–৯৬ ঘণ্টা। আবহাওয়া, হরতাল বা কুরিয়ারের কারণে দেরি হতে পারে।`]),
      s('cancel', '৮. অর্ডার বাতিল', ['পণ্য পাঠানোর আগে (পেন্ডিং, কনফার্মড বা প্রসেসিং অবস্থায়) আপনার অ্যাকাউন্ট থেকে অর্ডার বাতিল করা যায়। পাঠানোর পর হটলাইনে যোগাযোগ করুন। ভুয়া বা সন্দেহজনক অর্ডার আমরা বাতিল করতে পারি। বারবার পার্সেল গ্রহণ না করলে ভবিষ্যতের অর্ডার সীমিত হতে পারে।']),
      s('returns', '৯. রিটার্ন ও রিফান্ড', ['পণ্য ফেরত ফ্রি। বিস্তারিত নিয়ম আমাদের রিটার্ন ও রিফান্ড পলিসিতে আছে।']),
      s('offers', '১০. কুপন, অফার ও ওয়ালেট', ['প্রতিটি অফারের নিজস্ব শর্ত ও মেয়াদ আছে। ওয়ালেট ব্যালেন্সের কতটা এক অর্ডারে ব্যবহার করা যাবে তার সীমা আছে, যা চেকআউটে প্রযোজ্য হয়। প্রতারণা ধরা পড়লে অফার বা কমিশন বাতিল হতে পারে।']),
      s('partners', '১১. বিক্রেতা, রিসেলার ও অ্যাফিলিয়েট', ['তাঁদের জন্য আলাদা অনুমোদন ও নিয়ম প্রযোজ্য।']),
      s('banned', '১২. নিষিদ্ধ ব্যবহার', ['ভুয়া অর্ডার, অন্যের তথ্য ব্যবহার, সাইটের নিরাপত্তা ভাঙার চেষ্টা বা স্প্যাম করা যাবে না।']),
      s('changes', '১৩. পরিবর্তন ও অভিযোগ', ['প্রয়োজনে এই শর্ত হালনাগাদ হতে পারে। অর্ডারের সময় যে শর্ত চালু ছিল, সেই অর্ডারে তা প্রযোজ্য। অভিযোগ জানাতে হটলাইন বা যোগাযোগ পেজ ব্যবহার করুন।']),
    ],
  };
}

const PAGES = { 'how-to-buy': howToBuy, returns, terms };
function buildHelpPage(key, isEn, facts) { return { key, ...PAGES[key](isEn, facts) }; }

module.exports = { NAV, buildHelpPage };
