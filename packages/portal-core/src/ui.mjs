// Pieces of screen that many pages use: tables, badges, paging, choice lists of zones and countries, and the brand's
// parts (icons, tiles, hero bands, breadcrumbs, search box, screenshots, empty states).
import { html, raw, select, esc } from './html.mjs';
import { showTime } from './time.mjs';
import { signInButtons } from '@ooa-portals/portal-frame/frame.mjs';
import { frameWords } from './frame.mjs';

/** A table: cols [{ label, cell(row) }], with a message when there are no rows. */
export function table(rows, cols, { empty = 'Nothing here yet.' } = {}) {
  if (!rows.length) return html`<p class="empty compact">${empty}</p>`;
  return html`<div class="scroll"><table class="grid"><thead><tr>${cols.map((c) => html`<th${raw(c.num ? ' class="num"' : '')}>${c.label}</th>`)}</tr></thead>
<tbody>${rows.map((r) => html`<tr>${cols.map((c) => html`<td${raw(c.num ? ' class="num"' : '')}>${c.cell(r)}</td>`)}</tr>`)}</tbody></table></div>`;
}

export const badge = (text, kind = '') => html`<span class="badge ${kind}">${text}</span>`;
export const when = (ctx, t) => { const shown = t ? showTime(t, ctx.tz) : ''; return shown ? html`<time datetime="${String(t).replace(' ', 'T')}Z" title="${showTime(t, 'UTC')} UTC">${shown}</time>` : ''; };

/** Previous / next links that keep the other query values. */
export function pager(ctx, { page, more }) {
  const link = (p) => { const q = new URLSearchParams(ctx.query); q.set('page', p); return `${ctx.path}?${q}`; };
  if (page <= 1 && !more) return '';
  return html`<nav class="pager" aria-label="Pages">${page > 1 ? html`<a class="btn secondary small" href="${link(page - 1)}" rel="prev">‹ Previous</a>` : ''} <span class="muted">Page ${page}</span> ${more ? html`<a class="btn secondary small" href="${link(page + 1)}" rel="next">Next ›</a>` : ''}</nav>`;
}
export const pageOf = (ctx) => Math.max(1, Math.min(10000, Number.parseInt(ctx.query.page, 10) || 1));

let zones;
export function timeZones() {
  if (!zones) zones = ['UTC', ...Intl.supportedValuesOf('timeZone').filter((z) => z !== 'UTC')];
  return zones;
}
export const zoneSelect = (name, current) => select(name, timeZones().map((z) => ({ value: z, label: z.replace(/_/g, ' ') })), current || 'UTC');

/** Countries (ISO 3166 two-letter codes) with English names, from the runtime's own data. */
let countryList;
export function countries() {
  if (!countryList) {
    const names = new Intl.DisplayNames(['en'], { type: 'region' });
    const skip = new Set(['EU', 'EZ', 'UN', 'QO', 'ZZ', 'XA', 'XB', 'AA', 'XK']);
    countryList = [];
    for (let a = 65; a <= 90; a++) for (let b = 65; b <= 90; b++) {
      const code = String.fromCharCode(a, b);
      if (skip.has(code)) continue;
      let n;
      try { n = names.of(code); } catch { continue; }
      if (n && n !== code && !/Unknown/.test(n)) countryList.push({ value: code, label: n });
    }
    countryList.push({ value: 'XK', label: 'Kosovo' });
    countryList.sort((x, y) => x.label.localeCompare(y.label));
  }
  return countryList;
}
export const countryName = (code) => countries().find((c) => c.value === code)?.label ?? code ?? '';
export const countrySelect = (name, current, opts = {}) => select(name, countries(), current, { empty: 'Choose…', ...opts });

/** Simple form frame with the CSRF field. */
export function form(ctx, action, body, { multipart = false, cls = '' } = {}) {
  return html`<form method="post" action="${action}"${raw(multipart ? ' enctype="multipart/form-data"' : '')} class="${cls}"><input type="hidden" name="_csrf" value="${ctx.csrf ?? ''}">${body}</form>`;
}
export const button = (label, { kind = '', name, value } = {}) => html`<button class="btn ${kind}"${raw(name ? ` name="${esc(name)}" value="${esc(value ?? '')}"` : '')}>${label}</button>`;
export const input = (name, value, { type = 'text', required = false, max = 200, placeholder = '', autocomplete = '' } = {}) =>
  html`<input type="${type}" name="${name}" id="${name}" value="${value ?? ''}"${raw(required ? ' required' : '')} maxlength="${max}"${raw(placeholder ? ` placeholder="${esc(placeholder)}"` : '')}${raw(autocomplete ? ` autocomplete="${esc(autocomplete)}"` : '')}>`;
export const textarea = (name, value, { rows = 6, required = false, max = 100000 } = {}) =>
  html`<textarea name="${name}" id="${name}" rows="${rows}" maxlength="${max}"${raw(required ? ' required' : '')}>${value ?? ''}</textarea>`;
export const checkbox = (name, on, label) => html`<label class="check"><input type="checkbox" name="${name}"${raw(on ? ' checked' : '')}> ${label}</label>`;

// ---------- the brand's parts (packages/brand/README.md) ----------

/** Our own simple stroke icons on a 24 px grid (never another company's artwork, never emoji). */
const ICONS = {
  flag: '<path d="M5 21V4"/><path d="M5 4h11l-2 4 2 4H5"/>',
  download: '<path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/>',
  flow: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/><path d="M6.5 10v4a2 2 0 0 0 2 2H14"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  document: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M9 13h6M9 17h6"/>',
  shield: '<path d="M12 3 4 6v6c0 4.5 3.4 8.3 8 9 4.6-.7 8-4.5 8-9V6z"/><path d="m9 12 2 2 4-4"/>',
  alert: '<path d="M12 4 2.5 20h19z"/><path d="M12 10v4M12 17.5v.01"/>',
  ticket: '<path d="M4 7a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v3a2 2 0 0 0 0 4v3a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-3a2 2 0 0 0 0-4z"/><path d="M14 6v2M14 11v2M14 16v2"/>',
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M16 4.5a3.5 3.5 0 0 1 0 7M18 14.2a6.5 6.5 0 0 1 3.5 5.8"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  chat: '<path d="M4 5h16v11H9l-5 4z"/><path d="M8 9h8M8 12h5"/>',
  coin: '<circle cx="12" cy="12" r="9"/><path d="M15 9.5c-.5-1-1.6-1.5-3-1.5-1.7 0-3 .8-3 2s1.3 1.7 3 2 3 .8 3 2-1.3 2-3 2c-1.4 0-2.5-.5-3-1.5M12 6.5v11"/>',
  trend: '<path d="m3 17 6-6 4 4 8-8"/><path d="M15 7h6v6"/>',
  headset: '<path d="M4 14v-2a8 8 0 0 1 16 0v2"/><rect x="3" y="14" width="4" height="6" rx="1.5"/><rect x="17" y="14" width="4" height="6" rx="1.5"/>',
  monitor: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9 7 7M17 17l2.1 2.1M4.9 19.1 7 17M17 7l2.1-2.1"/>',
  grid: '<rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/><rect x="4" y="14" width="6" height="6" rx="1"/><rect x="14" y="14" width="6" height="6" rx="1"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5z"/><path d="m3 13 9 5 9-5"/>',
  wrench: '<path d="M15 4a5 5 0 0 0-4.5 7L4 17.5 6.5 20l6.5-6.5A5 5 0 0 0 20 9l-3 1-2-2 1-3z"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/>',
  check: '<circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/>',
  book: '<path d="M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2z"/><path d="M4 19V5"/><path d="M8 7h7"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
  mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>',
  key: '<circle cx="8" cy="15" r="4"/><path d="m11 12 9-9M17 6l3 3"/>',
  list: '<path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01"/>',
  chart: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  plug: '<path d="M9 7V3M15 7V3M6 7h12v4a6 6 0 0 1-12 0zM12 17v4"/>',
  inbox: '<path d="M3 13h5l2 3h4l2-3h5"/><path d="M5 5h14l2 8v6H3v-6z"/>',
  toggle: '<rect x="2" y="7" width="20" height="10" rx="5"/><circle cx="16" cy="12" r="3"/>',
  route: '<circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="6" r="2.5"/><path d="M8.5 18H15a3 3 0 0 0 0-6H9a3 3 0 0 1 0-6h6.5"/>',
  settings: '<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/>',
  star: '<path d="m12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z"/>',
  arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  external: '<path d="M14 4h6v6M20 4l-9 9"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
};
export const ICON_NAMES = Object.keys(ICONS);
/** An icon in its tinted square (.icon); an unknown name gets the grid. */
export const icon = (name, { cls = '' } = {}) => html`<span class="icon${cls ? ` ${cls}` : ''}" aria-hidden="true"><svg viewBox="0 0 24 24" focusable="false">${raw(ICONS[name] ?? ICONS.grid)}</svg></span>`;
/** Just the drawing, for a line of text or a button. */
export const glyph = (name) => html`<svg class="glyph" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${raw(ICONS[name] ?? ICONS.grid)}</svg>`;

/** A link tile: icon, title, a line of description. */
export const tile = ({ href, icon: ic, title, desc, extra = '', external = false }) =>
  html`<a class="tile" href="${href}"${raw(external ? ' rel="noopener"' : '')}>${icon(ic)}<span><strong>${title}</strong>${desc ? html`<span class="desc">${desc}</span>` : ''}${extra}</span></a>`;

/** Breadcrumbs: [[href, label], ..., 'this page']. */
export const crumbs = (list) => html`<nav class="crumbs" aria-label="Breadcrumbs">${list.map((c, n) => html`${n ? html`<span aria-hidden="true">›</span>` : ''}${Array.isArray(c) ? html`<a href="${c[0]}">${c[1]}</a>` : html`<span aria-current="page">${c}</span>`}`)}</nav>`;

/** A search box (hero or page): a GET form with a label for screen readers. */
export const searchBox = ({ action, name = 'q', value = '', placeholder = 'Search', label = 'Search', button: btn = 'Search', id = 'q', hidden = [] }) =>
  html`<form class="search" role="search" method="get" action="${action}">${hidden.map(([k, v]) => html`<input type="hidden" name="${k}" value="${v}">`)}<label class="sr-only" for="${id}">${label}</label><input type="search" id="${id}" name="${name}" value="${value}" placeholder="${placeholder}" maxlength="200"><button class="btn">${btn}</button></form>`;

/** The full navy hero band of a home page; media sits at the right on wide screens. */
export const heroFull = ({ eyebrow, title, lead, search, points = [], media = '', extra = '' }) => html`<section class="hero"><div class="wrap">
<div class="hero-text">${eyebrow ? html`<p class="eyebrow">${eyebrow}</p>` : ''}<h1>${title}</h1>${lead ? html`<p class="lead">${lead}</p>` : ''}${search ? searchBox(search) : ''}${extra}
${points.length ? html`<ul class="hero-points">${points.map((p) => html`<li>${p}</li>`)}</ul>` : ''}</div>
${media ? html`<div class="hero-media">${media}</div>` : ''}</div></section>`;

/** The slim hero of an inner page: breadcrumbs, title, a line under it, actions at the right. */
export const heroSlim = ({ crumbs: c, title, lead, meta, actions }) => html`<section class="hero slim"><div class="wrap">
<div class="hero-text">${c ? crumbs(c) : ''}<h1>${title}</h1>${lead ? html`<p class="lead">${lead}</p>` : ''}${meta ? html`<div class="hero-meta">${meta}</div>` : ''}</div>
${actions ? html`<div class="hero-actions">${actions}</div>` : ''}</div></section>`;

/** A product screenshot from packages/brand/brand/shots/<name>, shown only when the file was there at start-up. */
export function shot(ctx, name, alt, caption) {
  if (!ctx.S?.shots?.has(name)) return '';
  return html`<figure class="shot"><div class="bar" aria-hidden="true"><i></i><i></i><i></i></div><img src="/static/brand/shots/${name}" alt="${alt}" width="1440" height="900" loading="lazy">${caption ? html`<figcaption>${caption}</figcaption>` : ''}</figure>`;
}

/** An empty state: icon, a line, an optional action. */
export const emptyState = (text, { ic = 'inbox', action = '' } = {}) => html`<div class="empty">${icon(ic)}<p>${text}</p>${action}</div>`;

/** Register / Customer or partner sign in / Employee sign in, with their icons, for a sign-in page's card
 *  (choices: [{ kind, href }]). The frame then only welcomes in the rail (ctx.signInOnPage), so they show once. */
export function signInButtonsFor(ctx, choices) {
  return raw(signInButtons(choices, frameWords(ctx), 'btn auth-btn'));
}
