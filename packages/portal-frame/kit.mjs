// The page kit every portal's lists use (look A, chosen 12 Dec 2026): a page header with counts, a toolbar (search,
// drop-down filters, sort), chips for the active filters with Clear all, "Showing 1–25 of N", a grouped list on the
// left (groups fold), a numbered table, and rows-per-page with page numbers. Everything is in the address (?q=…&area=…
// &page=2), so a view can be bookmarked or shared and Back works. Plain strings in, one HTML string out; no inline
// styles or scripts (frame.js only makes the drop-downs apply at once). The same copy sits in every portal.
import { makeT } from './text.mjs';

const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const PER_PAGE = [25, 50, 100];
// column widths as classes (the portals' policy allows no inline styles): ok-w-4 … ok-w-60, in steps of 2 per cent
const widthClass = (w) => { const n = Math.round(parseFloat(w) / 2) * 2; return n >= 4 && n <= 60 ? ` class="ok-w-${n}"` : ''; };

/** The list's state from the address: q, each filter, sort, page (from 1), perPage (25, 50 or 100). */
export function listState(query, { filters = [], sort, perPage = 25 } = {}) {
  const q = query instanceof URLSearchParams ? query : new URLSearchParams(query ?? '');
  const n = (v, d) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : d);
  const state = { q: (q.get('q') ?? '').trim(), page: n(q.get('page'), 1), perPage: PER_PAGE.includes(n(q.get('per'), 0)) ? n(q.get('per'), perPage) : perPage, filters: {} };
  for (const f of filters) {
    const v = q.get(f.name);
    if (v && (!f.options || f.options.some((o) => String(o.value) === v))) state.filters[f.name] = v;
  }
  state.sort = sort && sort.options.some((o) => o.value === q.get(sort.name ?? 'sort')) ? q.get(sort.name ?? 'sort') : sort?.options[0]?.value;
  return state;
}

/** base + the query with `changes` applied (null removes a key); page goes back to 1 unless it is changed itself. */
export function hrefWith(base, query, changes = {}) {
  const q = new URLSearchParams(query instanceof URLSearchParams ? query : (query ?? ''));
  if (!('page' in changes)) q.delete('page');
  for (const [k, v] of Object.entries(changes)) { if (v === null || v === undefined || v === '') q.delete(k); else q.set(k, String(v)); }
  const s = q.toString();
  return s ? `${base}?${s}` : base;
}

/**
 * Filters, searches, sorts and cuts one page from `rows` (plain objects). `searchIn` are the keys the search box looks
 * in; each filter matches row[filter.key ?? filter.name] (or filter.test(row, value)); `sorts` maps a sort value to
 * a compare function. Returns { rows (this page), total, pages, page, from, to }.
 */
export function applyList(rows, state, { searchIn = [], filters = [], sorts = {} } = {}) {
  let out = rows ?? [];
  const words = state.q.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length) out = out.filter((r) => { const hay = searchIn.map((k) => String(r[k] ?? '')).join(' ').toLowerCase(); return words.every((w) => hay.includes(w)); });
  for (const f of filters) {
    const v = state.filters[f.name];
    if (v === undefined) continue;
    out = out.filter((r) => (f.test ? f.test(r, v) : String(r[f.key ?? f.name] ?? '') === v));
  }
  if (sorts[state.sort]) out = [...out].sort(sorts[state.sort]);
  const total = out.length;
  const pages = Math.max(1, Math.ceil(total / state.perPage));
  const page = Math.min(state.page, pages);
  const start = (page - 1) * state.perPage;
  return { rows: out.slice(start, start + state.perPage), total, pages, page, from: total ? start + 1 : 0, to: Math.min(start + state.perPage, total) };
}

const icon = (d) => `<svg class="ok-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const CARET = '<path d="M6 9l6 6 6-6"></path>';
const SEARCH = '<circle cx="11" cy="11" r="7"></circle><path d="M20 20l-3.5-3.5"></path>';

/**
 * One list page.
 *
 * p = {
 *   t,                                     words (English when left out)
 *   base: '/errors', query,                the page's address and its query (URLSearchParams or string)
 *   eyebrow, title, intro,                 the header; badges: ['1,841 codes', '156 areas']; actions: trusted HTML
 *   search: { placeholder },               the search box (name q)
 *   filters: [{ name, label, options: [{ value, label }] }],
 *   sort: { name: 'sort', label, options: [{ value, label }] },
 *   state: listState(…), result: applyList(…),
 *   groups: [{ label, open, items: [{ label, count, href, current }] }], groupsLabel,
 *   columns: [{ key, label, width: 28 (per cent), cls: 'mono' | 'num', html: (row) => trusted, href: (row) => url }],
 *   numbered: true,                        the No. column (counts on across pages)
 *   empty: { title, hint },
 * }
 */
export function renderListPage(p) {
  const t = p.t ?? makeT('en');
  const base = p.base ?? '';
  const query = p.query instanceof URLSearchParams ? p.query : new URLSearchParams(p.query ?? '');
  const st = p.state;
  const r = p.result;
  const filters = p.filters ?? [];

  const header = `<header class="ok-head"><div class="ok-head-text">${p.eyebrow ? `<div class="ok-eyebrow">${esc(p.eyebrow)}</div>` : ''}<h1 class="ok-title">${esc(p.title)}</h1>${p.intro ? `<p class="ok-intro">${esc(p.intro)}</p>` : ''}</div>
${(p.badges ?? []).length || p.actions ? `<div class="ok-head-side">${(p.badges ?? []).map((b) => `<span class="ok-badge">${esc(b)}</span>`).join('')}${p.actions ?? ''}</div>` : ''}</header>`;

  const hidden = [...query.entries()].filter(([k]) => k === 'per').map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('');
  const select = (name, label, options, value, anyLabel) => `<label class="ok-select"><span class="ok-select-label">${esc(label)}</span><select name="${esc(name)}">${anyLabel ? `<option value="">${esc(anyLabel)}</option>` : ''}${options.map((o) => `<option value="${esc(o.value)}"${String(o.value) === String(value ?? '') ? ' selected' : ''}>${esc(o.label)}</option>`).join('')}</select>${icon(CARET)}</label>`;
  const toolbar = `<form class="ok-filters" method="get" action="${esc(base)}" role="search">${hidden}
<label class="ok-find"><span class="ok-sr">${esc(t('kit.find'))}</span>${icon(SEARCH)}<input type="search" name="q" value="${esc(st.q)}" placeholder="${esc(p.search?.placeholder ?? t('kit.find'))}"></label>
${filters.map((f) => select(f.name, f.label, f.options, st.filters[f.name], t('kit.any'))).join('')}
${p.sort ? select(p.sort.name ?? 'sort', p.sort.label ?? t('kit.sort'), p.sort.options, st.sort) : ''}
<button type="submit" class="ok-apply">${esc(t('kit.apply'))}</button>
</form>`;

  const chips = Object.entries(st.filters).map(([name, value]) => {
    const f = filters.find((x) => x.name === name);
    const label = `${f?.label ?? name}: ${f?.options?.find((o) => String(o.value) === value)?.label ?? value}`;
    return `<span class="ok-chip">${esc(label)}<a href="${esc(hrefWith(base, query, { [name]: null }))}" aria-label="${esc(t('kit.removeFilter', { label }))}">×</a></span>`;
  });
  if (st.q) chips.unshift(`<span class="ok-chip">“${esc(st.q)}”<a href="${esc(hrefWith(base, query, { q: null }))}" aria-label="${esc(t('kit.removeFilter', { label: st.q }))}">×</a></span>`);
  const clearAll = chips.length ? `<a class="ok-clear" href="${esc(hrefWith(base, query, Object.fromEntries([['q', null], ...filters.map((f) => [f.name, null])])))}">${esc(t('kit.clearAll'))}</a>` : '';
  const status = `<div class="ok-status">${chips.join('')}${clearAll}<span class="ok-count" role="status">${esc(t('kit.showing', { from: r.from, to: r.to, total: r.total }))}</span></div>`;

  const groups = p.groups?.length ? `<nav class="ok-groups" aria-label="${esc(p.groupsLabel ?? t('kit.groups'))}">${p.groups.map((g) => `<details class="ok-group"${g.open ? ' open' : ''}><summary>${icon(CARET)}<span>${esc(g.label)}</span>${g.count !== undefined ? `<span class="ok-n">${esc(g.count)}</span>` : ''}</summary><ul>${g.items.map((it) => `<li><a href="${esc(it.href)}"${it.current ? ' aria-current="page"' : ''}><span>${esc(it.label)}</span>${it.count !== undefined ? `<span class="ok-n">${esc(it.count)}</span>` : ''}</a></li>`).join('')}</ul></details>`).join('')}</nav>` : '';

  const cols = [...(p.numbered === false ? [] : [{ key: '__no', label: t('kit.no'), width: 6, cls: 'num' }]), ...(p.columns ?? [])];
  const cell = (c, row, i) => {
    if (c.key === '__no') return `<td class="ok-num">${r.from + i}</td>`;
    const inner = c.html ? c.html(row) : (c.href ? `<a href="${esc(c.href(row))}">${esc(row[c.key])}</a>` : esc(row[c.key]));
    return `<td${c.cls ? ` class="ok-${esc(c.cls)}"` : ''}>${inner}</td>`;
  };
  const table = r.total
    ? `<div class="ok-table-box"><table class="ok-table"><thead><tr>${cols.map((c) => `<th scope="col"${widthClass(c.width)}>${esc(c.label)}</th>`).join('')}</tr></thead><tbody>${r.rows.map((row, i) => `<tr>${cols.map((c) => cell(c, row, i)).join('')}</tr>`).join('')}</tbody></table></div>`
    : `<div class="ok-empty"><strong>${esc(p.empty?.title ?? t('kit.none'))}</strong><p>${esc(p.empty?.hint ?? t('kit.noneHint'))}</p>${clearAll}</div>`;

  const pageLinks = [];
  const windowed = new Set([1, r.pages, r.page - 1, r.page, r.page + 1].filter((n) => n >= 1 && n <= r.pages));
  let last = 0;
  for (const n of [...windowed].sort((a, b) => a - b)) {
    if (n - last > 1) pageLinks.push('<span class="ok-gap">…</span>');
    pageLinks.push(n === r.page ? `<span class="ok-page" aria-current="page">${n}</span>` : `<a class="ok-page" href="${esc(hrefWith(base, query, { page: n }))}">${n}</a>`);
    last = n;
  }
  const pager = r.total ? `<nav class="ok-pager" aria-label="${esc(t('kit.page'))}">
<span class="ok-per">${esc(t('kit.rowsPerPage'))} ${PER_PAGE.map((n) => (n === st.perPage ? `<span aria-current="true">${n}</span>` : `<a href="${esc(hrefWith(base, query, { per: n }))}">${n}</a>`)).join('')}</span>
<span class="ok-pages">${r.page > 1 ? `<a class="ok-page" href="${esc(hrefWith(base, query, { page: r.page - 1 }))}" aria-label="${esc(t('kit.prev'))}">‹</a>` : `<span class="ok-page ok-off" aria-hidden="true">‹</span>`}${pageLinks.join('')}${r.page < r.pages ? `<a class="ok-page" href="${esc(hrefWith(base, query, { page: r.page + 1 }))}" aria-label="${esc(t('kit.next'))}">›</a>` : `<span class="ok-page ok-off" aria-hidden="true">›</span>`}</span>
</nav>` : '';

  return `<div class="ok-page-kit">${header}<div class="ok-bar">${toolbar}${status}</div><div class="ok-body${groups ? ' ok-has-groups' : ''}">${groups}<div class="ok-results">${table}${pager}</div></div></div>`;
}

/** A detail page: a summary card, label / value fields, related items, previous and next within the same group. */
export function renderDetail({ t: tIn, eyebrow, title, summary, fields = [], sections = [], related = [], prev, next, actions } = {}) {
  const t = tIn ?? makeT('en');
  return `<div class="ok-page-kit ok-detail"><header class="ok-head"><div class="ok-head-text">${eyebrow ? `<div class="ok-eyebrow">${esc(eyebrow)}</div>` : ''}<h1 class="ok-title">${esc(title)}</h1>${summary ? `<p class="ok-intro">${esc(summary)}</p>` : ''}</div>${actions ? `<div class="ok-head-side">${actions}</div>` : ''}</header>
${fields.length ? `<dl class="ok-fields">${fields.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${v?.html ?? esc(v)}</dd></div>`).join('')}</dl>` : ''}
${sections.map((s) => `<section class="ok-section"><h2>${esc(s.title)}</h2>${s.html}</section>`).join('')}
${related.length ? `<section class="ok-section"><h2>${esc(t('kit.related'))}</h2><ul class="ok-related">${related.map((x) => `<li><a href="${esc(x.href)}">${esc(x.label)}</a></li>`).join('')}</ul></section>` : ''}
${prev || next ? `<nav class="ok-prevnext">${prev ? `<a href="${esc(prev.href)}"><span>${esc(t('kit.prev'))}</span>${esc(prev.label)}</a>` : '<span></span>'}${next ? `<a href="${esc(next.href)}"><span>${esc(t('kit.next'))}</span>${esc(next.label)}</a>` : ''}</nav>` : ''}
</div>`;
}
