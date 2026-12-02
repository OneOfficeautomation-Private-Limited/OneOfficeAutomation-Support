// Pieces of screen that many pages use: tables, badges, paging, choice lists of zones and countries.
import { html, raw, select, esc } from './html.mjs';
import { showTime } from './time.mjs';

/** A table: cols [{ label, cell(row) }], with a message when there are no rows. */
export function table(rows, cols, { empty = 'Nothing here yet.' } = {}) {
  if (!rows.length) return html`<p class="muted">${empty}</p>`;
  return html`<div class="scroll"><table class="grid"><thead><tr>${cols.map((c) => html`<th${raw(c.num ? ' class="num"' : '')}>${c.label}</th>`)}</tr></thead>
<tbody>${rows.map((r) => html`<tr>${cols.map((c) => html`<td${raw(c.num ? ' class="num"' : '')}>${c.cell(r)}</td>`)}</tr>`)}</tbody></table></div>`;
}

export const badge = (text, kind = '') => html`<span class="badge ${kind}">${text}</span>`;
export const when = (ctx, t) => (t ? html`<time datetime="${String(t).replace(' ', 'T')}Z" title="${showTime(t, 'UTC')} UTC">${showTime(t, ctx.tz)}</time>` : '');

/** Previous / next links that keep the other query values. */
export function pager(ctx, { page, more }) {
  const link = (p) => { const q = new URLSearchParams(ctx.query); q.set('page', p); return `${ctx.path}?${q}`; };
  if (page <= 1 && !more) return '';
  return html`<p class="pager">${page > 1 ? html`<a href="${link(page - 1)}">‹ Previous</a>` : ''} <span class="muted">Page ${page}</span> ${more ? html`<a href="${link(page + 1)}">Next ›</a>` : ''}</p>`;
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
