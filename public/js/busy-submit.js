// Forms marked data-busy show a spinner and stop a second click while the server works.
(function () {
  document.addEventListener('submit', function (event) {
    var form = event.target;
    if (!form || !form.hasAttribute || !form.hasAttribute('data-busy') || event.defaultPrevented) return;
    var button = event.submitter || form.querySelector('button[type="submit"]');
    if (!button || button.disabled) return;
    window.setTimeout(function () {
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
      var spin = document.createElement('span');
      spin.className = 'spinner-border spinner-border-sm';
      spin.setAttribute('aria-hidden', 'true');
      button.insertBefore(spin, button.firstChild);
    }, 0);
  });
})();
