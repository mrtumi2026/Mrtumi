// Shows only the offer fields that apply and a worked example in taka, using whole paisa and
// rounding down the same way the server does.
(function () {
  if (window.mrtumiOfferFields) return;
  window.mrtumiOfferFields = true;

  function share(paisa, percent) {
    return Math.floor((paisa * Math.round((Number(percent) || 0) * 100)) / 10000);
  }
  function taka(paisa) {
    return '৳' + (paisa / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  }

  function setup(box) {
    var en = box.getAttribute('data-en') === '1';
    var L = function (a, b) { return en ? a : b; };
    var vendorSide = box.getAttribute('data-vendor') === '1';
    var marketText = box.getAttribute('data-market');
    var isVendorProduct = marketText !== '';
    var market = Number(marketText || 0);
    var selector = box.getAttribute('data-price');
    var form = box.closest('form') || document;
    var priceInput = selector ? form.querySelector(selector) : null;
    var field = function (name) { return box.querySelector(name); };
    var seller = vendorSide ? L('you get', 'আপনি পাবেন') : isVendorProduct ? L('the vendor gets', 'ভেন্ডর পাবেন') : L('the shop keeps', 'দোকানে থাকবে');

    function render() {
      var mode = field('.js-offer-mode').value;
      box.querySelector('.js-offer-percent').hidden = mode !== 'commission';
      box.querySelector('.js-offer-price').hidden = mode !== 'price';
      var price = Math.round(Number(priceInput ? priceInput.value : box.getAttribute('data-price-value')) * 100) || 0;
      var list = box.querySelector('.js-offer-example');
      var lines = [];
      if (price > 0) {
        var fee = isVendorProduct ? share(price, market) : 0;
        var affiliate = share(price, field('.js-offer-aff').value);
        if (affiliate > 0) {
          lines.push(L('Affiliate sale at ', 'অ্যাফিলিয়েটের মাধ্যমে ') + taka(price) + L(': affiliate gets ', ' দামে বিক্রি হলে: অ্যাফিলিয়েট পাবে ') + taka(affiliate) + ', ' + seller + ' ' + taka(price - fee - affiliate));
        }
        if (mode === 'commission') {
          var earn = share(price, field('.js-offer-rpct').value);
          if (earn > 0) lines.push(L('Reseller sale at ', 'রিসেলারের মাধ্যমে ') + taka(price) + L(': reseller gets ', ' দামে বিক্রি হলে: রিসেলার পাবে ') + taka(earn) + ', ' + seller + ' ' + taka(price - fee - earn));
        }
        if (mode === 'price') {
          var base = Math.round(Number(field('.js-offer-rprice').value) * 100) || 0;
          if (base > 0) {
            var kept = base - (isVendorProduct ? share(base, market) : 0);
            lines.push(L('Reseller sale: ', 'রিসেলার বিক্রি করলে: ') + seller + ' ' + taka(kept) + L('. What the reseller charges above ', '। রিসেলার ') + taka(base) + L(' is the reseller\'s (less any platform fee).', '-এর উপরে যা নেবে তা তার (প্ল্যাটফর্ম ফি থাকলে বাদে)।'));
          }
        }
      }
      list.replaceChildren.apply(list, lines.map(function (text) {
        var item = document.createElement('li');
        item.textContent = text;
        return item;
      }));
    }

    box.addEventListener('input', render);
    box.addEventListener('change', render);
    if (priceInput) priceInput.addEventListener('input', render);
    render();
  }

  var start = function () { Array.prototype.forEach.call(document.querySelectorAll('.js-offer'), setup); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
}());
