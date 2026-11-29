/* Two small helps for every form:
   1. a label that is only placed next to its box gets properly linked to it;
   2. a wrong value is explained under the box, not in a bubble that disappears. */
(function () {
  'use strict';
  var english = /^en/i.test(document.documentElement.lang || '');
  var CONTROLS = 'input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=reset]):not([type=image]),select,textarea';
  var counter = 0;

  function ensureId(el, prefix) {
    if (!el.id) { counter += 1; el.id = prefix + '-' + counter; }
    return el.id;
  }

  function linkLabels(root) {
    Array.prototype.forEach.call(root.querySelectorAll('label'), function (label) {
      if (label.htmlFor || label.querySelector(CONTROLS)) return;
      // Look only as far as the block that holds this one label, so a box is never guessed.
      var box = label.parentElement;
      for (var depth = 0; box && depth < 2; depth += 1, box = box.parentElement) {
        if (box.querySelectorAll('label').length !== 1) return;
        var found = box.querySelectorAll(CONTROLS);
        if (found.length === 1) {
          var control = found[0];
          if (control.labels && control.labels.length) return;
          label.htmlFor = ensureId(control, 'mt-field');
          return;
        }
        if (found.length > 1) return;
      }
    });
    Array.prototype.forEach.call(root.querySelectorAll(CONTROLS), function (control) {
      if ((control.labels && control.labels.length) || control.getAttribute('aria-label') || control.getAttribute('aria-labelledby')) return;
      var hint = control.getAttribute('placeholder') || control.getAttribute('title');
      if (!hint && control.tagName === 'SELECT' && control.options.length) hint = control.options[0].text;
      if (hint) control.setAttribute('aria-label', hint.trim());
    });
  }

  function message(el) {
    var v = el.validity;
    var say = function (bn, en) { return english ? en : bn; };
    if (v.customError) return el.validationMessage;
    if (v.valueMissing) {
      if (el.type === 'checkbox') return say('এই ঘরে টিক দিন।', 'Please tick this box.');
      if (el.type === 'radio' || el.tagName === 'SELECT') return say('একটি বেছে নিন।', 'Please choose one.');
      if (el.type === 'file') return say('একটি ফাইল বেছে নিন।', 'Please choose a file.');
      return say('এই ঘরটি পূরণ করুন।', 'Please fill in this box.');
    }
    if (v.badInput) return say('সঠিক সংখ্যা বা তারিখ দিন।', 'Enter a valid number or date.');
    if (v.typeMismatch) {
      if (el.type === 'email') return say('সঠিক ইমেইল ঠিকানা লিখুন।', 'Enter a valid email address.');
      return say('সঠিক ঠিকানা (লিংক) লিখুন।', 'Enter a valid link.');
    }
    if (v.patternMismatch) return say('সঠিক নিয়মে লিখুন।', 'Use the requested format.') + (el.title ? ' ' + el.title : '');
    if (v.tooShort) return say('অন্তত ' + el.minLength + ' অক্ষর লিখুন।', 'Use at least ' + el.minLength + ' characters.');
    if (v.tooLong) return say('সর্বোচ্চ ' + el.maxLength + ' অক্ষর লেখা যাবে।', 'Use no more than ' + el.maxLength + ' characters.');
    if (v.rangeUnderflow) return say(el.min + ' বা তার বেশি দিন।', 'Enter ' + el.min + ' or more.');
    if (v.rangeOverflow) return say(el.max + ' বা তার কম দিন।', 'Enter ' + el.max + ' or less.');
    if (v.stepMismatch) return say('এই ঘরে এই সংখ্যা দেওয়া যায় না।', 'This number is not allowed here.');
    return el.validationMessage;
  }

  function clear(el) {
    if (!el.mtError) return;
    el.mtError.remove();
    el.mtError = null;
    el.classList.remove('is-invalid');
    el.removeAttribute('aria-invalid');
    var rest = (el.getAttribute('aria-describedby') || '').split(' ').filter(function (id) { return id && id.indexOf('mt-error-') !== 0; });
    if (rest.length) el.setAttribute('aria-describedby', rest.join(' ')); else el.removeAttribute('aria-describedby');
  }

  function show(el) {
    clear(el);
    var note = document.createElement('div');
    note.className = 'mt-field-error';
    note.setAttribute('role', 'alert');
    note.style.cssText = 'display:block;width:100%;color:#b91c1c;font-size:.82rem;margin-top:4px;text-align:left';
    note.textContent = message(el);
    var anchor = el.closest('.input-group') || el.closest('.form-check') || el;
    anchor.insertAdjacentElement('afterend', note);
    var id = ensureId(note, 'mt-error');
    el.setAttribute('aria-describedby', ((el.getAttribute('aria-describedby') || '') + ' ' + id).trim());
    el.setAttribute('aria-invalid', 'true');
    el.classList.add('is-invalid');
    el.mtError = note;
  }

  var focused = false;
  document.addEventListener('invalid', function (event) {
    var el = event.target;
    // A box the user cannot see keeps the browser's own message.
    if (!el.getClientRects().length) return;
    event.preventDefault();
    show(el);
    if (!focused) {
      focused = true;
      el.focus();
      setTimeout(function () { focused = false; }, 0);
    }
  }, true);
  function recheck(event) {
    var el = event.target;
    if (el && el.mtError && el.validity && el.validity.valid) clear(el);
  }
  document.addEventListener('input', recheck, true);
  document.addEventListener('change', recheck, true);
  document.addEventListener('reset', function (event) { Array.prototype.forEach.call(event.target.elements, clear); }, true);
  // Pop-up forms are filled when they open.
  document.addEventListener('shown.bs.modal', function (event) { linkLabels(event.target); });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { linkLabels(document); });
  else linkLabels(document);
}());
