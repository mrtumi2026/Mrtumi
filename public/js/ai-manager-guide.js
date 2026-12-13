/* MR.TUMI AI Manager setup guide: "Done" ticks per step, kept in this browser, and the progress bar. */
(function () {
  'use strict';
  var KEY = 'mrtumi-aim-guide-v1';
  var bn = (document.documentElement.lang || 'bn').indexOf('en') !== 0;
  var digits = function (n) { return bn ? String(n).replace(/\d/g, function (d) { return '০১২৩৪৫৬৭৮৯'[d]; }) : String(n); };
  var steps = Array.prototype.slice.call(document.querySelectorAll('.aim-step'));
  var total = steps.length;
  var done = {};
  try { done = JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch (e) { done = {}; }
  function save() { try { localStorage.setItem(KEY, JSON.stringify(done)); } catch (e) { /* private mode */ } }
  function render() {
    var count = 0;
    steps.forEach(function (li) {
      var id = li.getAttribute('data-step');
      var on = !!done[id];
      if (on) count += 1;
      li.classList.toggle('is-done', on);
      var btn = li.querySelector('.aim-done');
      if (btn) btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    var bar = document.getElementById('aim-progress-bar');
    var text = document.getElementById('aim-progress-text');
    if (bar) { bar.max = total; bar.value = count; }
    if (text) text.textContent = bn ? (digits(total) + 'টার মধ্যে ' + digits(count) + 'টা ধাপ শেষ') : (count + ' of ' + total + ' steps done');
  }
  document.addEventListener('click', function (ev) {
    var btn = ev.target.closest ? ev.target.closest('.aim-done') : null;
    if (!btn) return;
    var id = btn.getAttribute('data-done');
    done[id] = !done[id];
    save(); render();
    if (done[id]) {
      var li = btn.closest('.aim-step');
      var next = li && li.nextElementSibling;
      if (next && next.scrollIntoView) next.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  });
  var form = document.querySelector('[data-final-form]');
  if (form) form.addEventListener('submit', function () { done.paste = true; save(); });
  render();
})();
