// Saves an unfinished order (checkout, quick-order popup, campaign page) once a valid mobile number
// is typed. In "consent" mode nothing is sent until the shopper ticks the box.
(function () {
  'use strict';
  if (window.__mtRecoveryCapture) return;
  window.__mtRecoveryCapture = true;

  var BN_DIGITS = '০১২৩৪৫৬৭৮৯';
  function cleanPhone(value) {
    return String(value || '')
      .replace(/[০-৯]/g, function (d) { return String(BN_DIGITS.indexOf(d)); })
      .replace(/[\s\-()]/g, '');
  }

  function setup(box) {
    var form = box.closest('form');
    if (!form) return;
    var mode = box.getAttribute('data-mode');
    var source = box.getAttribute('data-source');
    var consentBox = box.querySelector('[data-recovery-consent]');
    var optOut = box.querySelector('[data-recovery-optout]');
    var timer = null;
    var lastSent = '';
    var recordId = null;
    var submitted = false;
    var queue = Promise.resolve();

    function value(selector) {
      var el = form.querySelector(selector);
      return el ? el.value : '';
    }
    function allowed() {
      if (mode === 'consent') return Boolean(consentBox && consentBox.checked);
      return !(optOut && optOut.checked);
    }
    function buildBody() {
      var phone = cleanPhone(value('[name="phone"]'));
      if (!/^(\+?88)?01[3-9]\d{8}$/.test(phone)) return null;
      var body = {
        name: value('[name="customer_name"]'),
        phone: phone,
        address: value('[name="address"]'),
        consent: consentBox && consentBox.checked ? 'true' : 'false',
        notification_consent: 'false'
      };
      if (source === 'quick') {
        var size = document.querySelector('input[name="qo_size"]:checked');
        var color = document.querySelector('input[name="qo_color"]:checked');
        var qty = document.getElementById('qoQty');
        var pid = document.getElementById('qoProdId');
        body.product_id = pid ? pid.value : '';
        body.qty = qty ? qty.value : '1';
        body.size = size ? size.value : '';
        body.color = color ? color.value : '';
        if (!body.product_id) return null;
      } else if (source === 'campaign') {
        body.product_id = box.getAttribute('data-product-id');
        body.qty = value('[name="qty"]') || '1';
        if (!body.product_id) return null;
      }
      return body;
    }
    function post(url, payload, keepalive) {
      return fetch(url, {
        method: 'POST',
        credentials: 'same-origin',
        keepalive: Boolean(keepalive),
        headers: { 'Content-Type': 'application/json', 'x-csrf-token': box.getAttribute('data-csrf') || ((document.querySelector('meta[name="csrf-token"]') || {}).content || '') },
        body: JSON.stringify(payload)
      }).then(function (r) { return r.json(); });
    }
    function send(keepalive) {
      clearTimeout(timer);
      if (submitted || !allowed()) return;
      var body = buildBody();
      if (!body) return;
      var signature = JSON.stringify(body);
      if (signature === lastSent) return;
      lastSent = signature;
      var run = function () {
        return post('/checkout/save-incomplete', body, keepalive).then(function (d) {
          if (d && d.ok && d.id) recordId = d.id;
        }).catch(function () { lastSent = ''; });
      };
      // Sent one after another, except while the page is closing.
      if (keepalive) run(); else queue = queue.then(run);
    }
    function schedule() {
      clearTimeout(timer);
      timer = setTimeout(function () { send(false); }, 1200);
    }
    function withdraw() {
      clearTimeout(timer);
      lastSent = '';
      queue = queue.then(function () {
        if (!recordId) return null;
        return post('/checkout/withdraw-recovery-consent', { record_id: recordId }).then(function (d) {
          if (d && d.ok) recordId = null;
        }).catch(function () {});
      });
    }

    form.addEventListener('input', function (e) {
      if (e.target.matches('[name="customer_name"], [name="phone"], [name="address"], [name="qty"]')) schedule();
    });
    form.addEventListener('focusout', function (e) {
      if (e.target.matches('[name="customer_name"], [name="phone"], [name="address"]')) send(false);
    });
    form.addEventListener('submit', function () { clearTimeout(timer); submitted = source === 'cart'; });
    if (consentBox) consentBox.addEventListener('change', function () { if (this.checked) send(false); else withdraw(); });
    if (optOut) optOut.addEventListener('change', function () { if (this.checked) withdraw(); else send(false); });
    window.addEventListener('pagehide', function () { send(true); });
    // A signed-in shopper's number is already filled in when checkout opens.
    if (source === 'cart') schedule();
  }

  function start() {
    Array.prototype.forEach.call(document.querySelectorAll('[data-recovery-capture]'), setup);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
