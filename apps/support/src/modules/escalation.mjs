// Escalation: to the next level with a reason and the steps already tried, back to a lower level with a reason,
// management escalation asked by the partner, and (when switched on) the next level on a missed target.
import { html, field, select } from '@ooa-portals/portal-core/html.mjs';
import { need, str, forbidden, notFound } from '@ooa-portals/portal-core/app.mjs';
import { can } from '@ooa-portals/portal-core/rbac.mjs';
import { form, button, textarea } from '@ooa-portals/portal-core/ui.mjs';
import { addEvent, loadTicket, changeTicket, isStaff } from './tickets.mjs';
import { levels, nextLevel } from './teams.mjs';
import { routeTicket } from './routing.mjs';

/** Moves a ticket to another level (next one by default) and records why. */
export async function escalate(S, t, actor, { toLevel = null, reason, steps = '', down = false }) {
  const target = toLevel ? (await levels(S)).find((l) => l.code === toLevel) : await nextLevel(S, t.level, down ? -1 : 1);
  if (!target) throw new Error(down ? 'The ticket is already at the first level.' : 'The ticket is already at the highest level.');
  const from = t.level;
  const fresh = await routeTicket(S, t, { level: target.code, actor, reason: `${down ? 'Back to' : 'Escalated to'} ${target.label}` });
  await addEvent(S, fresh, actor, { kind: down ? 'deescalate' : 'escalate', internal: true, body: steps || null, data: { from, to: target.code, reason } });
  await S.audit(actor, down ? 'ticket.deescalate' : 'ticket.escalate', 'ticket', t.number, { from, to: target.code, reason });
  await S.events.emit('ticket.escalated', { ticketId: t.id, actorId: actor?.id ?? null, from, to: target.code, down, reason });
  return fresh;
}

export const escalationModule = {
  id: 'escalation',
  name: 'Escalation',
  optional: true,
  depends: ['tickets', 'teams', 'routing'],
  permissions: [
    { key: 'tickets.escalate', label: 'Escalate tickets to another level', group: 'Tickets', scopes: ['own', 'team', 'region', 'all'] },
    { key: 'tickets.mgmt', label: 'Ask for management escalation', group: 'Tickets', scopes: ['own', 'company', 'partner', 'all'] },
    { key: 'tickets.mgmt_clear', label: 'Close a management escalation', group: 'Tickets', scopes: ['region', 'all'] },
  ],
  roles: [
    { code: 'admin', grants: { 'tickets.escalate': 'all', 'tickets.mgmt_clear': 'all' } },
    { code: 'support_manager', grants: { 'tickets.escalate': 'all', 'tickets.mgmt_clear': 'all' } },
    { code: 'team_lead', grants: { 'tickets.escalate': 'region', 'tickets.mgmt_clear': 'region' } },
    { code: 'l1_agent', grants: { 'tickets.escalate': 'region' } },
    { code: 'l2_engineer', grants: { 'tickets.escalate': 'region' } },
    { code: 'l3_engineer', grants: { 'tickets.escalate': 'all' } },
    { code: 'partner_admin', grants: { 'tickets.mgmt': 'partner' } },
    { code: 'partner_user', grants: { 'tickets.mgmt': 'partner' } },
    { code: 'customer_user', grants: { 'tickets.mgmt': 'company' } },
  ],
  lists: [{
    name: 'escalation_reasons', label: 'Escalation reasons',
    items: [
      { code: 'expertise', label: 'Needs deeper product knowledge' }, { code: 'reproduce', label: 'Could not reproduce' }, { code: 'defect', label: 'Looks like a product defect' },
      { code: 'target', label: 'Target at risk' }, { code: 'partner', label: 'The partner asked' }, { code: 'other', label: 'Other' },
    ],
  }],
  settings: [
    { key: 'escalation.require_steps', value: true, label: 'Escalation needs the steps already tried', group: 'Escalation', type: 'bool' },
    { key: 'escalation.on_breach', value: false, label: 'A missed first-response target escalates the ticket to the next level', group: 'Escalation', type: 'bool' },
  ],
  listen(S, on) {
    on('sla.breached', async ({ ticketId, metric }) => {
      if (metric !== 'first_response' || !(await S.settings.get('escalation.on_breach'))) return;
      const t = await S.db.get('SELECT * FROM tickets WHERE id = ?', [ticketId]);
      if (!['new', 'open'].includes(t.status_cat)) return;
      try { await escalate(S, t, null, { reason: 'target', steps: 'First-response target missed' }); } catch { /* at the top level already */ }
    });
  },
  async ticketActions(ctx, t) {
    const u = ctx.user;
    const S = ctx.S;
    const out = [];
    if (isStaff(u) && can(u, 'tickets.escalate', t) && !['resolved', 'closed'].includes(t.status_cat)) {
      const ls = await levels(S);
      const i = ls.findIndex((l) => l.code === t.level);
      const up = ls.slice(i + 1);
      const reasons = (await S.lists.items('escalation_reasons')).map((r) => ({ value: r.code, label: r.label }));
      out.push(html`<details class="card"><summary>Escalate or return</summary>
${up.length ? form(ctx, `/tickets/${t.number}/escalate`, html`
${field('To', select('level', up.map((l) => ({ value: l.code, label: l.label })), up[0].code))}
${field('Reason', select('reason', reasons, 'expertise'))}
${field('What was tried, what was found', textarea('steps', '', { rows: 4 }), 'Logs and screenshots: attach them in a note first.')}
<p>${button('Escalate', { kind: 'secondary' })}</p>`) : html`<p class="muted">Highest level.</p>`}
${i > 0 ? form(ctx, `/tickets/${t.number}/deescalate`, html`${field('Back to the previous level because', textarea('steps', '', { rows: 2 }))}<p>${button('Return', { kind: 'secondary' })}</p>`) : ''}
</details>`);
    }
    if (!isStaff(u) && can(u, 'tickets.mgmt', t) && !Number(t.mgmt_escalated) && !['resolved', 'closed'].includes(t.status_cat)) {
      out.push(html`<details class="card"><summary>Ask for management attention</summary>${form(ctx, `/tickets/${t.number}/mgmt`, html`
<p class="muted">For business impact the normal process does not cover. A support manager reviews the ticket.</p>
${field('Why', textarea('reason', '', { rows: 3, required: true }))}<p>${button('Ask', { kind: 'secondary' })}</p>`)}</details>`);
    }
    if (isStaff(u) && Number(t.mgmt_escalated) && can(u, 'tickets.mgmt_clear', t)) {
      out.push(html`<section class="card"><h2>Management escalation</h2>${form(ctx, `/tickets/${t.number}/mgmt-clear`, html`${field('Outcome', textarea('reason', '', { rows: 2, required: true }))}<p>${button('Close the escalation', { kind: 'secondary' })}</p>`)}</section>`);
    }
    return out;
  },
  routes(r, S) {
    const get = async (ctx, number, perm) => {
      const t = await loadTicket(S, String(number).toUpperCase());
      if (!t) return { res: notFound };
      if (!can(ctx.user, 'tickets.view', t) || !can(ctx.user, perm, t)) return { res: forbidden };
      return { t };
    };
    r.post('/tickets/:number/escalate', need('tickets.escalate'), async (req, res) => {
      const ctx = req.ctx;
      const { t, res: fail } = await get(ctx, req.params.number, 'tickets.escalate');
      if (fail) return fail(ctx);
      const steps = str(req.body.steps, 20000);
      if (!steps && (await S.settings.get('escalation.require_steps'))) return ctx.redirect(`/tickets/${t.number}`, 'Write what was tried before escalating.', 'error');
      try { await escalate(S, t, ctx.user, { toLevel: str(req.body.level, 20), reason: str(req.body.reason, 60), steps }); } catch (e) { return ctx.redirect(`/tickets/${t.number}`, e.message, 'error'); }
      await ctx.redirect(`/tickets/${t.number}`, 'Escalated.');
    });
    r.post('/tickets/:number/deescalate', need('tickets.escalate'), async (req, res) => {
      const ctx = req.ctx;
      const { t, res: fail } = await get(ctx, req.params.number, 'tickets.escalate');
      if (fail) return fail(ctx);
      try { await escalate(S, t, ctx.user, { down: true, reason: 'returned', steps: str(req.body.steps, 20000) }); } catch (e) { return ctx.redirect(`/tickets/${t.number}`, e.message, 'error'); }
      await ctx.redirect(`/tickets/${t.number}`, 'Returned to the previous level.');
    });
    r.post('/tickets/:number/mgmt', need('tickets.mgmt'), async (req, res) => {
      const ctx = req.ctx;
      const { t, res: fail } = await get(ctx, req.params.number, 'tickets.mgmt');
      if (fail) return fail(ctx);
      const reason = str(req.body.reason, 5000);
      if (!reason || Number(t.mgmt_escalated)) return ctx.redirect(`/tickets/${t.number}`, 'Write why.', 'error');
      await S.db.update('tickets', t.id, { mgmt_escalated: 1 });
      await addEvent(S, t, ctx.user, { kind: 'mgmt', data: { reason } });
      await ctx.audit('ticket.mgmt_escalate', 'ticket', t.number, { reason });
      await S.events.emit('ticket.mgmt', { ticketId: t.id, actorId: ctx.user.id, reason });
      await ctx.redirect(`/tickets/${t.number}`, 'A support manager will review the ticket.');
    });
    r.post('/tickets/:number/mgmt-clear', need('tickets.mgmt_clear'), async (req, res) => {
      const ctx = req.ctx;
      const { t, res: fail } = await get(ctx, req.params.number, 'tickets.mgmt_clear');
      if (fail) return fail(ctx);
      await changeTicket(S, t, ctx.user, { mgmt_escalated: 0 }, { reason: str(req.body.reason, 2000) || 'Management escalation closed' });
      await ctx.redirect(`/tickets/${t.number}`, 'Management escalation closed.');
    });
  },
};
