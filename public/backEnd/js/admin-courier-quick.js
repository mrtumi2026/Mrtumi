// One-click and bulk courier booking from the admin order list. Orders are booked one at a time
// through the same route as the order page, so every safety check applies to each of them.
(function () {
  'use strict';
  var bar = document.getElementById('quickCourierBar');
  var select = document.getElementById('quickCourier');
  if (!bar || !select) return;
  var en = bar.getAttribute('data-locale') === 'en';
  var summary = document.getElementById('quickCourierSummary');
  var bulkButton = document.getElementById('bulkBookBtn');
  var STORE_KEY = 'mt_quick_courier';
  var running = false;

  try {
    var saved = window.localStorage.getItem(STORE_KEY);
    if (saved && Array.prototype.some.call(select.options, function (o) { return o.value === saved; })) select.value = saved;
  } catch (_e) { /* the first courier stays selected */ }
  select.addEventListener('change', function () {
    try { window.localStorage.setItem(STORE_KEY, select.value); } catch (_e) { /* not remembered */ }
  });

  function book(button) {
    var cell = button.closest('.js-courier-cell');
    var result = cell.querySelector('.js-book-result');
    var id = button.getAttribute('data-id');
    var courierId = select.value;
    button.row = button.closest('tr');
    button.disabled = true;
    result.className = 'small js-book-result text-muted';
    result.textContent = en ? 'Booking…' : 'বুকিং হচ্ছে…';
    return fetch('/admin/order/' + encodeURIComponent(id) + '/book-courier', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'x-csrf-token': bar.getAttribute('data-csrf') },
      body: JSON.stringify({ courier_id: courierId })
    }).then(function (r) {
      return r.json().catch(function () { return {}; });
    }).then(function (d) {
      if (d && d.success) {
        button.remove();
        result.className = 'small js-book-result text-success fw-semibold';
        result.textContent = '✓ ' + d.courierName + ' · ' + d.trackingId + ' · COD ৳' + d.codTaka;
        if (d.statusNote) {
          var note = document.createElement('div');
          note.className = d.statusFailed ? 'text-danger' : 'text-muted fw-normal';
          note.textContent = d.statusNote;
          result.appendChild(note);
        }
        // The row's status menu was built for the old status.
        var menu = button.row && button.row.querySelector('select[name="status"]');
        if (menu && d.statusChanged) {
          menu.disabled = true;
          if (menu.options.length) menu.options[0].text = en ? 'Status changed. Reload the page.' : 'অবস্থা বদলেছে, পেজ রিলোড করুন';
          menu.selectedIndex = 0;
        }
        return true;
      }
      button.disabled = false;
      showError(result, id, (d && (d.message || (d.error && d.error.message))) || (en ? 'Booking failed. Reload the page and check the order.' : 'বুকিং হয়নি। পেজ রিলোড করে অর্ডারটি দেখুন।'));
      return false;
    }).catch(function () {
      // The courier may already have the parcel, so the server asks for a check before a retry.
      button.disabled = false;
      showError(result, id, en ? 'Connection problem. Check the order page before trying again.' : 'সংযোগ সমস্যা। আবার চেষ্টার আগে অর্ডার পেজ দেখুন।');
      return false;
    });
  }
  function showError(result, id, message) {
    result.className = 'small js-book-result text-danger';
    result.textContent = message + ' ';
    var link = document.createElement('a');
    link.href = '/admin/order/view/' + encodeURIComponent(id);
    link.textContent = en ? 'Open order' : 'অর্ডার খুলুন';
    result.appendChild(link);
  }
  function lock(state) {
    running = state;
    select.disabled = state;
    bulkButton.disabled = state;
  }

  document.addEventListener('click', function (e) {
    var button = e.target.closest('.js-book-courier');
    if (!button || running || button.disabled) return;
    book(button);
  });

  bulkButton.addEventListener('click', function () {
    if (running) return;
    var ticked = Array.prototype.slice.call(document.querySelectorAll('.order-row-cb:checked'));
    var buttons = ticked.map(function (box) { return box.closest('tr').querySelector('.js-book-courier:not(:disabled)'); }).filter(Boolean);
    var skipped = ticked.length - buttons.length;
    if (!buttons.length) {
      summary.className = 'small text-danger';
      summary.textContent = en ? 'Tick at least one order that can be booked.' : 'বুক করা যায় এমন অন্তত একটি অর্ডারে টিক দিন।';
      return;
    }
    var courierName = select.options[select.selectedIndex].text;
    var question = en
      ? 'Book ' + buttons.length + ' order(s) with ' + courierName + '?'
      : buttons.length + 'টি অর্ডার ' + courierName + '-এ বুক করবেন?';
    if (!window.confirm(question)) return;
    lock(true);
    var done = 0;
    var failed = 0;
    var chain = buttons.reduce(function (previous, button, index) {
      return previous.then(function () {
        summary.className = 'small text-muted';
        summary.textContent = (en ? 'Booking ' : 'বুকিং চলছে ') + (index + 1) + '/' + buttons.length;
        return book(button).then(function (ok) { if (ok) done += 1; else failed += 1; });
      });
    }, Promise.resolve());
    chain.then(function () {
      lock(false);
      summary.className = 'small ' + (failed ? 'text-danger' : 'text-success') + ' fw-semibold';
      summary.textContent = en
        ? done + ' booked, ' + failed + ' failed, ' + skipped + ' skipped.'
        : done + 'টি বুক হয়েছে, ' + failed + 'টি হয়নি, ' + skipped + 'টি বাদ গেছে।';
    });
  });

  window.addEventListener('beforeunload', function (e) {
    if (running) { e.preventDefault(); e.returnValue = ''; }
  });
})();
