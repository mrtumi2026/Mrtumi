// Shows the reseller what a withdrawal will cost and what reaches the account.
(function () {
  var box = document.getElementById('wfBox');
  var out = document.getElementById('wfPreview');
  var input = document.querySelector('form[action="/reseller/withdrawals/create"] input[name="amount"]');
  if (!box || !out || !input) return;
  var bps = Number(box.getAttribute('data-fee-bps')) || 0;
  function show() {
    var amount = Number(input.value);
    if (!amount || amount <= 0) return;
    var fee = Math.floor(amount * 100 * bps / 10000) / 100;
    out.textContent = 'তুলছেন ৳' + amount.toFixed(2) + ' − ফি ৳' + fee.toFixed(2) + ' = আপনি পাবেন ৳' + (amount - fee).toFixed(2);
  }
  input.addEventListener('input', show);
})();
