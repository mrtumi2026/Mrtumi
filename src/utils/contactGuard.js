'use strict';

/**
 * Keeps phone numbers, email addresses, links and "contact me outside the site" wording out of
 * text that other people can read. It runs on the server, so it cannot be skipped from a browser.
 * It cannot read text inside pictures, and no text filter catches every possible trick.
 */
const { ValidationError } = require('./errors');

// Invisible format characters, including zero-width ones.
const ZERO_WIDTH = /\p{Cf}/gu;
const DIGIT_BLOCKS = [0x09e6, 0x0660, 0x06f0, 0x0966];

function normalize(value) {
  let text = String(value ?? '').normalize('NFKC').replace(ZERO_WIDTH, '').toLowerCase();
  text = text.replace(/\p{Nd}/gu, (d) => {
    const code = d.codePointAt(0);
    const base = DIGIT_BLOCKS.find((start) => code >= start && code <= start + 9);
    return base === undefined ? d : String(code - base);
  });
  // The letter o typed in place of zero: "o17..." or "1o2".
  return text.replace(/(?<![a-z])o(?=[\s.\-]*\d)|(?<=\d)o(?![a-z])/g, '0');
}

const NUMBER_WORDS = new Map(Object.entries({
  zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
  shunno: '0', sunno: '0', ek: '1', dui: '2', tin: '3', char: '4', pach: '5', panch: '5', choy: '6', chhoy: '6', sat: '7', saat: '7', aat: '8', noy: '9',
  শূন্য: '0', শুন্য: '0', জিরো: '0', এক: '1', ওয়ান: '1', দুই: '2', টু: '2', তিন: '3', থ্রি: '3', চার: '4', ফোর: '4', পাঁচ: '5', পাচ: '5', ফাইভ: '5', ছয়: '6', সিক্স: '6', সাত: '7', সেভেন: '7', আট: '8', এইট: '8', নয়: '9', নাইন: '9',
}).map(([word, digit]) => [word.normalize('NFKC'), digit]));
const MOBILE = /(?:880|0)1[3-9]\d{8}/;

// Digits written together or broken up with spaces and symbols.
function hasPhoneNumber(text) {
  const runs = text.match(/\d(?:[^\p{L}\p{N}]{0,6}\d)*/gu) || [];
  for (const run of runs) {
    const digits = run.replace(/\D/g, '');
    if (MOBILE.test(digits) || /^1[3-9]\d{8}$/.test(digits)) return true;
  }
  // Nine or more digits typed as one block: landline or foreign numbers.
  if (/(?<!\d)\d{9,}(?!\d)/.test(text)) return true;
  // The same number written partly or wholly in words.
  let digits = '';
  let words = 0;
  for (const token of text.match(/[\p{L}\p{M}]+|\d+/gu) || []) {
    if (/^\d+$/.test(token)) digits += token;
    else if (NUMBER_WORDS.has(token)) { digits += NUMBER_WORDS.get(token); words += 1; }
    else if (token === 'double' || token === 'ডাবল') continue;
    else { digits = ''; words = 0; continue; }
    if (words >= 4 && digits.length >= 7) return true;
    if (words >= 1 && MOBILE.test(digits)) return true;
  }
  return false;
}

const EMAIL = /[a-z0-9._%+-]+\s*(?:@|\(\s*at\s*\)|\[\s*at\s*\])\s*[a-z0-9-]+\s*(?:\.|\(\s*dot\s*\)|\[\s*dot\s*\]|\sdot\s)\s*[a-z]{2,}/u;
const HANDLE = /(?:^|[\s(:])@[a-z0-9_.]{3,}/u;
const LINK = /https?\s*:|www\s*\.|\b[a-z0-9-]{2,}(?:\.|\s\.\s?)(?:com|net|org|info|xyz|shop|store|online|site|link|app|page)\b|\b[a-z0-9-]{2,}\.\s(?:com|xyz)\b|\b[a-z0-9-]{2,}\.(?:bd|me|io|co|ly|gl)\b|\bt\.me\b|\b[a-z0-9-]{2,}\s+(?:dot|\[\.\])\s*com\b|ডট\s*কম/u;

const edge = (words) => new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])(?:${words})(?![\\p{L}\\p{M}\\p{N}])`, 'u');
const CONTACT_WORDS = [
  // Names of messaging services, wherever they appear.
  /whats\s*app|watsapp|telegram|messenger|facebook|instagram|viber|হোয়াটস\s*অ্যাপ|হোয়াটস\s*এপ|হোয়াটসঅ্যাপ|ওয়াটস\s*অ্যাপ|টেলিগ্রাম|মেসেঞ্জার|ফেসবুক|ইনস্টাগ্রাম|ভাইবার|ইনবক্স/u,
  edge('imo|ইমো|fb|এফবি|inbox|dm me|call me|text me|knock me|my number|phone number|mobile number|contact me|contact us|jogajog'),
  // Whole words at the start, so "সকল দিন" (all days) is not read as "কল দিন" (give a call).
  /(?<![\p{L}\p{M}])(?:(?:ফোন|কল)\s*(?:করুন|করবেন|করো|দিন|দিবেন|দেন|দাও)|যোগাযোগ\s*(?:করুন|করবেন|করো)|(?:আমার|আমাদের)\s*(?:ফোন\s*|মোবাইল\s*)?(?:নম্বর|নাম্বার)|(?:নম্বর|নাম্বার)\s*(?:দিন|দেন|দাও|নিন)|নক\s*(?:করুন|দিন))/u,
].map((pattern) => new RegExp(pattern.source.normalize('NFKC'), pattern.flags));

const REASONS = Object.freeze({
  phone: { bn: 'ফোন নম্বর', en: 'a phone number' },
  email: { bn: 'ইমেইল বা আইডি', en: 'an email address or ID' },
  link: { bn: 'লিংক', en: 'a link' },
  contact: { bn: 'সরাসরি যোগাযোগের কথা', en: 'a request to make direct contact' },
});

/** What is not allowed and the words that caused it, or null. */
function findContactMatch(value) {
  const text = normalize(value);
  if (!text) return null;
  // A little of the surrounding text, so the writer can find the place in a long article.
  const around = (hit) => text.slice(Math.max(0, hit.index - 20), hit.index + hit[0].length + 20).replace(/\s+/g, ' ').trim();
  const first = (patterns) => { for (const pattern of patterns) { const hit = pattern.exec(text); if (hit) return hit; } return null; };
  if (hasPhoneNumber(text)) return { reason: 'phone', words: '', near: '' };
  for (const [reason, patterns] of [['email', [EMAIL, HANDLE]], ['link', [LINK]], ['contact', CONTACT_WORDS]]) {
    const hit = first(patterns);
    if (hit) return { reason, words: hit[0].replace(/\s+/g, ' ').trim(), near: around(hit) };
  }
  return null;
}

/** The reason the text is not allowed, or an empty string. */
function findContactInfo(value) {
  return findContactMatch(value)?.reason || '';
}

class ContactBlockedError extends ValidationError {
  constructor(reason, match = null) {
    const label = REASONS[reason];
    const bnWhere = match?.words ? ` সমস্যার শব্দ: “${match.words}” (এই অংশে: …${match.near}…)।` : '';
    const enWhere = match?.words ? ` The words: "${match.words}" (here: ...${match.near}...).` : '';
    super(`${label.bn} লেখা যাবে না।${bnWhere} ক্রেতা ও বিক্রেতার সরাসরি যোগাযোগের কোনো তথ্য দেওয়া নিষেধ। অংশটি বাদ দিয়ে আবার চেষ্টা করুন।`);
    this.contactReason = reason;
    this.messageEn = `You cannot write ${label.en}.${enWhere} Sharing anything that lets buyers and sellers contact each other directly is not allowed. Remove it and try again.`;
  }
}

module.exports = { findContactInfo, findContactMatch, ContactBlockedError, REASONS, normalize };
