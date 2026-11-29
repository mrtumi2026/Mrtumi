'use strict';

/**
 * Turns a raw audit_logs row into words a shop owner can read. The stored row is
 * never changed; the original action code is still shown beside the words.
 */
const EXACT = {
  'admin.login.succeeded': 'অ্যাডমিন লগইন হয়েছে',
  'admin.login.failed': 'অ্যাডমিন লগইন ব্যর্থ হয়েছে',
  'admin.logout': 'অ্যাডমিন লগআউট',
  'admin.password.changed': 'অ্যাডমিন পাসওয়ার্ড বদলানো হয়েছে',
  'admin.settings.updated': 'সাইটের সেটিংস বদলানো হয়েছে',
  'admin.legacy.reports.export': 'রিপোর্ট ডাউনলোড করা হয়েছে',
  'admin.payment.approve': 'ম্যানুয়াল পেমেন্ট অনুমোদন',
  'admin.payment.reject': 'ম্যানুয়াল পেমেন্ট বাতিল',
  'checkout.order.created': 'নতুন অর্ডার এসেছে',
  'order.cod_payment_confirmed': 'ক্যাশ অন ডেলিভারির টাকা পাওয়া নিশ্চিত',
  'order.pos.created': 'দোকান (POS) অর্ডার তৈরি',
  'customer.account.auto_created': 'অর্ডারের সময় কাস্টমার অ্যাকাউন্ট নিজে তৈরি হয়েছে',
  'customer.wallet.admin_credit': 'কাস্টমারের ওয়ালেটে টাকা যোগ',
  'refund.paid_to_wallet': 'রিফান্ড ওয়ালেটে দেওয়া হয়েছে',
  'return.partner_reversal': 'রিটার্নের কারণে ভেন্ডর/রিসেলার হিসাব ফেরত',
  'partner_due.recovered': 'ভেন্ডর/রিসেলারের বকেয়া আদায়',
  'admin.first_super_admin.created': 'প্রথম সুপার অ্যাডমিন তৈরি হয়েছে',
  'privacy.consent.option_updated': 'সম্মতির অপশন বদলানো হয়েছে',
  'product.vendor.approve': 'ভেন্ডর পণ্য অনুমোদন',
  'product.vendor.reject': 'ভেন্ডর পণ্য বাতিল',
  'vendor.private_data.viewed': 'ভেন্ডরের গোপন তথ্য দেখা হয়েছে',
};

const AREAS = {
  catalog: 'পণ্য ক্যাটালগ', communications: 'এসএমএস/ইমেইল', content: 'কনটেন্ট', customers: 'কাস্টমার', delivery: 'ডেলিভারি', error_logs: 'এরর লগ',
  finance: 'হিসাব', hr: 'কর্মী', integrations: 'API সংযোগ', orders: 'অর্ডার', resellers: 'রিসেলার', returns: 'রিটার্ন', settings: 'সেটিংস',
  test_data: 'টেস্ট ডাটা', vendors: 'ভেন্ডর', reports: 'রিপোর্ট',
};

const NOUNS = {
  account: 'অ্যাকাউন্ট', address: 'ঠিকানা', adjustment: 'সমন্বয়', admin: 'অ্যাডমিন', affiliate: 'অ্যাফিলিয়েট', api: 'API', application: 'আবেদন',
  attendances: 'হাজিরা', catalog: '', blog: 'ব্লগ', bonuses: 'বোনাস', brands: 'ব্র্যান্ড', campaign: 'ক্যাম্পেইন', categories: 'ক্যাটাগরি', category: 'ক্যাটাগরি',
  checkout: 'চেকআউট', childcategories: 'চাইল্ড ক্যাটাগরি', 'clear-cache': 'ক্যাশ', colors: 'রং', commission: 'কমিশন', complaint: 'অভিযোগ',
  consent: 'সম্মতি', contact_message: 'যোগাযোগ বার্তা', correction: 'সংশোধন', coupon: 'কুপন', courier: 'কুরিয়ার', customer: 'কাস্টমার', d7: 'রিটার্ন',
  'delivery-boys': 'ডেলিভারি কর্মী', 'delivery-withdrawals': 'ডেলিভারি কর্মীর উত্তোলন', deposit: 'ডিপোজিট', divisions: 'ডেলিভারি এলাকা',
  employee: 'কর্মী', 'error-log': 'এরর লগ', expenses: 'খরচ', features: 'ফিচার', fund: 'ফান্ড', group: 'গ্রুপ', hr: '', ip_block: 'IP ব্লক',
  item: 'আইটেম', leaves: 'ছুটি', 'newsletter-subscribers': 'নিউজলেটার গ্রাহক', onboarding: 'নিবন্ধন', option: 'অপশন', order: 'অর্ডার',
  own_order: 'নিজস্ব অর্ডার', page: 'পেজ', password: 'পাসওয়ার্ড', payment: 'পেমেন্ট', payment_gateway: 'পেমেন্ট পদ্ধতি', payout: 'টাকা তোলার তথ্য',
  permissions: 'অনুমতি', phone: 'ফোন', policy: 'নীতি', privacy: 'গোপনীয়তা', product: 'পণ্য', product_eligibility: 'পণ্যের যোগ্যতা',
  profile: 'প্রোফাইল', purchase: 'ক্রয়', record: 'রেকর্ড', recovery: 'রিকভারি', recovery_link: 'রিকভারি লিংক', referral: 'রেফারেল', refund: 'রিফান্ড',
  request: 'অনুরোধ', reseller: 'রিসেলার', reseller_commerce: 'রিসেলার', 'reseller-deposits': 'রিসেলার ডিপোজিট', 'reseller-tx': 'রিসেলার লেনদেন',
  retention: 'তথ্য রাখার মেয়াদ', return: 'রিটার্ন', return_category: 'রিটার্ন ক্যাটাগরি', review: 'রিভিউ', role: 'রোল', salaries: 'বেতন',
  settings: 'সেটিংস', settlement: 'সেটেলমেন্ট', settlements: 'সেটেলমেন্ট', sizes: 'সাইজ', 'social-media': 'সোশ্যাল মিডিয়া', staff: 'স্টাফ',
  status: 'অবস্থা', status_definition: 'অর্ডার স্ট্যাটাস', subcategories: 'সাব-ক্যাটাগরি', supplier: 'সরবরাহকারী', test_data: 'টেস্ট ডাটা',
  trust_level: 'বিশ্বাসের স্তর', trust_subscription: 'Trusted সাবস্ক্রিপশন', trust_package: 'Trusted প্যাকেজ', paid_by_hand: 'হাতে ফেরত', requested: 'আবেদন', revoked: 'বন্ধ', expired: 'মেয়াদ শেষ', vendor: 'ভেন্ডর', wallet: 'ওয়ালেট', withdrawal: 'টাকা উত্তোলন', earning: 'আয়', cleanup: 'পরিষ্কার',
};

const VERBS = {
  accepted: 'গ্রহণ করা হয়েছে', activated: 'চালু করা হয়েছে', admin_verified: 'অ্যাডমিন যাচাই করেছেন', anonymized: 'তথ্য মুছে বেনামী করা হয়েছে',
  applied: 'প্রয়োগ হয়েছে', approve: 'অনুমোদন', approved: 'অনুমোদিত', assigned: 'ঠিক করা হয়েছে', auto_created: 'নিজে তৈরি হয়েছে', booked: 'বুক হয়েছে',
  cancelled: 'বাতিল', captured: 'রেকর্ড হয়েছে', changed: 'বদলানো হয়েছে', claimed_without_order: 'গ্রাহক নিজের করে নিয়েছেন', completed: 'সম্পন্ন',
  confirmed: 'নিশ্চিত', consent_captured: 'সম্মতি নেওয়া হয়েছে', consent_withdrawn: 'সম্মতি তুলে নেওয়া হয়েছে', contacted: 'যোগাযোগ করা হয়েছে',
  create: 'তৈরি', created: 'তৈরি হয়েছে', deactivate: 'বন্ধ', deactivated: 'বন্ধ করা হয়েছে', delete: 'মুছে ফেলা', deleted: 'মুছে ফেলা হয়েছে',
  delivered: 'ডেলিভারি হয়েছে', draft_created: 'খসড়া তৈরি', draft_updated: 'খসড়া বদল', failed: 'ব্যর্থ', first_super_admin: 'প্রথম সুপার অ্যাডমিন',
  granted: 'দেওয়া হয়েছে', held: 'আটকে রাখা হয়েছে', issued: 'পাঠানো হয়েছে', legal_review_recorded: 'আইনি পর্যালোচনা রেকর্ড',
  mode_updated: 'ধরন বদল', notice_captured: 'নোটিশ রেকর্ড', order_linked: 'অর্ডার যুক্ত করা হয়েছে', otp_issued: 'কোড পাঠানো হয়েছে',
  password_set_after_order: 'অর্ডারের পর পাসওয়ার্ড দেওয়া হয়েছে', payment_confirmed: 'পেমেন্ট নিশ্চিত', permissions_updated: 'অনুমতি বদল',
  processing: 'প্রস্তুত হচ্ছে', published: 'প্রকাশ করা হয়েছে', receive: 'মাল গ্রহণ', recovered: 'ফিরে পাওয়া গেছে', recovery_link_created: 'রিকভারি লিংক তৈরি',
  registered: 'নিবন্ধন করেছেন', reject: 'বাতিল', rejected: 'বাতিল করা হয়েছে', released: 'ছাড় করা হয়েছে', removed: 'সরানো হয়েছে',
  requested: 'অনুরোধ করা হয়েছে', resubmitted: 'আবার জমা', return_requested: 'রিটার্ন চাওয়া হয়েছে', returned: 'ফেরত এসেছে', reverse: 'উল্টানো',
  role_permissions_updated: 'অনুমতি বদল', shipped: 'পাঠানো হয়েছে', started: 'শুরু', status: 'চালু/বন্ধ', submitted: 'জমা দেওয়া হয়েছে', toggle: 'চালু/বন্ধ',
  unknown: 'ফলাফল অজানা', under_review: 'যাচাই চলছে', update: 'বদল', updated: 'বদলানো হয়েছে', verified: 'যাচাই হয়েছে', viewed: 'দেখা হয়েছে',
  withdrawn_after_review: 'পর্যালোচনার পর তুলে নেওয়া', mark: 'চিহ্নিত', marked: 'চিহ্নিত করা হয়েছে', payment_gateway: 'পেমেন্ট পদ্ধতি',
};

const ACTORS = { admin: 'অ্যাডমিন', staff: 'স্টাফ', user: 'অ্যাডমিন', customer: 'কাস্টমার', vendor: 'ভেন্ডর', reseller: 'রিসেলার', affiliate: 'অ্যাফিলিয়েট', system: 'সিস্টেম', guest: 'অতিথি' };

const ENTITIES = { ...NOUNS, admin_report: 'রিপোর্ট', incomplete_order: 'অসম্পূর্ণ অর্ডার', settings: 'সেটিংস', admin_route: 'অ্যাডমিন পেজ', admin_module: 'তালিকার রেকর্ড', user: 'স্টাফ', reseller_transaction: 'রিসেলার লেনদেন', test_data_group: 'টেস্ট ডাটা গ্রুপ' };

const FIELDS = {
  status: 'অবস্থা', approval_status: 'অনুমোদন', reason: 'কারণ', amountPaisa: 'টাকা', amount_paisa: 'টাকা', discountValue: 'ছাড়', discountType: 'ছাড়ের ধরন',
  minPurchasePaisa: 'সর্বনিম্ন কেনাকাটা', expiresAt: 'মেয়াদ শেষ', code: 'কোড', active: 'চালু', keys: 'বদলানো সেটিংস', method: 'পদ্ধতি', path: 'পেজ',
  permission: 'অনুমতি', type: 'ধরন', verified: 'যাচাইকৃত', name: 'নাম', title: 'শিরোনাম', phone: 'ফোন', note: 'নোট', label: 'নাম', description: 'বিবরণ',
};

const SECRET = /pass|secret|token|credential|api_?key|otp|signature|cookie|session|pii|nid/i;
const HIDDEN = new Set(['requestKey', 'request_key', 'idempotencyKey']);

const has = (map, key) => Object.prototype.hasOwnProperty.call(map, key);

function words(code) {
  const parts = code.split('.');
  const verb = parts.length > 1 ? parts.pop() : '';
  if (verb && !has(VERBS, verb)) return null;
  const nouns = parts.filter((part, index) => !(index === 0 && part === 'admin' && parts.length > 1));
  if (!nouns.every((part) => has(NOUNS, part))) return null;
  const subject = nouns.map((part) => NOUNS[part]).filter((word, index, all) => word && all.indexOf(word) === index).join(' ');
  return [subject, verb ? VERBS[verb] : ''].filter(Boolean).join(' — ');
}

function describeAction(action) {
  const code = String(action || '');
  if (has(EXACT, code)) return EXACT[code];
  let match = code.match(/^admin\.legacy\.([a-z_]+)\./);
  if (match) return `অ্যাডমিন প্যানেলে পরিবর্তন — ${AREAS[match[1]] || match[1]}`;
  match = code.match(/^admin\.module\.\/admin\/(.+?)(?:\/(create|update|delete|approve|reject|reverse|toggle))?(?:\/:id)?$/);
  if (match) {
    const last = match[1].split('/').pop();
    return [NOUNS[last] || last, match[2] ? VERBS[match[2]] : ''].filter(Boolean).join(' — ');
  }
  match = code.match(/^order\.status\.([a-z_]+)$/);
  if (match) return `অর্ডারের অবস্থা — ${VERBS[match[1]] || match[1]}`;
  return words(code) || code;
}

function parse(json) {
  if (!json) return {};
  try {
    const value = JSON.parse(json);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function show(key, value) {
  if (SECRET.test(key)) return '••••';
  if (value === null || value === undefined || value === '') return '—';
  if (/paisa$/i.test(key) && Number.isFinite(Number(value))) return `৳${Number(value) / 100}`;
  if (typeof value === 'boolean') return value ? 'হ্যাঁ' : 'না';
  const text = typeof value === 'object'
    ? JSON.stringify(value, (inner, entry) => (inner && SECRET.test(inner) ? '••••' : entry))
    : String(value);
  return text.length > 160 ? `${text.slice(0, 160)}…` : text;
}

/** One short line per changed value: "অবস্থা: pending → confirmed". */
function describeChanges(beforeJson, afterJson) {
  const before = parse(beforeJson);
  const after = parse(afterJson);
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((key) => !HIDDEN.has(key));
  const lines = [];
  for (const key of keys) {
    const label = FIELDS[key] || key;
    const isDiscount = key === 'discountValue';
    const name = isDiscount ? 'discount' : key;
    if (has(before, key) && has(after, key)) {
      if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) lines.push(`${label}: ${show(name, before[key])} → ${show(name, after[key])}`);
    } else {
      lines.push(`${label}: ${show(name, has(after, key) ? after[key] : before[key])}`);
    }
  }
  return lines;
}

function describeRow(row) {
  return {
    ...row,
    actionText: describeAction(row.action),
    actorText: `${ACTORS[row.actor_type] || row.actor_type}${row.actor_name ? ` — ${row.actor_name}` : row.actor_id ? ` #${row.actor_id}` : ''}`,
    entityText: `${ENTITIES[row.entity_type] || row.entity_type || ''}${row.entity_id && row.entity_id !== '0' ? ` ${/^\d+$/.test(row.entity_id) ? '#' : ''}${row.entity_id}` : ''}`,
    changes: describeChanges(row.before_json, row.after_json),
  };
}

module.exports = { describeAction, describeChanges, describeRow };
