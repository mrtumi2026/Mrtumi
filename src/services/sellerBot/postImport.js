'use strict';

/**
 * MR.TUMI AI Manager: turns the seller's own Facebook Page posts into draft products.
 *
 * Safe by default:
 *  - It runs when the seller presses the button, and by itself every few minutes for posts made after the seller's
 *    auto_import_since (switched on by default, the seller can switch it off). The automatic run never reads older posts.
 *  - A post becomes a draft that only the seller sees. Category and stock are left for the seller.
 *  - When the seller submits the draft, the product waits for MR.TUMI admin approval like any new product.
 *  - The bot's own posts (website products it posted) and posts read before are skipped.
 *  - Photos are taken only from Facebook's picture servers, checked to be real pictures and stored like uploads.
 *  - AI (the admin's Gemini key, when switched on) only helps to read the post. A price, size or colour the AI
 *    gives is kept only when it is written in the post itself.
 * Every outside call comes through `deps`, so tests never reach Facebook, Gemini or the disk.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { logger } = require('../../utils/logger');
const { findContactMatch } = require('../../utils/contactGuard');
const brain = require('./brain');

const MAX_NEW_PER_RUN = 10;
const MAX_PHOTOS = 5;
const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
const PHOTO_TIMEOUT_MS = 15_000;
const STALE_RUN_MINUTES = 15;

const toAscii = (text) => String(text || '').replace(/[০-৯]/g, (d) => String('০১২৩৪৫৬৭৮৯'.indexOf(d)));
const clean = (text) => String(text || '').normalize('NFC').replace(/\p{Cf}/gu, '');
const lines = (text) => clean(text).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
/** Emoji, decoration and hashtags removed; spaces collapsed. */
function plain(line) {
  return String(line || '')
    .replace(/#[\p{L}\p{M}\p{N}_]+/gu, ' ')
    .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}\u{20E3}\u{1F1E6}-\u{1F1FF}]/gu, ' ')
    .replace(/[*_~|•●◆◇►▶➤✓✔✅☑︎]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
/** A line that would be refused on the product (phone, link, "inbox me" and the like) is left out. */
const hasContact = (line) => Boolean(findContactMatch(line));
const isUrlLine = (line) => /https?:\/\/|www\./i.test(line);

// ── Reading the post ──
const MONEY_AFTER = /(\d[\d,]*(?:\.\d{1,2})?)\s*(?:৳|টাকা|টাকায়|tk\b|tk\.|taka|bdt|\/-|\/=)/giu;
const MONEY_BEFORE = /(?:৳|tk\.?|taka|bdt|দাম|মূল্য|প্রাইস|price|rate|রেট)\s*(?:মাত্র|only|শুধু)?\s*[:=：\-–]?\s*(?:৳|tk\.?)?\s*(\d[\d,]*(?:\.\d{1,2})?)/giu;
const OLD_WORDS = /(?:আগের|পূর্বের|পুর্বের|রেগুলার|রেগুলার\s*প্রাইস|regular|old\s*price|was|mrp|এমআরপি|বাজার\s*মূল্য|market\s*price)/iu;
const OFFER_WORDS = /(?:অফার|অফারে|ছাড়|ডিসকাউন্ট|offer|discount|sale|now|এখন|মাত্র|only|special|স্পেশাল)/iu;
const NOT_PRICE_WORDS = /(?:ডেলিভারি|ডেলিভারী|delivery|চার্জ|charge|shipping|কুরিয়ার|courier|ঢাকার\s*(?:ভিতরে|ভেতরে|বাইরে)|অগ্রিম|advance|বুকিং|booking)/iu;

const toTaka = (s) => { const n = Number(String(s).replace(/,/g, '')); return Number.isFinite(n) && n >= 10 && n <= 10_000_000 ? Math.round(n) : null; };

/** Prices in the post, each with whether its line names an old price or an offer. Delivery charges are not prices. */
function priceCandidates(text) {
  const out = [];
  for (const raw of lines(text)) {
    const line = toAscii(brain.stripPii(raw));
    if (NOT_PRICE_WORDS.test(line)) continue;
    const seen = new Set();
    for (const pattern of [MONEY_BEFORE, MONEY_AFTER]) {
      pattern.lastIndex = 0;
      let m;
      while ((m = pattern.exec(line))) {
        const taka = toTaka(m[1]);
        if (taka === null || seen.has(`${m.index}:${taka}`)) continue;
        seen.add(`${m.index}:${taka}`);
        // The words just before this amount decide whether it is the old price or the offer.
        const before = line.slice(Math.max(0, m.index - 30), m.index + m[0].length);
        out.push({ taka, old: OLD_WORDS.test(before) && !OFFER_WORDS.test(before.replace(OLD_WORDS, '')), offer: OFFER_WORDS.test(before) });
      }
    }
  }
  return out;
}

function readPrices(text) {
  const found = priceCandidates(text);
  if (!found.length) return { price: null, oldPrice: null };
  const offer = found.find((c) => c.offer && !c.old);
  const notOld = found.filter((c) => !c.old);
  const price = offer ? offer.taka : notOld.length ? Math.min(...notOld.map((c) => c.taka)) : null;
  if (price === null) return { price: null, oldPrice: null };
  const marked = found.find((c) => c.old && c.taka > price);
  const distinct = [...new Set(found.map((c) => c.taka))];
  const oldPrice = marked ? marked.taka : distinct.length === 2 && Math.max(...distinct) > price ? Math.max(...distinct) : null;
  return { price, oldPrice };
}

const SIZE_WORDS = /(?:size|sizes|সাইজ|সাইজঃ|মাপ)/iu;
const LETTER_SIZES = ['XXS', 'XS', 'S', 'M', 'L', 'XL', 'XXL', 'XXXL', '2XL', '3XL', '4XL', '5XL'];
const BN_SIZES = new Map([['এক্সএস', 'XS'], ['এস', 'S'], ['এম', 'M'], ['এল', 'L'], ['এক্সএল', 'XL'], ['ডাবল এক্সএল', 'XXL'], ['এক্সএক্সএল', 'XXL']]);

function readSizes(text) {
  const sizes = [];
  const add = (s) => { if (s && !sizes.includes(s) && sizes.length < 15) sizes.push(s); };
  for (const raw of lines(text)) {
    const line = toAscii(plain(raw));
    if (hasContact(line)) continue;
    if (/free\s*size|ফ্রি\s*সাইজ/iu.test(line)) add('Free Size');
    const letters = line.match(/(?<![A-Za-z0-9])(?:XXS|XS|XXXL|XXL|XL|[2-5]XL|S|M|L)(?![A-Za-z0-9])/g) || [];
    // A single capital M or L can be an initial; it counts only on a size line or with another size beside it.
    if (SIZE_WORDS.test(line) || letters.length >= 2) {
      for (const s of LETTER_SIZES) if (letters.includes(s)) add(s);
    }
    if (!SIZE_WORDS.test(line)) continue;
    const after = line.split(SIZE_WORDS).slice(1).join(' ');
    for (const [bn, en] of [...BN_SIZES].sort((a, b) => b[0].length - a[0].length)) {
      if (new RegExp(`(?<![\\p{L}\\p{M}])${bn}(?![\\p{L}\\p{M}])`, 'u').test(after)) add(en);
    }
    // Numbers on a size line: 28, 30, 32 or a range 28-36.
    const range = /(?<!\d)([1-5]\d)\s*(?:-|–|to|থেকে)\s*([1-5]\d)(?!\d)/u.exec(after);
    if (range && !new RegExp(MONEY_AFTER.source, 'iu').test(after)) {
      const [a, b] = [Number(range[1]), Number(range[2])];
      const step = a % 2 === 0 && b % 2 === 0 ? 2 : 1;
      if (b > a && (b - a) / step <= 14) for (let n = a; n <= b; n += step) add(String(n));
    } else {
      for (const n of after.match(/(?<![\d.])([1-5]\d)(?![\d.])/g) || []) add(n);
    }
  }
  return sizes;
}

const COLOUR_WORDS = /(?:colou?rs?|কালার|কালারঃ|রং|রঙ|রংঃ|রঙঃ)/iu;
function readColours(text) {
  const colours = [];
  for (const raw of lines(text)) {
    const line = plain(raw);
    if (!COLOUR_WORDS.test(line) || hasContact(line) || NOT_PRICE_WORDS.test(line)) continue;
    const after = line.split(COLOUR_WORDS).slice(1).join(' ').replace(/^[\s:=：\-–]+/, '');
    for (const part of after.split(/[,،/|।+&;]|\s+(?:and|ও|এবং)\s+/u)) {
      const name = part.replace(/^[\s:=\-–.]+|[\s:=\-–.]+$/g, '').trim();
      if (name.length >= 2 && name.length <= 30 && !/\d{2,}/.test(toAscii(name)) && !colours.some((c) => c.toLowerCase() === name.toLowerCase())) colours.push(name);
      if (colours.length >= 12) break;
    }
  }
  return colours;
}

const isInfoLine = (line) => SIZE_WORDS.test(line) || COLOUR_WORDS.test(line) || NOT_PRICE_WORDS.test(line) || priceCandidates(line).length > 0;
function readName(text) {
  for (const raw of lines(text)) {
    const line = plain(raw).replace(/^[\s:=\-–.]+/, '');
    if (line.length < 3 || hasContact(line) || isUrlLine(line) || isInfoLine(line)) continue;
    if ((line.match(/[\p{L}]/gu) || []).length < 3) continue;
    return line.slice(0, 120);
  }
  return '';
}
/** The post without hashtags, contact lines or links, ready for the product description. */
function readDescription(text) {
  return lines(text).map((l) => brain.stripPii(l)).filter((l) => !hasContact(l) && !isUrlLine(l) && !/\[(?:ফোন|ইমেইল)\]/.test(l))
    .map((l) => l.replace(/#[\p{L}\p{M}\p{N}_]+/gu, '').trim()).filter(Boolean).join('\n').slice(0, 4000);
}

/** Everything the post says plainly, without AI. */
function readPost(text) {
  const { price, oldPrice } = readPrices(text);
  const name = readName(text);
  return { name, nameEn: /^[\x20-\x7E]+$/.test(name) && /[A-Za-z]/.test(name) ? name : '', price, oldPrice, sizes: readSizes(text), colours: readColours(text), description: readDescription(text) };
}

// ── AI help (the admin's Gemini key) ──
const AI_SYSTEM = [
  'You read one Facebook post by a shop in Bangladesh and describe the product it sells.',
  'Answer with JSON only, no other text: {"is_product":true|false,"name":"","name_en":"","price":0,"old_price":0,"sizes":[],"colors":[]}.',
  'name: a short product name in the language of the post (max 80 characters). name_en: the same name in English for a web address (max 80 characters).',
  'price: the price the customer pays now, in taka, as written in the post. old_price: the higher earlier or regular price if the post gives one, else 0.',
  'Never invent: use 0 or [] when the post does not say. A delivery charge is not a price. Do not include phone numbers, links or names of people.',
].join('\n');

function parseAiJson(raw) {
  const text = String(raw || '').replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const start = text.indexOf('{'); const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { const v = JSON.parse(text.slice(start, end + 1)); return v && typeof v === 'object' ? v : null; } catch (_e) { return null; }
}

/** Numbers written in the post, so the AI's price can be checked against them. */
function numbersIn(text) {
  return new Set((toAscii(brain.stripPii(text)).replace(/,/g, '').match(/\d+(?:\.\d+)?/g) || []).map((n) => Math.round(Number(n))));
}
const inText = (text, word) => {
  const t = clean(text).toLowerCase(); const w = clean(word).toLowerCase().trim();
  return w.length > 0 && t.includes(w);
};
const safeName = (value) => {
  const v = plain(String(value || '')).slice(0, 120);
  return v.length >= 2 && !hasContact(v) && !isUrlLine(v) ? v : '';
};

/** Rules first; the AI fills gaps and gives better names, but its facts must be in the post. */
function mergeAi(rules, ai, text) {
  if (!ai) return { ...rules, readBy: 'rules' };
  const nums = numbersIn(text);
  const price = Number(ai.price) > 0 && nums.has(Math.round(Number(ai.price))) ? toTaka(ai.price) : null;
  const oldPrice = Number(ai.old_price) > 0 && nums.has(Math.round(Number(ai.old_price))) ? toTaka(ai.old_price) : null;
  const pick = (list) => (Array.isArray(list) ? list : []).map((x) => plain(String(x || '')).slice(0, 30)).filter((x) => x && inText(text, x) && !hasContact(x));
  const sizes = [...new Set([...rules.sizes, ...pick(ai.sizes).map((s) => (/^(?:xxs|xs|s|m|l|xl|xxl|xxxl|[2-5]xl)$/i.test(s) ? s.toUpperCase() : s))])].slice(0, 15);
  const colours = []; for (const c of [...rules.colours, ...pick(ai.colors)]) if (!colours.some((x) => x.toLowerCase() === c.toLowerCase())) colours.push(c);
  const finalPrice = price ?? rules.price;
  const finalOld = oldPrice && finalPrice && oldPrice > finalPrice ? oldPrice : rules.oldPrice && finalPrice && rules.oldPrice > finalPrice ? rules.oldPrice : null;
  const nameEn = safeName(ai.name_en);
  return {
    ...rules,
    name: safeName(ai.name) || rules.name,
    nameEn: /^[\x20-\x7E]+$/.test(nameEn) && /[A-Za-z]/.test(nameEn) ? nameEn : rules.nameEn,
    price: finalPrice, oldPrice: finalOld, sizes, colours: colours.slice(0, 12),
    notProduct: ai.is_product === false,
    readBy: 'ai',
  };
}

async function askAi(text, d) {
  const ai = d.ai;
  if (!ai) return null;
  const settings = await d.getSettings();
  const config = ai.readConfig(settings);
  if (!config.enabled || !config.apiKey || !ai.takeDailySlot(config.dailyLimit)) return null;
  try {
    // Phone numbers and emails never leave the server.
    const raw = await ai.callGemini({ config, system: AI_SYSTEM, question: brain.stripPii(text).slice(0, 3000), fetchImpl: d.aiFetch });
    return parseAiJson(raw);
  } catch (error) {
    logger.warn('Post import AI read failed', { problem: String(error.message || '').slice(0, 120) });
    return null;
  }
}

// ── Photos ──
const IMAGE_TYPES = new Map([['image/jpeg', '.jpg'], ['image/jpg', '.jpg'], ['image/png', '.png'], ['image/webp', '.webp']]);
function rasterKind(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return '.png';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return '.webp';
  return '';
}

/**
 * Saves one Facebook photo the way an upload is saved. Returns '/uploads/custom/<file>' or ''.
 * Only https addresses on Facebook's picture servers; no redirects; at most 8 MB; must be a real JPEG, PNG or WebP.
 */
async function savePhoto(src, d) {
  const url = d.graph.photoUrl(src);
  if (!url) return '';
  try {
    const response = await d.fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(PHOTO_TIMEOUT_MS) });
    if (!response.ok) return '';
    const type = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!IMAGE_TYPES.has(type)) return '';
    if (Number(response.headers.get('content-length') || 0) > MAX_PHOTO_BYTES) return '';
    const chunks = []; let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > MAX_PHOTO_BYTES) return '';
      chunks.push(Buffer.from(chunk));
    }
    const buf = Buffer.concat(chunks);
    const ext = rasterKind(buf);
    if (!ext) return '';
    const dir = d.uploadDir();
    const name = `${Date.now()}-fb${crypto.randomBytes(6).toString('hex')}${ext}`;
    const file = path.join(dir, name);
    await fs.promises.writeFile(file, buf, { flag: 'wx' });
    await Promise.resolve(d.optimize(file)).catch(() => {});
    return `/uploads/custom/${name}`;
  } catch (error) {
    logger.warn('Post import photo failed', { problem: String(error.name || 'error').slice(0, 40) });
    return '';
  }
}

// ── The run ──
function defaultDeps() {
  const { env } = require('../../config/env');
  const upload = require('../../middleware/upload');
  return {
    repo: require('../../repositories/sellerAiRepository'),
    graph: require('./graph'),
    ai: require('../storeAssistantService'),
    meta: env.meta,
    origin: env.appUrl,
    getSettings: () => require('../../repositories/settingsRepository').getAllSettings(),
    fetchImpl: fetch,
    uploadDir: () => upload.resolveUploadBase(),
    optimize: (file) => require('../../utils/imageOptimizer').optimizeImageFile(file),
  };
}
const withDeps = (deps) => ({ ...defaultDeps(), ...deps });
const secretFor = (employee, d) => (employee.connect_method === 'own_app' ? employee.appSecret || '' : d.meta.appSecret);
const siteHost = (origin) => { try { return new URL(String(origin || '')).hostname.replace(/^www\./, ''); } catch (_e) { return ''; } };

/** True when the post is one the AI Manager made from a website product (it carries our product link). */
function isOurProductPost(post, host) {
  if (!host) return false;
  const t = String(post.message || '').toLowerCase();
  return t.includes(`${host}/product/`) || t.includes(`www.${host}/product/`);
}

/**
 * Reads the Page's newest posts and saves new drafts. Returns a summary:
 * { made, skipped: { mine, before, noPrice, noPhoto, notProduct }, problem }.
 */
/** `since` (a Date) makes it the automatic run: only posts made after it are read, the rest are left for the button. */
async function importFromPage(vendorId, deps = {}, { since = null } = {}) {
  const d = withDeps(deps);
  const auto = since instanceof Date && !Number.isNaN(since.getTime());
  const result = { made: 0, skipped: { mine: 0, before: 0, noPrice: 0, noPhoto: 0, notProduct: 0, older: 0 }, more: false, problem: '', auto };
  const employee = await d.repo.getWorkingEmployee(vendorId);
  if (!employee || employee.connection_status !== 'connected' || !employee.token) return { ...result, problem: 'not-connected' };
  if (!(await d.repo.startImport(vendorId, STALE_RUN_MINUTES))) return { ...result, problem: 'busy' };
  try {
    const posts = await d.graph.productPosts({ pageId: employee.page_id, token: employee.token, appSecret: secretFor(employee, d), fetchImpl: d.fetchImpl });
    const ids = posts.map((p) => p.id);
    const [botPosts, seen] = await Promise.all([d.repo.botPostIds(vendorId, ids), d.repo.importedPostIds(vendorId, ids)]);
    const host = siteHost(d.origin);
    for (const post of posts) {
      if (auto) {
        const at = new Date(String(post.created_time || '').replace(/\+0000$/, 'Z'));
        if (Number.isNaN(at.getTime()) || at <= since) { result.skipped.older += 1; continue; }
      }
      if (botPosts.has(post.id) || isOurProductPost(post, host)) { result.skipped.mine += 1; continue; }
      if (seen.has(post.id)) { result.skipped.before += 1; continue; }
      if (!post.photos.length) { result.skipped.noPhoto += 1; continue; }
      if (result.made >= MAX_NEW_PER_RUN) { result.more = true; continue; }
      const rules = readPost(post.message);
      const draft = mergeAi(rules, await askAi(post.message, d), post.message);
      if (draft.notProduct && !rules.price) { result.skipped.notProduct += 1; continue; }
      if (!draft.price) { result.skipped.noPrice += 1; continue; }
      const photos = [];
      for (const src of post.photos.slice(0, MAX_PHOTOS)) { const saved = await savePhoto(src, d); if (saved) photos.push(saved); }
      if (!photos.length) { result.skipped.noPhoto += 1; continue; }
      const saved = await d.repo.saveImport(vendorId, {
        fbPostId: post.id, postText: brain.stripPii(post.message).slice(0, 5000), postUrl: post.permalink_url, postedAt: post.created_time,
        draft: { name: draft.name, name_en: draft.nameEn, price: draft.price, old_price: draft.oldPrice, sizes: draft.sizes, colours: draft.colours, description: draft.description },
        photos, readBy: draft.readBy,
      });
      if (saved) result.made += 1; else result.skipped.before += 1;
    }
    // An automatic check that found nothing new keeps the seller's last result on screen.
    await d.repo.finishImport(vendorId, 'done', auto && !result.made ? undefined : result);
    return result;
  } catch (error) {
    if (error.tokenBroken) await Promise.resolve(d.repo.markBroken(vendorId)).catch(() => {});
    const problem = error.safe ? error.message : 'unexpected';
    logger.warn('Post import failed', { vendorId, problem });
    await Promise.resolve(d.repo.finishImport(vendorId, 'failed', { ...result, problem })).catch(() => {});
    return { ...result, problem };
  }
}

/** The values the product form opens with for one draft. Stock and category stay empty for the seller. */
function formDraft(item) {
  const draft = item.draft || {};
  const sizes = Array.isArray(draft.sizes) ? draft.sizes : [];
  const colours = Array.isArray(draft.colours) ? draft.colours : [];
  const rows = [];
  if (sizes.length || colours.length) {
    for (const size of sizes.length ? sizes : ['']) for (const colour of colours.length ? colours : ['']) if (rows.length < 30) rows.push({ size, colour });
  }
  return {
    name: draft.name || '', name_en: draft.name_en || '', new_price: draft.price ? String(draft.price) : '', old_price: draft.old_price ? String(draft.old_price) : '',
    description: draft.description || '', stock: '', category_id: '',
    sell_mode: rows.length ? 'options' : 'single',
    variant_size: rows.map((r) => r.size), variant_color: rows.map((r) => r.colour), variant_price: rows.map(() => ''), variant_stock: rows.map(() => ''),
  };
}

module.exports = { readPost, readPrices, readSizes, readColours, readName, readDescription, mergeAi, parseAiJson, savePhoto, importFromPage, isOurProductPost, formDraft, MAX_NEW_PER_RUN, MAX_PHOTOS, AI_SYSTEM };
