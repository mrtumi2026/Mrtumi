(function () {
  function navUrl(url) {
    return window.__withPbSid ? window.__withPbSid(url) : url;
  }

  function productPath(product) {
    var slug = product && product.slug;
    if (typeof slug === 'string' && !slug.includes('?') && /^[a-zA-Z0-9_-]+$/.test(slug)) {
      return '/product/' + encodeURIComponent(slug);
    }
    var productId = Number(product && (product.product_id || product.id));
    return Number.isSafeInteger(productId) && productId > 0 ? '/product/' + productId : '/all-products';
  }

  function i18nStr(key, fallback) {
    var dict = window.__MT_I18N || {};
    return dict[key] || fallback;
  }

  function getCsrfToken() {
    var meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.getAttribute('content') || '' : '';
  }

  function jsonHeaders() {
    var headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    var csrf = getCsrfToken();
    if (csrf) {
      headers['X-CSRF-Token'] = csrf;
    }
    return headers;
  }

  function notify(type, msg) {
    if (window.toastr) {
      // Messages can contain product names typed by sellers, so they are shown as plain text.
      window.toastr.options = { positionClass: 'toast-top-right', timeOut: 3200, escapeHtml: true };
      window.toastr[type === 'error' ? 'error' : 'success'](msg);
    }
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // ─── Sync All Cart Badges, Subtotals, and Mini Cart Drawer ───
  window.syncCartUI = function (cartData, openDrawer) {
    var cart = (cartData && cartData.cart) || [];
    var count = typeof (cartData && cartData.cartCount) === 'number'
      ? cartData.cartCount
      : cart.reduce(function (s, i) { return s + (Number(i.qty) || 1); }, 0);
    var subtotal = typeof (cartData && cartData.cartSubtotal) === 'number'
      ? cartData.cartSubtotal
      : cart.reduce(function (s, i) { return s + (Number(i.price) || 0) * (Number(i.qty) || 1); }, 0);

    try {
      localStorage.setItem('pb_cart_backup', JSON.stringify(cart));
    } catch (_e) {}

    document.querySelectorAll('.js-cart-count').forEach(function (el) {
      el.textContent = count;
    });
    document.querySelectorAll('.js-cart-subtotal').forEach(function (el) {
      el.textContent = Number(subtotal).toLocaleString('en-IN');
    });

    var wrap = document.getElementById('miniCartItemsWrap');
    if (wrap) {
      if (!cart.length) {
        wrap.innerHTML =
          '<div class="text-center py-5 text-muted">' +
          '<div style="font-size:44px;" aria-hidden="true">🧺</div>' +
          '<p class="fw-semibold mt-2 mb-1">' + escapeHtml(i18nStr('miniCartEmptyTitle', 'Your cart is empty')) + '</p>' +
          '<small>' + escapeHtml(i18nStr('miniCartEmptySub', 'Add groceries or gift items to get started')) + '</small>' +
          '</div>';
      } else {
        var removeLabel = i18nStr('removeLabel', 'Remove');
        wrap.innerHTML = cart
          .map(function (it) {
            var lineTotal = Number(it.price) * Number(it.qty);
            return (
              '<div class="d-flex align-items-center justify-content-between border-bottom gap-2" style="padding:10px 0;">' +
              '  <div class="d-flex align-items-center gap-2">' +
              '    <img src="' + escapeHtml(it.image || '/uploads/brand/no-photo.svg') + '" style="width:50px;height:50px;border-radius:10px;object-fit:cover;" alt="" />' +
              '    <div>' +
              '      <a href="' + escapeHtml(navUrl(productPath(it))) + '" class="fw-bold small text-dark text-decoration-none d-block" style="max-width:170px;">' + escapeHtml(it.name) + '</a>' +
              '      <div class="text-muted" style="font-size:11.5px;">' + escapeHtml(it.size) + (it.color ? ' • ' + escapeHtml(it.color) : '') + ' • ৳' + Number(it.price).toLocaleString('en-IN') + '</div>' +
              '      <div class="input-group input-group-sm mt-1" style="width:96px;">' +
              '        <button type="button" class="btn btn-outline-secondary py-0 px-2" onclick="window.updateCartItemQty(\'' + escapeHtml(it.key) + '\',' + (Number(it.qty) - 1) + ')">−</button>' +
              '        <span class="form-control text-center py-0 px-1 fw-bold" style="font-size:12px;">' + Number(it.qty) + '</span>' +
              '        <button type="button" class="btn btn-outline-secondary py-0 px-2" onclick="window.updateCartItemQty(\'' + escapeHtml(it.key) + '\',' + (Number(it.qty) + 1) + ')">+</button>' +
              '      </div>' +
              '    </div>' +
              '  </div>' +
              '  <div class="text-end">' +
              '    <div class="fw-bold text-success small">৳' + lineTotal.toLocaleString('en-IN') + '</div>' +
              '    <button type="button" class="btn btn-link text-danger p-0 small text-decoration-none" style="font-size:12px;" onclick="window.removeCartItem(\'' + escapeHtml(it.key) + '\')" aria-label="' + escapeHtml(removeLabel) + '" title="' + escapeHtml(removeLabel) + '"><i class="fas fa-trash-alt" aria-hidden="true"></i></button>' +
              '  </div>' +
              '</div>'
            );
          })
          .join('');
      }
    }

    if (typeof window.onCartStateUpdated === 'function') {
      window.onCartStateUpdated({
        cart: cart,
        cartCount: count,
        cartSubtotal: subtotal,
        discount: cartData && typeof cartData.discount === 'number' ? cartData.discount : undefined,
      });
    }

    if (openDrawer && window.bootstrap) {
      var drawerEl = document.getElementById('miniCartDrawer');
      if (drawerEl) {
        window.bootstrap.Offcanvas.getOrCreateInstance(drawerEl).show();
      }
    }
  };

  // A seller's own Meta Pixel hears about an add-to-cart for that seller's product only.
  // It gets the product id, name and price: nothing about the customer.
  window.trackSellerPixel = function (info, eventName) {
    try {
      if (!info || !/^\d{8,20}$/.test(String(info.id || ''))) return;
      if (!window.fbq) {
        (function (f, b, e, v, n, t, s) {
          n = f.fbq = function () { n.callMethod ? n.callMethod.apply(n, arguments) : n.queue.push(arguments); };
          if (!f._fbq) f._fbq = n;
          n.push = n; n.loaded = true; n.version = '2.0'; n.queue = [];
          t = b.createElement(e); t.async = true; t.src = v;
          s = b.getElementsByTagName(e)[0]; s.parentNode.insertBefore(t, s);
        })(window, document, 'script', 'https://connect.facebook.net/en_US/fbevents.js');
      }
      window.__sellerPixelsInit = window.__sellerPixelsInit || {};
      if (!window.__sellerPixelsInit[info.id]) {
        window.fbq('set', 'autoConfig', false, String(info.id));
        window.fbq('init', String(info.id));
        window.__sellerPixelsInit[info.id] = true;
      }
      window.fbq('trackSingle', String(info.id), eventName, {
        content_ids: [String(info.product_id)],
        content_name: String(info.name || ''),
        content_type: 'product',
        value: Number(info.value) || 0,
        currency: 'BDT',
      });
    } catch (e) { /* tracking must never block shopping */ }
  };

  window.addToCartAjax = function (payload, opts) {
    opts = opts || {};
    return fetch('/cart/add', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify(payload),
    })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (!d || !d.success) {
          notify('error', (d && d.message) || i18nStr('networkErrorMsg', 'Unable to add item to cart.'));
          return d;
        }
        window.syncCartUI(d, Boolean(opts.openDrawer));
        notify('success', d.message);
        if (d.sellerPixel) window.trackSellerPixel(d.sellerPixel, 'AddToCart');
        if (opts.redirectToCheckout || d.redirect) {
          window.location.href = navUrl(d.redirect || '/customer/checkout');
        }
        return d;
      })
      .catch(function () {
        notify('error', i18nStr('networkErrorMsg', 'Network error — please try again.'));
      });
  };

  window.updateCartItemQty = function (key, newQty) {
    fetch('/cart/update', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ key: key, qty: newQty }),
    })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (d && d.success) window.syncCartUI(d, false);
      });
  };

  window.removeCartItem = function (key) {
    fetch('/cart/remove', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ key: key }),
    })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (d && d.success) {
          window.syncCartUI(d, false);
          notify('success', d.message || i18nStr('removedFromCartMsg', 'Item removed from cart.'));
        }
      });
  };

  // ─── Quick Order Modal Helpers ───
  window.changeQoQty = function (delta) {
    var inp = document.getElementById('qoQty');
    if (!inp) return;
    inp.value = Math.max(1, (parseInt(inp.value, 10) || 1) + delta);
    window.recalcQoTotal();
  };

  var quickQuoteVersion = 0;
  var quickQuoteTimer = null;
  window.recalcQoTotal = function () {
    var unit = Number((document.getElementById('qoUnitPriceVal') || {}).value || 0);
    var qty = Math.max(1, parseInt((document.getElementById('qoQty') || {}).value || '1', 10));
    var sel = document.getElementById('qoShipArea');
    var selected = sel && sel.options[sel.selectedIndex];
    var totEl = document.getElementById('qoTotalPayable');

    // Instant calculation so user sees total immediately without any server delay
    var ship = 0;
    if (selected && selected.value) {
      ship = Number(selected.getAttribute('data-ship') || selected.getAttribute('data-charge') || (Number(selected.getAttribute('data-charge-paisa') || 0) / 100) || 60);
    }
    var sub = unit * qty;
    if (window.__FREE_SHIP_MIN > 0 && sub >= window.__FREE_SHIP_MIN) ship = 0;

    if (!sel || !sel.value) {
      if (totEl) totEl.textContent = '—';
    } else {
      if (totEl) totEl.textContent = (sub + ship).toLocaleString('en-IN');
    }

    var mysqlMode = Boolean(sel && sel.dataset.mysqlCheckout === 'true');
    if (mysqlMode && sel && sel.value && !sel.disabled) {
      var quoteVersion = ++quickQuoteVersion;
      if (quickQuoteTimer) window.clearTimeout(quickQuoteTimer);
      quickQuoteTimer = window.setTimeout(function () {
        var payload = getSelectedQoPayload();
        var params = new URLSearchParams({ product_id: String(payload.product_id), qty: String(payload.qty), size: payload.size, color: payload.color, delivery_location_id: sel.value });
        fetch('/api/checkout/quick-quote?' + params.toString(), { headers: { Accept: 'application/json' } })
          .then(function (response) { return response.json().then(function (data) { if (!response.ok || !data.success) throw new Error(data.message || 'Quote unavailable.'); return data; }); })
          .then(function (quote) {
            if (quoteVersion !== quickQuoteVersion) return;
            if (totEl) totEl.textContent = (Number(quote.totalPaisa) / 100).toLocaleString('en-IN');
            var priceEl = document.getElementById('qoPrice');
            if (priceEl) priceEl.textContent = '৳' + (Number(quote.unitPricePaisa) / 100).toLocaleString('en-IN');
          })
          .catch(function () { /* preserve instant calculated total */ });
      }, 150);
    }
  };

  function loadQuickOrderDeliveryLocations() {
    var select = document.getElementById('qoShipArea');
    if (!select || select.dataset.mysqlCheckout !== 'true' || select.dataset.locationsLoaded === 'true') return Promise.resolve();
    if (select.dataset.locationsLoading === 'true') return select._locationsPromise || Promise.resolve();
    select.dataset.locationsLoading = 'true';
    select._locationsPromise = fetch('/api/checkout/delivery-locations', { headers: { Accept: 'application/json' } })
      .then(function (response) { return response.json().then(function (data) { if (!response.ok || !data.success) throw new Error(data.message || 'Delivery areas are unavailable.'); return data.locations || []; }); })
      .then(function (locations) {
        select.innerHTML = '';
        var isEn = window.__MT_I18N && window.__MT_I18N.locale === 'en';
        var availableLocations = locations.filter(function (location) { return location.division === 'Dhaka' || location.division === 'All'; });
        var placeholder = document.createElement('option');
        placeholder.value = '';
        placeholder.textContent = availableLocations.length ? (isEn ? 'Choose delivery area' : 'ডেলিভারি এলাকা নির্বাচন করুন') : (isEn ? 'Delivery areas are unavailable' : 'ডেলিভারি এলাকা পাওয়া যাচ্ছে না');
        select.appendChild(placeholder);
        availableLocations.forEach(function (location) {
          var option = document.createElement('option');
          var inside = location.division === 'Dhaka';
          var areaLabel = inside ? (isEn ? 'Inside Dhaka' : 'ঢাকার ভিতরে') : (isEn ? 'Outside Dhaka' : 'ঢাকার বাইরে');
          var charge = Number(location.delivery_charge_paisa) / 100;
          option.value = String(location.id);
          option.setAttribute('data-charge-paisa', String(location.delivery_charge_paisa));
          option.setAttribute('data-charge', String(charge));
          option.setAttribute('data-ship', String(charge));
          option.textContent = areaLabel + ' (৳' + charge.toLocaleString(isEn ? 'en-IN' : 'bn-BD') + ')';
          select.appendChild(option);
        });
        select.disabled = locations.length === 0;
        if (locations.length) select.value = String(locations[0].id);
        select.dataset.locationsLoaded = 'true';
        window.recalcQoTotal();
      })
      .catch(function () {
        if (!select.options || select.options.length <= 1) {
          select.innerHTML = '<option value="">' + (window.__MT_I18N && window.__MT_I18N.locale === 'en' ? 'Choose delivery area' : 'ডেলিভারি এলাকা নির্বাচন করুন') + '</option>' +
            '<option value="1" data-ship="60" data-charge="60">ঢাকার ভিতরে (৳৬০)</option>' +
            '<option value="2" data-ship="120" data-charge="120">ঢাকার বাইরে (৳১২০)</option>';
        }
      })
      .finally(function () { delete select.dataset.locationsLoading; });
    return select._locationsPromise;
  }

  function updateQuickOrderPaymentFields() {
    var select = document.getElementById('qoPaymentMethod');
    var fields = document.getElementById('qoManualPaymentFields');
    var sender = document.getElementById('qoSenderNumber');
    var trx = document.getElementById('qoTrxId');
    if (!select || !fields || !sender || !trx) return;
    var option = select.options[select.selectedIndex];
    var manual = Boolean(option && option.dataset.gatewayType === 'manual');
    fields.style.display = manual ? 'block' : 'none';
    sender.required = manual;
    trx.required = manual;
    if (manual) {
      var isEn = window.__MT_I18N && window.__MT_I18N.locale === 'en';
      document.getElementById('qoManualPaymentAccount').textContent = (isEn ? 'Account: ' : 'অ্যাকাউন্ট নম্বর: ') + (option.dataset.account || (isEn ? 'Not configured' : 'কনফিগার করা হয়নি'));
      document.getElementById('qoManualPaymentInstructions').textContent = option.dataset.instructions || (isEn ? 'Send the exact order amount, then enter your sender number and TrxID.' : 'অর্ডারের সঠিক পরিমাণ পাঠিয়ে প্রেরকের নম্বর ও TrxID দিন।');
    } else {
      sender.value = '';
      trx.value = '';
    }
  }

  function loadQuickOrderPaymentMethods() {
    var select = document.getElementById('qoPaymentMethod');
    if (!select) return Promise.resolve();
    if (select.dataset.methodsLoaded === 'true') return Promise.resolve();
    if (select._methodsPromise) return select._methodsPromise;
    select.addEventListener('change', updateQuickOrderPaymentFields);
    select._methodsPromise = fetch('/api/checkout/payment-methods', { headers: { Accept: 'application/json' } })
      .then(function (response) { return response.json().then(function (data) { if (!response.ok || !data.success) throw new Error('Payment methods unavailable.'); return data.methods || []; }); })
      .then(function (methods) {
        // Replace the COD-only default with exactly the methods the server reports as
        // enabled and configured. No fallback or default wallet options are injected.
        if (Array.isArray(methods) && methods.length) {
          select.innerHTML = '';
          methods.forEach(function (method) {
            var option = document.createElement('option');
            option.value = String(method.code);
            option.textContent = String(method.name);
            option.dataset.gatewayType = String(method.gateway_type || (method.mode === 'manual' ? 'manual' : 'auto'));
            option.dataset.account = String(method.account_number || '');
            option.dataset.instructions = String(method.instructions || '');
            select.appendChild(option);
          });
          select.value = methods.some(function (method) { return method.code === 'cod'; }) ? 'cod' : String(methods[0].code);
        }
        select.dataset.methodsLoaded = 'true';
        updateQuickOrderPaymentFields();
      })
      .catch(function () { select.value = 'cod'; updateQuickOrderPaymentFields(); });
    return select._methodsPromise;
  }

  function newQuickOrderRequestKey() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
      var bytes = new Uint8Array(16);
      window.crypto.getRandomValues(bytes);
      return Array.prototype.map.call(bytes, function (value) { return value.toString(16).padStart(2, '0'); }).join('');
    }
    return (Date.now().toString(36) + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2)).padEnd(24, '0').slice(0, 32);
  }

  window.openQuickOrder = function (prod) {
    var modalEl = document.getElementById('quickOptionModal');
    if (!modalEl) return;
    document.getElementById('qoProdId').value = prod.id;
    document.getElementById('qoUnitPriceVal').value = prod.price;
    document.getElementById('qoTitle').textContent = prod.name;
    document.getElementById('qoPrice').textContent = '৳' + Number(prod.price).toLocaleString('en-IN');
    var oldEl = document.getElementById('qoOldPrice');
    if (oldEl) {
      oldEl.textContent = Number(prod.oldPrice) > Number(prod.price)
        ? '৳' + Number(prod.oldPrice).toLocaleString('en-IN')
        : '';
    }
    document.getElementById('qoImg').src = prod.image;
    document.getElementById('qoQty').value = 1;
    var requestKey = document.getElementById('qoRequestKey');
    if (requestKey) requestKey.value = newQuickOrderRequestKey();
    loadQuickOrderDeliveryLocations();
    loadQuickOrderPaymentMethods();

    var sizesWrap = document.getElementById('qoSizesWrap');
    var sizes = String(prod.sizes || 'Standard').split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    sizesWrap.innerHTML = sizes
      .map(function (sz, i) {
        return (
          '<input type="radio" class="btn-check" name="qo_size" id="qosz_' + i + '" value="' + escapeHtml(sz) + '" ' + (i === 0 ? 'checked' : '') + ' />' +
          '<label class="btn btn-sm btn-outline-success me-1 mb-1" for="qosz_' + i + '">' + escapeHtml(sz) + '</label>'
        );
      })
      .join('');

    var colorsGroup = document.getElementById('qoColorsGroup');
    var colorsWrap = document.getElementById('qoColorsWrap');
    var colors = String(prod.colors || '').split(',').map(function (c) { return c.trim(); }).filter(Boolean);
    if (colors.length && colorsGroup && colorsWrap) {
      colorsGroup.style.display = 'block';
      colorsWrap.innerHTML = colors
        .map(function (cl, i) {
          return (
            '<input type="radio" class="btn-check" name="qo_color" id="qocl_' + i + '" value="' + escapeHtml(cl) + '" ' + (i === 0 ? 'checked' : '') + ' />' +
            '<label class="btn btn-sm btn-outline-secondary me-1 mb-1" for="qocl_' + i + '">' + escapeHtml(cl) + '</label>'
          );
        })
        .join('');
    } else if (colorsGroup) {
      colorsGroup.style.display = 'none';
      if (colorsWrap) colorsWrap.innerHTML = '';
    }
    sizesWrap.onchange = window.recalcQoTotal;
    if (colorsWrap) colorsWrap.onchange = window.recalcQoTotal;

    window.recalcQoTotal();
    window.bootstrap.Modal.getOrCreateInstance(modalEl).show();
  };

  function getSelectedQoPayload() {
    var szEl = document.querySelector('input[name="qo_size"]:checked');
    var clEl = document.querySelector('input[name="qo_color"]:checked');
    return {
      product_id: Number(document.getElementById('qoProdId').value),
      qty: Math.max(1, parseInt(document.getElementById('qoQty').value || '1', 10)),
      size: szEl ? szEl.value : 'Standard',
      color: clEl ? clEl.value : '',
    };
  }

  // Countdown timers
  function initCountdowns() {
    document.querySelectorAll('[data-countdown]').forEach(function (el) {
      var target = new Date(el.getAttribute('data-countdown')).getTime();
      if (!Number.isFinite(target)) return;
      // Reload once when a running offer ends, so ended offers leave the page.
      var wasRunning = target > Date.now();
      var timer = null;
      function tick() {
        var diff = Math.max(0, target - Date.now());
        if (diff === 0 && wasRunning) {
          wasRunning = false;
          if (timer) clearInterval(timer);
          window.setTimeout(function () { window.location.reload(); }, 1500);
        }
        var d = Math.floor(diff / 86400000);
        var h = Math.floor((diff % 86400000) / 3600000);
        var m = Math.floor((diff % 3600000) / 60000);
        var s = Math.floor((diff % 60000) / 1000);
        var dEl = el.querySelector('.cd-d');
        var hEl = el.querySelector('.cd-h');
        var mEl = el.querySelector('.cd-m');
        var sEl = el.querySelector('.cd-s');
        var bangla = (document.documentElement.lang || '').indexOf('bn') === 0;
        var show = function (text) { return bangla ? text.replace(/\d/g, function (n) { return '০১২৩৪৫৬৭৮৯'.charAt(n); }) : text; };
        if (dEl) dEl.textContent = show(String(d));
        if (hEl) hEl.textContent = show(String(h).padStart(2, '0'));
        if (mEl) mEl.textContent = show(String(m).padStart(2, '0'));
        if (sEl) sEl.textContent = show(String(s).padStart(2, '0'));
      }
      tick();
      timer = setInterval(tick, 1000);
    });
  }

  // Home page rails: swipe or arrows, and they move on by themselves unless someone is using them.
  function initRails() {
    var calm = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    document.querySelectorAll('[data-rail]').forEach(function (rail) {
      var track = rail.querySelector('.rail-track');
      var arrows = rail.querySelectorAll('[data-rail-step]');
      if (!track) return;
      var holdUntil = 0;
      var visible = !('IntersectionObserver' in window);
      function overflowing() { return track.scrollWidth - track.clientWidth > 4; }
      function sync() { arrows.forEach(function (button) { button.hidden = !overflowing(); }); }
      function move(step) {
        var atEnd = track.scrollLeft + track.clientWidth >= track.scrollWidth - 4;
        var atStart = track.scrollLeft <= 4;
        var gap = parseFloat(window.getComputedStyle(track).columnGap) || 6;
        var left = track.scrollLeft + step * (track.clientWidth + gap);
        if (step > 0 && atEnd) left = 0;
        if (step < 0 && atStart) left = track.scrollWidth;
        track.scrollTo({ left: left, behavior: calm ? 'auto' : 'smooth' });
      }
      function hold() { holdUntil = Date.now() + 8000; }
      arrows.forEach(function (button) {
        button.addEventListener('click', function () { hold(); move(Number(button.getAttribute('data-rail-step'))); });
      });
      ['pointerdown', 'touchstart', 'wheel', 'focusin', 'mousemove'].forEach(function (name) {
        rail.addEventListener(name, hold, { passive: true });
      });
      if (!visible) new IntersectionObserver(function (entries) { visible = entries[0].isIntersecting; }, { threshold: 0.4 }).observe(rail);
      window.addEventListener('resize', sync);
      sync();
      // The pages move on by themselves for everyone. With "reduce motion" on, the page changes at once, without the glide.
      window.setInterval(function () {
        if (!visible || document.hidden || Date.now() < holdUntil || !overflowing() || document.querySelector('.modal.show, .offcanvas.show')) return;
        move(1);
      }, 4500);
    });
  }

  function initProductSearchSuggestions() {
    var input = document.getElementById('storeMainSearch');
    var form = input && input.closest('form');
    if (!input || !form) return;

    var list = document.createElement('div');
    list.className = 'store-search-suggestions';
    list.id = 'storeSearchSuggestions';
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-label', input.getAttribute('aria-label') || input.placeholder || 'Product suggestions');
    list.hidden = true;
    form.appendChild(list);
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-controls', list.id);
    input.setAttribute('aria-expanded', 'false');

    var timer = null;
    var controller = null;
    function closeSuggestions() {
      list.hidden = true;
      input.setAttribute('aria-expanded', 'false');
      input.removeAttribute('aria-activedescendant');
    }
    function renderSuggestions(items) {
      list.replaceChildren();
      if (!items.length) { closeSuggestions(); return; }
      items.slice(0, 5).forEach(function (item, index) {
        var link = document.createElement('a');
        link.className = 'store-search-suggestion';
        link.id = 'store-search-suggestion-' + index;
        link.setAttribute('role', 'option');
        link.setAttribute('aria-selected', 'false');
        link.href = navUrl(productPath(item));
        var image = document.createElement('img');
        image.src = item.image || '/uploads/brand/no-photo.svg';
        image.alt = '';
        image.loading = 'lazy';
        var title = document.createElement('span');
        title.className = 'store-search-suggestion-name';
        title.textContent = item.name || '';
        var price = document.createElement('strong');
        price.textContent = item.formatted_price || ('৳' + Number(item.price || 0).toLocaleString('en-IN'));
        link.append(image, title, price);
        link.addEventListener('mousedown', function (event) { event.preventDefault(); });
        link.addEventListener('click', closeSuggestions);
        list.appendChild(link);
      });
      list.hidden = false;
      input.setAttribute('aria-expanded', 'true');
    }
    input.addEventListener('input', function () {
      if (timer) window.clearTimeout(timer);
      if (controller) controller.abort();
      var query = input.value.trim();
      if (query.length < 2) { closeSuggestions(); return; }
      timer = window.setTimeout(function () {
        controller = typeof AbortController === 'function' ? new AbortController() : null;
        var options = { headers: { Accept: 'application/json' }, credentials: 'same-origin' };
        if (controller) options.signal = controller.signal;
        fetch('/api/search-suggestions?q=' + encodeURIComponent(query), options)
          .then(function (response) { if (!response.ok) throw new Error('Suggestions unavailable'); return response.json(); })
          .then(function (data) {
            if (input.value.trim() !== query) return;
            renderSuggestions(Array.isArray(data.suggestions) ? data.suggestions : []);
          })
          .catch(function (error) { if (error.name !== 'AbortError') closeSuggestions(); });
      }, 300);
    });
    input.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') { closeSuggestions(); return; }
      if (event.key === 'ArrowDown' && !list.hidden) {
        var first = list.querySelector('a');
        if (first) { event.preventDefault(); first.focus(); }
      }
    });
    document.addEventListener('click', function (event) {
      if (!form.contains(event.target)) closeSuggestions();
    });
  }

  document.addEventListener('DOMContentLoaded', function () {
    initRails();
    initProductSearchSuggestions();
    initCountdowns();
    window.syncCartUI({ cart: window.__INITIAL_CART || [] }, false);

    // Product Detail Image Gallery Thumbnails
    document.querySelectorAll('.js-gallery-thumb').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var src = btn.getAttribute('data-src');
        var mainImg = document.getElementById('mainProdImg');
        if (mainImg && src) {
          mainImg.src = src;
        }
        document.querySelectorAll('.js-gallery-thumb').forEach(function (b) {
          b.classList.remove('border-success', 'border-2');
        });
        btn.classList.add('border-success', 'border-2');
      });
    });

    // Product Detail Structured Variant Radio Sync
    document.querySelectorAll('.js-variant-radio').forEach(function (radio) {
      function showChoice() {
        if (!radio.checked) return;
        // The crossed-out price and discount belong to the starting price only.
        var isBase = radio.getAttribute('data-base-price') !== '0';
        document.querySelectorAll('.js-base-price-only').forEach(function (el) { el.classList.toggle('d-none', !isBase); });
        var badge = document.getElementById('prodStockBadge');
        if (badge && radio.getAttribute('data-stock-text')) {
          badge.textContent = radio.getAttribute('data-stock-text');
          badge.className = 'badge ' + radio.getAttribute('data-stock-class');
        }
        // A colour with its own photo shows it; any other option goes back to the main photo.
        var mainImg = document.getElementById('mainProdImg');
        var photo = radio.getAttribute('data-image') || (mainImg && mainImg.getAttribute('data-original'));
        if (mainImg && photo && mainImg.getAttribute('src') !== photo) {
          mainImg.setAttribute('src', photo);
          document.querySelectorAll('.js-gallery-thumb').forEach(function (b) {
            b.classList.toggle('border-success', b.getAttribute('data-src') === photo);
            b.classList.toggle('border-2', b.getAttribute('data-src') === photo);
          });
        }
        // The pack shown with the product details follows the size picked.
        var unitEl = document.getElementById('prodUnitText');
        if (unitEl) unitEl.textContent = radio.getAttribute('data-size') || unitEl.getAttribute('data-original');
        var priceText = radio.getAttribute('data-price-formatted');
        var sku = radio.getAttribute('data-sku');
        var stock = Number(radio.getAttribute('data-stock') || 0);
        var priceEl = document.getElementById('prodActivePrice');
        var skuEl = document.getElementById('prodSkuText');
        var qtyInput = document.getElementById('pQty');
        var addBtn = document.getElementById('prodAddCartBtn');
        var buyBtn = document.getElementById('prodBuyNowBtn');

        if (priceEl && priceText) priceEl.textContent = priceText;
        if (skuEl && sku) skuEl.textContent = sku;
        if (qtyInput) {
          qtyInput.max = String(Math.max(1, stock));
          if (parseInt(qtyInput.value || '1', 10) > Math.max(1, stock)) {
            qtyInput.value = String(Math.max(1, stock));
          }
        }
        if (addBtn) addBtn.disabled = stock <= 0;
        if (buyBtn) buyBtn.disabled = stock <= 0;
      }
      radio.addEventListener('change', showChoice);
      showChoice();
    });

    // Delegated clicks for Product Card Add-to-Cart & Quick-Order buttons
    document.addEventListener('click', function (e) {
      var addBtn = e.target.closest('.js-add-to-cart');
      if (addBtn) {
        e.preventDefault();
        var pid = Number(addBtn.getAttribute('data-id'));
        var sz = addBtn.getAttribute('data-size') || 'Standard';
        addBtn.disabled = true;
        window.addToCartAjax({ product_id: pid, qty: 1, size: sz }, { openDrawer: true }).finally(function () {
          addBtn.disabled = false;
        });
        return;
      }

      var qoBtn = e.target.closest('.js-quick-order');
      if (qoBtn) {
        e.preventDefault();
        window.openQuickOrder({
          id: qoBtn.getAttribute('data-id'),
          name: qoBtn.getAttribute('data-name'),
          price: qoBtn.getAttribute('data-price'),
          oldPrice: qoBtn.getAttribute('data-old-price'),
          image: qoBtn.getAttribute('data-image'),
          sizes: qoBtn.getAttribute('data-sizes'),
          colors: qoBtn.getAttribute('data-colors'),
        });
      }
    });

    // Quick Option Modal: Add to Cart & Go to Checkout buttons
    var qoAddBtn = document.getElementById('qoAddToCartBtn');
    if (qoAddBtn) {
      qoAddBtn.addEventListener('click', function () {
        var modalEl = document.getElementById('quickOptionModal');
        window.addToCartAjax(getSelectedQoPayload(), { openDrawer: true }).then(function (d) {
          if (d && d.success && modalEl && window.bootstrap) {
            window.bootstrap.Modal.getOrCreateInstance(modalEl).hide();
          }
        });
      });
    }

    var qoBuyBtn = document.getElementById('qoBuyNowCheckoutBtn');
    if (qoBuyBtn) {
      qoBuyBtn.addEventListener('click', function () {
        var payload = getSelectedQoPayload();
        payload.buy_now = 1;
        window.addToCartAjax(payload, { redirectToCheckout: true });
      });
    }

    // Quick Option Modal: Direct 1-Click COD Order Submit
    var qoDirectForm = document.getElementById('qoDirectOrderForm');
    if (qoDirectForm) {
      qoDirectForm.addEventListener('submit', function (e) {
        e.preventDefault();
        var submitBtn = document.getElementById('qoDirectSubmitBtn');
        var deliverySelect = document.getElementById('qoShipArea');
        if (deliverySelect && deliverySelect.dataset.mysqlCheckout === 'true' && (!deliverySelect.value || deliverySelect.disabled)) {
          notify('error', i18nStr('deliveryUnavailable', 'Select an available delivery area before ordering.'));
          return;
        }
        var fd = new FormData(qoDirectForm);
        var body = Object.assign(getSelectedQoPayload(), Object.fromEntries(fd.entries()));
        if (submitBtn) submitBtn.disabled = true;
        fetch('/order/quick-submit', {
          method: 'POST',
          headers: jsonHeaders(),
          body: JSON.stringify(body),
        })
          .then(function (r) { return r.json(); })
          .then(function (d) {
            if (d && d.success && d.redirect) {
              notify('success', d.message);
              window.location.href = navUrl(d.redirect);
            } else {
              var errMsg = (d && (d.message || (d.error && d.error.message))) || i18nStr('networkErrorMsg', 'Unable to place order.');
              if (d && d.error && d.error.code === 'ACCOUNT_PASSWORD_REQUIRED' && window.mtShowAccountPassword) {
                window.mtShowAccountPassword(errMsg);
              }
              notify('error', errMsg);
              if (submitBtn) submitBtn.disabled = false;
            }
          })
          .catch(function () {
            notify('error', i18nStr('networkErrorMsg', 'Network error — please try again.'));
            if (submitBtn) submitBtn.disabled = false;
          });
      });
    }

    // Single Product Page Add-to-Cart & Buy-Now AJAX handler
    var prodForm = document.getElementById('productCartForm');
    if (prodForm) {
      var buyNowClicked = false;
      var buyBtnEl = prodForm.querySelector('[name="buy_now"]');
      if (buyBtnEl) {
        buyBtnEl.addEventListener('click', function () { buyNowClicked = true; });
      }
      var addCartBtnEl = prodForm.querySelector('.js-prod-add-btn');
      if (addCartBtnEl) {
        addCartBtnEl.addEventListener('click', function () { buyNowClicked = false; });
      }

      prodForm.addEventListener('submit', function (e) {
        // The wishlist button has its own formaction, so the browser must send it normally.
        if (e.submitter && e.submitter.id === 'prodWishlistBtn') return;
        e.preventDefault();
        var variantRadios = prodForm.querySelectorAll('input[name="variant_id"]');
        if (variantRadios.length > 0 && !prodForm.querySelector('input[name="variant_id"]:checked')) {
          notify('error', i18nStr('selectRequiredVariant', 'Please select an option first.'));
          return;
        }
        var fd = new FormData(prodForm);
        var payload = Object.fromEntries(fd.entries());
        if (buyNowClicked) payload.buy_now = 1;
        else delete payload.buy_now;

        window.addToCartAjax(payload, {
          openDrawer: !buyNowClicked,
          redirectToCheckout: buyNowClicked,
        });
      });
    }

    // Live Support Widget
    var lsFab = document.getElementById('lsFabBtn');
    var lsBox = document.getElementById('lsChatBox');
    var lsClose = document.getElementById('lsCloseBtn');
    var lsForm = document.getElementById('lsChatForm');
    var lsInput = document.getElementById('lsChatInput');
    var lsMsgs = document.getElementById('lsChatMsgs');

    if (lsFab && lsBox) {
      lsFab.addEventListener('click', function () { lsBox.classList.toggle('open'); });
      lsClose.addEventListener('click', function () { lsBox.classList.remove('open'); });

      function addLsBubble(role, txt) {
        var d = document.createElement('div');
        d.className = 'mb-2 d-flex ' + (role === 'user' ? 'justify-content-end' : 'justify-content-start');
        var b = document.createElement('div');
        b.style.maxWidth = '85%';
        b.style.padding = '8px 12px';
        b.style.borderRadius = '12px';
        b.style.fontSize = '13px';
        b.style.whiteSpace = 'pre-wrap';
        if (role === 'user') { b.style.background = '#0d3b26'; b.style.color = '#fff'; }
        else { b.style.background = '#f1f5f9'; b.style.color = '#1e293b'; }
        b.textContent = txt;
        d.appendChild(b);
        lsMsgs.appendChild(d);
        lsMsgs.scrollTop = lsMsgs.scrollHeight;
      }

      // Product cards under an answer. Text is set with textContent, and only same-site links are used.
      function addLsCards(cards) {
        (cards || []).forEach(function (c) {
          if (!c || String(c.url).indexOf('/product/') !== 0) return;
          var card = document.createElement('a');
          card.className = 'ls-card';
          card.href = navUrl(c.url);
          if (c.image) {
            var img = document.createElement('img');
            img.src = c.image;
            img.alt = '';
            img.loading = 'lazy';
            card.appendChild(img);
          }
          var info = document.createElement('span');
          info.className = 'ls-card-info';
          var name = document.createElement('span');
          name.textContent = c.name;
          var price = document.createElement('strong');
          price.textContent = '৳' + c.price;
          if (c.oldPrice) {
            var old = document.createElement('del');
            old.textContent = '৳' + c.oldPrice;
            price.appendChild(old);
          }
          info.appendChild(name);
          info.appendChild(price);
          card.appendChild(info);
          var cta = document.createElement('span');
          cta.className = 'ls-card-cta';
          cta.textContent = lsBox.getAttribute(c.inStock ? 'data-order' : 'data-view');
          card.appendChild(cta);
          lsMsgs.appendChild(card);
        });
      }

      var lsBusy = false;
      function sendLs(q) {
        if (!q || lsBusy) return;
        lsBusy = true;
        addLsBubble('user', q);
        lsInput.value = '';
        addLsBubble('bot', lsBox.getAttribute('data-wait') || '…');
        var waiting = lsMsgs.lastChild;
        var finish = function (text, cards) {
          waiting.remove();
          addLsBubble('bot', text || lsBox.getAttribute('data-fail'));
          addLsCards(cards);
          lsBusy = false;
        };
        fetch('/api/store-assistant', {
          method: 'POST',
          headers: jsonHeaders(),
          body: JSON.stringify({ message: q }),
        })
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (d) { finish(d && d.reply, d && d.cards); })
          .catch(function () { finish(''); });
      }

      lsForm.addEventListener('submit', function (e) {
        e.preventDefault();
        sendLs(lsInput.value.trim());
      });

      document.querySelectorAll('.ls-quick-btn').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var action = btn.getAttribute('data-action');
          if (action === 'complaint') {
            lsBox.classList.remove('open');
            new bootstrap.Modal(document.getElementById('complaintModal')).show();
          } else {
            sendLs(btn.getAttribute('data-q'));
          }
        });
      });
    }

    // Complaint Modal Submit
    var compForm = document.getElementById('complaintForm');
    if (compForm) {
      compForm.addEventListener('submit', function (e) {
        e.preventDefault();
        var fd = new FormData(compForm);
        var payload = Object.fromEntries(fd.entries());
        fetch('/api/complaint', {
          method: 'POST',
          headers: jsonHeaders(),
          body: JSON.stringify(payload),
        })
          .then(function (r) { return r.json(); })
          .then(function (d) {
            if (!d || !d.success) {
              notify('error', (d && d.message) || i18nStr('networkErrorMsg', 'Error submitting form.'));
              return;
            }
            notify('success', d.message);
            compForm.reset();
            var inst = bootstrap.Modal.getInstance(document.getElementById('complaintModal'));
            if (inst) inst.hide();
          });
      });
    }

    // Promotional offer popup: shown once a day, and never over the checkout or cart.
    var promo = document.getElementById('promoPopup');
    if (promo && !/^\/(cart|customer\/checkout|campaign\/|order-success)/.test(window.location.pathname)) {
      var promoKey = 'mt_offer_seen';
      var promoStamp = new Date().toDateString() + '|' + promo.getAttribute('data-offer');
      var promoSeen = false;
      try { promoSeen = window.localStorage.getItem(promoKey) === promoStamp; } catch (_e) { promoSeen = false; }
      if (!promoSeen) {
        setTimeout(function () {
          if (document.querySelector('.modal.show, .offcanvas.show')) return;
          promo.hidden = false;
          try { window.localStorage.setItem(promoKey, promoStamp); } catch (_e) { /* shown again next page */ }
        }, 2500);
      }
      promo.addEventListener('click', function (event) {
        if (event.target === promo || event.target.closest('.promo-popup-close')) promo.hidden = true;
      });
      document.addEventListener('keydown', function (event) { if (event.key === 'Escape') promo.hidden = true; });
    }

    // Verified Order Social Proof Popup
    var voToast = document.getElementById('verifiedOrderToast');
    if (voToast) {
      setTimeout(function () {
        fetch('/api/recent-verified-order')
          .then(function (r) { return r.json(); })
          .then(function (d) {
            if (!d || !d.enabled) return;
            document.getElementById('voImg').src = d.image;
            document.getElementById('voCust').textContent = d.customer;
            document.getElementById('voProd').textContent = d.product;
            document.getElementById('voLink').href = navUrl(d.url);
            voToast.classList.add('show');
            setTimeout(function () { voToast.classList.remove('show'); }, 6500);
          })
          .catch(function () {});
      }, 4500);
    }
  });

  // Category sheet: filter as you type; a category with sub-categories opens them in place.
  var catSheet = document.getElementById('categorySheet');
  if (catSheet) {
    var catSearch = document.getElementById('categorySheetSearch');
    var closeSubs = function (except) {
      catSheet.querySelectorAll('[data-cat-expand]').forEach(function (tile) {
        if (tile === except) return;
        tile.setAttribute('aria-expanded', 'false');
        document.getElementById(tile.getAttribute('data-cat-expand')).hidden = true;
      });
    };
    catSheet.addEventListener('click', function (event) {
      var tile = event.target.closest('[data-cat-expand]');
      if (!tile) return;
      event.preventDefault();
      var panel = document.getElementById(tile.getAttribute('data-cat-expand'));
      var open = panel.hidden;
      closeSubs(tile);
      panel.hidden = !open;
      tile.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (open) panel.scrollIntoView({ block: 'nearest' });
    });
    catSearch.addEventListener('input', function () {
      var term = catSearch.value.trim().toLowerCase();
      var shown = 0;
      closeSubs();
      catSheet.querySelectorAll('.store-cat-item').forEach(function (item) {
        var match = !term || item.getAttribute('data-search').indexOf(term) !== -1;
        item.hidden = !match;
        if (match) shown += 1;
      });
      catSheet.querySelector('.store-cat-empty').hidden = shown > 0;
    });
  }
})();
