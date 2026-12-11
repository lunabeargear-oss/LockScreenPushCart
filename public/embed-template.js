/*! LockScreenPushCart storefront embed — VIP Wallet Pass pill + Cart Pusher.
 * Squarespace: Settings > Developer Tools > Code Injection > Footer
 *   <script src="https://lockscreenpushcart.onrender.com/embed/luna-bear-gear.js" defer><\/script>
 * Optional attributes: data-position="left|right" (default left), data-bottom="18" (px), data-side="16" (px)
 */
(function () {
  'use strict';
  if (window.__lockpassLoaded) return;
  window.__lockpassLoaded = true;

  var CFG = __LP_CONFIG__;
  var BASE = CFG.base, SLUG = CFG.slug;
  var K = { s: 'lp_serial_' + SLUG, t: 'lp_token_' + SLUG, d: 'lp_dismissed_' + SLUG, c: 'lp_lastcount_' + SLUG, o: 'lp_postpurchase_' + SLUG };
  var script = document.currentScript || document.querySelector('script[src*="/embed/' + SLUG + '.js"]');
  var attr = function (n, d) { var v = script && script.getAttribute(n); return v === null || v === undefined || v === '' ? d : v; };
  var SIDE = attr('data-position', 'left') === 'right' ? 'right' : 'left';
  var BOTTOM = parseInt(attr('data-bottom', '18'), 10) || 18;
  var SIDEPX = parseInt(attr('data-side', '16'), 10) || 16;
  var DEBUG = false;
  try { DEBUG = localStorage.getItem('lp_debug') === '1'; } catch (e) {}

  function log() { if (DEBUG && window.console) console.log.apply(console, ['[lockpass]'].concat([].slice.call(arguments))); }
  function get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function set(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
  function path() { return location.pathname || '/'; }
  var RE_CART = new RegExp('^/(cart|checkout)(/|$)', 'i');
  var RE_CHECKOUT = new RegExp('^/checkout(/|$)', 'i');
  var RE_DONE = new RegExp('order-confirm|order-complete|thank-you|checkout/.*(confirm|complete|success)', 'i');

  // Adopt a pass handed back from the join page: ...#lp=<serial>.<token>
  var m = new RegExp('[#&]lp=([^&]+)').exec(location.hash || '');
  if (m) {
    var parts = decodeURIComponent(m[1]).split('.');
    if (parts.length === 2 && parts[0] && parts[1]) {
      set(K.s, parts[0]); set(K.t, parts[1]);
      try { history.replaceState(null, '', location.pathname + location.search); } catch (e) {}
    }
  }
  function serial() { return get(K.s); }
  function token() { return get(K.t); }
  function isMember() { return !!(serial() && token()); }
  var isDone = RE_DONE.test(path() + location.search);

  // ---------------- styles ----------------
  var css = document.createElement('style');
  css.textContent =
    '#lp-vip-pill{position:fixed;' + SIDE + ':' + SIDEPX + 'px;bottom:' + BOTTOM + 'px;bottom:calc(' + BOTTOM + 'px + env(safe-area-inset-bottom,0px));z-index:9990;display:flex;align-items:center;max-width:calc(100vw - ' + (SIDEPX * 2) + 'px);background:#1A3A2A;color:#FAF6EE;border:1px solid #D4AF37;border-radius:999px;box-shadow:0 6px 20px rgba(0,0,0,.25);font:600 13px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}' +
    '#lp-vip-pill button{all:unset;cursor:pointer;box-sizing:border-box}' +
    '#lp-vip-pill .lp-open{padding:11px 4px 11px 14px;color:#D4AF37;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
    '#lp-vip-pill .lp-x{padding:9px 12px 9px 8px;color:#FAF6EE;opacity:.7;font-size:16px;line-height:1}' +
    '#lp-vip-modal{display:none;position:fixed;inset:0;z-index:2147483000;background:rgba(15,28,21,.6);align-items:center;justify-content:center;padding:16px;box-sizing:border-box;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}' +
    '#lp-vip-modal.lp-on{display:flex}' +
    '#lp-vip-modal *{box-sizing:border-box}' +
    '#lp-vip-modal .lp-card{width:100%;max-width:380px;max-height:calc(100vh - 32px);overflow-y:auto;background:#FAF6EE;color:#14261C;border:1px solid #D4AF37;border-radius:18px;padding:20px;box-shadow:0 20px 50px rgba(0,0,0,.35)}' +
    '#lp-vip-modal .lp-head{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px}' +
    '#lp-vip-modal .lp-title{font-size:17px;font-weight:800;color:#1A3A2A}' +
    '#lp-vip-modal .lp-close{all:unset;cursor:pointer;font-size:22px;line-height:1;color:#6B7A70;padding:4px 6px}' +
    '#lp-vip-modal p{margin:0 0 12px;font-size:14px;line-height:1.45;color:#3D4D43}' +
    '#lp-vip-modal input[type=text],#lp-vip-modal input[type=email]{display:block;width:100%;padding:12px;margin:0 0 8px;border:1px solid #CFC7B4;border-radius:10px;background:#fff;color:#14261C;font-size:16px}' +
    '#lp-vip-modal label.lp-consent{display:flex;gap:8px;align-items:flex-start;font-size:12px;line-height:1.4;color:#3D4D43;margin:4px 0 12px}' +
    '#lp-vip-modal .lp-btn{display:block;width:100%;text-align:center;padding:13px;border:0;border-radius:12px;font-weight:700;font-size:15px;cursor:pointer;text-decoration:none;margin-top:8px}' +
    '#lp-vip-modal .lp-gold{background:#D4AF37;color:#1A3A2A}' +
    '#lp-vip-modal .lp-dark{background:#000;color:#fff}' +
    '#lp-vip-modal .lp-white{background:#fff;color:#1F1F1F;border:1px solid #CFCFCF}' +
    '#lp-vip-modal .lp-err{color:#9B1C1C;font-size:13px;margin-top:6px;display:none}';

  // ---------------- modal ----------------
  var modal, pill;
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; }
  function closeModal() { if (modal) modal.classList.remove('lp-on'); }
  function buildModal() {
    if (modal) return modal;
    modal = el('div'); modal.id = 'lp-vip-modal';
    modal.setAttribute('role', 'dialog'); modal.setAttribute('aria-modal', 'true'); modal.setAttribute('aria-label', CFG.name + ' VIP Wallet Pass');
    var card = el('div', 'lp-card');
    var head = el('div', 'lp-head');
    head.appendChild(el('div', 'lp-title', CFG.name + ' VIP Pass'));
    var x = el('button', 'lp-close', '\u00d7'); x.type = 'button'; x.setAttribute('aria-label', 'Close'); x.onclick = closeModal;
    head.appendChild(x); card.appendChild(head);
    var body = el('div'); card.appendChild(body);
    modal.appendChild(card);
    modal.addEventListener('click', function (e) { if (e.target === modal) closeModal(); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeModal(); });
    document.body.appendChild(modal);
    modal._body = body;
    return modal;
  }
  function renderAddButtons(body, walletUrl) {
    body.textContent = '';
    body.appendChild(el('p', null, 'You\u2019re in! Add your VIP Pass to your phone so perks, early drops and free-gift alerts land on your lock screen.'));
    var a = el('a', 'lp-btn lp-dark', 'Add to Apple Wallet'); a.href = walletUrl + '&wallet=apple'; a.target = '_blank'; a.rel = 'noopener';
    var g = el('a', 'lp-btn lp-white', 'Add to Google Wallet'); g.href = walletUrl + '&wallet=google'; g.target = '_blank'; g.rel = 'noopener';
    body.appendChild(a); body.appendChild(g);
  }
  function openModal() {
    buildModal();
    var body = modal._body;
    body.textContent = '';
    if (isMember()) {
      renderAddButtons(body, BASE + '/join/' + SLUG + '/pass/' + encodeURIComponent(serial()) + '?t=' + encodeURIComponent(token()));
    } else {
      body.appendChild(el('p', null, 'Free VIP card for Apple or Google Wallet: ' + CFG.perk + ', VIP-only perks and a first look at new drops \u2014 right on your lock screen.'));
      var f = el('form');
      var n = el('input'); n.type = 'text'; n.placeholder = 'First name'; n.autocomplete = 'given-name'; n.maxLength = 60;
      var em = el('input'); em.type = 'email'; em.placeholder = 'Email address'; em.required = true; em.autocomplete = 'email'; em.maxLength = 120;
      var lab = el('label', 'lp-consent'); var cb = el('input'); cb.type = 'checkbox'; cb.required = true;
      lab.appendChild(cb); lab.appendChild(el('span', null, 'Yes, send me VIP perks, early-drop alerts and cart reminders on my Wallet pass. Remove the pass any time to stop.'));
      var btn = el('button', 'lp-btn lp-gold', 'Get my free VIP Pass'); btn.type = 'submit';
      var err = el('div', 'lp-err');
      f.appendChild(n); f.appendChild(em); f.appendChild(lab); f.appendChild(btn); f.appendChild(err);
      f.addEventListener('submit', function (e) {
        e.preventDefault();
        btn.disabled = true; err.style.display = 'none';
        fetch(BASE + '/api/public/' + SLUG + '/join', {
          method: 'POST', mode: 'cors', credentials: 'omit', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: n.value, email: em.value, consent: cb.checked })
        }).then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || 'Something went wrong'); return j; }); })
          .then(function (j) {
            set(K.s, j.serial); set(K.t, j.token);
            if (pill) pill.remove();
            renderAddButtons(body, j.wallet_url);
            startCartWatcher();
          })
          .catch(function (e2) { err.textContent = e2.message; err.style.display = 'block'; btn.disabled = false; });
      });
      body.appendChild(f);
    }
    modal.classList.add('lp-on');
  }

  // ---------------- pill ----------------
  function showPill() {
    if (isMember() || RE_CART.test(path())) return;
    var dismissed = parseInt(get(K.d) || '0', 10);
    if (dismissed && Date.now() - dismissed < 14 * 86400000) return;
    pill = el('div'); pill.id = 'lp-vip-pill'; pill.setAttribute('role', 'complementary');
    var open = el('button', 'lp-open', '\u2605 ' + CFG.name + ' VIP Pass'); open.type = 'button'; open.onclick = openModal;
    var x = el('button', 'lp-x', '\u00d7'); x.type = 'button'; x.setAttribute('aria-label', 'Dismiss VIP Pass');
    x.onclick = function () { set(K.d, String(Date.now())); pill.remove(); };
    pill.appendChild(open); pill.appendChild(x);
    document.body.appendChild(pill);
  }

  // ---------------- Cart Pusher watcher ----------------
  var watcherStarted = false;
  function startCartWatcher() {
    if (watcherStarted || !isMember()) return;
    watcherStarted = true;
    var lastSent = { key: '', at: 0 };
    var current = null, timer = null;
    var isCheckout = RE_CHECKOUT.test(path());

    function send(event, count) {
      var key = event + ':' + count;
      if (key === lastSent.key && Date.now() - lastSent.at < 20000) return;
      lastSent = { key: key, at: Date.now() };
      log('report', event, count);
      try {
        fetch(BASE + '/api/public/' + SLUG + '/cart', {
          method: 'POST', mode: 'cors', keepalive: true, credentials: 'omit',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ serial: serial(), token: token(), event: event, itemCount: count, cartUrl: location.origin + '/cart' })
        }).catch(function () {});
      } catch (e) {}
    }
    function countFromJson(o) {
      if (!o || typeof o !== 'object') return null;
      var entries = (o.cart && o.cart.entries) || o.entries || (o.cart && o.cart.items) || o.items;
      if (Object.prototype.toString.call(entries) === '[object Array]') {
        var n = 0;
        for (var i = 0; i < entries.length; i++) n += Number(entries[i].quantity || entries[i].qty || 1) || 0;
        return n;
      }
      if (typeof o.itemCount === 'number') return o.itemCount;
      if (o.cart && typeof o.cart.itemCount === 'number') return o.cart.itemCount;
      if (typeof o.totalQuantity === 'number') return o.totalQuantity;
      return null;
    }
    function countFromDom() {
      var sel = ['.sqs-cart-quantity', '.cart-quantity', '[data-cart-quantity]', '.header-actions-action--cart .icon-cart-quantity', '.header-actions-action--cart [class*="quantity"]', '.cart-count'];
      for (var i = 0; i < sel.length; i++) {
        var node = document.querySelector(sel[i]);
        if (node) {
          var v = parseInt(String(node.getAttribute('data-cart-quantity') || node.textContent || '').replace(/\D/g, ''), 10);
          if (!isNaN(v)) return v;
        }
      }
      return null;
    }
    function evaluate() {
      if (isDone) { set(K.c, '0'); return send('order_complete', 0); }
      var count = current;
      if (count === null) count = countFromDom();
      if (count === null) {
        var saved = parseInt(get(K.c) || '', 10);
        if (isCheckout && !isNaN(saved)) count = saved; else return;
      }
      set(K.c, String(count));
      send(isCheckout ? 'checkout' : 'cart', count);
    }
    function schedule(fresh) {
      if (typeof fresh === 'number') current = fresh;
      clearTimeout(timer);
      timer = setTimeout(evaluate, 1200);
    }
    var RE_API = new RegExp('shopping-cart|commerce/cart|/api/commerce/', 'i');
    if (window.fetch) {
      var of = window.fetch;
      window.fetch = function (input) {
        var p = of.apply(this, arguments);
        try {
          var u = typeof input === 'string' ? input : (input && input.url);
          if (RE_API.test(String(u || '')) && String(u).indexOf(BASE) !== 0) {
            p.then(function (r) { return r.clone().json(); }).then(function (j) { var c = countFromJson(j); if (c !== null) schedule(c); }).catch(function () {});
          }
        } catch (e) {}
        return p;
      };
    }
    var oOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url) {
      var self = this;
      if (RE_API.test(String(url || ''))) {
        this.addEventListener('load', function () { try { var c = countFromJson(JSON.parse(self.responseText)); if (c !== null) schedule(c); } catch (e) {} });
      }
      return oOpen.apply(this, arguments);
    };
    of = of || window.fetch;
    (of || window.fetch).call(window, '/api/commerce/shopping-cart', { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) { var c = countFromJson(j); if (c !== null) current = c; })
      .catch(function () {})
      .then(function () { setTimeout(evaluate, 800); });
    try {
      new MutationObserver(function () { var c = countFromDom(); if (c !== null && c !== current) schedule(c); })
        .observe(document.body, { childList: true, subtree: true, characterData: true });
    } catch (e) {}
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') evaluate(); });
  }

  function boot() {
    document.head.appendChild(css);
    showPill();
    startCartWatcher();
    // Post-purchase: invite non-members once per session on the order-confirmed page.
    if (isDone && !isMember()) {
      var seen = false;
      try { seen = sessionStorage.getItem(K.o) === '1'; sessionStorage.setItem(K.o, '1'); } catch (e) {}
      if (!seen) setTimeout(openModal, 1200);
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();

  window.lockpass = {
    open: openModal,
    orderComplete: function () { isDone = true; startCartWatcher(); },
    isMember: isMember
  };
})();
