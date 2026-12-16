'use strict';

/**
 * The thinking part of the MR.TUMI AI কর্মচারী. Pure functions only: no database, no network.
 *
 * Order of trust for every answer:
 *   1. Live MR.TUMI data (price, stock, sizes, delivery charge, payment methods). Never from memory.
 *   2. What the seller taught or answered before (memory). Costs no AI tokens.
 *   3. Fixed rules (greeting, praise, complaint).
 *   4. Nothing fits: the customer is told the seller will answer, and the seller is told.
 */

const BN_DIGITS = '০১২৩৪৫৬৭৮৯';
const MATCH_THRESHOLD = 0.62;

function toAsciiDigits(text) {
  return String(text || '').replace(/[০-৯]/g, (d) => String(BN_DIGITS.indexOf(d)));
}
function toBnDigits(value) {
  return String(value).replace(/\d/g, (d) => BN_DIGITS.charAt(Number(d)));
}

/** Lower case, Bangla digits to ASCII, punctuation and emoji removed, spaces collapsed. */
function normalize(text) {
  return toAsciiDigits(text)
    .toLowerCase()
    .normalize('NFC')
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
function words(text) { return normalize(text).split(' ').filter(Boolean); }

const PHONE = /(?:\+?88)?0?1[3-9](?:[\s-]?\d){8}/g;
const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/g;
/** Removes phone numbers and email addresses before anything is saved. */
function stripPii(text) {
  return toAsciiDigits(text).replace(PHONE, '[ফোন]').replace(EMAIL, '[ইমেইল]').slice(0, 1000);
}
const LONG_NUMBER = /\d{6,}/;
function hasPii(text) { PHONE.lastIndex = 0; EMAIL.lastIndex = 0; return PHONE.test(toAsciiDigits(text)) || EMAIL.test(String(text || '')); }
/** An answer that names an amount of money must not be reused: prices change, MR.TUMI is the only source. */
function mentionsMoney(text) {
  const t = toAsciiDigits(text).toLowerCase();
  return /(?:৳|tk\.?|taka|টাকা|টাকায়|bdt)\s*\d|\d[\d,]*\s*(?:৳|tk\b|taka|টাকা|\/-)/.test(t);
}

function bigrams(text) {
  const s = ` ${normalize(text)} `;
  const set = new Map();
  for (let i = 0; i < s.length - 2; i += 1) { const g = s.slice(i, i + 3); set.set(g, (set.get(g) || 0) + 1); }
  return set;
}
function dice(a, b) {
  let overlap = 0; let total = 0;
  for (const [g, n] of a) { total += n; if (b.has(g)) overlap += Math.min(n, b.get(g)); }
  for (const n of b.values()) total += n;
  return total ? (2 * overlap) / total : 0;
}
/** 0..1: how alike two questions are, by words and by letters (handles spelling variety). */
function similarity(a, b) {
  const wa = new Set(words(a)); const wb = new Set(words(b));
  if (!wa.size || !wb.size) return 0;
  let common = 0; for (const w of wa) if (wb.has(w)) common += 1;
  const wordScore = (2 * common) / (wa.size + wb.size);
  return Math.max(wordScore, dice(bigrams(a), bigrams(b)) * 0.95);
}

// Keywords seen in Bangladeshi Facebook shop comments: Bangla, Banglish and English.
const INTENTS = [
  ['complaint', ['ভুয়া', 'ফেক', 'প্রতারক', 'বাটপার', 'পাইনি', 'পাই নাই', 'পাইনাই', 'নষ্ট', 'ভাঙা', 'ভাঙ্গা', 'খারাপ প্রোডাক্ট', 'ধোকা', 'ধোঁকা', 'রিফান্ড', 'অভিযোগ'],
    ['fake', 'fraud', 'scam', 'batpar', 'vua', 'vuya', 'refund', 'worst', 'complain', 'complaint', 'damaged', 'broken', 'paini', 'pai nai', 'kharap product']],
  ['delivery', ['ডেলিভারি', 'ডেলিভারী', 'চার্জ', 'কবে পাব', 'কতদিন', 'কত দিন', 'ঢাকার বাইরে', 'হোম ডেলিভারি', 'কুরিয়ার'], ['delivery', 'charge', 'kobe pabo', 'koto din', 'courier', 'shipping']],
  ['payment', ['বিকাশ', 'নগদ', 'রকেট', 'পেমেন্ট', 'ক্যাশ অন', 'কিউআর'], ['bkash', 'bikash', 'nagad', 'rocket', 'payment', 'cod', 'cash on', 'qr']],
  ['price', ['দাম', 'প্রাইস', 'কত টাকা', 'কতো টাকা', 'মূল্য', 'রেট', 'হাদিয়া', 'হাদিয়া'], ['price', 'pp', 'dam', 'daam', 'koto taka', 'rate', 'how much', 'cost', 'prc', 'hadiya', 'hadia']],
  ['order', ['অর্ডার', 'নিব', 'নেব', 'নিতে চাই', 'কিনব', 'কিনতে', 'চাই', 'লিংক', 'লিঙ্ক', 'কিভাবে নিব'], ['order', 'nibo', 'nebo', 'kinbo', 'kinte', 'chai', 'link', 'buy', 'want']],
  ['stock', ['সাইজ', 'স্টক', 'কালার', 'রং', 'আছে', 'এভেইলেবল', 'পাওয়া যাবে'], ['size', 'stock', 'color', 'colour', 'ache', 'available', 'avilable', 'pawa jabe']],
  ['return', ['ফেরত', 'রিটার্ন', 'এক্সচেঞ্জ', 'বদল'], ['return', 'exchange', 'ferot', 'change kora']],
  ['location', ['ঠিকানা', 'কোথায়', 'কোথায়', 'লোকেশন', 'দোকান কই', 'শপ কোথায়'], ['address', 'location', 'kothay', 'kotha', 'shop kothay']],
  ['detail', ['বিস্তারিত', 'ডিটেইলস', 'ইনবক্স', 'ইনবক্সে'], ['details', 'detail', 'inbox', 'ib', 'dm']],
  ['greeting', ['আসসালামু', 'সালাম', 'হাই', 'হ্যালো', 'হ্যালো'], ['hi', 'hello', 'salam', 'assalamu', 'hey']],
  ['praise', ['সুন্দর', 'অসাধারণ', 'ভালো', 'ভাল', 'দারুণ', 'চমৎকার', 'ধন্যবাদ', 'মাশাআল্লাহ', 'সন্তুষ্ট', 'আলহামদুলিল্লাহ'], ['nice', 'wow', 'awesome', 'great', 'love', 'beautiful', 'sundor', 'valo', 'thanks', 'thank you', 'osadharon', 'mashallah', 'excellent', 'perfect', 'tnks', 'thnx', 'satisfied']],
];
const PRAISE_EMOJI = /[❤\u{1F60D}\u{1F970}\u{1F44D}\u{1F525}\u{1F44F}\u{1F496}\u{1F497}\u{1F498}\u{1F499}\u{1F49A}\u{1F49B}\u{1F49C}\u{1F90D}\u{1F929}\u{1F618}\u{2665}]/u;

/** The first matching intent, most important first. Latin keywords must match whole words. */
function detectIntent(text) {
  const raw = String(text || '');
  const norm = normalize(raw);
  const tokens = ` ${norm} `;
  if (!norm) return PRAISE_EMOJI.test(raw) ? 'praise' : 'other';
  const asks = /\?|？/.test(raw);
  for (const [intent, bn, latin] of INTENTS) {
    if (bn.some((k) => norm.includes(k)) || latin.some((k) => tokens.includes(` ${k} `))) {
      // "ভালো তো?" is a question, not praise.
      return intent === 'praise' && asks ? 'question' : intent;
    }
  }
  if (/\?|？/.test(raw) || /\b(ki|kno|keno|kivabe)\b/.test(norm) || /কি|কী|কেন|কিভাবে|কীভাবে/.test(norm)) return 'question';
  return PRAISE_EMOJI.test(raw) ? 'praise' : 'other';
}

/** A customer text that asks something, by a question mark or a question word. */
function looksLikeQuestion(text) {
  const raw = String(text || '');
  if (/[?？]/.test(raw)) return true;
  const norm = normalize(raw);
  return /(^| )(কত|কী|কি|কেন|কিভাবে|কীভাবে|কবে|কোথায়|কোথায়|কোনটা|পাওয়া যাবে|পাওয়া যাবে)( |$)/.test(norm)
    || /\b(koto|ki|kobe|keno|kivabe|kothay|price|dam|how|what|when|where|available)\b/.test(norm);
}

/** bn, banglish or en, from the letters a person used. */
function detectLanguage(text) {
  const s = String(text || '');
  const bn = (s.match(/[ঀ-৿]/g) || []).length;
  const latin = (s.match(/[A-Za-z]/g) || []).length;
  if (bn >= latin) return 'bn';
  const banglishWords = /\b(ki|koto|dam|ache|nibo|vai|vaiya|apu|kobe|pabo|kivabe|taka|hobe|den|dite|valo|sundor)\b/i;
  return banglishWords.test(s) ? 'banglish' : 'en';
}

const SALUTE = {
  bn: { bhaiya_apu: 'ভাইয়া/আপু', sir_madam: 'স্যার/ম্যাডাম' },
  banglish: { bhaiya_apu: 'Vaiya/Apu', sir_madam: 'Sir/Madam' },
  en: { bhaiya_apu: 'Dear customer', sir_madam: 'Sir/Madam' },
};

/** The default unit "1 pc" says nothing to a customer, so only a real unit ("500 gm") is shown. */
function shownUnit(p) { return p.unit && !/^1\s*pcs?$/i.test(String(p.unit).trim()) ? p.unit : ''; }

const T = {
  bn: {
    price: (s, p) => `${s}, ${p.name}${shownUnit(p) ? ` (${toBnDigits(shownUnit(p))})` : ''} এর দাম ৳${toBnDigits(p.new_price)}${p.has_discount && p.old_price > p.new_price ? ` (আগের দাম ৳${toBnDigits(p.old_price)})` : ''}।`,
    inStock: (sizes) => sizes.length ? `স্টকে আছে: ${sizes.join(', ')}।` : 'স্টকে আছে।',
    outOfStock: (s, p) => `${s}, দুঃখিত, ${p.name} এখন স্টকে নেই।`,
    similar: (list) => `এগুলো দেখতে পারেন: ${list}`,
    orderLink: (url) => `অর্ডার করতে এখানে যান: ${url}`,
    delivery: (s, f) => `${s}, ডেলিভারি চার্জ ঢাকার ভেতরে ৳${toBnDigits(f.inside)}, ঢাকার বাইরে ৳${toBnDigits(f.outside)}।`,
    payment: (s, list) => `${s}, পেমেন্ট করতে পারবেন: ${list}। চেকআউটে আপনি নিজে বেছে নেবেন।`,
    inboxSent: (s) => `${s}, ইনবক্সে বিস্তারিত পাঠিয়েছি, দেখে নিন।`,
    which: (s) => `${s}, কোন পণ্যটির কথা জানতে চাচ্ছেন? ইনবক্সে জানাচ্ছি।`,
    willTell: (s) => `${s}, একটু অপেক্ষা করুন, জেনে জানাচ্ছি।`,
    complaint: (s) => `${s}, অসুবিধার জন্য দুঃখিত। আমরা ইনবক্সে যোগাযোগ করছি।`,
    greeting: (s) => `${s}, যোগাযোগের জন্য ধন্যবাদ! কীভাবে সাহায্য করতে পারি?`,
    thanks: 'ধন্যবাদ',
  },
  banglish: {
    price: (s, p) => `${s}, ${p.name} er dam ${p.new_price} taka${p.has_discount && p.old_price > p.new_price ? ` (age chilo ${p.old_price} taka)` : ''}.`,
    inStock: (sizes) => sizes.length ? `Stock e ache: ${sizes.join(', ')}.` : 'Stock e ache.',
    outOfStock: (s, p) => `${s}, sorry, ${p.name} ekhon stock e nei.`,
    similar: (list) => `Egulo dekhte paren: ${list}`,
    orderLink: (url) => `Order korte ekhane jan: ${url}`,
    delivery: (s, f) => `${s}, delivery charge Dhakar vitore ${f.inside} taka, Dhakar baire ${f.outside} taka.`,
    payment: (s, list) => `${s}, payment korte parben: ${list}. Checkout e apni nije bechhe neben.`,
    inboxSent: (s) => `${s}, inbox e details pathiyechi, dekhe nin.`,
    which: (s) => `${s}, kon product er kotha jante chacchen? Inbox e janacchi.`,
    willTell: (s) => `${s}, ektu opekkha korun, jene janacchi.`,
    complaint: (s) => `${s}, oshubidhar jonno dukkhito. Amra inbox e jogajog korchi.`,
    greeting: (s) => `${s}, hello! Kivabe help korte pari?`,
    thanks: 'Thank you',
  },
  en: {
    price: (s, p) => `${s}, ${p.name} costs Tk ${p.new_price}${p.has_discount && p.old_price > p.new_price ? ` (was Tk ${p.old_price})` : ''}.`,
    inStock: (sizes) => sizes.length ? `In stock: ${sizes.join(', ')}.` : 'In stock.',
    outOfStock: (s, p) => `${s}, sorry, ${p.name} is out of stock right now.`,
    similar: (list) => `You may like: ${list}`,
    orderLink: (url) => `Order here: ${url}`,
    delivery: (s, f) => `${s}, delivery charge is Tk ${f.inside} inside Dhaka and Tk ${f.outside} outside Dhaka.`,
    payment: (s, list) => `${s}, you can pay by ${list}. You choose at checkout.`,
    inboxSent: (s) => `${s}, we have sent the details to your inbox.`,
    which: (s) => `${s}, which product do you mean? We will message you.`,
    willTell: (s) => `${s}, please wait a little, we will let you know.`,
    complaint: (s) => `${s}, sorry for the trouble. We are contacting you in your inbox.`,
    greeting: (s) => `${s}, hello! How can we help?`,
    thanks: 'Thank you',
  },
};

function replyLanguage(settings = {}) {
  return ['bn', 'banglish', 'en'].includes(settings.caption_lang) ? settings.caption_lang : 'bn';
}
function salutation(settings = {}, lang = 'bn') {
  return SALUTE[lang][settings.salutation === 'sir_madam' ? 'sir_madam' : 'bhaiya_apu'];
}

function productUrl(origin, product) { return `${String(origin || '').replace(/\/+$/, '')}/product/${encodeURIComponent(product.slug)}`; }

/** Sizes or colours that can be bought now. */
function sizesInStock(product) {
  const variants = Array.isArray(product.variants) ? product.variants : [];
  // Without variants the store lists the unit ("1 pc") as the only option, which is not a size.
  if (!variants.length) return product.is_in_stock ? (product.size_options || []).filter((o) => o && o !== product.unit).slice(0, 8) : [];
  return [...new Set(variants.filter((v) => v.is_in_stock).map((v) => [v.size_label, v.color_label].filter(Boolean).join(' ')).filter(Boolean))].slice(0, 8);
}

/** A product of this seller named in the text, only when the match is clear. */
function findNamedProduct(text, products = []) {
  const norm = normalize(text);
  let best = null; let bestScore = 0;
  for (const product of products) {
    for (const name of [product.name_bn, product.name_en, product.name].filter(Boolean)) {
      const n = normalize(name);
      if (n.length >= 3 && norm.includes(n)) return product;
      const score = similarity(text, name);
      if (score > bestScore) { bestScore = score; best = product; }
    }
  }
  if (bestScore >= 0.75) return best;
  return productByWords(norm, products);
}

/**
 * Customers shorten names and add Bangla endings ("নন-স্টিক প্যানের দাম" for "নন-স্টিক ফ্রাই প্যান ২৪ সেমি").
 * A product matches when at least two of its name words (half of them or more) begin a word of the
 * question (words with digits, like sizes, are left out). Two products matching equally well is unclear, so then none is chosen.
 */
function productByWords(norm, products) {
  const asked = norm.split(' ').filter(Boolean);
  let best = null; let bestCount = 0; let tie = false;
  for (const product of products) {
    let top = 0;
    for (const name of [product.name_bn, product.name_en, product.name].filter(Boolean)) {
      const nameWords = [...new Set(words(name).filter((w) => w.length >= 2 && !/\d/.test(w)))];
      if (!nameWords.length) continue;
      const count = nameWords.filter((w) => asked.some((a) => a.startsWith(w))).length;
      const enough = count >= 2 || (nameWords.length === 1 && count === 1 && nameWords[0].length >= 4);
      if (enough && count * 2 >= nameWords.length && count > top) top = count;
    }
    if (top > bestCount) { best = product; bestCount = top; tie = false; } else if (top && top === bestCount) tie = true;
  }
  return best && !tie ? best : null;
}

function bestKnowledge(text, knowledge = []) {
  let best = null; let bestScore = 0;
  for (const item of knowledge) {
    if (item.status && item.status !== 'active') continue;
    // An answer naming an amount of money is never repeated, even if approved: prices come only from MR.TUMI.
    if (mentionsMoney(item.answer)) continue;
    const score = similarity(text, item.question_key || item.question);
    if (score > bestScore) { bestScore = score; best = item; }
  }
  return bestScore >= MATCH_THRESHOLD ? { item: best, score: bestScore } : null;
}

/**
 * Decides what to do with one customer comment or message.
 * Returns { intent, action, text, privateText, source, needsSeller, productId, knowledgeId }.
 * action: reply | like | unanswered | alert | skip
 */
function decide({ text, product = null, products = [], knowledge = [], site = {}, settings = {}, origin = '' }) {
  const intent = detectIntent(text);
  const lang = replyLanguage(settings);
  const t = T[lang];
  const s = salutation(settings, lang);
  const out = (fields) => ({ intent, text: '', privateText: '', source: 'rule', needsSeller: false, productId: null, knowledgeId: null, ...fields });

  if (intent === 'complaint') return out({ action: 'alert', text: t.complaint(s), needsSeller: true });
  if (intent === 'praise') return out({ action: 'like' });

  const facts = ['price', 'order', 'stock', 'detail'].includes(intent);
  const target = product || (facts || intent === 'question' ? findNamedProduct(text, products) : null);

  if (facts) {
    if (!target) return out({ action: 'unanswered', text: t.which(s), needsSeller: true });
    const url = productUrl(origin, target);
    const parts = [];
    if (!target.is_in_stock) {
      parts.push(t.outOfStock(s, target));
      const others = products.filter((p) => p.id !== target.id && p.is_in_stock)
        .sort((a, b) => Number(b.category_id === target.category_id) - Number(a.category_id === target.category_id)).slice(0, 2);
      if (others.length) parts.push(t.similar(others.map((p) => `${p.name} ${productUrl(origin, p)}`).join(' | ')));
      return out({ action: 'reply', text: parts.join(' '), source: 'site', productId: target.id });
    }
    parts.push(t.price(s, target), t.inStock(sizesInStock(target)), t.orderLink(url));
    const details = parts.join(' ');
    if (settings.comment_mode === 'inbox') return out({ action: 'reply', text: t.inboxSent(s), privateText: details, source: 'site', productId: target.id });
    return out({ action: 'reply', text: details, source: 'site', productId: target.id });
  }

  const memory = bestKnowledge(text, knowledge);
  if (intent === 'delivery' && site.inside > 0 && site.outside > 0) {
    const fee = t.delivery(s, site);
    return out({ action: 'reply', text: memory ? `${fee} ${memory.item.answer}` : fee, source: memory ? 'memory' : 'site', knowledgeId: memory ? memory.item.id : null });
  }
  if (intent === 'payment' && Array.isArray(site.paymentMethods) && site.paymentMethods.length) {
    return out({ action: 'reply', text: t.payment(s, site.paymentMethods.join(', ')), source: 'site' });
  }
  if (memory) return out({ action: 'reply', text: `${s}, ${memory.item.answer}`, source: 'memory', knowledgeId: memory.item.id, productId: target ? target.id : null });
  if (intent === 'greeting') return out({ action: 'reply', text: t.greeting(s) });
  if (intent === 'other' && words(text).length < 2) return out({ action: 'skip' });
  return out({ action: 'unanswered', text: t.willTell(s), needsSeller: true });
}

/** Text for a product post on the seller's Page. Every fact comes from MR.TUMI. */
function buildCaption(product, settings = {}, { origin = '', shopName = '' } = {}) {
  const lang = replyLanguage(settings);
  const emoji = settings.use_emoji === undefined ? true : Boolean(Number(settings.use_emoji));
  const tags = settings.use_hashtags === undefined ? true : Boolean(Number(settings.use_hashtags));
  const url = productUrl(origin, product);
  const sizes = sizesInStock(product);
  const lines = [];
  const name = `${product.name}${product.unit ? ` (${product.unit})` : ''}`;
  if (lang === 'en') {
    lines.push(`${emoji ? '🛍️ ' : ''}${name}`);
    lines.push(`Price: Tk ${product.new_price}${product.has_discount && product.old_price > product.new_price ? ` (was Tk ${product.old_price})` : ''}`);
    if (sizes.length) lines.push(`Available: ${sizes.join(', ')}`);
    if (settings.brand_voice) lines.push(settings.brand_voice);
    lines.push(`${emoji ? '👉 ' : ''}Order: ${url}`);
  } else if (lang === 'banglish') {
    lines.push(`${emoji ? '🛍️ ' : ''}${name}`);
    lines.push(`Dam: ${product.new_price} taka${product.has_discount && product.old_price > product.new_price ? ` (age ${product.old_price} taka)` : ''}`);
    if (sizes.length) lines.push(`Stock e ache: ${sizes.join(', ')}`);
    if (settings.brand_voice) lines.push(settings.brand_voice);
    lines.push(`${emoji ? '👉 ' : ''}Order korte: ${url}`);
  } else {
    lines.push(`${emoji ? '🛍️ ' : ''}${name}`);
    lines.push(`দাম: ৳${toBnDigits(product.new_price)}${product.has_discount && product.old_price > product.new_price ? ` (আগের দাম ৳${toBnDigits(product.old_price)})` : ''}`);
    if (sizes.length) lines.push(`স্টকে আছে: ${sizes.join(', ')}`);
    if (settings.brand_voice) lines.push(settings.brand_voice);
    lines.push(`${emoji ? '👉 ' : ''}অর্ডার করতে: ${url}`);
  }
  if (tags) {
    const tag = (v) => `#${String(v || '').replace(/[^\p{L}\p{M}\p{N}]+/gu, '')}`;
    lines.push(['#MRTUMI', product.category_name && tag(product.category_name), shopName && tag(shopName)].filter((v) => v && v.length > 1).join(' '));
  }
  return lines.join('\n');
}

/**
 * Studies a Page's history. posts: [{ message, comments: [{ id, message, from, comments: [...] }] }],
 * conversations: [{ messages: [{ message, from, created_time }] }]. Returns question-answer pairs and how the seller talks.
 */
function studyHistory({ pageId, posts = [], conversations = [] }) {
  const isPage = (from) => String(from?.id || '') === String(pageId);
  const raw = [];
  let commentCount = 0; let answeredComments = 0;
  const customerQuestions = [];
  const sellerTexts = [];
  const captions = [];

  for (const post of posts) {
    if (post.message) captions.push(String(post.message));
    for (const comment of post.comments?.data || post.comments || []) {
      if (isPage(comment.from)) { if (comment.message) sellerTexts.push(comment.message); continue; }
      if (!comment.message) continue;
      commentCount += 1;
      customerQuestions.push(comment.message);
      const reply = (comment.comments?.data || comment.comments || []).find((c) => isPage(c.from) && c.message);
      if (reply) { answeredComments += 1; sellerTexts.push(reply.message); raw.push({ question: comment.message, answer: reply.message, channel: 'comment' }); }
    }
  }
  for (const conversation of conversations) {
    const messages = [...(conversation.messages?.data || conversation.messages || [])]
      .sort((a, b) => String(a.created_time || '').localeCompare(String(b.created_time || '')));
    for (let i = 0; i < messages.length; i += 1) {
      const m = messages[i];
      if (!m.message) continue;
      if (isPage(m.from)) { sellerTexts.push(m.message); continue; }
      customerQuestions.push(m.message);
      const next = messages.slice(i + 1).find((x) => x.message);
      if (next && isPage(next.from)) raw.push({ question: m.message, answer: next.message, channel: 'message' });
    }
  }

  // One entry per question; the answer the seller gave most often wins.
  const byKey = new Map();
  for (const pair of raw) {
    const intent = detectIntent(pair.question);
    if (['praise', 'complaint'].includes(intent)) continue;
    const key = normalize(pair.question);
    if (!key || key.length < 2 || hasPii(pair.answer)) continue;
    const answer = stripPii(pair.answer).trim().slice(0, 1000);
    if (answer.length < 2) continue;
    const entry = byKey.get(key) || { question: stripPii(pair.question).slice(0, 500), question_key: key.slice(0, 500), intent, answers: new Map(), publicAnswers: new Set(), count: 0 };
    entry.count += 1;
    entry.answers.set(answer, (entry.answers.get(answer) || 0) + 1);
    if (pair.channel !== 'message') entry.publicAnswers.add(answer);
    byKey.set(key, entry);
  }
  const pairs = [...byKey.values()].sort((a, b) => b.count - a.count).slice(0, 300).map((entry) => {
    const answer = [...entry.answers.entries()].sort((a, b) => b[1] - a[1])[0][0];
    // Prices and stock always come live from MR.TUMI, so such old answers wait for the seller to check.
    // An answer the seller only ever wrote in a private Messenger chat may hold that customer's
    // name, address or parcel number, so it waits for the seller before the bot reuses it.
    // So does any answer with a long number in it (a parcel, order or account number).
    const privateOnly = !entry.publicAnswers.has(answer);
    const review = privateOnly || LONG_NUMBER.test(answer) || mentionsMoney(answer) || ['price', 'stock'].includes(entry.intent);
    return { question: entry.question, question_key: entry.question_key, answer, intent: entry.intent, count: entry.count, status: review ? 'review' : 'active' };
  });

  const intentCounts = {};
  for (const q of customerQuestions) { const i = detectIntent(q); intentCounts[i] = (intentCounts[i] || 0) + 1; }
  const questionCounts = new Map();
  for (const q of customerQuestions) {
    const key = normalize(q);
    // Only real questions: reviews and thanks ("ডেলিভারি খুব ভালো ছিল") are not what customers ask.
    if (!key || ['praise', 'greeting'].includes(detectIntent(q)) || !looksLikeQuestion(q)) continue;
    const e = questionCounts.get(key) || { text: stripPii(q).slice(0, 120), count: 0 };
    e.count += 1; questionCounts.set(key, e);
  }
  const all = sellerTexts.join(' ');
  const langCount = { bn: 0, banglish: 0, en: 0 };
  for (const text of sellerTexts) langCount[detectLanguage(text)] += 1;
  const lang = Object.entries(langCount).sort((a, b) => b[1] - a[1])[0];
  const count = (re) => (all.match(re) || []).length;
  const emojiReplies = sellerTexts.filter((text) => /\p{Extended_Pictographic}/u.test(text)).length;
  const lengths = sellerTexts.map((text) => words(text).length).filter(Boolean);
  const openers = new Map();
  for (const text of sellerTexts) { const w = words(text).slice(0, 2).join(' '); if (w) openers.set(w, (openers.get(w) || 0) + 1); }

  return {
    pairs,
    profile: {
      posts: posts.length,
      conversations: conversations.length,
      customerComments: commentCount,
      answeredComments,
      sellerReplies: sellerTexts.length,
      language: sellerTexts.length ? lang[0] : '',
      salutation: count(/ভাইয়া|ভাইয়া|আপু|vaiya|bhaiya|apu/gi) >= count(/স্যার|ম্যাডাম|sir|madam|mam/gi) ? 'bhaiya_apu' : 'sir_madam',
      salutationSeen: count(/ভাইয়া|ভাইয়া|আপু|vaiya|bhaiya|apu|স্যার|ম্যাডাম|sir|madam|mam/gi) > 0,
      emojiShare: sellerTexts.length ? Math.round((emojiReplies / sellerTexts.length) * 100) : 0,
      averageReplyWords: lengths.length ? Math.round(lengths.reduce((a, b) => a + b, 0) / lengths.length) : 0,
      commonOpeners: [...openers.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([w]) => w),
      usesHashtags: captions.some((c) => /#\S/.test(c)),
      topQuestions: [...questionCounts.values()].sort((a, b) => b.count - a.count).slice(0, 10),
      intentCounts,
    },
  };
}

/** How ready the employee is, with the missing steps the seller can fix. Score 0..100. */
function readiness({ employee = {}, activeKnowledge = 0, reviewKnowledge = 0, openQuestions = 0, site = {} }) {
  const items = [
    { key: 'connected', points: 20, done: employee.connection_status === 'connected' },
    { key: 'studied', points: 15, done: employee.study_status === 'done' },
    { key: 'settings', points: 10, done: Boolean(Number(employee.settings_saved)) },
    { key: 'site', points: 10, done: site.inside > 0 && Array.isArray(site.paymentMethods) && site.paymentMethods.length > 0 },
    { key: 'knowledge', points: 15, done: activeKnowledge >= 10, partial: Math.min(1, activeKnowledge / 10) },
    { key: 'reviewed', points: 10, done: reviewKnowledge === 0 && openQuestions === 0 },
    { key: 'exam', points: 20, done: Boolean(employee.exam_passed_at) },
  ];
  const score = Math.round(items.reduce((sum, item) => sum + (item.done ? item.points : item.points * (item.partial || 0)), 0));
  return { score, items };
}

const EXAM_SIZE = 10;
const EXAM_EXTRA = ['কতদিনে ডেলিভারি পাব?', 'ক্যাশ অন ডেলিভারি আছে?', 'অর্ডার কিভাবে করব?', 'আপনাদের দোকান কোথায়?', 'পণ্যের মান কেমন?', 'ঢাকার ভেতরে ডেলিভারি চার্জ কত?'];

/**
 * The 10 questions of the test-chat exam: 5 every shop must answer (price, size/stock, delivery,
 * payment, return), then the questions this Page's customers ask most, then common extras.
 */
function examQuestions({ products = [], summary = null } = {}) {
  const sample = products.find((p) => p.is_in_stock) || products[0] || null;
  const list = [
    sample ? `${sample.name} এর দাম কত?` : 'দাম কত?',
    sample ? `${sample.name} এ কোন সাইজ বা কালার আছে?` : 'সাইজ কি আছে?',
    'ঢাকার বাইরে ডেলিভারি চার্জ কত?',
    'বিকাশে পেমেন্ট করা যাবে?',
    'পণ্য পছন্দ না হলে ফেরত দেওয়া যাবে?',
  ];
  const add = (q) => {
    const text = String(q || '').trim().slice(0, 200);
    if (text.length >= 3 && list.length < EXAM_SIZE && !list.some((x) => similarity(x, text) >= 0.7)) list.push(text);
  };
  // The fixed five already cover these kinds of question.
  const covered = new Set(['price', 'stock', 'delivery', 'payment', 'return', 'praise', 'complaint']);
  for (const q of (summary && Array.isArray(summary.topQuestions) ? summary.topQuestions : [])) if (!covered.has(detectIntent(q.text))) add(q.text);
  for (const q of EXAM_EXTRA) add(q);
  return list.slice(0, EXAM_SIZE);
}
function examPassed(exam) {
  const items = exam && Array.isArray(exam.items) ? exam.items : [];
  return items.length === EXAM_SIZE && items.every((item) => item.ok === true);
}

module.exports = {
  EXAM_SIZE, examQuestions, examPassed,
  MATCH_THRESHOLD,
  normalize, words, stripPii, hasPii, mentionsMoney, similarity, toBnDigits,
  detectIntent, looksLikeQuestion, detectLanguage, salutation, sizesInStock, findNamedProduct, bestKnowledge,
  decide, buildCaption, studyHistory, readiness, productUrl,
};
