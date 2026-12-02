// E-mail notices about tickets. Every subject carries [#NUMBER] so a reply by e-mail finds its ticket.
// Internal notes and staff-only events go to staff only; nobody gets a notice about their own action.
import { isStaff, ticketLink } from './tickets.mjs';

const SUBJECT = '[#{{number}}] {{subject}}';
const FOOT = '\n\n--\n{{link}}\n{{reply_hint}}';

async function people(db, ids) {
  const list = [...new Set(ids.filter(Boolean))];
  if (!list.length) return [];
  return db.all(`SELECT * FROM users WHERE status = 'active' AND id IN (${list.map(() => '?').join(', ')})`, list);
}
export async function teamLeads(db, teamId) {
  return teamId ? db.all("SELECT u.* FROM team_members tm JOIN users u ON u.id = tm.user_id WHERE tm.team_id = ? AND tm.is_lead = 1 AND tm.active = 1 AND u.status = 'active'", [teamId]) : [];
}
export async function usersWithPermission(db, perm) {
  return db.all(`SELECT DISTINCT u.* FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN role_permissions rp ON rp.role_id = ur.role_id
    WHERE rp.permission = ? AND rp.scope = 'all' AND u.status = 'active' AND u.audience = 'staff'`, [perm]);
}

export const notifyModule = {
  id: 'notify',
  name: 'E-mail notices',
  optional: true,
  depends: ['tickets'],
  settings: [
    { key: 'notify.partner_receipt', value: true, label: 'Send a receipt when a ticket is raised', group: 'E-mail', type: 'bool' },
    { key: 'notify.team_new', value: true, label: 'Tell the team (or its e-mail address) about new tickets', group: 'E-mail', type: 'bool' },
  ],
  templates: [
    { key: 'ticket.created', label: 'Receipt to the person who raised it', subject: SUBJECT, body: 'Hello {{name}},\n\nWe received your ticket {{number}} ({{priority}}). Our target for the first answer: {{target}}.\n\n{{excerpt}}' + FOOT },
    { key: 'ticket.new_for_team', label: 'New ticket (to staff)', subject: `New ${SUBJECT}`, body: '{{org}} raised {{number}} ({{priority}}, {{area}}).\n\n{{excerpt}}' + FOOT },
    { key: 'ticket.reply', label: 'Support replied (to the partner and followers)', subject: `Re: ${SUBJECT}`, body: '{{author}} wrote:\n\n{{excerpt}}' + FOOT },
    { key: 'ticket.partner_reply', label: 'Partner replied (to staff)', subject: `Re: ${SUBJECT}`, body: '{{author}} ({{org}}) wrote:\n\n{{excerpt}}' + FOOT },
    { key: 'ticket.note', label: 'Internal note (to staff)', subject: `Note: ${SUBJECT}`, body: '{{author}} added an internal note:\n\n{{excerpt}}' + FOOT },
    { key: 'ticket.assigned', label: 'Assigned to you', subject: `Assigned to you: ${SUBJECT}`, body: '{{number}} ({{priority}}, {{org}}) is now yours.' + FOOT },
    { key: 'ticket.state', label: 'State changed (to the partner)', subject: `${SUBJECT}: {{state}}`, body: 'Hello {{name}},\n\nThe state of ticket {{number}} is now: {{state}}.\n{{state_hint}}' + FOOT },
    { key: 'ticket.escalated', label: 'Escalated (to the new team)', subject: `Escalated to {{level}}: ${SUBJECT}`, body: '{{author}} escalated {{number}} to {{level}}.\nReason: {{reason}}' + FOOT },
    { key: 'ticket.mgmt', label: 'Management escalation (to managers)', subject: `Management escalation: ${SUBJECT}`, body: '{{author}} ({{org}}) asked for management attention:\n\n{{reason}}' + FOOT },
    { key: 'sla.warning', label: 'Target at risk (to staff)', subject: `At risk: ${SUBJECT}`, body: 'The {{metric}} target of {{number}} ({{priority}}, {{org}}) is at risk: {{left}} left.' + FOOT },
    { key: 'sla.breached', label: 'Target missed (to staff)', subject: `Missed: ${SUBJECT}`, body: 'The {{metric}} target of {{number}} ({{priority}}, {{org}}) was missed.' + FOOT },
  ],
  listen(S, on) {
    const db = S.db;
    const ctxOf = async (ticketId) => {
      const t = await db.get('SELECT * FROM tickets WHERE id = ?', [ticketId]);
      const org = await db.get('SELECT name FROM organisations WHERE id = ?', [t.org_id]);
      const prio = await S.lists.label('priorities', t.priority);
      const area = await S.lists.label('product_areas', t.product_area);
      const inbound = S.enabled.has('inbound') && S.config.inbound?.address;
      return {
        t,
        vars: {
          number: t.number, subject: t.subject, priority: prio, area, org: org?.name ?? '', link: ticketLink(S, t),
          reply_hint: inbound ? 'You may reply to this e-mail; keep [#' + t.number + '] in the subject.' : 'Reply on the page above.',
        },
        replyTo: inbound ? S.config.inbound.address : null,
      };
    };
    const send = async (users, key, c, extra = {}, { actorId = null, staffOnly = false } = {}) => {
      const seen = new Set();
      for (const u of users) {
        if (!u || u.id === actorId || seen.has(u.email) || (staffOnly && !isStaff(u))) continue;
        seen.add(u.email);
        await S.mail.queue({ to: u.email, template: key, locale: u.locale, ticketId: c.t.id, replyTo: c.replyTo, vars: { ...c.vars, name: u.name, ...extra } });
      }
    };
    const excerpt = (s) => { const x = String(s ?? ''); return x.length > 3000 ? `${x.slice(0, 3000)}\n[…]` : x; };
    const watchers = async (t) => people(db, (await db.all('SELECT user_id FROM ticket_watchers WHERE ticket_id = ?', [t.id])).map((w) => w.user_id).concat([t.requester_id]));
    const staffFor = async (t) => {
      if (t.assignee_id) return people(db, [t.assignee_id]);
      const team = t.team_id ? await db.get('SELECT * FROM teams WHERE id = ?', [t.team_id]) : null;
      if (team?.email) return [{ id: -1, email: team.email, name: team.name, audience: 'staff', locale: 'en' }];
      return team ? db.all("SELECT u.* FROM team_members tm JOIN users u ON u.id = tm.user_id WHERE tm.team_id = ? AND tm.active = 1 AND tm.available = 1 AND u.status = 'active'", [team.id]) : [];
    };

    on('ticket.created', async ({ ticketId, actorId }) => {
      const c = await ctxOf(ticketId);
      const ev = await db.get("SELECT body FROM ticket_events WHERE ticket_id = ? AND kind = 'created'", [ticketId]);
      const first = S.enabled.has('sla') ? await db.get("SELECT due_at, target_min FROM ticket_sla WHERE ticket_id = ? AND metric = 'first_response' AND active = 1", [ticketId]) : null;
      const { showMinutes } = await import('@ooa-portals/portal-core/time.mjs');
      if (await S.settings.get('notify.partner_receipt')) await send(await people(db, [c.t.requester_id]), 'ticket.created', c, { excerpt: excerpt(ev?.body), target: first ? showMinutes(first.target_min) + ' of working time' : 'as agreed in your plan' });
      if (await S.settings.get('notify.team_new')) await send(await staffFor(c.t), 'ticket.new_for_team', c, { excerpt: excerpt(ev?.body) }, { actorId, staffOnly: true });
    });
    on('ticket.replied', async ({ ticketId, actorId, eventId, internal, byStaff }) => {
      const c = await ctxOf(ticketId);
      const ev = await db.get('SELECT e.body, u.name FROM ticket_events e LEFT JOIN users u ON u.id = e.user_id WHERE e.id = ?', [eventId]);
      const extra = { excerpt: excerpt(ev.body), author: ev.name ?? 'Support' };
      if (internal) return send(await staffFor(c.t), 'ticket.note', c, extra, { actorId, staffOnly: true });
      if (byStaff) return send(await watchers(c.t), 'ticket.reply', c, extra, { actorId });
      await send(await staffFor(c.t), 'ticket.partner_reply', c, extra, { actorId, staffOnly: true });
      await send((await watchers(c.t)).filter((u) => u.id !== c.t.requester_id), 'ticket.reply', c, extra, { actorId });
    });
    on('ticket.assigned', async ({ ticketId, actorId, assigneeId }) => {
      if (!assigneeId) return;
      const c = await ctxOf(ticketId);
      await send(await people(db, [assigneeId]), 'ticket.assigned', c, {}, { actorId, staffOnly: true });
    });
    on('ticket.status', async ({ ticketId, actorId, to, toCat }) => {
      if (!['waiting', 'resolved'].includes(toCat)) return;
      const c = await ctxOf(ticketId);
      const hint = toCat === 'waiting' ? 'We need something from you; see the last message on the ticket.' : 'If it is not solved, reply and the ticket opens again.';
      await send(await people(db, [c.t.requester_id]), 'ticket.state', c, { state: await S.lists.label('statuses', to), state_hint: hint }, { actorId });
    });
    on('ticket.escalated', async ({ ticketId, actorId, to, reason, down }) => {
      if (down) return;
      const c = await ctxOf(ticketId);
      const actor = actorId ? await db.get('SELECT name FROM users WHERE id = ?', [actorId]) : null;
      const leads = await teamLeads(db, c.t.team_id);
      await send([...(await staffFor(c.t)), ...leads], 'ticket.escalated', c, { level: await S.lists.label('levels', to), reason: await S.lists.label('escalation_reasons', reason), author: actor?.name ?? 'The system' }, { actorId, staffOnly: true });
    });
    on('ticket.mgmt', async ({ ticketId, actorId, reason }) => {
      const c = await ctxOf(ticketId);
      const actor = await db.get('SELECT name FROM users WHERE id = ?', [actorId]);
      await send(await usersWithPermission(db, 'tickets.mgmt_clear'), 'ticket.mgmt', c, { reason, author: actor?.name ?? '' }, { staffOnly: true });
    });
    for (const kind of ['sla.warning', 'sla.breached']) {
      on(kind, async ({ ticketId, metric, leftMin }) => {
        const c = await ctxOf(ticketId);
        const { showMinutes } = await import('@ooa-portals/portal-core/time.mjs');
        const { METRICS } = await import('./sla.mjs');
        const extra = { metric: (METRICS[metric] ?? metric).toLowerCase(), left: leftMin != null ? showMinutes(leftMin) : '' };
        await send([...(await staffFor(c.t)), ...(await teamLeads(db, c.t.team_id))], kind, c, extra, { staffOnly: true });
      });
    }
  },
};
