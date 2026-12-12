// The shared portal frame's script (frame.mjs, README.md). Loaded in <head> without defer, so the phone layout knows
// at once that the menu button works (class of-js) and the tree starts folded. Without this script everything still
// works: the tree simply stays open on phones.
(function () {
  'use strict';
  document.documentElement.classList.add('of-js');
  function ready() {
    var rail = document.querySelector('.of-rail');
    var btn = document.querySelector('.of-menu-btn');
    if (rail && btn) {
      btn.addEventListener('click', function () {
        var open = !rail.hasAttribute('data-open');
        if (open) rail.setAttribute('data-open', ''); else rail.removeAttribute('data-open');
        btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      });
    }
    // close the account menu on a click elsewhere or Escape
    var user = document.querySelector('.of-user');
    if (user) {
      document.addEventListener('click', function (e) { if (user.open && !user.contains(e.target)) user.open = false; });
      document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && user.open) { user.open = false; user.querySelector('summary').focus(); } });
    }
    // static sites (docs, downloads): the person comes from the sign-in service, e.g. /_sso/me -> { name, detail }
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
