// The shared portal frame's script (frame.mjs, kit.mjs, README.md). Loaded in <head> without defer, so the phone
// layout knows at once that the menu button works (class of-js) and the tree starts folded. Without this script
// everything still works: the tree stays open on phones, filters apply with their button, and fold / full screen
// keep the state the page was drawn with.
(function () {
  'use strict';
  document.documentElement.classList.add('of-js');

  // the menu's width (dragged on the line between the menu and the page), set before the page is drawn so it does not
  // jump; the same limits as RAIL_WIDTH in frame.mjs. A CSS custom property set from script is allowed by style-src 'self'.
  var W = { min: 180, max: 400, normal: 252, fold: 120 };
  function clampWidth(w) { return Math.max(W.min, Math.min(W.max, Math.round(w))); }
  var savedWidth = /(?:^|;\s*)ooa_rail_w=(\d{2,4})(?:;|$)/.exec(document.cookie || '');
  var railWidth = savedWidth ? clampWidth(Number(savedWidth[1])) : W.normal;
  function showWidth(w) { document.documentElement.style.setProperty('--of-rail-w', w + 'px'); }
  if (savedWidth) showWidth(railWidth);

  // a choice shared by every subdomain: the cookie lives on .oneofficeautomation.com (or the host, when run locally)
  function remember(name, value) {
    var host = location.hostname;
    var domain = /(^|\.)oneofficeautomation\.com$/.test(host) ? '; domain=.oneofficeautomation.com' : '';
    document.cookie = name + '=' + encodeURIComponent(value) + '; path=/; max-age=31536000; SameSite=Lax' + domain + (location.protocol === 'https:' ? '; Secure' : '');
  }

  function ready() {
    var frame = document.querySelector('.ooa-frame');
    var rail = document.querySelector('.of-rail');
    var btn = document.querySelector('.of-menu-btn');
    if (rail && btn) {
      btn.addEventListener('click', function () {
        var open = !rail.hasAttribute('data-open');
        if (open) rail.setAttribute('data-open', ''); else rail.removeAttribute('data-open');
        btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      });
    }

    // fold (icons only) and full screen (no rail); Escape leaves full screen
    function showRail(state) {
      if (!frame) return;
      frame.setAttribute('data-rail', state);
      // the round fold / open button on the menu's edge
      Array.prototype.forEach.call(document.querySelectorAll('[data-rail-toggle="folded"]'), function (fold) {
        fold.setAttribute('aria-pressed', state === 'folded' ? 'true' : 'false');
        var text = fold.getAttribute(state === 'folded' ? 'data-label-on' : 'data-label-off');
        var label = fold.querySelector('.of-label');
        if (label) label.textContent = text;
        else if (text) { fold.setAttribute('aria-label', text); fold.setAttribute('title', text); }
      });
      var full = document.querySelector('.of-full');
      if (full) {
        full.setAttribute('aria-pressed', state === 'hidden' ? 'true' : 'false');
        var fl = full.querySelector('.of-full-label');
        if (fl) fl.textContent = full.getAttribute(state === 'hidden' ? 'data-label-on' : 'data-label-off');
      }
    }
    function setRail(state) {
      if (!frame) return;
      showRail(state);
      remember('ooa_rail', state);
    }
    // static sites (docs, downloads) are drawn 'open': show the rail the way the person left it on any subdomain.
    // A server-drawn page already matches the cookie, so this changes nothing there.
    var saved = /(?:^|;\s*)ooa_rail=(open|folded|hidden)/.exec(document.cookie || '');
    if (frame && saved && frame.getAttribute('data-rail') !== saved[1]) showRail(saved[1]);
    document.addEventListener('click', function (e) {
      var t = e.target.closest && e.target.closest('[data-rail-toggle],[data-rail-set]');
      if (!t || !frame) return;
      var want = t.getAttribute('data-rail-set') || t.getAttribute('data-rail-toggle');
      var now = frame.getAttribute('data-rail') || 'open';
      setRail(t.hasAttribute('data-rail-toggle') && now === want ? 'open' : want);
    });

    // the line between the menu and the page: drag it to make the menu wider or narrower; drag it far left to fold the
    // menu to icons (and back out to open it); double-click for the normal width; arrow keys move it 16 px
    var sep = document.querySelector('.of-resize');
    if (sep && rail && frame) {
      sep.setAttribute('aria-valuenow', String(railWidth));
      var dragging = false;
      var moved = false;
      var setWidth = function (w, keep) {
        railWidth = clampWidth(w);
        showWidth(railWidth);
        sep.setAttribute('aria-valuenow', String(railWidth));
        if (keep) remember('ooa_rail_w', railWidth);
      };
      var state = function () { return frame.getAttribute('data-rail') || 'open'; };
      sep.addEventListener('pointerdown', function (e) {
        if (e.button !== 0) return;
        dragging = true; moved = false;
        if (sep.setPointerCapture) sep.setPointerCapture(e.pointerId);
        document.documentElement.classList.add('of-resizing');
        e.preventDefault();
      });
      sep.addEventListener('pointermove', function (e) {
        if (!dragging) return;
        moved = true;
        var x = e.clientX - rail.getBoundingClientRect().left;
        if (x < W.fold) { if (state() !== 'folded') showRail('folded'); return; }
        if (state() === 'folded') showRail('open');
        setWidth(x, false);
      });
      var stop = function () {
        if (!dragging) return;
        dragging = false;
        document.documentElement.classList.remove('of-resizing');
        if (!moved) return;
        remember('ooa_rail', state());
        if (state() === 'open') remember('ooa_rail_w', railWidth);
      };
      sep.addEventListener('pointerup', stop);
      sep.addEventListener('pointercancel', stop);
      sep.addEventListener('dblclick', function () { setWidth(W.normal, true); if (state() !== 'open') setRail('open'); });
      sep.addEventListener('keydown', function (e) {
        var k = e.key;
        if (k === 'Enter' || k === ' ') { e.preventDefault(); setRail(state() === 'folded' ? 'open' : 'folded'); return; }
        var step = k === 'ArrowRight' ? 16 : k === 'ArrowLeft' ? -16 : 0;
        if (k === 'Home') step = W.min - railWidth;
        if (k === 'End') step = W.max - railWidth;
        if (!step) return;
        e.preventDefault();
        if (state() === 'folded') { if (step > 0) setRail('open'); return; }
        if (k === 'ArrowLeft' && railWidth <= W.min) { setRail('folded'); return; }
        setWidth(railWidth + step, true);
      });
    }

    // the language: kept for every subdomain, then the page reloads in it
    document.addEventListener('click', function (e) {
      var a = e.target.closest && e.target.closest('a[data-lang]');
      if (a) remember('ooa_lang', a.getAttribute('data-lang'));
    });

    // menus built on <details>: close on a click elsewhere or Escape
    var pops = Array.prototype.slice.call(document.querySelectorAll('.of-user, .of-pop'));
    document.addEventListener('click', function (e) {
      pops.forEach(function (d) { if (d.open && !d.contains(e.target)) d.open = false; });
    });
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return;
      var openOne = pops.filter(function (d) { return d.open; })[0];
      if (openOne) { openOne.open = false; openOne.querySelector('summary').focus(); return; }
      if (frame && frame.getAttribute('data-rail') === 'hidden') setRail('open');
    });

    // page kit: a filter applies as soon as it changes (its Apply button is for when scripts are off)
    Array.prototype.forEach.call(document.querySelectorAll('form.ok-filters'), function (form) {
      form.classList.add('ok-live');
      form.addEventListener('change', function (e) { if (e.target.matches('select')) form.submit(); });
    });

    // static sites (docs, downloads): the person comes from the sign-in service, e.g. /_sso/me -> { name, detail }
    var user = document.querySelector('.of-user');
    var me = user && user.getAttribute('data-me');
    if (me && window.fetch) {
      fetch(me, { credentials: 'same-origin', headers: { accept: 'application/json' } })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (p) {
          if (!p || !p.name) return;
          var parts = String(p.name).trim().split(/\s+/).slice(0, 2);
          user.querySelector('.of-avatar').textContent = parts.map(function (w) { return w.charAt(0); }).join('').toUpperCase();
          user.querySelector('.of-name').textContent = p.name;
          user.querySelector('.of-detail').textContent = p.detail || '';
        })
        .catch(function () { /* the frame keeps "Signed in" */ });
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready); else ready();
}());
