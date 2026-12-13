// The page frame every portal shares (docs, downloads, support, store, partners, licenses): a navy side rail with the
// person at the top left, the portal's name, one tree of the portal's own sections, and at the bottom help, sign out,
// the logo and the legal links. Nothing here links to another portal. Plain strings in, one HTML string out: no
// dependencies, no inline styles or scripts (the portals' Content-Security-Policy allows 'self' only). The same
// copy of this folder sits in every portal repository; README.md says how a portal plugs it in.

import { makeT, LANGUAGES } from './text.mjs';
import { SITES, MAIN_SITE } from './sites.mjs';

const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** The legal links in the page footer (on oneofficeautomation.com, the main site, not another portal). */
export const LEGAL = [
  { key: 'frame.privacy', label: 'Privacy', href: 'https://oneofficeautomation.com/privacy' },
  { key: 'frame.terms', label: 'Terms', href: 'https://oneofficeautomation.com/terms' },
];
export { SITES, MAIN_SITE, LANGUAGES };

/** "Asha Rao" -> "AR". */
export function initials(name) {
  return String(name ?? '').trim().split(/\s+/).slice(0, 2).map((w) => w[0] ?? '').join('').toUpperCase() || '?';
}

/**
 * Turns a flat menu ([{ href, label, group?, order? }], already filtered to what the person may see) into the tree:
 * Home first, then items without a group, then one group per name in the order its first item comes. Items whose
 * group is in `last` (Admin by default) go to the end.
 */
export function treeFromMenu(menu, { home = '/', last = ['Admin'] } = {}) {
  const top = [{ href: home, label: 'Home', labelKey: 'frame.home', icon: 'home' }];
  const groups = new Map();
  for (const m of menu ?? []) {
    if (!m || !m.href || m.href === home) continue;
    const it = { href: m.href, label: m.label, icon: m.icon };
    if (!m.group) { top.push(it); continue; }
    if (!groups.has(m.group)) groups.set(m.group, []);
    groups.get(m.group).push(it);
  }
  const names = [...groups.keys()];
  const ordered = [...names.filter((n) => !last.includes(n)), ...last.filter((n) => groups.has(n))];
  return [...top, ...ordered.map((n) => ({ group: n, items: groups.get(n) }))];
}

/** The tree entry for the page shown: the longest address the path starts with ("/" only on the home page). An entry
 *  with a query (/items?kind=template) is current only when the page's address has those values too. */
export function currentHref(tree, path) {
  let best = null;
  const [p, qs = ''] = String(path ?? '').split('?');
  const have = new URLSearchParams(qs);
  const visit = (it) => {
    const h = it.href;
    if (!h || /^https?:/.test(h)) return;
    const [base, hq] = h.split('?');
    const queryOk = !hq || [...new URLSearchParams(hq)].every(([k, v]) => have.get(k) === v);
    const hit = queryOk && (base === '/' ? p === '/' : p === base || p.startsWith(`${base}/`));
    if (hit && (!best || h.length > best.length)) best = h;
  };
  for (const it of tree ?? []) { if (it.items) it.items.forEach(visit); else visit(it); }
  return best;
}

/** The breadcrumb for the page shown: portal / group / entry, and the page's own title when it differs. */
export function crumbsFor(tree, path, { portal, home = '/', title } = {}) {
  const cur = currentHref(tree, path);
  const out = [{ label: portal, href: home }];
  if (cur && cur !== home) {
    for (const it of tree) {
      if (it.items) {
        const hit = it.items.find((x) => x.href === cur);
        if (hit) { out.push({ label: it.group }); out.push({ label: hit.label, href: hit.href }); }
      } else if (it.href === cur) out.push({ label: it.label, href: it.href });
    }
  }
  if (title && !out.some((c) => c.label === title) && String(path ?? '').split('?')[0] !== home) out.push({ label: title });
  delete out[out.length - 1].href;
  return out;
}

export const icon = (d) => `<svg class="of-ico" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;

/** Icons a tree entry can name (menu entry `icon`), so the folded rail still shows something for each entry. */
export const ICON = {
  portal: '<rect x="3" y="4" width="18" height="16" rx="2"></rect><path d="M7 9h10M7 13h6"></path>',
  menu: '<path d="M4 6h16M4 12h16M4 18h16"></path>',
  help: '<circle cx="12" cy="12" r="9"></circle><path d="M9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.7.3-1 .9-1 1.7M12 17h.01"></path>',
  out: '<path d="M15 4h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4M10 17l5-5-5-5M15 12H3"></path>',
  search: '<circle cx="11" cy="11" r="7"></circle><path d="M20 20l-3.5-3.5"></path>',
  sites: '<rect x="4" y="4" width="4" height="4" rx="1"></rect><rect x="10" y="4" width="4" height="4" rx="1"></rect><rect x="16" y="4" width="4" height="4" rx="1"></rect><rect x="4" y="10" width="4" height="4" rx="1"></rect><rect x="10" y="10" width="4" height="4" rx="1"></rect><rect x="16" y="10" width="4" height="4" rx="1"></rect><rect x="4" y="16" width="4" height="4" rx="1"></rect><rect x="10" y="16" width="4" height="4" rx="1"></rect><rect x="16" y="16" width="4" height="4" rx="1"></rect>',
  globe: '<circle cx="12" cy="12" r="9"></circle><path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18"></path>',
  fold: '<path d="M11 7l-5 5 5 5M18 7l-5 5 5 5"></path>',
  unfold: '<path d="M13 7l5 5-5 5M6 7l5 5-5 5"></path>',
  full: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"></path>',
  unfull: '<path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"></path>',
  check: '<path d="M5 12l5 5 9-10"></path>',
  ext: '<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"></path>',
  caret: '<path d="M6 9l6 6 6-6"></path>',
  home: '<path d="M3 11l9-7 9 7v9H3z"></path>',
  doc: '<path d="M6 3h9l4 4v14H6z"></path><path d="M14 3v5h5"></path>',
  book: '<path d="M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2z"></path><path d="M4 19V5"></path>',
  server: '<rect x="3" y="4" width="18" height="7" rx="1"></rect><rect x="3" y="13" width="18" height="7" rx="1"></rect>',
  terminal: '<path d="M5 7l5 5-5 5M12 17h7"></path>',
  grid: '<rect x="3" y="3" width="7" height="7"></rect><rect x="14" y="3" width="7" height="7"></rect><rect x="3" y="14" width="7" height="7"></rect><rect x="14" y="14" width="7" height="7"></rect>',
  code: '<path d="M8 6l-5 6 5 6M16 6l5 6-5 6"></path>',
  alert: '<circle cx="12" cy="12" r="9"></circle><path d="M12 7v6M12 16v1"></path>',
  download: '<path d="M12 4v11M7 10l5 5 5-5M5 20h14"></path>',
  shield: '<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"></path>',
  ticket: '<path d="M4 7h16v4a2 2 0 0 0 0 4v4H4v-4a2 2 0 0 0 0-4z"></path>',
  plus: '<path d="M12 5v14M5 12h14"></path>',
  building: '<rect x="4" y="3" width="16" height="18" rx="1"></rect><path d="M9 7h2M13 7h2M9 11h2M13 11h2M9 15h2M13 15h2"></path>',
  users: '<circle cx="9" cy="8" r="3"></circle><path d="M3 20c0-3 3-5 6-5s6 2 6 5"></path><circle cx="17" cy="9" r="2.5"></circle><path d="M16 14c3 0 5 2 5 5"></path>',
  check2: '<path d="M4 12l5 5L20 6"></path>',
  chart: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"></path>',
  cog: '<circle cx="12" cy="12" r="3"></circle><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M5 19l2-2M17 7l2-2"></path>',
  box: '<path d="M3 7l9-4 9 4v10l-9 4-9-4z"></path><path d="M3 7l9 4 9-4M12 11v10"></path>',
  tag: '<path d="M3 12V4h8l10 10-8 8z"></path><circle cx="7.5" cy="7.5" r="1.5"></circle>',
  upload: '<path d="M12 20V9M7 14l5-5 5 5M5 4h14"></path>',
  key: '<circle cx="8" cy="15" r="4"></circle><path d="M11 12l9-9M17 6l3 3"></path>',
  file: '<path d="M6 3h9l4 4v14H6z"></path>',
  bell: '<path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4z"></path><path d="M10 20a2 2 0 0 0 4 0"></path>',
  handshake: '<path d="M3 12l4-4 4 3 3-3 7 6-4 4-3-2-2 2-3-2z"></path>',
  money: '<rect x="3" y="6" width="18" height="12" rx="2"></rect><circle cx="12" cy="12" r="3"></circle>',
  pen: '<path d="M4 20l4-1 11-11-3-3L5 16z"></path>',
  inbox: '<path d="M3 13l3-8h12l3 8v6H3z"></path><path d="M3 13h5l1 2h6l1-2h5"></path>',
  list: '<path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"></path>',
  dot: '<circle cx="12" cy="12" r="3"></circle>',
  user: '<circle cx="12" cy="8" r="4"></circle><path d="M4 21c0-4 4-6 8-6s8 2 8 6"></path>',
  userPlus: '<circle cx="10" cy="8" r="4"></circle><path d="M3 21c0-4 3-6 7-6 1.5 0 2.9.3 4 .8M19 14v6M16 17h6"></path>',
  signin: '<path d="M15 4h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4M10 17l5-5-5-5M15 12H3"></path>',
  chevL: '<path d="M15 6l-6 6 6 6"></path>',
  badge: '<rect x="4" y="3" width="16" height="18" rx="2"></rect><circle cx="12" cy="10" r="3"></circle><path d="M8 17c1-2 2.5-3 4-3s3 1 4 3M10 3v2h4V3"></path>',
};

/**
 * The whole page body: skip link, rail, and the main column (strip with breadcrumb and search, then `content`).
 *
 * f = {
 *   portal: 'Licences',                    the portal's name (rail heading, breadcrumb, "Help for …")
 *   site: 'licenses',                      its key in SITES (ticked in More sites)
 *   home: '/',                             its home address
 *   path: '/requests',                     the page shown (marks the current entry)
 *   title: 'Requests',                     the page's title (last breadcrumb)
 *   tree: treeFromMenu(menu),              [{ href, label, icon? } | { group, items: [...] }]
 *   user: { name, detail } | null,         detail = "Company · Role"; null = signed out
 *   userFrom: '/_sso/me',                  static sites: the address frame.js reads the person from (JSON name, detail)
 *   accountHref: 'https://…/account',      My account (left out when empty)
 *   signOut: { action, csrf } | { href },  a POST form (with a CSRF token) or a link
 *   signIn: [{ kind, href }],              signed out: 'register' | 'customer' | 'employee', in that order; the portal's
 *                                          settings choose which (signInHref alone = one Sign in button, as before)
 *   signInOnPage: true,                    the page itself shows the sign-in buttons (signInButtons): the rail only welcomes
 *   helpHref: '/help',                     Help for this portal (left out when empty)
 *   search: { action, name, label, value } a search box in the strip (left out when empty)
 *   actions: '<a class="btn" …>…</a>',    trusted HTML for the strip's right side (the page's main button)
 *   logoSrc: '/static/brand/logo.svg',
 *   rail: 'open' | 'folded' | 'hidden',    from the ooa_rail cookie, so the page draws the way the person left it
 *   lang: 'en', langHref: (code) => url,   the language menu (?lang=<code> by default)
 *   t: makeT(lang, portalWords),           the words (English when left out)
 *   content: '<main …>…</main>',          trusted HTML: the page itself
 * }
 */
export function renderFrame(f) {
  const t = f.t ?? makeT(f.lang ?? 'en');
  const portal = f.portal ?? 'Portal';
  const home = f.home ?? '/';
  const tree = f.tree ?? [{ href: home, label: 'Home', labelKey: 'frame.home', icon: 'home' }];
  const cur = currentHref(tree, f.path ?? '');
  const lbl = (it) => (it.labelKey ? t(it.labelKey) : it.label);
  const link = (it) => `<a class="of-item" href="${esc(it.href)}" title="${esc(lbl(it))}"${it.href === cur ? ' aria-current="page"' : ''}>${icon(ICON[it.icon] ?? ICON.dot)}<span class="of-label">${esc(lbl(it))}</span></a>`;
  const treeHtml = tree.map((it) => (it.items
    ? `<div class="of-group"><div class="of-group-title" id="of-g-${esc(slug(it.group))}">${esc(it.group)}</div><ul class="of-list" aria-labelledby="of-g-${esc(slug(it.group))}">${it.items.map((x) => `<li>${link(x)}</li>`).join('')}</ul></div>`
    : link(it))).join('');

  const signOutCtl = (cls, inner) => {
    const so = f.signOut ?? {};
    if (so.action) return `<form class="of-form" method="post" action="${esc(so.action)}"><input type="hidden" name="_csrf" value="${esc(so.csrf ?? '')}"><button type="submit" class="${cls}">${inner}</button></form>`;
    return `<a class="${cls}" href="${esc(so.href ?? '/signout')}">${inner}</a>`;
  };
  const rail = ['open', 'folded', 'hidden'].includes(f.rail) ? f.rail : 'open';
  const u = f.user;
  const signedIn = Boolean(u || f.userFrom);
  const options = (f.signIn ?? (f.signInHref ? [{ kind: 'customer', href: f.signInHref }] : [])).filter((o) => SIGNIN[o.kind] && o.href);
  const who = signedIn
    ? `<details class="of-user"${f.userFrom && !u ? ` data-me="${esc(f.userFrom)}"` : ''}>
<summary aria-label="${esc(t('frame.account'))}"><span class="of-avatar" aria-hidden="true">${esc(u ? initials(u.name) : '')}</span><span class="of-who"><strong class="of-name">${esc(u ? u.name : t('frame.signedIn'))}</strong><span class="of-detail">${esc(u?.detail ?? '')}</span></span>${icon(ICON.caret)}</summary>
<div class="of-user-menu">${f.accountHref ? `<a href="${esc(f.accountHref)}">${icon(ICON.user)}<span>${esc(t('frame.myAccount'))}</span></a>` : ''}${signOutCtl('of-link', `${icon(ICON.out)}<span>${esc(t('frame.signOut'))}</span>`)}</div>
</details>`
    : (f.signInOnPage
      ? `<div class="of-welcome of-welcome-short">${icon(ICON.user)}<strong>${esc(t('frame.welcome', { portal }))}</strong></div>`
      : options.length > 1
        ? `<div class="of-welcome"><strong>${esc(t('frame.welcome', { portal }))}</strong>${signInButtons(options, t, 'of-btn')}<span class="of-note">${esc(t('frame.oneAccount'))}</span></div>`
        : `<a class="of-signin" href="${esc(options[0]?.href ?? f.signInHref ?? '/signin')}">${icon(ICON.signin)}<span class="of-label">${esc(t('frame.signIn'))}</span></a>`);

  const sites = `<details class="of-pop of-sites"><summary class="of-icon-btn" aria-label="${esc(t('frame.moreSites'))}" title="${esc(t('frame.moreSites'))}">${icon(ICON.sites)}</summary>
<div class="of-pop-menu" role="menu" aria-label="${esc(t('frame.moreSites'))}"><div class="of-pop-title">${esc(t('frame.moreSites'))}</div>${SITES.map((s) => (s.key === f.site
    ? `<a role="menuitem" href="${esc(home)}" aria-current="page">${esc(t(s.labelKey))}${icon(ICON.check)}</a>`
    : `<a role="menuitem" href="${esc(s.href)}" target="_blank" rel="noopener">${esc(t(s.labelKey))}<span class="of-sr"> (${esc(t('frame.newTab'))})</span></a>`)).join('')}
<hr><a role="menuitem" href="${esc(MAIN_SITE.href)}" target="_blank" rel="noopener">${esc(t('frame.mainSite'))}${icon(ICON.ext)}<span class="of-sr"> (${esc(t('frame.newTab'))})</span></a></div>
</details>`;

  const lang = f.lang ?? t.lang ?? 'en';
  const langHref = f.langHref ?? ((code) => `?lang=${encodeURIComponent(code)}`);
  const current = LANGUAGES.find((l) => l.code === lang) ?? LANGUAGES[0];
  const language = `<details class="of-pop of-lang"><summary class="of-item" title="${esc(t('frame.language'))}">${icon(ICON.globe)}<span class="of-label">${esc(current.label)}</span></summary>
<div class="of-pop-menu of-pop-up" role="menu" aria-label="${esc(t('frame.language'))}"><div class="of-pop-title">${esc(t('frame.language'))}</div>${LANGUAGES.map((l) => `<a role="menuitemradio" aria-checked="${l.code === lang}" href="${esc(langHref(l.code))}" lang="${esc(l.code)}" data-lang="${esc(l.code)}">${esc(l.label)}${l.code === lang ? icon(ICON.check) : ''}</a>`).join('')}<p class="of-pop-note">${esc(t('frame.languageNote'))}</p></div>
</details>`;

  const strip = `<div class="of-strip">
<button type="button" class="of-show-menu" data-rail-set="open">${icon(ICON.unfold)}<span>${esc(t('frame.showMenu'))}</span></button>
<nav class="of-crumbs" aria-label="${esc(t('frame.breadcrumb'))}"><ol>${crumbsFor(tree, f.path ?? '', { portal, home, title: f.title }).map((c) => `<li>${c.href ? `<a href="${esc(c.href)}">${esc(c.label === 'Home' ? t('frame.home') : c.label)}</a>` : `<span aria-current="page">${esc(c.label)}</span>`}</li>`).join('')}</ol></nav>
${f.search ? `<form class="of-search" role="search" method="get" action="${esc(f.search.action)}"><label class="of-sr" for="of-q">${esc(f.search.label ?? t('frame.search', { portal }))}</label>${icon(ICON.search)}<input id="of-q" type="search" name="${esc(f.search.name ?? 'q')}" value="${esc(f.search.value ?? '')}" placeholder="${esc(f.search.label ?? t('frame.search', { portal }))}"></form>` : ''}
${f.actions ? `<div class="of-actions">${f.actions}</div>` : ''}
<button type="button" class="of-full" data-rail-toggle="hidden" aria-pressed="${f.rail === 'hidden'}" data-label-on="${esc(t('frame.leaveFullScreen'))}" data-label-off="${esc(t('frame.fullScreen'))}">${icon(ICON.full)}<span class="of-full-label">${esc(t(f.rail === 'hidden' ? 'frame.leaveFullScreen' : 'frame.fullScreen'))}</span></button>
</div>`;

  return `<a class="of-skip" href="#main">${esc(t('frame.skip'))}</a>
<div class="ooa-frame" data-rail="${rail}">
<aside class="of-rail" id="of-rail" aria-label="${esc(portal)}">
<div class="of-top">${who}<button type="button" class="of-menu-btn" aria-controls="of-nav" aria-expanded="false" aria-label="${esc(t('frame.menu'))}">${icon(ICON.menu)}</button></div>
<div class="of-portal-row"><a class="of-portal" href="${esc(home)}" title="${esc(portal)}">${icon(ICON.portal)}<span class="of-label">${esc(portal)}</span></a>${sites}</div>
<div class="of-nav" id="of-nav">
<nav class="of-tree" aria-label="${esc(portal)}">${treeHtml}</nav>
<div class="of-foot">
${f.helpHref ? `<a class="of-item" href="${esc(f.helpHref)}" title="${esc(t('frame.helpFor', { portal }))}">${icon(ICON.help)}<span class="of-label">${esc(t('frame.helpFor', { portal }))}</span></a>` : ''}
${language}
${signedIn ? signOutCtl('of-item', `${icon(ICON.out)}<span class="of-label">${esc(t('frame.signOut'))}</span>`) : ''}
</div>
</div>
<button type="button" class="of-edge" data-rail-toggle="folded" aria-pressed="${rail === 'folded'}" aria-label="${esc(t(rail === 'folded' ? 'frame.unfold' : 'frame.fold'))}" title="${esc(t(rail === 'folded' ? 'frame.unfold' : 'frame.fold'))}" data-label-on="${esc(t('frame.unfold'))}" data-label-off="${esc(t('frame.fold'))}">${icon(ICON.chevL)}</button>
<div class="of-resize" role="separator" aria-orientation="vertical" tabindex="0" aria-controls="of-rail" aria-valuemin="${RAIL_WIDTH.min}" aria-valuemax="${RAIL_WIDTH.max}" aria-valuenow="${RAIL_WIDTH.normal}" aria-label="${esc(t('frame.resize'))}" title="${esc(t('frame.resizeTip'))}"></div>
</aside>
<div class="of-main">
${strip}
${f.content ?? ''}
${renderFooter({ t, logoSrc: f.logoSrc, legal: f.legal })}
</div>
</div>`;
}

// customer: brand blue; employee: brand navy; register: white with a blue line (each with its own icon)
const SIGNIN = {
  register: ['frame.register', 'of-btn-line', 'userPlus'],
  customer: ['frame.customerSignIn', 'of-btn-primary', 'building'],
  employee: ['frame.employeeSignIn', 'of-btn-navy', 'shield'],
};

/** The page footer: the brand and year on the left; Privacy, Terms and oneofficeautomation.com (new tab) on the right. */
export function renderFooter({ t = makeT('en'), logoSrc = '', legal = LEGAL, year = new Date().getFullYear() } = {}) {
  return `<footer class="of-footer"><span class="of-footer-brand">${logoSrc ? `<img class="of-logo" src="${esc(logoSrc)}" alt="" width="40" height="24">` : ''}<span class="of-wordmark">ONEOFFICEAUTOMATION</span><span>© ${esc(year)}</span></span>
<nav class="of-footer-links" aria-label="${esc(t('frame.legal'))}">${(legal ?? LEGAL).map((l) => `<a href="${esc(l.href)}">${esc(l.key ? t(l.key) : l.label)}</a>`).join('')}<a href="${esc(MAIN_SITE.href)}" target="_blank" rel="noopener">${esc(t('frame.mainSite'))}${icon(ICON.ext)}<span class="of-sr"> (${esc(t('frame.newTab'))})</span></a></nav></footer>`;
}
/** The sign-in buttons (Register / Customer or partner sign in / Employee sign in), each with its icon. The rail uses
 *  them, and a sign-in page shows them in its card (with signInOnPage, so they are not shown twice). cls: the class
 *  every button gets; the kind adds of-btn-primary | of-btn-line | of-btn-quiet. */
export function signInButtons(options, t = makeT('en'), cls = 'of-btn') {
  return (options ?? []).filter((o) => SIGNIN[o.kind] && o.href).map((o) => `<a class="${esc(cls)} ${SIGNIN[o.kind][1]}" href="${esc(o.href)}" data-kind="${esc(o.kind)}">${icon(ICON[SIGNIN[o.kind][2]])}<span>${esc(t(SIGNIN[o.kind][0]))}</span></a>`).join('');
}

/** The menu's width in pixels: dragged on the line between the menu and the page (frame.js), kept in the ooa_rail_w
 *  cookie for every subdomain. Below the fold point a drag folds the menu to icons. */
export const RAIL_WIDTH = { min: 180, max: 400, normal: 252, fold: 120 };

/** The ooa_rail_w cookie's width, inside RAIL_WIDTH's limits (null when not set). */
export function railWidthFromCookie(cookie) {
  const v = Number(/(?:^|;\s*)ooa_rail_w=(\d{2,4})(?:;|$)/.exec(cookie ?? '')?.[1]);
  return v ? Math.max(RAIL_WIDTH.min, Math.min(RAIL_WIDTH.max, v)) : null;
}

/** The ooa_rail cookie's value from a Cookie header ('open' when not set). */
export function railFromCookie(cookie) {
  const v = /(?:^|;\s*)ooa_rail=(open|folded|hidden)/.exec(cookie ?? '')?.[1];
  return v ?? 'open';
}

const slug = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'g';
