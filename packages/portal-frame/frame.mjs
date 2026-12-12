// The page frame every portal shares (docs, downloads, support, store, partners, licenses): a navy side rail with the
// person at the top left, the portal's name, one tree of the portal's own sections, and at the bottom help, sign out,
// the logo and the legal links. Nothing here links to another portal. Plain strings in, one HTML string out: no
// dependencies, no inline styles or scripts (the portals' Content-Security-Policy allows 'self' only). The same
// copy of this folder sits in every portal repository; README.md says how a portal plugs it in.

const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** The legal links at the bottom of the rail (on oneofficeautomation.com, the main site, not another portal). */
export const LEGAL = [
  { label: 'Privacy', href: 'https://oneofficeautomation.com/privacy' },
  { label: 'Terms', href: 'https://oneofficeautomation.com/terms' },
];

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
  const top = [{ href: home, label: 'Home' }];
  const groups = new Map();
  for (const m of menu ?? []) {
    if (!m || !m.href || m.href === home) continue;
    if (!m.group) { top.push({ href: m.href, label: m.label }); continue; }
    if (!groups.has(m.group)) groups.set(m.group, []);
    groups.get(m.group).push({ href: m.href, label: m.label });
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

const icon = (d) => `<svg class="of-ico" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICON = {
  portal: '<rect x="3" y="4" width="18" height="16" rx="2"></rect><path d="M7 9h10M7 13h6"></path>',
  menu: '<path d="M4 6h16M4 12h16M4 18h16"></path>',
  help: '<circle cx="12" cy="12" r="9"></circle><path d="M9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.7.3-1 .9-1 1.7M12 17h.01"></path>',
  out: '<path d="M15 4h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4M10 17l5-5-5-5M15 12H3"></path>',
  search: '<circle cx="11" cy="11" r="7"></circle><path d="M20 20l-3.5-3.5"></path>',
};

/**
 * The whole page body: skip link, rail, and the main column (strip with breadcrumb and search, then `content`).
 *
 * f = {
 *   portal: 'Licences',                    the portal's name (rail heading, breadcrumb, "Help for …")
 *   home: '/',                             its home address
 *   path: '/requests',                     the page shown (marks the current entry)
 *   title: 'Requests',                     the page's title (last breadcrumb)
 *   tree: treeFromMenu(menu),              [{ href, label } | { group, items: [{ href, label }] }]
 *   user: { name, detail } | null,         detail = "Company · Role"; null = signed out
 *   userFrom: '/_sso/me',                  static sites: the address frame.js reads the person from (JSON name, detail)
 *   accountHref: '/me',                    My account (left out when empty)
 *   signOut: { action, csrf } | { href },  a POST form (with a CSRF token) or a link
 *   signInHref: '/signin',                 shown when signed out
 *   helpHref: '/help',                     Help for this portal (left out when empty)
 *   search: { action, name, label, value } a search box in the strip (left out when empty)
 *   actions: '<a class="btn" …>…</a>',    trusted HTML for the strip's right side (the page's main button)
 *   logoSrc: '/static/brand/logo.svg',
 *   content: '<main …>…</main>',          trusted HTML: the page itself
 * }
 */
export function renderFrame(f) {
  const portal = f.portal ?? 'Portal';
  const home = f.home ?? '/';
  const tree = f.tree ?? [{ href: home, label: 'Home' }];
  const cur = currentHref(tree, f.path ?? '');
  const link = (it) => `<a class="of-item" href="${esc(it.href)}"${it.href === cur ? ' aria-current="page"' : ''}>${esc(it.label)}</a>`;
  const treeHtml = tree.map((it) => (it.items
    ? `<div class="of-group"><div class="of-group-title" id="of-g-${esc(slug(it.group))}">${esc(it.group)}</div><ul class="of-list" aria-labelledby="of-g-${esc(slug(it.group))}">${it.items.map((x) => `<li>${link(x)}</li>`).join('')}</ul></div>`
    : link(it))).join('');

  const signOutCtl = (cls, inner) => {
    const so = f.signOut ?? {};
    if (so.action) return `<form class="of-form" method="post" action="${esc(so.action)}"><input type="hidden" name="_csrf" value="${esc(so.csrf ?? '')}"><button type="submit" class="${cls}">${inner}</button></form>`;
    return `<a class="${cls}" href="${esc(so.href ?? '/signout')}">${inner}</a>`;
  };
  const u = f.user;
  const who = u || f.userFrom
    ? `<details class="of-user"${f.userFrom && !u ? ` data-me="${esc(f.userFrom)}"` : ''}>
<summary aria-label="Your account"><span class="of-avatar" aria-hidden="true">${esc(u ? initials(u.name) : '')}</span><span class="of-who"><strong class="of-name">${esc(u ? u.name : 'Signed in')}</strong><span class="of-detail">${esc(u?.detail ?? '')}</span></span><svg class="of-caret" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M6 9l6 6 6-6"></path></svg></summary>
<div class="of-user-menu">${f.accountHref ? `<a href="${esc(f.accountHref)}">My account</a>` : ''}${signOutCtl('of-link', 'Sign out')}</div>
</details>`
    : `<a class="of-signin" href="${esc(f.signInHref ?? '/signin')}">Sign in</a>`;

  const strip = `<div class="of-strip">
<nav class="of-crumbs" aria-label="Breadcrumb"><ol>${crumbsFor(tree, f.path ?? '', { portal, home, title: f.title }).map((c) => `<li>${c.href ? `<a href="${esc(c.href)}">${esc(c.label)}</a>` : `<span aria-current="page">${esc(c.label)}</span>`}</li>`).join('')}</ol></nav>
${f.search ? `<form class="of-search" role="search" method="get" action="${esc(f.search.action)}"><label class="of-sr" for="of-q">${esc(f.search.label ?? `Search ${portal}`)}</label>${icon(ICON.search)}<input id="of-q" type="search" name="${esc(f.search.name ?? 'q')}" value="${esc(f.search.value ?? '')}" placeholder="${esc(f.search.label ?? `Search ${portal}`)}"></form>` : ''}
${f.actions ? `<div class="of-actions">${f.actions}</div>` : ''}
</div>`;

  return `<a class="of-skip" href="#main">Skip to content</a>
<div class="ooa-frame">
<aside class="of-rail" aria-label="${esc(portal)}">
<div class="of-top">${who}<button type="button" class="of-menu-btn" aria-controls="of-nav" aria-expanded="false" aria-label="Menu">${icon(ICON.menu)}</button></div>
<a class="of-portal" href="${esc(home)}">${icon(ICON.portal)}<span>${esc(portal)}</span></a>
<div class="of-nav" id="of-nav">
<nav class="of-tree" aria-label="${esc(portal)}">${treeHtml}</nav>
<div class="of-foot">
${f.helpHref ? `<a class="of-item" href="${esc(f.helpHref)}">${icon(ICON.help)}<span>Help for ${esc(portal)}</span></a>` : ''}
${u || f.userFrom ? signOutCtl('of-item', `${icon(ICON.out)}<span>Sign out</span>`) : ''}
<div class="of-legal">${f.logoSrc ? `<img class="of-logo" src="${esc(f.logoSrc)}" alt="ONEOFFICEAUTOMATION" width="49" height="30">` : ''}${(f.legal ?? LEGAL).map((l) => `<a href="${esc(l.href)}">${esc(l.label)}</a>`).join('')}</div>
</div>
</div>
</aside>
<div class="of-main">
${strip}
${f.content ?? ''}
</div>
</div>`;
}

const slug = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'g';
