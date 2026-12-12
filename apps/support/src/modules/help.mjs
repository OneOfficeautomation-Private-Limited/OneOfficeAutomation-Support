// The public help centre: the home page for visitors (signed-in people go on to their tickets), a search over the
// documentation's articles (the docs site's pages.json, see knowledge.mjs), topic tiles, popular articles, the ways to
// reach us, and the plans with their first-response targets as set under Setup (never written in here).
import { html } from '@ooa-portals/portal-core/html.mjs';
import { render, str } from '@ooa-portals/portal-core/app.mjs';
import { has } from '@ooa-portals/portal-core/rbac.mjs';
import { heroFull, heroSlim, searchBox, tile, icon, glyph, shot, emptyState } from '@ooa-portals/portal-core/ui.mjs';
import { docPages, rank } from './knowledge.mjs';

const DOCS = 'https://docs.oneofficeautomation.com';
const docsBase = (S) => S.config.docsUrl || DOCS;
/** Links to the documentation site only with DOCS_LINKS=on (no portal links to another one). */
const docsOn = (S) => S.config.docsLinks === true;

/** Topics: pages of the docs site's current version (/latest/ points at it). */
const TOPICS = [
  { icon: 'flag', title: 'Getting started', desc: 'Set up, sign in and run your first agent', path: 'user-guide/getting-started' },
  { icon: 'download', title: 'Installation and licences', desc: 'System needs, Windows, Linux and containers, upgrades', path: 'infrastructure/' },
  { icon: 'flow', title: 'Building agents', desc: 'Steps, variables, decisions and loops in the Studio', path: 'user-guide/studio-building-agents' },
  { icon: 'clock', title: 'Running and schedules', desc: 'Runners, schedules and following each run', path: 'user-guide/operators-guide' },
  { icon: 'document', title: 'Documents', desc: 'Invoices, forms, mail and Office files', path: 'user-guide/working-with-office-files-email-and-documents' },
  { icon: 'shield', title: 'Administration', desc: 'People, roles, credentials and settings', path: 'user-guide/administrators-guide' },
  { icon: 'alert', title: 'Errors', desc: 'What an error code means and what to do next', path: 'errors/' },
  { icon: 'list', title: 'Commands', desc: 'Every command an agent can use', path: 'commands/' },
];
const POPULAR = [
  { title: 'Studio basics', desc: 'The editor, the step list and the properties panel', path: 'user-guide/studio-basics' },
  { title: 'Running and debugging in the Studio', desc: 'Test runs, breakpoints and reading the run log', path: 'user-guide/studio-running-and-debugging' },
  { title: 'Runner guide', desc: 'Install a runner and connect it to your Command Center', path: 'user-guide/runner-guide' },
  { title: 'Browser connector', desc: 'Let agents work in web pages', path: 'user-guide/browser-connector-guide' },
  { title: 'Upgrades, releases and patches', desc: 'Move to a new version safely', path: 'infrastructure/upgrades-releases-and-patching' },
  { title: 'Monitoring, logs and troubleshooting', desc: 'Where to look when something stops', path: 'infrastructure/monitoring-logging-and-troubleshooting' },
];

const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
/** A target in words: working days and hours of the region's centre, or hours around the clock. */
export function targetText(min, clock) {
  const work = clock !== '24x7';
  let t;
  if (work && min >= 540 && min % 540 === 0) t = plural(min / 540, 'working day');
  else if (min >= 60 && min % 60 === 0) t = plural(min / 60, work ? 'working hour' : 'hour');
  else t = plural(min, 'minute');
  return work ? t : `${t}, any time`;
}

/** The active plans with their first-response targets by priority, as set under Setup; null when there is nothing to show. */
async function plansTable(S) {
  if (!S.enabled.has('sla')) return null;
  const plans = await S.db.all('SELECT * FROM plans WHERE active = 1 ORDER BY sort, id');
  const targets = await S.db.all("SELECT * FROM sla_targets WHERE metric = 'first_response' AND minutes > 0");
  if (!plans.length || !targets.length) return null;
  const prios = (await S.lists.items('priorities')).filter((p) => targets.some((t) => t.priority === p.code));
  const cell = (p, pr) => { const t = targets.find((x) => x.plan_id === p.id && x.priority === pr.code); return t ? targetText(Number(t.minutes), t.clock) : '–'; };
  return html`<div class="scroll"><table><caption class="sr-only">First answer by plan and priority</caption><thead><tr><th scope="col">Plan</th>${prios.map((pr) => html`<th scope="col">${pr.label}</th>`)}</tr></thead>
<tbody>${plans.map((p) => html`<tr><th scope="row">${p.name}${p.coverage ? html`<br><span class="muted small">${p.coverage}</span>` : ''}</th>${prios.map((pr) => html`<td>${cell(p, pr)}</td>`)}</tr>`)}</tbody></table></div>`;
}

const articleLink = (S, a) => html`<li><a href="${docsBase(S)}/latest/${a.path}" rel="noopener">${glyph('document')}<span><strong>${a.title}</strong><span class="desc">${a.desc}</span></span></a></li>`;
const raiseHref = (ctx) => (ctx.user?.status === 'active' ? '/tickets/new' : `/signin?next=${encodeURIComponent('/tickets/new')}`);

async function helpPage(ctx) {
  const S = ctx.S;
  if (docsOn(S)) docPages(S).catch(() => {}); // fills the article list for the search in the background; this page does not wait for it
  const plans = await plansTable(S);
  const u = ctx.user?.status === 'active' ? ctx.user : null;
  const mine = u && has(u, 'tickets.view');
  render(ctx, {
    title: 'Help centre',
    hero: heroFull({
      eyebrow: 'ONEOFFICEAUTOMATION support',
      title: 'How can we help?',
      lead: docsOn(S) ? 'Search the product documentation, browse by topic, or raise a ticket with our support team.' : 'Raise a ticket with our support team and follow every answer.',
      search: docsOn(S) ? { action: '/help/search', placeholder: 'Search the documentation, e.g. schedule an agent', label: 'Search the documentation', id: 'help-q' } : null,
      points: [...(docsOn(S) ? ['Answers from the product documentation'] : []), 'Tickets with response targets', 'Teams in India, the United States and Europe'],
      media: shot(ctx, 'console-overview.png', 'One CommandCenter overview page with sample data'),
    }),
    body: html`${mine ? html`<section class="card soft row"><span class="spacer">Signed in as <strong>${u.name}</strong>. Follow your tickets or raise a new one.</span>
<a class="btn secondary" href="/tickets">My tickets</a>${has(u, 'tickets.create') ? html`<a class="btn" href="/tickets/new">Raise a ticket</a>` : ''}</section>` : ''}
${docsOn(S) ? html`<section class="section" aria-labelledby="topics"><div class="section-head"><h2 id="topics">Browse by topic</h2><a href="${docsBase(S)}/latest/" rel="noopener">All documentation ${glyph('arrow')}</a></div>
<div class="cols-4">${TOPICS.map((t) => tile({ href: `${docsBase(S)}/latest/${t.path}`, icon: t.icon, title: t.title, desc: t.desc, external: true }))}</div></section>
<section class="section" aria-labelledby="popular"><h2 id="popular">Popular articles</h2>
<div class="cols-2"><ul class="links">${POPULAR.slice(0, 3).map((a) => articleLink(S, a))}</ul><ul class="links">${POPULAR.slice(3).map((a) => articleLink(S, a))}</ul></div></section>` : ''}
<section class="section" aria-labelledby="contact"><h2 id="contact">Get in touch</h2>
<div class="cols-3">
<div class="card">${icon('ticket')}<h3>Raise a ticket</h3><p>Partners and customers with a support plan raise tickets here and follow every answer.</p><a class="btn" href="${raiseHref(ctx)}">${u ? 'Raise a ticket' : 'Sign in to raise a ticket'}</a></div>
<div class="card">${icon('users')}<h3>Partners</h3><p>Our partners set up, run and support automation near you. Become one or find one.</p><a class="btn secondary" href="https://oneofficeautomation.com/partners">Partners</a></div>
<div class="card">${icon('chat')}<h3>Contact sales</h3><p>Questions about licences, plans or a first project? Talk to us.</p><a class="btn secondary" href="https://oneofficeautomation.com/contact">Contact sales</a></div>
</div></section>
${plans ? html`<section class="section" aria-labelledby="plans"><h2 id="plans">Plans and response times</h2>
<p class="muted">Time to the first answer from our support team, by plan and priority. Working hours are those of your region's support centre.</p>${plans}</section>` : ''}`,
  });
}

export const helpModule = {
  id: 'help',
  name: 'Help centre',
  depends: ['accounts', 'orgs'],
  menu: (ctx) => [
    { href: '/', label: 'Help centre', public: true, anonymousOnly: true, order: 1, icon: 'help' },
    { href: '/help', label: 'Help centre', order: 1, icon: 'help' },
    ...(docsOn(ctx.S) ? [{ href: `${docsBase(ctx.S)}/latest/`, label: 'Documentation', public: true, order: 2, icon: 'book' }] : []),
  ],
  routes(r, S) {
    // visitors see the help centre; signed-in people go on to their tickets (or their account, without tickets)
    r.get('/', async (req, res) => {
      const ctx = req.ctx;
      if (ctx.user?.status === 'pending') return res.redirect(303, '/waiting');
      if (ctx.user?.status === 'active') return res.redirect(303, has(ctx.user, 'tickets.view') ? '/tickets' : '/me');
      return helpPage(ctx);
    });
    r.get('/help', async (req, res) => helpPage(req.ctx));

    r.get('/help/search', async (req, res) => {
      const ctx = req.ctx;
      if (!docsOn(S)) return res.redirect(303, '/help');
      const q = str(req.query.q, 200);
      const pages = q ? await docPages(S) : [];
      const found = q ? rank(pages, q, 20) : [];
      const full = `${docsBase(S)}/search${q ? `?q=${encodeURIComponent(q)}` : ''}`;
      const results = !q ? emptyState('Type a few words or an error code.', { ic: 'search' })
        : !pages.length ? html`<div class="notice warn">The list of articles could not be loaded just now. <a href="${full}" rel="noopener">Search on the documentation site</a>.</div>`
          : found.length ? html`<ul class="links">${found.map((p) => html`<li><a href="${docsBase(S)}${p.u}" rel="noopener">${glyph('document')}<span><strong>${p.t}</strong>${p.d ? html`<span class="desc">${p.d}</span>` : ''}</span></a></li>`)}</ul>`
            : emptyState(html`No article matches “${q}”. Try other words, or search the whole documentation.`, { ic: 'search' });
      render(ctx, {
        title: q ? `Search: ${q}` : 'Search the documentation',
        hero: heroSlim({ crumbs: [['/help', 'Help centre'], 'Search'], title: 'Search the documentation', meta: searchBox({ action: '/help/search', value: q, placeholder: 'Words or an error code', label: 'Search the documentation', id: 'search-q' }) }),
        body: html`<div class="split"><div class="main">${q ? html`<p class="muted">${found.length} article${found.length === 1 ? '' : 's'} for “${q}”</p>` : ''}${results}</div>
<aside class="side"><section class="card soft"><h2>Not found?</h2><p><a href="${full}" rel="noopener">Search the full documentation ${glyph('external')}</a></p>
<p>Still stuck? Our team answers tickets in your region's working hours.</p><a class="btn" href="${raiseHref(ctx)}${q && ctx.user?.status === 'active' ? `?subject=${encodeURIComponent(q)}` : ''}">Raise a ticket</a></section></aside></div>`,
      });
    });
  },
};
