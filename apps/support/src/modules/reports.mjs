// Reports: open work by state, priority, team and level; tickets raised and resolved per week; targets met;
// time to first answer; age of open tickets; satisfaction. Every number covers only the tickets the person may see
// (permission reports.view with its scope). Ticket lists export as CSV.
import { html, select } from '@ooa-portals/portal-core/html.mjs';
import { render, need, int, str } from '@ooa-portals/portal-core/app.mjs';
import { now } from '@ooa-portals/portal-core/db.mjs';
import { scopeWhere } from '@ooa-portals/portal-core/rbac.mjs';
import { showMinutes } from '@ooa-portals/portal-core/time.mjs';
import { table } from '@ooa-portals/portal-core/ui.mjs';
import { isStaff, NUMBER_RE } from './tickets.mjs';

const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : '–');
const bar = (n, max) => html`<progress class="bar" value="${n}" max="${max || 1}" aria-hidden="true"></progress>`;

/** The WHERE clause for the filters (period on created_at, region, team, org), plus the person's scope. */
async function filters(S, u, q) {
  const sc = scopeWhere(u, 'reports.view', 't');
  const where = [sc.sql];
  const p = [...sc.params];
  const days = [7, 30, 90, 365].includes(int(q.days)) ? int(q.days) : 30;
  const since = now(new Date(Date.now() - days * 86400000));
  for (const [k, col] of [['region', 'region_id'], ['team', 'team_id'], ['org', 'org_id']]) if (int(q[k])) { where.push(`t.${col} = ?`); p.push(int(q[k])); }
  return { where: where.join(' AND '), p, days, since };
}

function csvCell(v) {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // spreadsheet formula injection
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const reportsModule = {
  id: 'reports',
  name: 'Reports',
  optional: true,
  depends: ['tickets'],
  permissions: [{ key: 'reports.view', label: 'See reports and export tickets', group: 'Reports', scopes: ['company', 'partner', 'team', 'region', 'all'] }],
  roles: [
    { code: 'admin', grants: { 'reports.view': 'all' } }, { code: 'support_manager', grants: { 'reports.view': 'all' } }, { code: 'auditor', grants: { 'reports.view': 'all' } },
    { code: 'team_lead', grants: { 'reports.view': 'region' } }, { code: 'partner_admin', grants: { 'reports.view': 'partner' } },
  ],
  menu: () => [{ href: '/reports', label: 'Reports', group: 'Insight', perm: 'reports.view', order: 50, icon: 'chart' }],
  routes(r, S) {
    const db = S.db;
    r.get('/reports', need('reports.view'), async (req, res) => {
      const ctx = req.ctx;
      const u = ctx.user;
      const f = await filters(S, u, ctx.query);
      const open = `${f.where} AND t.status_cat IN ('new', 'open', 'waiting')`;
      const L = async (list) => new Map((await S.lists.items(list, { all: true })).map((x) => [x.code, x.label]));
      const [stL, prL, lvL] = [await L('statuses'), await L('priorities'), await L('levels')];
      const group = (col) => db.all(`SELECT ${col} AS k, COUNT(*) AS n FROM tickets t WHERE ${open} GROUP BY ${col} ORDER BY n DESC`, f.p);
      const byStatus = await group('t.status');
      const byPrio = await group('t.priority');
      const byLevel = await group('t.level');
      const byTeam = await db.all(`SELECT tm.name AS k, COUNT(*) AS n FROM tickets t LEFT JOIN teams tm ON tm.id = t.team_id WHERE ${open} GROUP BY tm.name ORDER BY n DESC`, f.p);
      const byOrg = await db.all(`SELECT o.name AS k, COUNT(*) AS n FROM tickets t JOIN organisations o ON o.id = t.org_id WHERE ${f.where} AND t.created_at >= ? GROUP BY o.name ORDER BY n DESC LIMIT 15`, [...f.p, f.since]);
      const raised = await db.all(`SELECT created_at FROM tickets t WHERE ${f.where} AND t.created_at >= ?`, [...f.p, f.since]);
      const resolved = await db.all(`SELECT resolved_at FROM tickets t WHERE ${f.where} AND t.resolved_at >= ?`, [...f.p, f.since]);
      const weekOf = (s) => { const d = new Date(`${String(s).slice(0, 10)}T00:00:00Z`); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); };
      const weeks = new Map();
      for (const x of raised) { const w = weekOf(x.created_at); weeks.set(w, { in: (weeks.get(w)?.in ?? 0) + 1, out: weeks.get(w)?.out ?? 0 }); }
      for (const x of resolved) { const w = weekOf(x.resolved_at); weeks.set(w, { in: weeks.get(w)?.in ?? 0, out: (weeks.get(w)?.out ?? 0) + 1 }); }
      const weekRows = [...weeks].sort((a, b) => a[0].localeCompare(b[0])).map(([w, v]) => ({ w, ...v }));
      const wMax = Math.max(1, ...weekRows.map((x) => Math.max(x.in, x.out)));
      let sla = [];
      if (S.enabled.has('sla')) {
        sla = await db.all(`SELECT s.metric, COUNT(*) AS n, SUM(CASE WHEN s.met_at IS NOT NULL AND s.breached_at IS NULL THEN 1 ELSE 0 END) AS met,
          SUM(CASE WHEN s.breached_at IS NOT NULL THEN 1 ELSE 0 END) AS missed FROM ticket_sla s JOIN tickets t ON t.id = s.ticket_id
          WHERE ${f.where} AND t.created_at >= ? AND s.active = 1 AND (s.met_at IS NOT NULL OR s.breached_at IS NOT NULL) GROUP BY s.metric`, [...f.p, f.since]);
      }
      const firsts = (await db.all(`SELECT s.used_min FROM ticket_sla s JOIN tickets t ON t.id = s.ticket_id WHERE ${f.where} AND t.created_at >= ? AND s.metric = 'first_response' AND s.met_at IS NOT NULL`, [...f.p, f.since]).catch(() => []))
        .map((x) => Number(x.used_min)).sort((a, b) => a - b);
      const median = firsts.length ? firsts[Math.floor(firsts.length / 2)] : null;
      const ages = await db.all(`SELECT created_at FROM tickets t WHERE ${open}`, f.p);
      const buckets = [['Under 1 day', 1], ['1–3 days', 3], ['3–7 days', 7], ['1–4 weeks', 28], ['Over 4 weeks', Infinity]].map(([k]) => ({ k, n: 0 }));
      for (const a of ages) {
        const d = (Date.now() - new Date(`${String(a.created_at).replace(' ', 'T')}Z`).getTime()) / 86400000;
        buckets[d < 1 ? 0 : d < 3 ? 1 : d < 7 ? 2 : d < 28 ? 3 : 4].n += 1;
      }
      const csat = S.enabled.has('csat') ? await db.get(`SELECT COUNT(*) AS n, AVG(c.rating) AS avg, SUM(CASE WHEN c.rating >= 4 THEN 1 ELSE 0 END) AS good FROM csat c JOIN tickets t ON t.id = c.ticket_id
        WHERE ${f.where} AND c.answered_at >= ?`, [...f.p, f.since]) : null;
      const staff = isStaff(u);
      const regions = staff ? await db.all('SELECT id, name FROM regions ORDER BY sort') : [];
      const teams = staff ? await db.all('SELECT id, name FROM teams ORDER BY sort') : [];
      const counts = (rows, lab) => {
        const max = Math.max(1, ...rows.map((x) => Number(x.n)));
        return table(rows, [{ label: '', cell: (x) => (lab ? lab.get(x.k) ?? x.k : x.k) ?? 'None' }, { label: 'Tickets', cell: (x) => html`${x.n} ${bar(Number(x.n), max)}`, num: true }], { empty: 'None.' });
      };
      const q = new URLSearchParams(Object.entries(ctx.query).filter(([k]) => ['days', 'region', 'team', 'org'].includes(k)));
      render(ctx, {
        title: 'Reports', wide: true,
        body: html`<h1>Reports</h1>
<form class="filters" method="get" action="/reports">${select('days', [7, 30, 90, 365].map((d) => ({ value: d, label: `Last ${d} days` })), f.days)}
${staff ? select('region', regions.map((x) => ({ value: x.id, label: x.name })), ctx.query.region, { empty: 'All regions' }) : ''}
${staff ? select('team', teams.map((x) => ({ value: x.id, label: x.name })), ctx.query.team, { empty: 'All teams' }) : ''}
<button class="btn secondary">Show</button> <a href="/reports/tickets.csv?${q}">Tickets of the period as CSV</a></form>
<div class="stats">
<div class="stat"><span class="n">${ages.length}</span><span>open now</span></div>
<div class="stat"><span class="n">${raised.length}</span><span>raised</span></div>
<div class="stat"><span class="n">${resolved.length}</span><span>resolved</span></div>
<div class="stat"><span class="n">${median != null ? showMinutes(median) : '–'}</span><span>median first answer (working time)</span></div>
${sla.map((x) => html`<div class="stat"><span class="n">${pct(Number(x.met), Number(x.n))}</span><span>${{ first_response: 'first answers', next_response: 'next answers', resolution: 'resolutions' }[x.metric]} on time (${x.n})</span></div>`)}
${csat ? html`<div class="stat"><span class="n">${csat.n ? Number(csat.avg).toFixed(1) : '–'}</span><span>satisfaction of ${csat.n} answers, ${pct(Number(csat.good), Number(csat.n))} good</span></div>` : ''}
</div>
<div class="cols">
<section class="card"><h2>Open by state</h2>${counts(byStatus, stL)}</section>
<section class="card"><h2>Open by priority</h2>${counts(byPrio, prL)}</section>
${staff ? html`<section class="card"><h2>Open by level</h2>${counts(byLevel, lvL)}</section><section class="card"><h2>Open by team</h2>${counts(byTeam)}</section>` : ''}
<section class="card"><h2>Age of open tickets</h2>${counts(buckets)}</section>
<section class="card"><h2>Most tickets in the period</h2>${counts(byOrg)}</section>
</div>
<section class="card"><h2>Raised and resolved per week</h2>${table(weekRows, [
  { label: 'Week of', cell: (x) => x.w }, { label: 'Raised', cell: (x) => html`${x.in} ${bar(x.in, wMax)}`, num: true }, { label: 'Resolved', cell: (x) => html`${x.out} ${bar(x.out, wMax)}`, num: true },
], { empty: 'No tickets in the period.' })}</section>`,
      });
    });

    r.get('/reports/tickets.csv', need(['reports.view', 'tickets.view']), async (req, res) => {
      const ctx = req.ctx;
      const u = ctx.user;
      const perm = u.access.grants.get('reports.view')?.size ? 'reports.view' : 'tickets.view';
      const sc = scopeWhere(u, perm, 't');
      const where = [sc.sql];
      const p = [...sc.params];
      const q = ctx.query;
      if ([7, 30, 90, 365].includes(int(q.days))) { where.push('t.created_at >= ?'); p.push(now(new Date(Date.now() - int(q.days) * 86400000))); }
      for (const [k, col] of [['region', 'region_id'], ['team', 'team_id'], ['org', 'org_id'], ['assignee', 'assignee_id']]) if (int(q[k])) { where.push(`t.${col} = ?`); p.push(int(q[k])); }
      for (const [k, col] of [['priority', 'priority'], ['status', 'status'], ['area', 'product_area']]) if (q[k]) { where.push(`t.${col} = ?`); p.push(str(q[k], 60)); }
      if (q.q && NUMBER_RE.test(String(q.q).toUpperCase())) { where.push('t.number = ?'); p.push(String(q.q).toUpperCase()); }
      const rows = await db.all(`SELECT t.number, t.subject, o.name AS organisation, par.name AS partner, t.type, t.product_area, t.product_version, t.environment, t.impact, t.urgency, t.priority,
        t.status, t.level, tm.name AS team, a.name AS assigned, rq.name AS raised_by, rg.code AS region, t.source, t.created_at, t.first_response_at, t.resolved_at, t.closed_at, t.reopen_count, t.tags
        FROM tickets t JOIN organisations o ON o.id = t.org_id LEFT JOIN organisations par ON par.id = t.partner_org_id LEFT JOIN teams tm ON tm.id = t.team_id
        LEFT JOIN users a ON a.id = t.assignee_id LEFT JOIN users rq ON rq.id = t.requester_id LEFT JOIN regions rg ON rg.id = t.region_id
        WHERE ${where.join(' AND ')} ORDER BY t.created_at DESC LIMIT 50000`, p);
      const cols = ['number', 'subject', 'organisation', 'partner', 'type', 'product_area', 'product_version', 'environment', 'impact', 'urgency', 'priority', 'status', 'level', 'team', 'assigned', 'raised_by', 'region', 'source', 'created_at', 'first_response_at', 'resolved_at', 'closed_at', 'reopen_count', 'tags'];
      const visible = isStaff(u) ? cols : cols.filter((c) => !['level', 'team', 'assigned', 'tags'].includes(c));
      const out = [visible.join(','), ...rows.map((x) => visible.map((c) => csvCell(x[c])).join(','))].join('\r\n');
      await ctx.audit('report.export', 'tickets', null, { rows: rows.length });
      res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="tickets-${new Date().toISOString().slice(0, 10)}.csv"` }).send(`﻿${out}\r\n`);
    });
  },
};
