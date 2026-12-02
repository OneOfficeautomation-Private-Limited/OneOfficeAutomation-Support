// Knowledge: suggests documentation pages while a ticket is being raised and on the ticket page for staff,
// and offers a search of the documentation. The page list comes from the docs site (pages.json, built with the docs).
import { html } from '@ooa-portals/portal-core/html.mjs';
import { render, need, str } from '@ooa-portals/portal-core/app.mjs';
import { input } from '@ooa-portals/portal-core/ui.mjs';
import { isStaff } from './tickets.mjs';

let cache = { at: 0, tried: 0, pages: [] };
const STOP = new Set('a an the and or of to in on for with is are be it this that my our we i not no does do can cannot how what why when error'.split(' '));

export async function docPages(S) {
  // fresh for 6 hours; after a failed fetch, the next try waits 30 minutes (the old list stays in use)
  if (Date.now() - cache.at < 6 * 3600000 || Date.now() - cache.tried < 30 * 60000) return cache.pages;
  const base = S.config.docsUrl;
  if (!base) return [];
  cache.tried = Date.now();
  try {
    const r = await fetch(`${base}/latest/pages.json`, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(`docs answered ${r.status}`);
    cache = { at: Date.now(), tried: Date.now(), pages: (await r.json()).map((p) => ({ ...p, words: `${p.t} ${p.d}`.toLowerCase() })) };
  } catch (e) { S.log.warn?.(`knowledge: page list not loaded (${e.message}); next try in 30 minutes`); }
  return cache.pages;
}
/** Pages ranked by how many words of the text appear in their title (counts double) and description. */
export function rank(pages, text, n = 5) {
  const words = [...new Set(String(text).toLowerCase().split(/[^a-z0-9_.-]+/).filter((w) => w.length > 2 && !STOP.has(w)))].slice(0, 12);
  if (!words.length) return [];
  return pages.map((p) => {
    const title = p.t.toLowerCase();
    let s = 0;
    for (const w of words) { if (title.includes(w)) s += 2; else if (p.words.includes(w)) s += 1; }
    return { p, s };
  }).filter((x) => x.s >= Math.min(2, words.length)).sort((a, b) => b.s - a.s || a.p.t.length - b.p.t.length).slice(0, n).map((x) => x.p);
}
const list = (S, pages) => html`<ul>${pages.map((p) => html`<li><a href="${S.config.docsUrl}${p.u}" target="_blank" rel="noopener">${p.t}</a>${p.d ? html` <span class="muted">${p.d}</span>` : ''}</li>`)}</ul>`;

export const knowledgeModule = {
  id: 'knowledge',
  name: 'Documentation suggestions',
  optional: true,
  depends: ['tickets'],
  async newTicketPanel(ctx, draft) {
    const found = rank(await docPages(ctx.S), `${draft.subject} ${draft.help ?? ''}`);
    return found.length ? html`<section class="card"><h2>These pages may answer it</h2>${list(ctx.S, found)}<p class="muted">If not, go on below.</p></section>` : '';
  },
  async ticketPanel(ctx, t) {
    if (!isStaff(ctx.user)) return '';
    const found = rank(await docPages(ctx.S), t.subject, 4);
    return found.length ? html`<details class="card"><summary>Documentation pages</summary>${list(ctx.S, found)}</details>` : '';
  },
  menu: () => [{ href: '/kb', label: 'Docs search', order: 70 }],
  routes(r, S) {
    r.get('/kb', need(), async (req, res) => {
      const ctx = req.ctx;
      const q = str(req.query.q, 200);
      const found = q ? rank(await docPages(S), q, 25) : [];
      render(ctx, {
        title: 'Search the documentation',
        body: html`<h1>Search the documentation</h1><form method="get" action="/kb" class="filters">${input('q', q, { placeholder: 'Words or an error code' })} <button class="btn">Search</button></form>
${q ? (found.length ? list(S, found) : html`<p class="muted">Nothing found. Try other words, or <a href="${S.config.docsUrl}/latest/">open the documentation</a>.</p>`) : ''}`,
      });
    });
  },
};
