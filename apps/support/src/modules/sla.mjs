// Response targets (SLA): per plan and priority, a first response, next response and resolution target in minutes,
// counted in the working hours of the ticket's centre or around the clock. Waiting on the partner pauses the clock.
// A job marks warnings (most of the time used) and breaches and tells the other modules (sla.warning, sla.breached).
import { html } from '@ooa-portals/portal-core/html.mjs';
import { render, need } from '@ooa-portals/portal-core/app.mjs';
import { now, toDate, table as tbl } from '@ooa-portals/portal-core/db.mjs';
import { addBusinessMinutes, businessMinutesBetween, showMinutes, showTime } from '@ooa-portals/portal-core/time.mjs';
import { form, button, table, badge } from '@ooa-portals/portal-core/ui.mjs';
import { calendarFor } from './geo.mjs';
import { addEvent, isStaff } from './tickets.mjs';

export const METRICS = { first_response: 'First response', next_response: 'Next response', resolution: 'Resolution' };
const DAY = 540; // one business day = 9 working hours, used only to seed the starting targets

/** Starting targets agreed on 2 Dec 2026 (first response); next response uses the same; resolution has none until set. */
const START = {
  standard: { critical: 240, high: DAY, normal: 2 * DAY, low: 5 * DAY },
  premium: { critical: 120, high: 240, normal: DAY, low: 3 * DAY },
  enterprise: { critical: 60, high: 120, normal: DAY, low: 3 * DAY },
};

async function targetsFor(S, t) {
  let planId = t.plan_id;
  if (!planId) planId = (await S.db.get('SELECT id FROM plans WHERE code = ?', [await S.settings.get('sla.default_plan')]))?.id;
  if (!planId) return [];
  return S.db.all('SELECT * FROM sla_targets WHERE plan_id = ? AND priority = ? AND minutes > 0', [planId, t.priority]);
}
const cal = async (S, row) => (row.clock === '24x7' ? null : calendarFor(S.db, row.centre_id));

/** Starts (or restarts after a priority change) the clocks of a ticket; time already used is kept. */
export async function startClocks(S, t, { metrics = ['first_response', 'resolution'] } = {}) {
  const db = S.db;
  const targets = await targetsFor(S, t);
  for (const m of metrics) {
    const target = targets.find((x) => x.metric === m);
    const row = await db.get('SELECT * FROM ticket_sla WHERE ticket_id = ? AND metric = ? AND active = 1', [t.id, m]);
    // a target already met stays on the ticket as it was, whatever the plan or priority becomes
    if (row?.met_at) continue;
    if (!target) { if (row) await db.update('ticket_sla', row.id, { active: 0 }); continue; }
    const base = { ticket_id: t.id, metric: m, target_min: target.minutes, clock: target.clock, centre_id: t.centre_id };
    const paused = t.status_cat === 'waiting';
    if (row) {
      const vals = { ...base };
      if (!row.paused_at) vals.due_at = now(addBusinessMinutes(toDate(row.running_since), target.minutes - Number(row.used_min), await cal(S, base)));
      vals.warned_at = null;
      await db.update('ticket_sla', row.id, vals);
    } else {
      const at = new Date();
      await db.insert('ticket_sla', {
        ...base, started_at: now(at), running_since: now(at), used_min: 0, active: 1, paused_at: paused ? now(at) : null,
        due_at: paused ? null : now(addBusinessMinutes(at, target.minutes, await cal(S, base))),
      });
    }
  }
}

async function pause(S, t) {
  for (const row of await S.db.all('SELECT * FROM ticket_sla WHERE ticket_id = ? AND active = 1 AND met_at IS NULL AND paused_at IS NULL', [t.id])) {
    const used = Number(row.used_min) + businessMinutesBetween(toDate(row.running_since), new Date(), await cal(S, row));
    await S.db.update('ticket_sla', row.id, { paused_at: now(), used_min: Math.round(used), due_at: null });
  }
}
async function resume(S, t) {
  for (const row of await S.db.all('SELECT * FROM ticket_sla WHERE ticket_id = ? AND active = 1 AND met_at IS NULL AND paused_at IS NOT NULL', [t.id])) {
    const at = new Date();
    await S.db.update('ticket_sla', row.id, { paused_at: null, running_since: now(at), due_at: now(addBusinessMinutes(at, Math.max(0, row.target_min - Number(row.used_min)), await cal(S, row))) });
  }
}
async function meet(S, t, metric) {
  for (const row of await S.db.all('SELECT * FROM ticket_sla WHERE ticket_id = ? AND metric = ? AND active = 1 AND met_at IS NULL', [t.id, metric])) {
    const used = row.paused_at ? Number(row.used_min) : Number(row.used_min) + businessMinutesBetween(toDate(row.running_since), new Date(), await cal(S, row));
    await S.db.update('ticket_sla', row.id, { met_at: now(), paused_at: null, used_min: Math.round(used) });
  }
}

/** The clocks of a ticket for display: [{ metric, label, state, due, left }] */
export async function clocks(S, ticketId) {
  const rows = await S.db.all('SELECT * FROM ticket_sla WHERE ticket_id = ? AND active = 1 ORDER BY id', [ticketId]);
  const out = [];
  for (const r of rows) {
    let state = 'running';
    let left = null;
    if (r.met_at) state = r.breached_at ? 'met late' : 'met';
    else if (r.breached_at) state = 'breached';
    else if (r.paused_at) state = 'paused';
    if (!r.met_at && !r.paused_at && r.due_at) {
      const due = toDate(r.due_at);
      left = due > new Date() ? businessMinutesBetween(new Date(), due, await cal(S, r)) : -businessMinutesBetween(due, new Date(), null);
      if (state === 'running' && r.warned_at) state = 'at risk';
    }
    out.push({ ...r, label: METRICS[r.metric], state, left });
  }
  return out;
}
const STATE_KIND = { met: 'ok', 'met late': 'warn', breached: 'bad', 'at risk': 'warn', paused: '', running: '' };

export const slaModule = {
  id: 'sla',
  setupLinks: () => [{ group: 'Support', href: '/admin/sla', label: 'Response targets', perm: 'sla.manage' }],
  name: 'Response targets',
  optional: true,
  depends: ['tickets', 'geo', 'orgs'],
  migrations: [{
    id: '001',
    tables: [
      tbl('sla_targets', { id: 'id', plan_id: 'ref!', priority: 'str:60!', metric: 'str:20!', minutes: 'int!', clock: "str:10!='business'" }, { unique: [['plan_id', 'priority', 'metric']] }),
      tbl('ticket_sla', {
        id: 'id', ticket_id: 'ref!', metric: 'str:20!', target_min: 'int!', clock: "str:10!='business'", centre_id: 'ref', started_at: 'time!', running_since: 'time!',
        used_min: 'int!=0', paused_at: 'time', due_at: 'time', met_at: 'time', warned_at: 'time', breached_at: 'time', active: 'bool!=1',
      }, { indexes: [['ticket_id'], ['active', 'met_at', 'due_at']] }),
    ],
  }],
  permissions: [{ key: 'sla.manage', label: 'Change response targets', group: 'Setup' }],
  roles: [{ code: 'admin', grants: { 'sla.manage': 'all' } }, { code: 'support_manager', grants: { 'sla.manage': 'all' } }],
  settings: [
    { key: 'sla.default_plan', value: 'standard', label: 'Plan whose targets apply when an organisation has none (plan code)', group: 'Targets' },
    { key: 'sla.warn_percent', value: 75, label: 'Warn when this share of the target time is used (%)', group: 'Targets', type: 'int' },
  ],
  async seed(S) {
    const db = S.db;
    if (await db.get('SELECT id FROM sla_targets LIMIT 1')) return;
    for (const p of await db.all('SELECT * FROM plans')) {
      const set = START[p.code];
      if (!set) continue;
      for (const [prio, min] of Object.entries(set)) {
        const clock = p.code === 'enterprise' && prio === 'critical' ? '24x7' : 'business';
        await db.insert('sla_targets', { plan_id: p.id, priority: prio, metric: 'first_response', minutes: min, clock });
        await db.insert('sla_targets', { plan_id: p.id, priority: prio, metric: 'next_response', minutes: min, clock });
      }
    }
  },
  listen(S, on) {
    const load = (id) => S.db.get('SELECT * FROM tickets WHERE id = ?', [id]);
    on('ticket.created', async ({ ticketId }) => startClocks(S, await load(ticketId)));
    on('ticket.replied', async ({ ticketId, internal, byStaff }) => {
      if (internal) return;
      const t = await load(ticketId);
      if (byStaff) { await meet(S, t, 'first_response'); await meet(S, t, 'next_response'); return; }
      // a partner wrote after support answered: the next response clock starts (one at a time)
      if (t.first_response_at && !(await S.db.get('SELECT id FROM ticket_sla WHERE ticket_id = ? AND metric = ? AND active = 1 AND met_at IS NULL', [t.id, 'next_response']))) {
        await S.db.run("UPDATE ticket_sla SET active = 0 WHERE ticket_id = ? AND metric = 'next_response'", [t.id]);
        await startClocks(S, t, { metrics: ['next_response'] });
      }
    });
    on('ticket.status', async ({ ticketId, fromCat, toCat }) => {
      const t = await load(ticketId);
      if (toCat === 'waiting') await pause(S, t);
      else if (fromCat === 'waiting') await resume(S, t);
      if (toCat === 'resolved' || toCat === 'closed') { await meet(S, t, 'resolution'); await S.db.run("UPDATE ticket_sla SET active = 0 WHERE ticket_id = ? AND metric = 'next_response' AND met_at IS NULL", [t.id]); }
      if ((fromCat === 'resolved' || fromCat === 'closed') && !['resolved', 'closed'].includes(toCat)) {
        await S.db.run("UPDATE ticket_sla SET met_at = NULL, running_since = ? WHERE ticket_id = ? AND metric = 'resolution' AND active = 1", [now(), t.id]);
        await startClocks(S, t, { metrics: ['resolution'] });
      }
    });
    on('ticket.updated', async ({ ticketId, changes }) => {
      if (changes.some((c) => c.field === 'priority')) {
        const t = await load(ticketId);
        await startClocks(S, t, { metrics: ['first_response', 'resolution', ...((await S.db.get("SELECT id FROM ticket_sla WHERE ticket_id = ? AND metric = 'next_response' AND active = 1 AND met_at IS NULL", [t.id])) ? ['next_response'] : [])] });
      }
    });
  },
  jobs: [{
    name: 'check', every: 60000,
    async run(S) {
      const db = S.db;
      const warnPct = Number(await S.settings.get('sla.warn_percent')) || 75;
      const rows = await db.all('SELECT s.*, t.number FROM ticket_sla s JOIN tickets t ON t.id = s.ticket_id WHERE s.active = 1 AND s.met_at IS NULL AND s.paused_at IS NULL AND s.due_at IS NOT NULL AND s.breached_at IS NULL');
      for (const r of rows) {
        const due = toDate(r.due_at);
        const t = await db.get('SELECT * FROM tickets WHERE id = ?', [r.ticket_id]);
        if (due <= new Date()) {
          await db.update('ticket_sla', r.id, { breached_at: now() });
          await addEvent(S, t, null, { kind: 'sla', internal: true, data: { text: `${METRICS[r.metric]} target missed` } });
          await S.events.emit('sla.breached', { ticketId: t.id, metric: r.metric });
        } else if (!r.warned_at) {
          const left = businessMinutesBetween(new Date(), due, await cal(S, r));
          if (left <= r.target_min * (1 - warnPct / 100)) {
            await db.update('ticket_sla', r.id, { warned_at: now() });
            await addEvent(S, t, null, { kind: 'sla', internal: true, data: { text: `${METRICS[r.metric]} target at risk: ${showMinutes(left)} left` } });
            await S.events.emit('sla.warning', { ticketId: t.id, metric: r.metric, leftMin: left });
          }
        }
      }
    },
  }],
  async ticketPanel(ctx, t) {
    const cs = await clocks(ctx.S, t.id);
    if (!cs.length) return isStaff(ctx.user) ? html`<section class="card"><h2>Targets</h2><p class="muted">No targets for this plan and priority.</p></section>` : '';
    return html`<section class="card"><h2>Targets</h2><dl class="kv">${cs.map((c) => html`<dt>${c.label}</dt><dd>${badge(c.state, STATE_KIND[c.state])}
${c.left != null ? html` ${c.left >= 0 ? `${showMinutes(c.left)} left` : `${showMinutes(-c.left)} late`}<br><span class="muted">due ${showTime(c.due_at, ctx.tz)}</span>` : ''}
${c.clock === '24x7' ? html` <span class="muted">(around the clock)</span>` : ''}</dd>`)}</dl></section>`;
  },
  async ticketListInfo(S, ids, ctx) {
    if (!ids.length) return new Map();
    const rows = await S.db.all(`SELECT ticket_id, MIN(due_at) AS due, MAX(CASE WHEN breached_at IS NOT NULL THEN 1 ELSE 0 END) AS late, MAX(CASE WHEN warned_at IS NOT NULL THEN 1 ELSE 0 END) AS risk
      FROM ticket_sla WHERE active = 1 AND met_at IS NULL AND paused_at IS NULL AND ticket_id IN (${ids.map(() => '?').join(', ')}) GROUP BY ticket_id`, ids);
    return new Map(rows.map((r) => [r.ticket_id, html`<span class="${Number(r.late) ? 'bad' : Number(r.risk) ? 'warn' : ''}">${showTime(r.due, ctx.tz)}</span>`]));
  },
  menu: () => [],
  routes(r, S) {
    const db = S.db;
    r.get('/admin/sla', need('sla.manage'), async (req, res) => {
      const ctx = req.ctx;
      const plans = await db.all('SELECT * FROM plans WHERE active = 1 ORDER BY sort');
      const prios = await S.lists.items('priorities');
      const rows = await db.all('SELECT * FROM sla_targets');
      const get = (p, pr, m) => rows.find((x) => x.plan_id === p && x.priority === pr && x.metric === m);
      const cell = (p, pr, m) => {
        const x = get(p.id, pr.code, m);
        const name = `t_${p.id}_${pr.code}_${m}`;
        return html`<input name="${name}" value="${x ? showMinutes(x.minutes).replace(/ /g, '') : ''}" class="short" aria-label="${p.name} ${pr.label} ${METRICS[m]}" placeholder="–">
<select name="c_${p.id}_${pr.code}_${m}" aria-label="Clock">${['business', '24x7'].map((c) => html`<option value="${c}"${x?.clock === c ? html` selected` : ''}>${c === '24x7' ? 'all hours' : 'working hours'}</option>`)}</select>`;
      };
      render(ctx, {
        title: 'Response targets', wide: true,
        body: html`<h1>Response targets</h1>
<p class="muted">Write times like 4h, 30min, 1d (one day = 9 working hours), or leave empty for no target. "Working hours" counts only the hours of the ticket's centre, without holidays.
Waiting on the partner stops the clock. The first support reply meets the first response; each later partner message starts the next response.</p>
${form(ctx, '/admin/sla', html`${Object.entries(METRICS).map(([m, label]) => html`<section class="card"><h2>${label}</h2>${table(plans, [
  { label: 'Plan', cell: (p) => p.name }, ...prios.map((pr) => ({ label: pr.label, cell: (p) => cell(p, pr, m) })),
])}</section>`)}<p>${button('Save the targets')}</p>`)}`,
      });
    });
    r.post('/admin/sla', need('sla.manage'), async (req, res) => {
      const ctx = req.ctx;
      const plans = await db.all('SELECT id FROM plans');
      const prios = await S.lists.items('priorities', { all: true });
      const bad = [];
      await db.tx(async (t) => {
        for (const p of plans) for (const pr of prios) for (const m of Object.keys(METRICS)) {
          const raw = String(req.body[`t_${p.id}_${pr.code}_${m}`] ?? '').trim();
          const min = parseDuration(raw);
          if (min === null) { bad.push(raw); continue; }
          const clock = req.body[`c_${p.id}_${pr.code}_${m}`] === '24x7' ? '24x7' : 'business';
          if (min === 0) await t.run('DELETE FROM sla_targets WHERE plan_id = ? AND priority = ? AND metric = ?', [p.id, pr.code, m]);
          else await t.upsert('sla_targets', { plan_id: p.id, priority: pr.code, metric: m }, { minutes: min, clock });
        }
      });
      await ctx.audit('sla.update', 'sla', null, { problems: bad.length });
      await ctx.redirect('/admin/sla', bad.length ? `Saved; not understood and left out: ${bad.slice(0, 5).join(', ')}` : 'Targets saved. They apply to new tickets and to priority changes.', bad.length ? 'warn' : 'ok');
    });
  },
};

/** "4h", "1d 2h", "30min", "90" (minutes) -> minutes; '' -> 0; not understood -> null. */
export function parseDuration(s) {
  const t = String(s ?? '').toLowerCase().replace(/\s+/g, '');
  if (!t || t === '–' || t === '-') return 0;
  if (/^\d+$/.test(t)) return Number(t);
  const re = /(\d+(?:\.\d+)?)(d|h|min|m)/g;
  let total = 0;
  let used = '';
  for (const m of t.matchAll(re)) { total += Number(m[1]) * (m[2] === 'd' ? DAY : m[2] === 'h' ? 60 : 1); used += m[0]; }
  return used === t ? Math.round(total) : null;
}
