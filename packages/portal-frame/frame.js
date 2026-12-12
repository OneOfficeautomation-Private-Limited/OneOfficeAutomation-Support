// The shared portal frame's script (frame.mjs, kit.mjs, README.md). Loaded in <head> without defer, so the phone
// layout knows at once that the menu button works (class of-js) and the tree starts folded. Without this script
// everything still works: the tree stays open on phones, filters apply with their button, and fold / full screen
// keep the state the page was drawn with.
(function () {
  'use strict';
  document.documentElement.classList.add('of-js');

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
      // Fold menu at the bottom and the ‹ button beside the portal's name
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
