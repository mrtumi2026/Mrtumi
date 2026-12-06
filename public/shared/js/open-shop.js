(function () {
  'use strict';
  var REGISTER_URL = '/vendor/register';
  var I = {
    cloth:'<rect x="10" y="14" width="44" height="12" rx="3" fill="#15803d"/><rect x="10" y="28" width="44" height="12" rx="3" fill="#16a34a" opacity=".75"/><rect x="10" y="42" width="44" height="10" rx="3" fill="#e85d04" opacity=".8"/><path d="M14 20h36M14 34h36" stroke="#fff" stroke-width="2" stroke-dasharray="3 3"/>',
    shirt:'<path d="M22 10l-12 8 6 10 6-3v29h20V25l6 3 6-10-12-8c-2 4-6 6-10 6s-8-2-10-6z" fill="#15803d"/><path d="M32 16v38" stroke="#fff" stroke-width="2" opacity=".6"/>',
    bag:'<path d="M24 24v-6a8 8 0 0116 0v6" fill="none" stroke="#2f3a3b" stroke-width="3"/><rect x="12" y="24" width="40" height="30" rx="5" fill="#e85d04"/><rect x="12" y="24" width="40" height="8" rx="4" fill="#000" opacity=".12"/>',
    shoe:'<path d="M6 42c0-8 4-18 10-18l6 8c6 2 14 4 22 6 6 1 12 4 12 8v4H6z" fill="#15803d"/><rect x="6" y="46" width="50" height="6" rx="3" fill="#2f3a3b"/><path d="M22 34l4-3M28 36l4-3" stroke="#fff" stroke-width="2"/>',
    phone:'<rect x="18" y="6" width="28" height="52" rx="6" fill="#2f3a3b"/><rect x="21" y="12" width="22" height="38" rx="2" fill="#16a34a"/><circle cx="32" cy="54" r="2" fill="#fff"/>',
    head:'<path d="M14 38v-6a18 18 0 0136 0v6" fill="none" stroke="#2f3a3b" stroke-width="4"/><rect x="9" y="34" width="12" height="18" rx="5" fill="#e85d04"/><rect x="43" y="34" width="12" height="18" rx="5" fill="#e85d04"/>',
    watch:'<rect x="25" y="4" width="14" height="56" rx="4" fill="#2f3a3b"/><circle cx="32" cy="32" r="14" fill="#15803d"/><circle cx="32" cy="32" r="10" fill="#fff"/><path d="M32 25v7l5 3" stroke="#2f3a3b" stroke-width="2.5" fill="none"/>',
    batt:'<rect x="12" y="16" width="34" height="32" rx="5" fill="#2f3a3b"/><rect x="46" y="26" width="6" height="12" rx="2" fill="#2f3a3b"/><path d="M31 21l-8 13h7l-3 10 9-14h-7z" fill="#f59e0b"/>',
    jar:'<rect x="20" y="10" width="24" height="9" rx="2" fill="#2f3a3b"/><rect x="16" y="19" width="32" height="36" rx="8" fill="#f59e0b"/><rect x="21" y="30" width="22" height="12" rx="2" fill="#fff" opacity=".85"/>',
    leaf:'<path d="M12 54C12 28 28 12 54 10c0 26-14 44-42 44z" fill="#16a34a"/><path d="M12 54L42 22" stroke="#fff" stroke-width="2.5"/>',
    bottle:'<rect x="27" y="6" width="10" height="8" rx="2" fill="#2f3a3b"/><path d="M26 14h12v6l4 6v28a4 4 0 01-4 4H26a4 4 0 01-4-4V26l4-6z" fill="#f59e0b"/><rect x="24" y="32" width="16" height="12" rx="2" fill="#fff" opacity=".85"/>',
    rice:'<path d="M16 20h32l4 34H12z" fill="#e7d8b0"/><rect x="16" y="14" width="32" height="8" rx="2" fill="#15803d"/><rect x="20" y="32" width="24" height="12" rx="2" fill="#15803d"/>',
    lip:'<rect x="22" y="34" width="20" height="22" rx="3" fill="#2f3a3b"/><rect x="24" y="28" width="16" height="7" rx="1" fill="#c9a227"/><path d="M26 28V16l12-8v20z" fill="#bd0f10"/>',
    soap:'<rect x="10" y="22" width="44" height="26" rx="12" fill="#16a34a"/><circle cx="20" cy="16" r="4" fill="none" stroke="#16a34a" stroke-width="2"/><circle cx="30" cy="11" r="3" fill="none" stroke="#16a34a" stroke-width="2"/><rect x="18" y="30" width="20" height="4" rx="2" fill="#fff" opacity=".7"/>',
    pot:'<rect x="20" y="16" width="24" height="7" rx="3" fill="#2f3a3b"/><path d="M14 23h36c0 20-7 32-18 32S14 43 14 23z" fill="#e85d04"/><path d="M18 34h28" stroke="#fff" stroke-width="2" stroke-dasharray="4 3"/>',
    pan:'<circle cx="28" cy="34" r="18" fill="#2f3a3b"/><circle cx="28" cy="34" r="13" fill="#475569"/><rect x="44" y="30" width="16" height="7" rx="3" fill="#e85d04"/>',
    box:'<path d="M8 22l24-12 24 12v24L32 58 8 46z" fill="#e3c08d"/><path d="M8 22l24 12 24-12M32 34v24" fill="none" stroke="#a8743a" stroke-width="2"/><path d="M20 16l24 12v8" fill="none" stroke="#15803d" stroke-width="4"/>',
    fish:'<path d="M6 32c10-14 30-16 42 0-12 16-32 14-42 0z" fill="#64748b"/><path d="M48 32l12-10v20z" fill="#475569"/><circle cx="18" cy="29" r="3" fill="#fff"/>',
    egg:'<ellipse cx="24" cy="36" rx="12" ry="16" fill="#f5e6cc"/><ellipse cx="42" cy="38" rx="11" ry="14" fill="#ead2a8"/>',
    apple:'<path d="M32 20c-8-6-22-2-22 14 0 14 10 24 16 24 3 0 4-2 6-2s3 2 6 2c6 0 16-10 16-24 0-16-14-20-22-14z" fill="#dc2626"/><path d="M32 20c0-6 3-11 8-13" stroke="#15803d" stroke-width="3" fill="none"/>',
    carrot:'<path d="M14 50L40 20l6 6z" fill="#f97316"/><path d="M40 20l6-12M43 23l12-4M41 21l10-10" stroke="#16a34a" stroke-width="4"/>',
    laptop:'<rect x="12" y="12" width="40" height="28" rx="3" fill="#2f3a3b"/><rect x="15" y="15" width="34" height="22" fill="#16a34a"/><path d="M6 44h52l-4 6H10z" fill="#475569"/>',
    toy:'<circle cx="32" cy="22" r="12" fill="#f59e0b"/><circle cx="22" cy="12" r="5" fill="#f59e0b"/><circle cx="42" cy="12" r="5" fill="#f59e0b"/><rect x="18" y="32" width="28" height="24" rx="10" fill="#e85d04"/><circle cx="28" cy="21" r="2" fill="#2f3a3b"/><circle cx="36" cy="21" r="2" fill="#2f3a3b"/>',
    snack:'<path d="M14 8h36l-4 8 4 8-4 8 4 8-4 8 4 8H14l4-8-4-8 4-8-4-8 4-8z" fill="#f59e0b"/><rect x="20" y="24" width="24" height="16" rx="3" fill="#bd0f10"/>',
    book:'<path d="M8 14c8-4 16-4 24 2v40c-8-6-16-6-24-2z" fill="#15803d"/><path d="M56 14c-8-4-16-4-24 2v40c8-6 16-6 24-2z" fill="#16a34a"/>',
    ring:'<circle cx="32" cy="38" r="16" fill="none" stroke="#c9a227" stroke-width="6"/><path d="M24 18l8-10 8 10-8 6z" fill="#38bdf8"/>',
    cake:'<rect x="12" y="30" width="40" height="24" rx="4" fill="#f9a8d4"/><rect x="12" y="30" width="40" height="8" fill="#fff"/><rect x="30" y="18" width="4" height="12" fill="#f59e0b"/><path d="M32 10c3 4 3 6 0 8-3-2-3-4 0-8z" fill="#e85d04"/>',
    lamp:'<path d="M32 8c5 7 7 11 7 15a7 7 0 01-14 0c0-4 2-8 7-15z" fill="#f59e0b"/><path d="M8 36h48c-2 11-11 18-24 18S10 47 8 36z" fill="#e85d04"/>'
  };
  var R = [
    {c:'পুরুষদের ফ্যাশন',k:['জুতা','জুতো','স্যান্ডেল','স্নিকার','shoe','sandal','sneaker','footwear'],p:[['লেদার লোফার','shoe',2450,2800],['ক্যাজুয়াল স্নিকার্স','shoe',2200,0],['কোলাপুরি স্যান্ডেল','shoe',890,1050],['স্পোর্টস শু','shoe',1850,0]]},
    {c:'মোবাইল ও ট্যাবলেট',k:['মোবাইল','ফোন','ট্যাব','চার্জার','কেবল','পাওয়ার ব্যাংক','পাওয়ারব্যাংক','কভার','mobile','phone','tablet','charger','power bank','powerbank','cover'],p:[['স্মার্টফোন','phone',15999,17500],['ফাস্ট চার্জার ২৫W','batt',650,800],['পাওয়ার ব্যাংক ১০০০০mAh','batt',1290,0],['মোবাইল কভার','phone',250,0]]},
    {c:'কম্পিউটার ও ইলেকট্রনিক্স',k:['ল্যাপটপ','কম্পিউটার','হেডফোন','ইয়ারফোন','ইয়ারবাড','স্পিকার','গ্যাজেট','ইলেকট্রনিক','ক্যামেরা','টিভি','মনিটর','laptop','computer','headphone','earphone','earbud','speaker','gadget','electronic','camera','monitor'],p:[['ওয়্যারলেস হেডফোন','head',1650,1950],['ব্লুটুথ স্পিকার','head',1190,1500],['স্মার্ট ওয়াচ','watch',2899,3200],['ল্যাপটপ স্ট্যান্ড','laptop',950,0]]},
    {c:'ঘড়ি, ব্যাগ ও জুয়েলারি',k:['ঘড়ি','ব্যাগ','গয়না','গহনা','জুয়েলারি','চুড়ি','কানের দুল','আংটি','সানগ্লাস','মানিব্যাগ','পার্স','watch','bag','jewel','jewellery','jewelry','sunglass','wallet','purse'],p:[['লেডিস হ্যান্ডব্যাগ','bag',1890,2100],['এনালগ হাতঘড়ি','watch',1450,0],['গোল্ড প্লেটেড আংটি','ring',650,800],['লেদার মানিব্যাগ','bag',550,0]]},
    {c:'নারীদের ফ্যাশন',k:['শাড়ি','থ্রি পিস','থ্রি-পিস','থ্রিপিস','কুর্তি','সালোয়ার','কামিজ','বোরকা','হিজাব','লেহেঙ্গা','মেয়েদের','নারী','লেডিস','ওড়না','saree','sari','kurti','three piece','borka','hijab','women','ladies','girls'],p:[['জামদানি শাড়ি','cloth',2450,2800],['সুতি থ্রি-পিস','cloth',1350,1600],['কুর্তি','shirt',850,0],['জর্জেট হিজাব','cloth',350,0]]},
    {c:'পুরুষদের ফ্যাশন',k:['পাঞ্জাবি','শার্ট','টি-শার্ট','টিশার্ট','জিন্স','প্যান্ট','লুঙ্গি','ফতুয়া','পায়জামা','ছেলেদের','পুরুষ','জেন্টস','panjabi','punjabi','shirt','t-shirt','tshirt','jeans','pant','lungi','men','gents'],p:[['সুতি পাঞ্জাবি','shirt',1350,1550],['ফরমাল শার্ট','shirt',990,0],['ডেনিম জিন্স','cloth',1250,1450],['প্রিন্টেড টি-শার্ট','shirt',450,0]]},
    {c:'নারীদের ফ্যাশন',k:['কাপড়','পোশাক','ড্রেস','জামা','ফ্যাশন','বুটিক','গার্মেন্টস','cloth','dress','fashion','boutique','garment'],p:[['জামদানি শাড়ি','cloth',2450,2800],['সুতি থ্রি-পিস','cloth',1350,0],['সুতি পাঞ্জাবি','shirt',1350,1550],['কিডস ড্রেস','shirt',690,0]]},
    {c:'ফলমূল ও শাকসবজি',k:['ফল','আম','লিচু','কলা','আপেল','কমলা','পেয়ারা','সবজি','শাক','আলু','পেঁয়াজ','টমেটো','fruit','mango','vegetable','veg'],p:[['রাজশাহীর হিমসাগর আম ৫ কেজি','apple',650,0],['দিনাজপুরের লিচু ১০০ পিস','apple',550,650],['অর্গানিক সবজি বাস্কেট','carrot',450,0],['দেশি টমেটো ১ কেজি','apple',80,0]]},
    {c:'মাছ, মাংস ও ডিম',k:['মাছ','ইলিশ','চিংড়ি','শুঁটকি','মাংস','গরু','খাসি','মুরগি','ডিম','fish','hilsa','prawn','meat','beef','mutton','chicken','egg'],p:[['পদ্মার ইলিশ ১ কেজি','fish',1450,1600],['গলদা চিংড়ি ৫০০ গ্রাম','fish',650,0],['দেশি মুরগির ডিম ১ ডজন','egg',220,0],['লোনা ইলিশ শুঁটকি','fish',890,0]]},
    {c:'চাল, ডাল ও রান্নার উপাদান',k:['চাল','ডাল','তেল','মসলা','মশলা','আটা','ময়দা','ঘি','লবণ','চিনি','হলুদ','মরিচ','rice','dal','lentil','oil','spice','masala','atta','flour','ghee','sugar','salt'],p:[['মিনিকেট চাল ৫ কেজি','rice',420,0],['মসুর ডাল ১ কেজি','rice',140,155],['সরিষার তেল ১ লিটার','bottle',320,0],['মসলা প্যাক','jar',450,500]]},
    {c:'দুধ ও সকালের নাস্তা',k:['দুধ','দই','মধু','চা','কফি','পনির','মাখন','রুটি','পাউরুটি','বেকারি','কেক','ওটস','জ্যাম','milk','curd','yogurt','honey','tea','coffee','cheese','butter','bread','bakery','cake','oats','jam'],p:[['সুন্দরবনের খাঁটি মধু','jar',650,700],['বগুড়ার দই','jar',280,0],['সিলেটের চা পাতা','leaf',280,320],['হোমমেড কেক','cake',550,0]]},
    {c:'স্ন্যাক্স ও পানীয়',k:['চানাচুর','বিস্কুট','চকলেট','জুস','স্ন্যাক্স','নাস্তা','পিঠা','মিষ্টি','আচার','নুডলস','snack','biscuit','chocolate','juice','sweet','pickle','noodle','pitha'],p:[['ঝাল চানাচুর','snack',120,0],['হোমমেড আচার','jar',350,400],['টাঙ্গাইলের চমচম ১ কেজি','cake',450,0],['ম্যাংগো জুস','bottle',90,0]]},
    {c:'ফ্রোজেন ও রেডি ফুড',k:['ফ্রোজেন','পরোটা','সমুচা','সিঙ্গারা','নাগেট','রেডি','frozen','paratha','samosa','nugget','ready'],p:[['ফ্রোজেন পরোটা ২০ পিস','box',280,0],['চিকেন সমুচা ১২ পিস','box',320,360],['চিকেন নাগেট','box',450,0],['রেডি মিক্স মসলা','jar',90,0]]},
    {c:'স্বাস্থ্য ও রূপচর্চা',k:['কসমেটিক','মেকআপ','লিপস্টিক','স্কিন','চুল','সাবান','লোশন','ক্রিম','সিরাম','পারফিউম','আতর','রূপচর্চা','ওষুধ','হারবাল','cosmetic','makeup','lipstick','skin','hair','soap','lotion','cream','serum','perfume','beauty','herbal'],p:[['ম্যাট লিপস্টিক','lip',390,450],['ভিটামিন সি সিরাম','bottle',850,0],['অর্গানিক সাবান','soap',180,0],['হেয়ার অয়েল','bottle',420,480]]},
    {c:'শিশু ও বাচ্চাদের সামগ্রী',k:['বাচ্চা','শিশু','খেলনা','ডায়াপার','বেবি','কিডস','baby','kid','toy','diaper'],p:[['টেডি বিয়ার','toy',650,750],['বেবি ডায়াপার প্যাক','box',1250,0],['কিডস ড্রেস','shirt',690,0],['বিল্ডিং ব্লক সেট','toy',890,0]]},
    {c:'হোম ও কিচেন',k:['হাঁড়ি','পাতিল','প্যান','কিচেন','রান্নাঘর','ফার্নিচার','বিছানা','চাদর','বেডশিট','পর্দা','ডেকোর','হস্তশিল্প','নকশি','মাটির','বাঁশ','বেত','কাঁথা','home','kitchen','furniture','bedsheet','curtain','decor','handicraft','craft'],p:[['নন-স্টিক প্যান','pan',1250,1450],['মাটির হাঁড়ি','pot',550,0],['নকশি কাঁথা','cloth',3200,3600],['মাটির প্রদীপ সেট','lamp',220,0]]},
    {c:'হাউসহোল্ড ও অন্যান্য',k:['বই','খাতা','কলম','স্টেশনারি','অফিস','খেলাধুলা','ক্রিকেট','ফুটবল','জিম','পোষা','বিড়াল','কুকুর','ক্লিনিং','ডিটারজেন্ট','book','stationery','pen','sports','cricket','football','gym','pet','cleaning','detergent'],p:[['গল্পের বই','book',350,400],['স্টেশনারি সেট','book',250,0],['ক্রিকেট ব্যাট','box',1450,0],['ডিটারজেন্ট পাউডার','box',180,0]]}
  ];
  var SUGG = ['শাড়ি ও থ্রি-পিস','পাঞ্জাবি','মোবাইল এক্সেসরিজ','মধু ও খাঁটি খাবার','কসমেটিক্স','হস্তশিল্প'];
  var SUF = ['', 'ের', 'র', 'য়ের', 'এর', 'ে', 'টা', 's', 'es'];
  var $ = function (id) { return document.getElementById(id); };
  var cur = null, slugTouched = false, logoUrl = '', STORE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 9l1.5-5h15L21 9a3 3 0 01-6 0 3 3 0 01-6 0 3 3 0 01-6 0z" fill="#15803d"/><path d="M5 12v8h14v-8" fill="none" stroke="#15803d" stroke-width="2"/><rect x="10" y="15" width="4" height="5" fill="#15803d"/></svg>';
  var shop = $('shop'), slug = $('slug');
  var bn = function (n) { return n.toLocaleString('bn-BD'); };
  var esc = function (t) { return String(t).replace(/[&<>"']/g, function (ch) { return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]; }); };
  var toSlug = function (s) { return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40); };
  var SLUG_OK = /^[a-z0-9]+(-[a-z0-9]+)*$/;

  function pick(t) {
    var q = ' ' + t.toLowerCase().replace(/[,.;।/&+()]/g, ' ').replace(/\s+/g, ' ').trim() + ' ';
    var words = q.trim().split(' ').filter(Boolean);
    var hit = function (k) { return k.indexOf(' ') > -1 || k.length > 3 ? q.indexOf(k.trim()) > -1 : words.some(function (w) { return SUF.some(function (x) { return w === k + x; }); }); };
    var best = null, len = 0;
    R.forEach(function (r) { r.k.forEach(function (k) { var kk = k.trim(); if (kk.length > len && hit(kk)) { best = r; len = kk.length; } }); });
    if (best) {
      var score = function (n) { return words.filter(function (w) { return w.length > 1 && n.toLowerCase().indexOf(w.replace(/(ের|র|এর)$/, '')) > -1; }).length; };
      return {c: best.c, p: best.p.map(function (x, i) { return [x, score(x[0]), i]; }).sort(function (m, n) { return n[1] - m[1] || m[2] - n[2]; }).map(function (x) { return x[0]; })};
    }
    var n = t.trim().replace(/\s+/g, ' ').slice(0, 24);
    return {c: n || 'আপনার পণ্য', other: true, p: n ? [[n + ' (প্রিমিয়াম)','box',1250,1450],[n + ' (স্ট্যান্ডার্ড)','box',850,0],[n + ' কম্বো প্যাক','box',1650,1900],[n + ' গিফট সেট','box',990,0]] : R[6].p};
  }

  function products() {
    cur = pick($('sell').value);
    $('catOut').textContent = !$('sell').value.trim() ? 'লিখলে নিজে থেকে বেছে নেবে' : cur.other ? 'আপনার লেখা অনুযায়ী (অ্যাডমিন ঠিক করবেন)' : cur.c;
    $('grid').innerHTML = cur.p.map(function (p, i) {
      var off = p[3] ? Math.round((1 - p[2] / p[3]) * 100) : 0;
      return '<div class="card" style="animation-delay:' + (i * 70) + 'ms"><div class="pic">' + (off ? '<span class="off">-' + bn(off) + '%</span>' : '') + '<svg viewBox="0 0 64 64" aria-hidden="true">' + I[p[1]] + '</svg></div><div class="info"><div class="ct2">' + esc(cur.c) + '</div><div class="pn">' + esc(p[0]) + '</div><div class="prc"><b>৳' + bn(p[2]) + '</b>' + (p[3] ? '<s>৳' + bn(p[3]) + '</s>' : '') + '</div><div class="add">কার্টে যোগ করুন</div><div class="ord">অর্ডার করুন</div></div></div>';
    }).join('');
    $('pCount').textContent = bn(cur.p.length) + ' টি পণ্য';
  }

  function logo() {
    var box = $('pLogo');
    if (logoUrl) { box.innerHTML = ''; var im = new Image(); im.src = logoUrl; im.alt = ''; box.appendChild(im); return; }
    if (!box.firstChild || box.firstChild.tagName !== 'svg') box.innerHTML = STORE;
  }

  function update() {
    var name = shop.value.replace(/\s+/g, ' ').trim();
    if (!slugTouched) slug.value = toSlug(name);
    var s = slug.value, ok = SLUG_OK.test(s), h = $('slugHint');
    h.textContent = !s ? 'লিংকের নাম দিন, যেমন: rahima-fashion' : ok ? 'শুধু ছোট হাতের ইংরেজি অক্ষর, সংখ্যা আর হাইফেন (-)।' : 'শুধু ছোট হাতের ইংরেজি অক্ষর, সংখ্যা আর হাইফেন (-) চলবে।';
    h.classList.toggle('err', !!s && !ok);
    $('pName').textContent = name || 'আপনার দোকান';
    $('pCrumb').textContent = name || 'আপনার দোকান';
    $('pLoc').textContent = $('loc').value.trim() || 'আপনার এলাকা';
    $('pUrl').textContent = s || 'your-shop';
    $('cnt').textContent = bn(shop.value.length) + '/৬০';
    logo();
    var u = new URL(REGISTER_URL, location.origin);
    if (name) u.searchParams.set('shop_name', name);
    if (s && ok) u.searchParams.set('store_slug', s);
    u.searchParams.set('business_category', $('sell').value.trim() || cur.c);
    u.searchParams.set('utm_source', 'shop_preview');
    ['ctaR1', 'ctaR2', 'cta2', 'ctaTop'].forEach(function (id) { $(id).href = u.pathname + u.search; });
  }

  $('cats').innerHTML = SUGG.map(function (t) { return '<button type="button" class="chip" data-t="' + esc(t) + '">' + esc(t) + '</button>'; }).join('');
  shop.addEventListener('input', update);
  $('loc').addEventListener('input', update);
  slug.addEventListener('input', function () {
    slugTouched = slug.value !== '';
    var v = slug.value.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');
    if (v !== slug.value) slug.value = v;
    update();
  });
  $('cats').addEventListener('click', function (e) {
    var b = e.target.closest('.chip'); if (!b) return;
    $('sell').value = b.dataset.t; products(); update();
  });
  var sellT = 0;
  $('sell').addEventListener('input', function () { clearTimeout(sellT); sellT = setTimeout(function () { products(); update(); }, 250); });
  $('logoFile').addEventListener('change', function (e) {
    var f = e.target.files && e.target.files[0];
    if (!f || f.type.indexOf('image/') !== 0) return;
    if (logoUrl) URL.revokeObjectURL(logoUrl);
    logoUrl = URL.createObjectURL(f);
    $('rm').style.display = 'inline';
    update();
  });
  $('rm').addEventListener('click', function () {
    if (logoUrl) URL.revokeObjectURL(logoUrl);
    logoUrl = ''; $('logoFile').value = ''; $('rm').style.display = 'none';
    update();
  });
  $('frm').addEventListener('submit', function (e) {
    e.preventDefault();
    var bad = [];
    var mark = function (el, b) { el.classList.toggle('bad', b); if (b) bad.push(el); };
    mark(shop, !shop.value.trim());
    mark(slug.parentElement, !SLUG_OK.test(slug.value));
    mark($('sell'), !$('sell').value.trim());
    if (!slug.value) { $('slugHint').textContent = 'লিংকের নাম দিন, যেমন: rahima-fashion'; $('slugHint').classList.add('err'); }
    if (!$('sell').value.trim()) $('catOut').textContent = 'কী বিক্রি করবেন লিখুন';
    if (bad.length) { (bad[0].querySelector('input') || bad[0]).focus(); return; }
    products(); update();
    var r = $('result');
    r.hidden = false;
    r.scrollIntoView({behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start'});
  });
  [shop, slug, $('sell')].forEach(function (el) { el.addEventListener('input', function () { el.classList.remove('bad'); el.parentElement.classList.remove('bad'); }); });
  $('back').addEventListener('click', function () { $('frm').scrollIntoView({behavior: 'smooth', block: 'center'}); shop.focus({preventScroll: true}); });

  products(); update();
})();
