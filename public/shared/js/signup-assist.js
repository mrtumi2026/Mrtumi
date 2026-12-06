/* Sign-up helper for the seller, reseller and affiliate forms.
   1) Keeps what the person typed (not passwords, NID or files) so a mistake or reload never wipes the form.
   2) After an error, jumps to the field that needs fixing.
   3) Once a valid mobile number is typed, sends the partly filled form to the team, so they can help. */
(function () {
  'use strict';
  var form = document.querySelector('form[data-signup]');
  if (!form) return;
  var role = form.getAttribute('data-signup');
  var bn = String(form.getAttribute('data-locale') || 'bn').indexOf('bn') === 0;
  var KEY = 'mt_signup_' + role;
  var MAX_AGE = 2 * 60 * 60 * 1000;
  var SKIP = /password|_csrf|nid_number|terms|captcha/i;

  function plain() {
    return Array.prototype.filter.call(form.elements, function (el) {
      if (!el.name || SKIP.test(el.name) || el.disabled) return false;
      return ['file', 'password', 'hidden', 'submit', 'button', 'checkbox', 'radio'].indexOf(el.type) === -1;
    });
  }
  function snapshot() {
    var out = {};
    plain().forEach(function (el) { out[el.name] = el.value; });
    return out;
  }

  // 1) restore the draft
  function restore() {
    var saved;
    try { saved = JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) { saved = null; }
    if (!saved || !saved.t || Date.now() - saved.t > MAX_AGE || !saved.v) return;
    plain().forEach(function (el) {
      var value = saved.v[el.name];
      if (value == null || value === '' || (el.value && el.tagName !== 'SELECT')) return;
      if (el.tagName === 'SELECT') {
        el.value = value;
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } else {
        el.value = value;
      }
    });
  }
  var saveTimer = null;
  function saveDraft() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function () {
      try { localStorage.setItem(KEY, JSON.stringify({ t: Date.now(), v: snapshot() })); } catch (e) { /* private mode */ }
    }, 300);
  }
  restore();
  // the vendor form fills its upazila list from the district, so give it one more pass
  var upazila = form.querySelector('[name="upazila"]');
  if (upazila) {
    try {
      var d = JSON.parse(localStorage.getItem(KEY) || 'null');
      if (d && d.v && d.v.upazila) upazila.value = d.v.upazila;
    } catch (e) { /* nothing saved */ }
  }
  form.addEventListener('input', saveDraft);
  form.addEventListener('change', saveDraft);

  // 2) after a server error: go to the field that needs fixing and keep everything else
  var alertBox = document.querySelector('.alert-danger, .mt-alert-banner--error');
  if (alertBox && alertBox.textContent.trim()) {
    var text = alertBox.textContent;
    var rules = [
      [/মোবাইল|ফোন|phone|mobile/i, 'phone'], [/ইমেইল|email|e-mail/i, 'email'], [/পাসওয়ার্ড|password/i, 'password'],
      [/nid|এনআইডি|জাতীয় পরিচয়/i, 'nid_number'], [/ট্রেড|trade/i, 'trade_license'], [/লিংকের নাম|link name|slug/i, 'store_slug'],
      [/ঠিকানা|address/i, 'address'], [/উপজেলা|upazila|thana/i, 'upazila'], [/জেলা|district/i, 'district'],
      [/ডকুমেন্ট|document|ছবি|image|file|ফাইল/i, 'nid_front'], [/শর্ত|terms/i, 'terms_accepted'],
      [/দোকান|shop|page|পেজ/i, 'shop_name'], [/নাম|name/i, 'name'], [/payout|পেমেন্ট|bkash|nagad/i, 'payout_number']
    ];
    var target = null;
    for (var i = 0; i < rules.length && !target; i++) {
      if (rules[i][0].test(text)) target = form.querySelector('[name="' + rules[i][1] + '"]') || (rules[i][1] === 'name' ? form.querySelector('[name="owner_name"]') : null);
    }
    if (!target) {
      target = Array.prototype.filter.call(form.elements, function (el) { return el.willValidate && !el.checkValidity(); })[0] || null;
    }
    if (target) {
      target.classList.add('is-invalid');
      var note = document.createElement('div');
      note.className = 'invalid-feedback d-block';
      note.textContent = text.trim();
      if (target.parentNode) target.parentNode.appendChild(note);
      target.addEventListener('input', function () { target.classList.remove('is-invalid'); if (note.parentNode) note.parentNode.removeChild(note); }, { once: true });
      setTimeout(function () { try { target.scrollIntoView({ block: 'center', behavior: 'smooth' }); target.focus({ preventScroll: true }); } catch (e) { /* old browser */ } }, 150);
    }
    var files = form.querySelectorAll('input[type="file"]');
    if (files.length) {
      var hint = document.createElement('div');
      hint.className = 'alert alert-warning small';
      hint.textContent = bn ? 'বাকি সব তথ্য ঠিক আছে। শুধু ডকুমেন্টের ফাইলগুলো ব্রাউজার ধরে রাখে না, সেগুলো আবার বাছাই করুন।' : 'Everything else is kept. Your browser cannot keep chosen files, so please select the documents again.';
      alertBox.parentNode.insertBefore(hint, alertBox.nextSibling);
    }
  }

  // 3) tell the team about a partly filled form once the mobile number is valid
  var phoneField = form.querySelector('[name="phone"]');
  if (phoneField && phoneField.parentNode) {
    var consent = document.createElement('div');
    consent.className = 'form-text';
    consent.textContent = bn ? 'ফর্ম শেষ না করলেও আমাদের টিম সাহায্যের জন্য এই নম্বরে যোগাযোগ করতে পারে।' : 'Even if you do not finish, our team may call this number to help you.';
    phoneField.parentNode.appendChild(consent);
  }
  var csrf = (form.querySelector('[name="_csrf"]') || {}).value || '';
  var lastSent = '';
  var sendTimer = null;
  function validPhone(v) { return /^(?:\+?88)?01[3-9]\d{8}$/.test(String(v || '').replace(/[\s-]/g, '')); }
  function send() {
    var data = snapshot();
    if (!validPhone(data.phone)) return;
    var body = JSON.stringify({ role: role, fields: data });
    if (body === lastSent) return;
    lastSent = body;
    try {
      fetch('/signup-lead', { method: 'POST', keepalive: true, credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: body }).catch(function () {});
    } catch (e) { /* the form still works without this */ }
  }
  function sendSoon() { clearTimeout(sendTimer); sendTimer = setTimeout(send, 1200); }
  form.addEventListener('change', sendSoon);
  if (phoneField) phoneField.addEventListener('blur', sendSoon);
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') send(); });
  window.addEventListener('pagehide', send);
  if (validPhone(snapshot().phone)) sendSoon();
})();
