/* MR.TUMI AI Manager setup guide.
 * Shows one step at a time (step buttons on top, Back/Next at the bottom),
 * keeps "Done" ticks and the current step in this browser, and fills the progress bar.
 * Without JavaScript every step stays visible as one long page. */
(function () {
  'use strict';
  var KEY = 'mrtumi-aim-guide-v1';
  var bn = (document.documentElement.lang || 'bn').indexOf('en') !== 0;
  var digits = function (n) { return bn ? String(n).replace(/\d/g, function (d) { return '০১২৩৪৫৬৭৮৯'[d]; }) : String(n); };
  var list = document.querySelector('.aim-steps');
  var steps = Array.prototype.slice.call(document.querySelectorAll('.aim-step'));
  if (!list || !steps.length) return;
  var ids = steps.map(function (li) { return li.getAttribute('data-step'); });
  var total = steps.length;
  var state = {};
  try { state = JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch (e) { state = {}; }
  var done = state.done && typeof state.done === 'object' ? state.done : state; // v1 kept ticks at the top level
  var current = ids.indexOf(state.at) >= 0 ? state.at : ids[0];
  var hash = (location.hash || '').replace(/^#(step-)?/, '');
  if (hash === 'form') hash = 'paste';
  if (ids.indexOf(hash) >= 0) current = hash;

  function save() { try { localStorage.setItem(KEY, JSON.stringify({ done: done, at: current })); } catch (e) { /* private mode */ } }

  var nav = document.querySelector('.aim-stepnav');
  var before = document.querySelector('.aim-before');
  var navBtns = nav ? Array.prototype.slice.call(nav.querySelectorAll('[data-goto]')) : [];

  // Phone-size poster for the phone-size video.
  if (window.matchMedia && window.matchMedia('(max-width: 767px)').matches) {
    Array.prototype.forEach.call(document.querySelectorAll('video[data-poster-m]'), function (v) { v.poster = v.getAttribute('data-poster-m'); });
  }

  document.body.classList.add('aim-wiz');
  if (nav) nav.hidden = false;
  Array.prototype.forEach.call(document.querySelectorAll('.aim-pager'), function (el) { el.hidden = false; });

  function render() {
    var count = 0;
    steps.forEach(function (li) {
      var id = li.getAttribute('data-step');
      var on = !!done[id];
      if (on) count += 1;
      li.classList.toggle('is-done', on);
      var isCur = id === current;
      li.classList.toggle('is-current', isCur);
      if (!isCur) Array.prototype.forEach.call(li.querySelectorAll('video'), function (v) { if (!v.paused) v.pause(); });
      var btn = li.querySelector('.aim-done');
      if (btn) btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    navBtns.forEach(function (b) {
      var id = b.getAttribute('data-goto');
      b.classList.toggle('is-done', !!done[id]);
      if (id === current) b.setAttribute('aria-current', 'step'); else b.removeAttribute('aria-current');
    });
    if (before) before.classList.toggle('is-hidden', current !== ids[0]);
    var bar = document.getElementById('aim-progress-bar');
    var text = document.getElementById('aim-progress-text');
    if (bar) { bar.max = total; bar.value = count; }
    var pos = ids.indexOf(current) + 1;
    if (text) {
      text.textContent = bn
        ? ('ধাপ ' + digits(pos) + '/' + digits(total) + ' · ' + digits(count) + 'টা শেষ')
        : ('Step ' + pos + ' of ' + total + ' · ' + count + ' done');
    }
  }

  function go(id, scroll) {
    if (ids.indexOf(id) < 0) return;
    current = id; save(); render();
    if (scroll) {
      var target = ids.indexOf(id) === 0 ? (document.querySelector('.aim-hero') || list) : (nav || list);
      if (target.scrollIntoView) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }
  function step(delta) { go(ids[Math.max(0, Math.min(total - 1, ids.indexOf(current) + delta))], true); }

  document.addEventListener('click', function (ev) {
    var t = ev.target && ev.target.closest ? ev.target : null;
    if (!t) return;
    var doneBtn = t.closest('.aim-done');
    if (doneBtn) {
      var id = doneBtn.getAttribute('data-done');
      done[id] = !done[id];
      save(); render();
      if (done[id]) step(1);
      return;
    }
    var g = t.closest('[data-goto]');
    if (g) { go(g.getAttribute('data-goto'), true); return; }
    var pg = t.closest('[data-go]');
    if (pg) step(pg.getAttribute('data-go') === 'prev' ? -1 : 1);
  });

  var form = document.querySelector('[data-final-form]');
  if (form) form.addEventListener('submit', function () { done.paste = true; save(); });
  render();
})();
