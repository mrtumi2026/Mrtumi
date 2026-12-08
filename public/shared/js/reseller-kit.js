// Copy buttons on the reseller kit and invite-link boxes. Kept in a file so no inline script is needed.
(function () {
  function copy(text, button) {
    function done() { var old = button.textContent; button.textContent = '✓'; setTimeout(function () { button.textContent = old; }, 1400); }
    if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(text).then(done, function () {}); return; }
    var ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); done(); } catch (e) {} document.body.removeChild(ta);
  }
  document.addEventListener('click', function (event) {
    var button = event.target.closest('[data-copy]');
    if (!button) return;
    var target = button.getAttribute('data-copy-target');
    var text = target ? (document.querySelector(target) || {}).value : button.getAttribute('data-copy');
    if (text) copy(text, button);
  });
})();
