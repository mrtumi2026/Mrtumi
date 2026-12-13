'use strict';

/**
 * Inbox conversations of the MR.TUMI AI Manager. Pure functions only: no database, no network.
 *
 * One customer message in, one reply out, plus the conversation state to keep:
 *   - questions are answered with brain.decide (live MR.TUMI facts first),
 *   - bargaining steps down to the seller's hidden lowest price and never below it,
 *   - ordering asks size, name, phone and address, shows a summary, and on "yes" asks the caller
 *     for a checkout link. The bot never creates the order: the customer confirms it at checkout.
 *
 * Name, phone and address stay only in the encrypted state and the checkout link. They are never
 * written to the event log (see `logText` / `logReply`).
 */
const brain = require('./brain');

const STATE_VERSION = 1;
const ORDER_STEPS = ['size', 'name', 'phone', 'address', 'confirm'];
const MAX_ROUNDS = 3;

const ascii = (text) => String(text || '').replace(/[০-৯]/g, (d) => String('০১২৩৪৫৬৭৮৯'.indexOf(d)));
const takaText = (paisa, lang) => {
  const taka = Math.round(Number(paisa) / 100);
  return lang === 'bn' ? `৳${brain.toBnDigits(taka)}` : `Tk ${taka}`;
};

function emptyState() {
  return { v: STATE_VERSION, step: '', productId: null, variantId: null, sizeLabel: '', qty: 1, offerPaisa: null, agreedPaisa: null, round: 0, name: '', phone: '', address: '', greeted: false };
}
function cleanState(raw) {
  const s = raw && typeof raw === 'object' && raw.v === STATE_VERSION ? raw : {};
  return { ...emptyState(), ...s };
}

// ── Reading what the customer wrote ──
const YES = /^(হ্যাঁ|হ্যা|হা|হুম|জি|জ্বি|জী|ji|jee|ji ha|ha|haa|hum|yes|yeah|yep|ok|okay|okk|ওকে|ঠিক আছে|ঠিক|thik ache|thik|confirm|কনফার্ম|done|ডান|sure|অবশ্যই)( |$)/;
const NO = /^(না|নাহ|নো|no|na|nah|not|ভুল|wrong|বদল|change)( |$)/;
const CANCEL = /(^| )(বাতিল|ক্যান্সেল|থাক|লাগবে না|নিব না|নেব না|cancel|stop|lagbe na|nibo na|thak)( |$)/;
const BARGAIN = /(^| )(কম|কমান\S*|কমাবেন|কমানো\S*|কমে|কমবে|কমিয়ে\S*|কমাইয়া\S*|ছাড়|ছাড়|ডিসকাউন্ট|শেষ দাম|লাস্ট প্রাইস|ফাইনাল প্রাইস|বেশি দাম|দাম বেশি|kom|kome|kombe|komano|komay|komabe|discount|last price|lowest|final price|best price|ses dam|shesh dam|less|lower|reduce|cheaper|beshi dam)( |$)/;
const CATALOGUE = /(কি কি|কী কী|কোন কোন|ki ki|kon kon|what products|which products|product list|প্রোডাক্ট লিস্ট|পণ্যের তালিকা|কি পাওয়া যায়|ki pawa jay|ki ki ache|কি কি আছে)/;
const OFFER_VERB = /(দিব|দেব|দিবো|দেবো|দিলে|হবে|নিব|নেব|হয়|হয় না|dibo|debo|dile|hobe|nibo|chalbe|চলবে)/;

function norm(text) { return brain.normalize(text); }

/** A price the customer offers ("৫০০ দিব", "450 hobe?"), in paisa. Only numbers that can be a price. */
function offeredPaisa(text, listPaisa) {
  const nums = (ascii(text).match(/\d[\d,]*/g) || []).map((n) => Number(n.replace(/,/g, ''))).filter((n) => n >= 10 && n * 100 >= listPaisa * 0.3 && n * 100 <= listPaisa * 2);
  if (!nums.length) return null;
  return nums[0] * 100;
}
function cleanPhone(text) {
  const digits = ascii(text).replace(/[^\d+]/g, '').replace(/^\+?88/, '');
  return /^01[3-9]\d{8}$/.test(digits) ? digits : '';
}

// ── Products ──
function inStockVariants(product) {
  return (Array.isArray(product?.variants) ? product.variants : []).filter((v) => v.is_in_stock && (v.size_label || v.color_label));
}
const variantLabel = (v) => [v.size_label, v.color_label].filter(Boolean).join(' ');
function findVariant(text, product) {
  const t = ` ${norm(text)} `;
  const options = inStockVariants(product);
  const exact = options.filter((v) => t.includes(` ${norm(variantLabel(v))} `));
  if (exact.length === 1) return exact[0];
  const bySize = options.filter((v) => v.size_label && t.includes(` ${norm(v.size_label)} `));
  if (bySize.length === 1) return bySize[0];
  return null;
}
function listPaisa(product, variantId) {
  const v = variantId ? (product.variants || []).find((x) => Number(x.id) === Number(variantId)) : null;
  if (v && Number(v.price_paisa) > 0) return Number(v.price_paisa);
  return Math.round(Number(product.new_price || 0) * 100);
}

/** The bot's offers, highest first, ending at the lowest price. Rounded up to whole 10 taka, never below the lowest. */
function offerLadder(list, min) {
  if (!(min > 0) || min >= list) return [];
  const gap = list - min;
  const up10 = (x) => Math.ceil(x / 1000) * 1000;
  const steps = [list - gap * 0.4, list - gap * 0.75].map((x) => Math.max(min, up10(x))).filter((x) => x < list);
  return [...new Set([...steps, min])].sort((a, b) => b - a);
}

/**
 * In a chat people name a product by one word ("পাঞ্জাবির দাম?"). brain.findNamedProduct wants two words,
 * so here one distinctive name word is enough, when it fits exactly one product.
 */
function namedProduct(text, products) {
  const found = brain.findNamedProduct(text, products);
  if (found) return found;
  const asked = norm(text).split(' ').filter(Boolean);
  const hits = products.filter((p) => [p.name_bn, p.name_en, p.name].filter(Boolean).some((name) => brain.words(name)
    .some((w) => w.length >= 3 && !/\d/.test(w) && asked.some((a) => a.startsWith(w)))));
  return hits.length === 1 ? hits[0] : null;
}

// ── Words ──
const T = {
  bn: {
    catalogue: (s, list) => `${s}, এখন যা পাওয়া যাচ্ছে:\n${list}\nযেটা পছন্দ, তার নাম লিখুন বা "অর্ডার" লিখুন।`,
    hello: 'আমি এই পেজের এআই সহকারী। দরকার হলে দোকানের মানুষও উত্তর দেবেন।',
    orderHint: 'অর্ডার করতে এখানেই "অর্ডার" লিখুন।',
    whichProduct: (s) => `${s}, কোন পণ্যটি নিতে চান? পণ্যের নাম লিখুন।`,
    fixed: (s, p) => `${s}, দুঃখিত, এই পণ্যের দাম ফিক্সড: ${p}। অর্ডার করতে "অর্ডার" লিখুন।`,
    offer: (s, p) => `${s}, আপনার জন্য ${p} দিতে পারব।`,
    lastOffer: (s, p) => `${s}, ${p} এটাই শেষ দাম, এর কমে সম্ভব না।`,
    accept: (s, p) => `${s}, ঠিক আছে, ${p} তে দিচ্ছি। অর্ডার করতে "অর্ডার" লিখুন।`,
    agreedStart: (p) => `ঠিক আছে, ${p} তে দিচ্ছি।`,
    askSize: (opts) => `কোন সাইজ/কালার নেবেন? আছে: ${opts}`,
    askName: 'আপনার নাম লিখুন।',
    askPhone: 'আপনার মোবাইল নম্বর লিখুন (০১ দিয়ে শুরু, ১১ সংখ্যা)।',
    badPhone: 'নম্বরটি ঠিক মনে হচ্ছে না। ০১ দিয়ে শুরু ১১ সংখ্যার নম্বর লিখুন।',
    askAddress: 'পুরো ঠিকানা লিখুন (বাসা/রোড, এলাকা, থানা, জেলা)।',
    badAddress: 'ঠিকানাটি আরেকটু বিস্তারিত লিখুন (এলাকা, থানা, জেলা)।',
    summary: (o) => `আপনার অর্ডার:\nপণ্য: ${o.product}${o.size ? ` (${o.size})` : ''}\nদাম: ${o.price}${o.was ? ` (আগে ${o.was})` : ''}\nনাম: ${o.name}\nফোন: ${o.phone}\nঠিকানা: ${o.address}\nডেলিভারি চার্জ চেকআউটে যোগ হবে।\nসব ঠিক থাকলে "হ্যাঁ" লিখুন, বদলাতে "না" লিখুন।`,
    redo: 'ঠিক আছে, আবার নিচ্ছি। আপনার নাম লিখুন।',
    yesOrNo: 'সব ঠিক থাকলে "হ্যাঁ" লিখুন, বদলাতে "না" লিখুন।',
    link: (methods) => `এই লিংকে চাপুন, আপনার তথ্য বসানো আছে। পেমেন্ট${methods ? ` (${methods})` : ''} বেছে নিয়ে "অর্ডার কনফার্ম" চাপুন: {LINK}\nলিংকটি ২৪ ঘণ্টা কাজ করবে।`,
    cancelled: 'ঠিক আছে, অর্ডারটি বাতিল করা হলো। আর কিছু জানতে চাইলে লিখুন।',
    outOfStock: (s, name) => `${s}, দুঃখিত, ${name} এখন স্টকে নেই।`,
    thanks: 'ধন্যবাদ! আর কিছু জানতে চাইলে লিখুন।',
  },
  banglish: {
    catalogue: (s, list) => `${s}, ekhon ja pawa jacche:\n${list}\nJeta pochondo, tar nam likhun ba "order" likhun.`,
    hello: 'Ami ei page er AI assistant. Dorkar hole dokaner manush o uttor diben.',
    orderHint: 'Order korte ekhanei "order" likhun.',
    whichProduct: (s) => `${s}, kon product ta nite chan? Product er nam likhun.`,
    fixed: (s, p) => `${s}, sorry, ei product er dam fixed: ${p}. Order korte "order" likhun.`,
    offer: (s, p) => `${s}, apnar jonno ${p} dite parbo.`,
    lastOffer: (s, p) => `${s}, ${p} eta last price, er kome possible na.`,
    accept: (s, p) => `${s}, thik ache, ${p} te dicchi. Order korte "order" likhun.`,
    agreedStart: (p) => `Thik ache, ${p} te dicchi.`,
    askSize: (opts) => `Kon size/color niben? Ache: ${opts}`,
    askName: 'Apnar nam likhun.',
    askPhone: 'Apnar mobile number likhun (01 diye shuru, 11 digit).',
    badPhone: 'Number ta thik mone hocche na. 01 diye shuru 11 digit er number likhun.',
    askAddress: 'Puro address likhun (basa/road, elaka, thana, district).',
    badAddress: 'Address ta aro ektu details e likhun (elaka, thana, district).',
    summary: (o) => `Apnar order:\nProduct: ${o.product}${o.size ? ` (${o.size})` : ''}\nDam: ${o.price}${o.was ? ` (age ${o.was})` : ''}\nNam: ${o.name}\nPhone: ${o.phone}\nAddress: ${o.address}\nDelivery charge checkout e jog hobe.\nSob thik thakle "ha" likhun, change korte "na" likhun.`,
    redo: 'Thik ache, abar nicchi. Apnar nam likhun.',
    yesOrNo: 'Sob thik thakle "ha" likhun, change korte "na" likhun.',
    link: (methods) => `Ei link e click korun, apnar info deya ache. Payment${methods ? ` (${methods})` : ''} select kore "Confirm order" chapun: {LINK}\nLink ta 24 ghonta kaj korbe.`,
    cancelled: 'Thik ache, order ta cancel kora holo. Ar kichu jante chaile likhun.',
    outOfStock: (s, name) => `${s}, sorry, ${name} ekhon stock e nei.`,
    thanks: 'Thank you! Ar kichu jante chaile likhun.',
  },
  en: {
    catalogue: (s, list) => `${s}, here is what we have now:\n${list}\nType the name of the one you like, or type "order".`,
    hello: 'I am the AI assistant of this Page. A person from the shop can also answer when needed.',
    orderHint: 'To order, just type "order" here.',
    whichProduct: (s) => `${s}, which product would you like? Please type its name.`,
    fixed: (s, p) => `${s}, sorry, this product has a fixed price: ${p}. Type "order" to order.`,
    offer: (s, p) => `${s}, for you we can do ${p}.`,
    lastOffer: (s, p) => `${s}, ${p} is our last price; we cannot go lower.`,
    accept: (s, p) => `${s}, alright, ${p} it is. Type "order" to order.`,
    agreedStart: (p) => `Alright, ${p} it is.`,
    askSize: (opts) => `Which size/colour? Available: ${opts}`,
    askName: 'Please type your name.',
    askPhone: 'Please type your mobile number (11 digits, starting with 01).',
    badPhone: 'That number does not look right. Please type an 11-digit number starting with 01.',
    askAddress: 'Please type your full address (house/road, area, thana, district).',
    badAddress: 'Please add a little more detail to the address (area, thana, district).',
    summary: (o) => `Your order:\nProduct: ${o.product}${o.size ? ` (${o.size})` : ''}\nPrice: ${o.price}${o.was ? ` (was ${o.was})` : ''}\nName: ${o.name}\nPhone: ${o.phone}\nAddress: ${o.address}\nThe delivery charge is added at checkout.\nType "yes" if everything is right, or "no" to change it.`,
    redo: 'Alright, let us start again. Please type your name.',
    yesOrNo: 'Type "yes" if everything is right, or "no" to change it.',
    link: (methods) => `Tap this link; your details are already filled in. Choose payment${methods ? ` (${methods})` : ''} and press "Confirm order": {LINK}\nThe link works for 24 hours.`,
    cancelled: 'Alright, the order is cancelled. Write to us any time.',
    outOfStock: (s, name) => `${s}, sorry, ${name} is out of stock right now.`,
    thanks: 'Thank you! Write to us any time.',
  },
};

/**
 * One inbox turn.
 * Input: { text, state, products, knowledge, site, settings, origin, minPrices: {productId: paisa}, bargainEnabled }
 * Output: { state, reply, intent, action, needsSeller, productId, source, checkout, logText, logReply }
 *   action: reply | alert | unanswered | skip | checkout
 *   checkout (action 'checkout'): { productId, variantId, qty, listPaisa, agreedPaisa, name, phone, address }
 *   reply then holds {LINK}, which the caller replaces with the one-time link.
 */
function chatTurn({ text, state: rawState, products = [], knowledge = [], site = {}, settings = {}, origin = '', minPrices = {}, bargainEnabled = false }) {
  const lang = ['bn', 'banglish', 'en'].includes(settings.caption_lang) ? settings.caption_lang : 'bn';
  const t = T[lang];
  const s = brain.salutation(settings, lang);
  const state = cleanState(rawState);
  const raw = String(text || '').slice(0, 1000).trim();
  const n = norm(raw);
  const byId = (id) => products.find((p) => Number(p.id) === Number(id)) || null;
  let current = state.productId ? byId(state.productId) : null;

  const out = (fields) => {
    const result = { state, reply: '', intent: 'other', action: 'reply', needsSeller: false, productId: state.productId, source: 'rule', checkout: null, logText: brain.stripPii(raw), logReply: '', ...fields };
    if (result.reply && !state.greeted && result.action !== 'skip') { result.reply = `${t.hello}\n${result.reply}`; state.greeted = true; }
    if (!result.logReply) result.logReply = result.reply;
    return result;
  };
  const resetOrder = () => { Object.assign(state, { step: '', variantId: null, sizeLabel: '', name: '', phone: '', address: '' }); };
  const priceNow = () => (state.agreedPaisa && current ? state.agreedPaisa : current ? listPaisa(current, state.variantId) : 0);

  // ── In the middle of an order ──
  if (ORDER_STEPS.includes(state.step)) {
    if (CANCEL.test(n)) { resetOrder(); return out({ intent: 'order', reply: t.cancelled }); }
    if (!current || !current.is_in_stock) { const name = current ? current.name : ''; resetOrder(); return out({ intent: 'order', reply: current ? t.outOfStock(s, name) : t.whichProduct(s) }); }
    if (state.step === 'size') {
      const v = findVariant(raw, current);
      if (!v) return out({ intent: 'order', reply: t.askSize(inStockVariants(current).map(variantLabel).join(', ')) });
      state.variantId = Number(v.id); state.sizeLabel = variantLabel(v); state.step = 'name';
      return out({ intent: 'order', reply: t.askName });
    }
    if (state.step === 'name') {
      const name = raw.replace(/\s+/g, ' ').trim();
      if (name.length < 2 || name.length > 60 || /\d/.test(ascii(name))) return out({ intent: 'order', reply: t.askName, logText: '[নাম]' });
      state.name = name; state.step = 'phone';
      return out({ intent: 'order', reply: t.askPhone, logText: '[নাম]' });
    }
    if (state.step === 'phone') {
      const phone = cleanPhone(raw);
      if (!phone) return out({ intent: 'order', reply: t.badPhone, logText: '[ফোন]' });
      state.phone = phone; state.step = 'address';
      return out({ intent: 'order', reply: t.askAddress, logText: '[ফোন]' });
    }
    if (state.step === 'address') {
      const address = raw.replace(/\s+/g, ' ').trim().slice(0, 300);
      if (address.length < 8 || address.split(/[\s,]+/).filter(Boolean).length < 2) return out({ intent: 'order', reply: t.badAddress, logText: '[ঠিকানা]' });
      state.address = address; state.step = 'confirm';
      const list = listPaisa(current, state.variantId);
      const price = priceNow();
      const reply = t.summary({ product: current.name, size: state.sizeLabel, price: takaText(price, lang), was: price < list ? takaText(list, lang) : '', name: state.name, phone: state.phone, address: state.address });
      return out({ intent: 'order', reply, logText: '[ঠিকানা]', logReply: t.summary({ product: current.name, size: state.sizeLabel, price: takaText(price, lang), was: '', name: '[নাম]', phone: '[ফোন]', address: '[ঠিকানা]' }) });
    }
    // confirm
    if (YES.test(n)) {
      const list = listPaisa(current, state.variantId);
      const checkout = { productId: Number(current.id), variantId: state.variantId, qty: 1, listPaisa: list, agreedPaisa: state.agreedPaisa && state.agreedPaisa < list ? state.agreedPaisa : null, name: state.name, phone: state.phone, address: state.address };
      resetOrder(); state.offerPaisa = null; state.agreedPaisa = null; state.round = 0;
      return out({ intent: 'order', action: 'checkout', reply: t.link((site.paymentMethods || []).join(', ')), checkout, source: 'site' });
    }
    if (NO.test(n)) { Object.assign(state, { step: 'name', name: '', phone: '', address: '' }); return out({ intent: 'order', reply: t.redo }); }
    return out({ intent: 'order', reply: t.yesOrNo });
  }

  // ── Choosing the product ──
  const named = namedProduct(raw, products);
  if (named && (!current || Number(named.id) !== Number(current.id))) {
    current = named; state.productId = Number(named.id); state.variantId = null; state.sizeLabel = '';
    state.offerPaisa = null; state.agreedPaisa = null; state.round = 0;
  }

  // ── Bargaining ──
  const list = current ? listPaisa(current, state.variantId) : 0;
  const offer = current ? offeredPaisa(raw, list) : null;
  const wantsLess = BARGAIN.test(` ${n} `) || (state.offerPaisa !== null && /(^| )(আরো|আরও|aro|more)( |$)/.test(n)) || (offer !== null && (state.offerPaisa !== null || OFFER_VERB.test(n)));
  if (wantsLess) {
    if (!current) return out({ intent: 'bargain', reply: t.whichProduct(s) });
    const min = Number(minPrices[current.id] || 0);
    const ladder = bargainEnabled ? offerLadder(list, min) : [];
    if (!ladder.length) return out({ intent: 'bargain', reply: t.fixed(s, takaText(list, lang)), source: 'site' });
    const standing = state.offerPaisa || list;
    if (offer !== null && offer >= min) {
      // The customer's own price is fine: take it (never more than what the bot already offered).
      state.agreedPaisa = Math.min(offer, standing); state.offerPaisa = state.agreedPaisa;
      return out({ intent: 'bargain', reply: t.accept(s, takaText(state.agreedPaisa, lang)), source: 'site' });
    }
    const next = ladder.find((x) => x < standing);
    if (!next || state.round >= MAX_ROUNDS) { state.offerPaisa = min; return out({ intent: 'bargain', reply: t.lastOffer(s, takaText(min, lang)), source: 'site' }); }
    state.round += 1; state.offerPaisa = next;
    return out({ intent: 'bargain', reply: next === min ? t.lastOffer(s, takaText(next, lang)) : t.offer(s, takaText(next, lang)), source: 'site' });
  }

  // ── "What do you have?": a short list of in-stock products with live prices ──
  if (!named && CATALOGUE.test(n)) {
    const list = products.filter((p) => p.is_in_stock).slice(0, 6).map((p) => `• ${p.name}: ${takaText(listPaisa(p, null), lang)}`);
    if (list.length) return out({ intent: 'stock', reply: t.catalogue(s, list.join('\n')), source: 'site' });
  }

  // ── Starting an order ──
  const intent = brain.detectIntent(raw);
  const acceptsOffer = state.offerPaisa && YES.test(n);
  if (intent === 'order' || acceptsOffer) {
    if (!current) return out({ intent: 'order', reply: t.whichProduct(s) });
    if (!current.is_in_stock) return out({ intent: 'order', reply: t.outOfStock(s, current.name) });
    let lead = '';
    if (acceptsOffer) { state.agreedPaisa = state.offerPaisa; lead = `${t.agreedStart(takaText(state.agreedPaisa, lang))}\n`; }
    const options = inStockVariants(current);
    const chosen = findVariant(raw, current) || (options.length === 1 ? options[0] : null);
    if (chosen) { state.variantId = Number(chosen.id); state.sizeLabel = variantLabel(chosen); }
    if (options.length > 1 && !chosen) { state.step = 'size'; return out({ intent: 'order', reply: `${lead}${t.askSize(options.map(variantLabel).join(', '))}` }); }
    state.step = 'name';
    return out({ intent: 'order', reply: `${lead}${t.askName}` });
  }

  // ── Everything else: the same answers as comments, live MR.TUMI facts first ──
  if (intent === 'praise') return out({ intent, reply: t.thanks });
  const decision = brain.decide({ text: raw, product: current, products, knowledge, site, settings: { ...settings, comment_mode: 'comment' }, origin });
  if (decision.productId) state.productId = Number(decision.productId);
  if (decision.action === 'skip' || decision.action === 'like') return out({ intent: decision.intent, action: 'skip' });
  if (decision.action === 'unanswered' && ['price', 'order', 'stock', 'detail'].includes(decision.intent) && !decision.productId) return out({ intent: decision.intent, reply: t.whichProduct(s) });
  const facts = decision.source === 'site' && decision.productId;
  return out({
    intent: decision.intent, action: decision.action === 'reply' ? 'reply' : decision.action, needsSeller: decision.needsSeller,
    reply: facts ? `${decision.text}\n${t.orderHint}` : decision.text, source: decision.source, productId: decision.productId || state.productId, knowledgeId: decision.knowledgeId,
  });
}

module.exports = { STATE_VERSION, emptyState, cleanState, chatTurn, namedProduct, offerLadder, offeredPaisa, cleanPhone, listPaisa };
