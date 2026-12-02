// HTML with escaping by default: html`<p>${userText}</p>` escapes; raw(trusted) and nested html`` are kept.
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
  return html`<label class="field"><span>${label}</span>${control}${hint ? html`<small class="muted">${hint}</small>` : ''}</label>`;
}

/** The other portals, linked in every footer (the current one left out). */
const PORTALS = [
  { id: 'docs', label: 'Docs', url: 'https://docs.oneofficeautomation.com/' },
  { id: 'downloads', label: 'Downloads', url: 'https://downloads.oneofficeautomation.com/' },
  { id: 'support', label: 'Support', url: 'https://support.oneofficeautomation.com/' },
  { id: 'store', label: 'Store', url: 'https://store.oneofficeautomation.com/' },
];

/** The page frame: top bar with the menu the person may see, flash message, content. The site (name, id) is config.site. */
export function page(ctx, { title, body, wide = false }) {
  const u = ctx.user;
  const site = ctx.S?.config?.site ?? {};
  const name = site.name ?? 'ONEOFFICEAUTOMATION';
  const menu = (ctx.menu ?? []).map((m) => html`<a href="${m.href}"${raw(ctx.path === m.href || ctx.path.startsWith(`${m.href}/`) ? ' aria-current="page"' : '')}>${m.label}</a>`);
  const others = PORTALS.filter((p) => p.id !== site.id).map((p) => html` · <a href="${p.url}">${p.label}</a>`);
  return html`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · ${name}</title>
<link rel="stylesheet" href="/static/brand.css"><link rel="stylesheet" href="/static/app.css">${site.css ? html`<link rel="stylesheet" href="/static/${site.css}">` : ''}
</head><body>
<header class="topbar"><div class="in"><a class="brand" href="/">${name}</a>
<nav aria-label="Main">${menu}</nav>
<span class="spacer"></span>
${u ? html`<span class="who"><a href="/me">${u.name}</a> <form method="post" action="/signout" class="inline">${csrfField(ctx)}<button class="link">Sign out</button></form></span>` : html`<a href="/signin${ctx.path && ctx.path !== '/' && ctx.path !== '/signin' ? `?next=${encodeURIComponent(ctx.path)}` : ''}">Sign in</a>`}
</div></header>
<main class="${wide ? 'wide' : ''}">
${ctx.flash ? html`<p class="flash ${ctx.flash.kind ?? 'ok'}" role="status">${ctx.flash.text}</p>` : ''}
${body}
</main>
<footer>${name}${others}</footer>
</body></html>`;
}

export const csrfField = (ctx) => html`<input type="hidden" name="_csrf" value="${ctx.csrf ?? ''}">`;
