// HTML with escaping by default: html`<p>${userText}</p>` escapes; raw(trusted) and nested html`` are kept.
import { frameOn, framePage, assetVersion, frameWords } from './frame.mjs';
export class Raw { constructor(s) { this.s = String(s); } toString() { return this.s; } }
export const raw = (s) => new Raw(s);

export function esc(v) {
  return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function val(v) {
  if (v instanceof Raw) return v.s;
  if (Array.isArray(v)) return v.map(val).join('');
  if (v === null || v === undefined || v === false) return '';
  return esc(v);
}
export function html(strings, ...values) {
  let s = strings[0];
  for (let i = 0; i < values.length; i++) s += val(values[i]) + strings[i + 1];
  return new Raw(s);
}

/** Plain text with line breaks and https links, safe to show. */
export function textBlock(t) {
  const e = esc(t);
  return raw(e.replace(/https:\/\/[^\s<]+/g, (u) => `<a href="${u}" rel="noopener noreferrer nofollow">${u}</a>`).replace(/\r?\n/g, '<br>'));
}

/** <select> with options [{value, label}], the current value selected. */
export function select(name, options, current, { required = false, empty = null, id } = {}) {
  return html`<select name="${name}" id="${id ?? name}"${raw(required ? ' required' : '')}>${empty !== null ? html`<option value="">${empty}</option>` : ''}${options.map((o) => html`<option value="${o.value}"${raw(String(o.value) === String(current ?? '') ? ' selected' : '')}>${o.label}</option>`)}</select>`;
}

export function field(label, control, hint) {
  return html`<label class="field"><span>${label}</span>${control}${hint ? html`<small class="hint">${hint}</small>` : ''}</label>`;
}

/** The footer of the old frame (PORTAL_FRAME=off): links to the main site only, never to another portal. */
const FOOTER = [
  ['Help', [['Contact', 'https://oneofficeautomation.com/contact'], ['FAQs', 'https://oneofficeautomation.com/resources/faqs']]],
  ['Company', [['About', 'https://oneofficeautomation.com/about'], ['Partners', 'https://oneofficeautomation.com/partners'], ['Trust', 'https://oneofficeautomation.com/trust']]],
];const LOGO = '/static/brand/logo.svg';

/** The menu entry for the page shown: the longest address that the path starts with ("/" only on the home page). */
function currentHref(menu, p) {
  let best = null;
  for (const m of menu) {
    const h = m.href;
    if (h.startsWith('http')) continue;
    const hit = h === '/' ? p === '/' : p === h || p.startsWith(`${h}/`);
    if (hit && (!best || h.length > best.length)) best = h;
  }
  return best;
}
const initials = (name) => String(name ?? '').trim().split(/\s+/).slice(0, 2).map((w) => w[0] ?? '').join('').toUpperCase() || '?';

/**
 * The page frame (packages/brand/README.md): skip link, header with the logo, the portal's name, the menu the person may see
 * and the account menu, an optional hero band, the content, the footer. The site (id, name, label) is config.site.
 */
export function page(ctx, { title, body, wide = false, hero = '' }) {
  const u = ctx.user;
  const site = ctx.S?.config?.site ?? {};
  const name = site.name ?? 'ONEOFFICEAUTOMATION';
  const label = site.label ?? name.split(' ').pop().replace(/^./, (c) => c.toUpperCase());
  const menu = ctx.menu ?? [];
  const cur = currentHref(menu, ctx.path ?? '');
  const nav = menu.map((m) => html`<a href="${m.href}"${raw(m.href === cur ? ' aria-current="page"' : '')}${raw(m.href.startsWith('http') ? ' rel="noopener"' : '')}>${m.label}</a>`);
  const next = ctx.path && ctx.path !== '/' && !/^\/(signin|signup|forgot|reset|accept|verify)/.test(ctx.path) ? `?next=${encodeURIComponent(ctx.path)}` : '';
  const account = u
    ? html`<details class="user-menu"><summary><span class="avatar" aria-hidden="true">${initials(u.name)}</span><span class="who">${u.name}</span></summary>
<div class="menu"><a href="/me">My account</a>${form0(ctx, '/signout', html`<button class="link">Sign out</button>`)}</div></details>`
    : html`<a class="btn" href="/signin${next}">Sign in</a>`;
  const flash = ctx.flash ? html`<div class="flash notice ${{ error: 'bad', warn: 'warn' }[ctx.flash.kind] ?? 'ok'}" role="status">${ctx.flash.text}</div>` : '';
  if (frameOn(ctx.S?.config)) {
    const content = html`${hero}<main id="main" class="of-content page${wide ? ' wide' : ''}">${flash}${body}</main>`;
    const t = frameWords(ctx);
    return html`<!doctype html>
<html lang="${t.lang}" dir="${t.dir}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · ${name}</title>
<link rel="icon" href="/static/brand/favicon.svg" type="image/svg+xml"><link rel="apple-touch-icon" href="/static/brand/apple-touch-icon.png">
<link rel="stylesheet" href="/static/brand.css?v=${assetVersion()}"><link rel="stylesheet" href="/static/app.css?v=${assetVersion()}"><link rel="stylesheet" href="/static/frame/frame.css?v=${assetVersion()}"><link rel="stylesheet" href="/static/frame/kit.css?v=${assetVersion()}">${site.css ? html`<link rel="stylesheet" href="/static/${site.css}?v=${assetVersion()}">` : ''}
<script src="/static/frame/frame.js?v=${assetVersion()}"></script>
</head><body class="framed">
${raw(framePage(ctx, { title, content: String(content), next }))}
</body></html>`;
  }
  return html`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · ${name}</title>
<link rel="icon" href="/static/brand/favicon.svg" type="image/svg+xml"><link rel="apple-touch-icon" href="/static/brand/apple-touch-icon.png">
<link rel="stylesheet" href="/static/brand.css"><link rel="stylesheet" href="/static/app.css">${site.css ? html`<link rel="stylesheet" href="/static/${site.css}">` : ''}
</head><body>
<a class="skip" href="#main">Skip to content</a>
<header class="site-header"><div class="wrap">
<a class="logo" href="/"><img src="${LOGO}" alt="ONEOFFICEAUTOMATION" width="65" height="40"><span class="portal">${label}</span></a>
${nav.length ? html`<nav class="site-nav" aria-label="Main">${nav}</nav>` : ''}
<div class="site-actions">${account}</div>
</div></header>
${hero}
<main id="main" class="wrap page${wide ? ' wide' : ''}">
${flash}${body}
</main>
<footer class="site-footer"><div class="wrap">
<div><a class="logo-pill" href="https://oneofficeautomation.com/"><img src="${LOGO}" alt="ONEOFFICEAUTOMATION" width="49" height="30"></a><p class="tagline">Automation for every office.</p></div>
${FOOTER.map(([head, links]) => html`<div><h2>${head}</h2><ul>${links.map(([t, href]) => html`<li><a href="${href}">${t}</a></li>`)}</ul></div>`)}
</div><div class="legal"><div class="wrap"><span>© ONEOFFICEAUTOMATION</span><a href="https://oneofficeautomation.com/privacy">Privacy</a><a href="https://oneofficeautomation.com/terms">Terms</a></div></div></footer>
</body></html>`;
}
const form0 = (ctx, action, inner) => html`<form method="post" action="${action}"><input type="hidden" name="_csrf" value="${ctx.csrf ?? ''}">${inner}</form>`;

export const csrfField = (ctx) => html`<input type="hidden" name="_csrf" value="${ctx.csrf ?? ''}">`;
