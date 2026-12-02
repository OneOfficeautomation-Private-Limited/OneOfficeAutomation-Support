// Routing: rules (first match wins) that choose a team for a new ticket, then a person by round robin or least busy
// (skipping people who are away or full); without a matching rule the team comes from level, region and product area.
// Follow the sun: when a centre closes, urgent open tickets move to a team of the same level in a centre that is open.
import { html, field, select } from '@ooa-portals/portal-core/html.mjs';
import { render, need, str, int, checked } from '@ooa-portals/portal-core/app.mjs';
import { table as tbl } from '@ooa-portals/portal-core/db.mjs';
import { isOpen } from '@ooa-portals/portal-core/time.mjs';
import { form, input, button, table, checkbox, badge } from '@ooa-portals/portal-core/ui.mjs';
import { calendarFor } from './geo.mjs';
import { teamFor } from './teams.mjs';
import { addEvent, changeTicket } from './tickets.mjs';

const STRATEGIES = [{ value: 'least_busy', label: 'Least busy person' }, { value: 'round_robin', label: 'Each in turn' }, { value: 'none', label: 'Nobody: the team takes it' }];
const COND = [['types', 'ticket_types', 'Types'], ['areas', 'product_areas', 'Product areas'], ['priorities', 'priorities', 'Priorities'], ['environments', 'environments', 'Environments']];

function matches(rule, t) {
  const c = JSON.parse(rule.cond ?? '{}');
  const any = (list, v) => !list?.length || list.map(String).includes(String(v));
  return any(c.types, t.type) && any(c.areas, t.product_area) && any(c.priorities, t.priority) && any(c.environments, t.environment)
    && any(c.regions, t.region_id) && any(c.plans, t.plan_id) && any(c.orgs, t.org_id) && any(c.orgs_or_partner, t.partner_org_id);
}

/** Picks a person of a team: available, active, not over their limit; skills first when someone has the ticket's area. */
export async function pickPerson(S, team, t, strategy) {
  if (!team || strategy === 'none') return null;
  const db = S.db;
  const members = await db.all(`SELECT tm.*, (SELECT COUNT(*) FROM tickets x WHERE x.assignee_id = tm.user_id AND x.status_cat IN ('new', 'open', 'waiting')) AS open_n
    FROM team_members tm JOIN users u ON u.id = tm.user_id WHERE tm.team_id = ? AND tm.active = 1 AND tm.available = 1 AND u.status = 'active' ORDER BY tm.user_id`, [team.id]);
  let pool = members.filter((m) => m.max_open == null || Number(m.open_n) < Number(m.max_open));
  const skilled = pool.filter((m) => JSON.parse(m.skills ?? '[]').includes(t.product_area));
  if (skilled.length) pool = skilled;
  if (!pool.length) return null;
  if (strategy === 'round_robin') {
    const after = pool.find((m) => m.user_id > (team.last_assigned_user_id ?? 0)) ?? pool[0];
    await db.update('teams', team.id, { last_assigned_user_id: after.user_id });
    return after.user_id;
  }
  pool.sort((a, b) => Number(a.open_n) - Number(b.open_n) || a.user_id - b.user_id);
  return pool[0].user_id;
}

/** Routes a ticket: by rule or by level/region/area. Returns the changed ticket. */
export async function routeTicket(S, t, { level = null, actor = null, reason = null, keepPerson = false } = {}) {
  const db = S.db;
  const rules = level ? [] : await db.all('SELECT * FROM routing_rules WHERE active = 1 ORDER BY sort, id');
  const rule = rules.find((r) => matches(r, t));
  const lv = level ?? rule?.set_level ?? t.level;
  let team = rule?.team_id ? await db.get('SELECT * FROM teams WHERE id = ? AND active = 1', [rule.team_id]) : null;
  if (!team) team = await teamFor(db, { level: lv, regionId: t.region_id, area: t.product_area });
  const strategy = rule?.assign ?? (await S.settings.get('routing.assign'));
  const person = keepPerson ? t.assignee_id : await pickPerson(S, team, t, strategy);
  const changes = { team_id: team?.id ?? null, level: team?.level ?? lv, assignee_id: person };
  if (rule?.set_priority) changes.priority = rule.set_priority;
  return changeTicket(S, t, actor, changes, { reason: reason ?? (rule ? `Rule: ${rule.name}` : 'Routing') });
}

export const routingModule = {
  id: 'routing',
  setupLinks: () => [{ group: 'Support', href: '/admin/routing', label: 'Routing rules', perm: 'routing.manage' }],
  name: 'Routing and assignment',
  optional: true,
  depends: ['tickets', 'teams'],
  migrations: [{
    id: '001',
    tables: [tbl('routing_rules', {
      id: 'id', name: 'str:120!', sort: 'int!=0', active: 'bool!=1', cond: 'json', team_id: 'ref', assign: 'str:20', set_priority: 'str:60', set_level: 'str:20',
    })],
  }],
  permissions: [{ key: 'routing.manage', label: 'Change routing rules', group: 'Setup' }],
  roles: [{ code: 'admin', grants: { 'routing.manage': 'all' } }, { code: 'support_manager', grants: { 'routing.manage': 'all' } }],
  settings: [
    { key: 'routing.assign', value: 'least_busy', label: 'Who gets a new ticket when no rule says (least_busy, round_robin, none)', group: 'Routing', options: STRATEGIES.map((s) => s.value) },
    { key: 'routing.follow_sun', value: false, label: 'Follow the sun: at closing, urgent tickets move to an open centre', group: 'Routing', type: 'bool' },
    { key: 'routing.follow_sun_priorities', value: ['critical', 'high'], label: 'Priorities that follow the sun', group: 'Routing', type: 'json' },
  ],
  listen(S, on) {
    on('ticket.created', async ({ ticketId }) => {
      const t = await S.db.get('SELECT * FROM tickets WHERE id = ?', [ticketId]);
      if (!t.team_id) await routeTicket(S, t);
    });
  },
  jobs: [{
    name: 'follow-sun', every: 5 * 60000,
    async run(S) {
      if (!(await S.settings.get('routing.follow_sun'))) return;
      const db = S.db;
      const prios = await S.settings.get('routing.follow_sun_priorities') ?? [];
      if (!prios.length) return;
      const at = new Date();
      const centres = await db.all('SELECT * FROM centres WHERE active = 1 AND follow_sun = 1');
      const open = new Set();
      for (const c of centres) if (isOpen(at, await calendarFor(db, c.id))) open.add(c.id);
      const tickets = await db.all(`SELECT t.*, tm.centre_id AS team_centre FROM tickets t JOIN teams tm ON tm.id = t.team_id
        WHERE t.status_cat IN ('new', 'open') AND t.priority IN (${prios.map(() => '?').join(', ')}) AND tm.centre_id IS NOT NULL`, prios);
      for (const t of tickets) {
        if (open.has(t.team_centre) || !centres.some((c) => c.id === t.team_centre)) continue;
        const target = await db.get(`SELECT * FROM teams WHERE active = 1 AND level = ? AND centre_id IN (${[...open].map(() => '?').join(', ') || 'NULL'}) ORDER BY sort, id LIMIT 1`, [t.level, ...open]);
        if (!target) continue;
        const person = await pickPerson(S, target, t, await S.settings.get('routing.assign'));
        await changeTicket(S, t, null, { team_id: target.id, assignee_id: person }, { reason: 'Follow the sun' });
        await addEvent(S, t, null, { kind: 'handover', internal: true, data: { to: target.name } });
      }
    },
  }],
  menu: () => [],
  routes(r, S) {
    const db = S.db;
    const g = need('routing.manage');
    r.get('/admin/routing', g, async (req, res) => {
      const ctx = req.ctx;
      const rules = await db.all('SELECT r.*, t.name AS team FROM routing_rules r LEFT JOIN teams t ON t.id = r.team_id ORDER BY r.sort, r.id');
      render(ctx, {
        title: 'Routing', wide: true,
        body: html`<h1>Routing rules</h1><p class="muted">For a new ticket the first rule that matches chooses the team and how a person is picked. With no match, the ticket goes to the first-level team of its region and product area, and ${STRATEGIES.find((x) => x.value === 'least_busy').label.toLowerCase()} by default (see Settings).</p>
${table(rules, [
  { label: 'Order', cell: (x) => x.sort, num: true }, { label: 'Rule', cell: (x) => html`<a href="/admin/routing/${x.id}">${x.name}</a>${Number(x.active) ? '' : badge('Off', 'warn')}` },
  { label: 'Team', cell: (x) => x.team ?? 'By level and region' }, { label: 'Person', cell: (x) => STRATEGIES.find((s) => s.value === x.assign)?.label ?? 'Default' },
], { empty: 'No rules: every ticket goes to the first-level team of its region.' })}<p><a class="btn" href="/admin/routing/new">Add a rule</a></p>`,
      });
    });
    r.get('/admin/routing/:id', g, async (req, res) => {
      const ctx = req.ctx;
      const isNew = req.params.id === 'new';
      const x = isNew ? { name: '', sort: 100, active: 1, cond: '{}', team_id: null, assign: null, set_priority: null, set_level: null } : await db.get('SELECT * FROM routing_rules WHERE id = ?', [int(req.params.id)]);
      if (!x) return res.redirect(303, '/admin/routing');
      const c = JSON.parse(x.cond ?? '{}');
      const teams = await db.all('SELECT id, name FROM teams WHERE active = 1 ORDER BY sort');
      const regions = await db.all('SELECT id, name FROM regions ORDER BY sort');
      const plans = await db.all('SELECT id, name FROM plans ORDER BY sort');
      const multi = (name, items, chosen) => html`<select name="${name}" multiple size="${Math.min(6, items.length || 1)}">${items.map((i) => html`<option value="${i.value}"${(chosen ?? []).map(String).includes(String(i.value)) ? html` selected` : ''}>${i.label}</option>`)}</select>`;
      const conds = [];
      for (const [key, list, label] of COND) conds.push(field(label, multi(key, (await S.lists.items(list)).map((i) => ({ value: i.code, label: i.label })), c[key])));
      render(ctx, {
        title: isNew ? 'New rule' : x.name,
        body: html`<h1>${isNew ? 'New routing rule' : x.name}</h1>${form(ctx, `/admin/routing/${isNew ? 'new' : x.id}`, html`<div class="cols">
${field('Name', input('name', x.name, { required: true }))}${field('Order', input('sort', x.sort, { type: 'number' }))}</div>
<h3>When the ticket has (nothing chosen = any)</h3><div class="cols">${conds}
${field('Regions', multi('regions', regions.map((g2) => ({ value: g2.id, label: g2.name })), c.regions))}
${field('Plans', multi('plans', plans.map((p) => ({ value: p.id, label: p.name })), c.plans))}</div>
<h3>Then</h3><div class="cols">
${field('Team', select('team_id', teams.map((t) => ({ value: t.id, label: t.name })), x.team_id, { empty: 'By level and region' }))}
${field('Person', select('assign', STRATEGIES, x.assign, { empty: 'Default from Settings' }))}
${field('Set the priority', select('set_priority', (await S.lists.items('priorities')).map((p) => ({ value: p.code, label: p.label })), x.set_priority, { empty: 'Keep' }))}</div>
${checkbox('active', Number(x.active), 'In use')}<p>${button('Save')}</p>`)}
${isNew ? '' : form(ctx, `/admin/routing/${x.id}/delete`, button('Delete the rule', { kind: 'secondary' }))}`,
      });
    });
    r.post('/admin/routing/:id', g, async (req, res) => {
      const ctx = req.ctx;
      const isNew = req.params.id === 'new';
      const arr = (v) => [].concat(v ?? []).map((s) => String(s).slice(0, 60)).slice(0, 100);
      const cond = {};
      for (const [k] of COND) if (arr(req.body[k]).length) cond[k] = arr(req.body[k]);
      for (const k of ['regions', 'plans']) if (arr(req.body[k]).length) cond[k] = arr(req.body[k]).map(Number);
      const vals = {
        name: str(req.body.name, 120), sort: int(req.body.sort) ?? 100, active: checked(req.body.active) ? 1 : 0, cond, team_id: int(req.body.team_id),
        assign: STRATEGIES.some((s) => s.value === req.body.assign) ? req.body.assign : null, set_priority: str(req.body.set_priority, 60) || null,
      };
      if (!vals.name) return ctx.redirect(req.originalUrl, 'A name is needed.', 'error');
      const id = isNew ? await db.insert('routing_rules', vals) : (await db.update('routing_rules', int(req.params.id), vals), int(req.params.id));
      await ctx.audit(isNew ? 'routing.create' : 'routing.update', 'routing_rule', id, vals);
      await ctx.redirect('/admin/routing', 'Rule saved.');
    });
    r.post('/admin/routing/:id/delete', g, async (req, res) => {
      await db.run('DELETE FROM routing_rules WHERE id = ?', [int(req.params.id)]);
      await req.ctx.audit('routing.delete', 'routing_rule', int(req.params.id));
      await req.ctx.redirect('/admin/routing', 'Rule deleted.');
    });
  },
};
