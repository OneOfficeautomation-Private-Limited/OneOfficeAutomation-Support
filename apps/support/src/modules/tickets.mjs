// Tickets: numbering by region, type, product area, impact x urgency -> priority, editable states, thread with public replies
// and internal notes, attachments, watchers, tags, links, merge, custom fields, and the ticket list.
// Other modules add to the ticket page through module hooks: ticketPanel(ctx, t), ticketActions(ctx, t), newTicketPanel(ctx, draft),
// ticketListInfo(S, ids) -> Map(id -> html).
import path from 'node:path';
import { html, field, select, textBlock, raw, esc } from '@ooa-portals/portal-core/html.mjs';
import { render, need, str, int, checked, forbidden, notFound } from '@ooa-portals/portal-core/app.mjs';
import { now, table as tbl } from '@ooa-portals/portal-core/db.mjs';
import { can, has, scopeWhere } from '@ooa-portals/portal-core/rbac.mjs';
import { nextCounter } from '@ooa-portals/portal-core/kernel.mjs';
import { parseMultipart, storeFiles, dropTemp, sendFile, showSize } from '@ooa-portals/portal-core/files.mjs';
import { form, input, button, when, badge, textarea, checkbox, heroSlim } from '@ooa-portals/portal-core/ui.mjs';
import { listState, hrefWith, renderListPage } from '@ooa-portals/portal-frame/kit.mjs';
import { frameWords } from '@ooa-portals/portal-core/frame.mjs';
import { regionForCountry, mainCentre } from './geo.mjs';
import { planFor } from './orgs.mjs';

export const NUMBER_RE = /^[A-Z0-9]{1,6}-\d{6,}$/;
export const CATEGORIES = ['new', 'open', 'waiting', 'resolved', 'closed'];
const CAT_LABEL = { new: 'New', open: 'Open', waiting: 'Waiting', resolved: 'Resolved', closed: 'Closed' };
const LINK_KINDS = [{ value: 'related', label: 'Related to' }, { value: 'duplicate', label: 'Duplicate of' }, { value: 'caused_by', label: 'Caused by' }];
export const isStaff = (u) => u?.audience === 'staff';

// ---------- the service other modules use ----------
export async function statuses(S) { return (await S.lists.items('statuses')).map((s) => ({ code: s.code, label: s.label, cat: s.meta.category ?? 'open' })); }
export async function statusCat(S, code) { return (await statuses(S)).find((s) => s.code === code)?.cat ?? 'open'; }
async function firstStatus(S, cat) { return (await statuses(S)).find((s) => s.cat === cat)?.code ?? cat; }

/** Priority from impact and urgency (the matrix setting); Critical only for production when that setting is on. */
export async function priorityOf(S, impact, urgency, environment) {
  const m = await S.settings.get('tickets.priority_matrix');
  let p = m?.[impact]?.[urgency] ?? 'normal';
  if (p === 'critical' && (await S.settings.get('tickets.critical_needs_production')) && environment !== 'production') p = 'high';
  return p;
}

export async function loadTicket(S, number) {
  if (!NUMBER_RE.test(String(number))) return null;
  return S.db.get('SELECT * FROM tickets WHERE number = ?', [number]);
}
export const ticketLink = (S, t) => `${S.config.baseUrl}/tickets/${t.number}`;

/** Adds an event to the thread and touches the ticket. */
export async function addEvent(S, t, actor, { kind, body = null, internal = false, data = null, files = [] }) {
  const id = await S.db.insert('ticket_events', { ticket_id: t.id, at: now(), user_id: actor?.id ?? null, kind, body, internal: internal ? 1 : 0, data });
  for (const f of files) await S.db.insert('ticket_files', { ticket_id: t.id, event_id: id, file_id: f.id });
  await S.db.run('UPDATE tickets SET updated_at = ? WHERE id = ?', [now(), t.id]);
  return id;
}

/** Creates a ticket. input: subject, body, type, product_area, product_version, environment, impact, urgency, org_id, requester_id, custom, files */
export async function createTicket(S, actor, input, { source = 'web' } = {}) {
  const db = S.db;
  const org = await db.get('SELECT * FROM organisations WHERE id = ?', [input.org_id]);
  if (!org || org.status !== 'active') throw new Error('Choose an active organisation.');
  const partnerOrg = org.kind === 'partner' ? org.id : org.parent_id;
  if (!can(actor, 'tickets.create', { org_id: org.id, partner_org_id: partnerOrg, requester_id: actor.id })) throw new Error('You may not raise tickets for this organisation.');
  if (actor.audience === 'customer' && !(await S.settings.get('tickets.customers_can_raise')) && !Number(org.direct_tickets)) {
    throw new Error('Your partner raises tickets for you. Contact your partner.');
  }
  const subject = String(input.subject ?? '').trim().slice(0, 300);
  const body = String(input.body ?? '').trim().slice(0, 100000);
  if (!subject || !body) throw new Error('Subject and description are needed.');
  const check = async (list, v) => ((await S.lists.items(list)).some((x) => x.code === v) ? v : null);
  const type = await check('ticket_types', input.type) ?? (await S.lists.items('ticket_types'))[0]?.code;
  const impact = await check('impact', input.impact) ?? 'one';
  const urgency = await check('urgency', input.urgency) ?? 'normal';
  const environment = await check('environments', input.environment);
  const area = await check('product_areas', input.product_area) ?? 'other';
  const priority = isStaff(actor) && await check('priorities', input.priority) ? input.priority : await priorityOf(S, impact, urgency, environment);
  const region = org.region_id ? await db.get('SELECT * FROM regions WHERE id = ?', [org.region_id]) : await regionForCountry(S, org.country);
  const centre = region ? await mainCentre(db, region.id) : null;
  const plan = await planFor(db, org);
  const prefix = region?.ticket_prefix ?? 'T';
  const seq = await nextCounter(db, `ticket.${prefix}`);
  const number = `${prefix}-${String(seq).padStart(6, '0')}`;
  const requester = input.requester_id && isStaff(actor) ? input.requester_id : actor.id;
  const status = await firstStatus(S, 'new');
  const at = now();
  const id = await db.insert('tickets', {
    number, subject, type, product_area: area, product_version: String(input.product_version ?? '').slice(0, 60) || null, environment, impact, urgency, priority,
    status, status_cat: 'new', org_id: org.id, partner_org_id: partnerOrg, requester_id: requester, region_id: region?.id ?? null, centre_id: centre?.id ?? null,
    plan_id: plan?.id ?? null, level: (await S.lists.items('levels'))[0]?.code ?? 'L1', source, created_at: at, updated_at: at, reopen_count: 0, mgmt_escalated: 0,
    custom: input.custom ?? {}, last_partner_at: isStaff(actor) ? null : at,
  });
  const t = await db.get('SELECT * FROM tickets WHERE id = ?', [id]);
  await addEvent(S, t, actor, { kind: 'created', body, files: input.files ?? [] });
  await db.insert('ticket_watchers', { ticket_id: id, user_id: requester });
  await S.audit(actor, 'ticket.create', 'ticket', number, { source });
  await S.events.emit('ticket.created', { ticketId: id, actorId: actor.id });
  return db.get('SELECT * FROM tickets WHERE id = ?', [id]);
}

/** Changes fields; each change is written to the thread. Emits ticket.updated, and ticket.status when the state moved. */
export async function changeTicket(S, t, actor, changes, { reason = null, silent = false } = {}) {
  const db = S.db;
  const vals = {};
  const log = [];
  for (const [k, v] of Object.entries(changes)) {
    if (v === undefined || String(t[k] ?? '') === String(v ?? '')) continue;
    vals[k] = v;
    log.push({ field: k, from: t[k] ?? null, to: v });
  }
  if (!log.length) return t;
  let fromCat = t.status_cat;
  let toCat = fromCat;
  if ('status' in vals) {
    toCat = await statusCat(S, vals.status);
    vals.status_cat = toCat;
    if (toCat === 'resolved') vals.resolved_at = now();
    if (toCat === 'closed') { vals.closed_at = now(); if (!t.resolved_at) vals.resolved_at = now(); }
    if ((fromCat === 'resolved' || fromCat === 'closed') && !['resolved', 'closed'].includes(toCat)) { vals.reopen_count = Number(t.reopen_count) + 1; vals.resolved_at = null; vals.closed_at = null; }
  }
  vals.updated_at = now();
  await db.update('tickets', t.id, vals);
  if (!silent) await addEvent(S, t, actor, { kind: 'change', data: { changes: log, reason }, internal: log.every((c) => ['assignee_id', 'team_id', 'tags', 'engineering_ref'].includes(c.field)) && !('status' in vals) });
  const fresh = await db.get('SELECT * FROM tickets WHERE id = ?', [t.id]);
  await S.events.emit('ticket.updated', { ticketId: t.id, actorId: actor?.id ?? null, changes: log });
  if ('status' in vals) await S.events.emit('ticket.status', { ticketId: t.id, actorId: actor?.id ?? null, from: t.status, to: vals.status, fromCat, toCat });
  if ('assignee_id' in vals || 'team_id' in vals) await S.events.emit('ticket.assigned', { ticketId: t.id, actorId: actor?.id ?? null, assigneeId: fresh.assignee_id, teamId: fresh.team_id });
  return fresh;
}

/** A reply or an internal note. A partner reply on a waiting or resolved ticket opens it again. */
export async function replyTicket(S, t, actor, { body, internal = false, files = [], status = null, via = 'web' }) {
  const db = S.db;
  if (t.status_cat === 'closed') throw new Error('This ticket is closed. Raise a new ticket and mention this number.');
  const staff = isStaff(actor);
  if (internal && !(staff && can(actor, 'tickets.note', t))) throw new Error('You may not write internal notes.');
  const text = String(body ?? '').trim().slice(0, 100000);
  if (!text && !files.length) throw new Error('Write a message or attach a file.');
  const eventId = await addEvent(S, t, actor, { kind: internal ? 'note' : 'reply', body: text, internal, files, data: via !== 'web' ? { via } : null });
  const upd = {};
  if (!internal) {
    if (staff) { upd.last_staff_at = now(); if (!t.first_response_at) upd.first_response_at = now(); }
    else upd.last_partner_at = now();
  }
  if (Object.keys(upd).length) await db.update('tickets', t.id, upd);
  await S.events.emit('ticket.replied', { ticketId: t.id, actorId: actor.id, eventId, internal, byStaff: staff });
  let fresh = await db.get('SELECT * FROM tickets WHERE id = ?', [t.id]);
  if (status && staff) fresh = await changeTicket(S, fresh, actor, { status });
  else if (!internal && !staff && ['waiting', 'resolved'].includes(fresh.status_cat) && (await S.settings.get('tickets.reopen_on_reply'))) {
    fresh = await changeTicket(S, fresh, actor, { status: await firstStatus(S, 'open') }, { reason: 'Reply from the partner' });
  } else if (!internal && staff && fresh.status_cat === 'new') {
    fresh = await changeTicket(S, fresh, actor, { status: await firstStatus(S, 'open') }, { silent: true });
  }
  return fresh;
}

/** Merges ticket a into b: a is closed with a pointer, watchers move, both threads say so. */
export async function mergeTickets(S, a, b, actor) {
  if (a.id === b.id || b.merged_into) throw new Error('Choose another open ticket.');
  await S.db.update('tickets', a.id, { merged_into: b.id });
  for (const w of await S.db.all('SELECT user_id FROM ticket_watchers WHERE ticket_id = ?', [a.id])) {
    if (!(await S.db.get('SELECT id FROM ticket_watchers WHERE ticket_id = ? AND user_id = ?', [b.id, w.user_id]))) await S.db.insert('ticket_watchers', { ticket_id: b.id, user_id: w.user_id });
  }
  await addEvent(S, b, actor, { kind: 'merge', data: { from: a.number } });
  await changeTicket(S, a, actor, { status: await firstStatus(S, 'closed') }, { reason: `Merged into ${b.number}` });
  await S.audit(actor, 'ticket.merge', 'ticket', a.number, { into: b.number });
}

// ---------- reading a form that may carry files ----------
async function readForm(S, req, ctx) {
  if (!req.is('multipart/form-data')) return { fields: req.body ?? {}, files: [] };
  const maxMb = Number(await S.settings.get('files.max_mb')) || 25;
  const parsed = await parseMultipart(req, { tmpDir: path.join(S.config.dataDir, 'tmp'), maxBytes: maxMb * 1048576, maxFiles: 10 });
  if (!ctx.checkCsrf(parsed.fields._csrf)) { await dropTemp(parsed.files); const e = new Error('The form was too old. Open the page again.'); e.csrf = true; throw e; }
  const { kept, problems } = await storeFiles(S, parsed.files, ctx.user?.id);
  return { fields: parsed.fields, files: kept, problems: [...parsed.problems, ...problems] };
}

// ---------- the page pieces ----------
async function labels(S) {
  const map = async (l) => new Map((await S.lists.items(l, { all: true })).map((x) => [x.code, x.label]));
  return {
    status: await map('statuses'), type: await map('ticket_types'), area: await map('product_areas'), impact: await map('impact'), urgency: await map('urgency'),
    priority: await map('priorities'), env: await map('environments'), level: await map('levels'),
  };
}
const initials = (name) => String(name ?? '').trim().split(/\s+/).slice(0, 2).map((w) => w[0] ?? '').join('').toUpperCase() || '?';
const prioBadge = (p, L) => badge(L.priority.get(p) ?? p, `p-${p}`);
const statusBadge = (t, L) => badge(L.status.get(t.status) ?? t.status, `s-${t.status_cat}`);
/** The page kit's search form keeps only rows-per-page; a list with its own fixed choice (the queue) adds it here. */
export const keepInForm = (pageHtml, name, value) => pageHtml.replace(/(<form class="ok-filters"[^>]*>)/, (m) => `${m}<input type="hidden" name="${esc(name)}" value="${esc(value)}">`);
const opts = (items) => items.map((x) => ({ value: x.code, label: x.label }));

function hookHtml(S, name, ...args) {
  return Promise.all(S.modules.filter((m) => S.enabled.has(m.id) && m[name]).map((m) => m[name](...args)));
}

async function customFields(S, { partner } = {}) {
  return (await S.db.all('SELECT * FROM custom_fields WHERE active = 1 ORDER BY sort, id')).filter((f) => !partner || Number(f.partner_edit));
}
function customInput(f, v) {
  const name = `cf_${f.fkey}`;
  if (f.ftype === 'select') return select(name, JSON.parse(f.options ?? '[]').map((o) => ({ value: o, label: o })), v, { empty: '', required: Boolean(Number(f.required)) });
  if (f.ftype === 'checkbox') return html`<input type="checkbox" name="${name}"${raw(v ? ' checked' : '')}>`;
  return input(name, v, { type: f.ftype === 'number' ? 'number' : f.ftype === 'date' ? 'date' : 'text', required: Boolean(Number(f.required)), max: 500 });
}
function readCustom(fields, defs, before = {}) {
  const out = { ...before };
  const problems = [];
  for (const f of defs) {
    let v = fields[`cf_${f.fkey}`];
    if (f.ftype === 'checkbox') v = checked(v);
    else v = typeof v === 'string' ? v.trim().slice(0, 500) : '';
    if (f.ftype === 'number' && v !== '' && !Number.isFinite(Number(v))) { problems.push(`${f.label}: a number is needed.`); continue; }
    if (f.ftype === 'select' && v !== '' && !JSON.parse(f.options ?? '[]').includes(v)) { problems.push(`${f.label}: choose from the list.`); continue; }
    if (Number(f.required) && (v === '' || v === false)) problems.push(`${f.label} is needed.`);
    out[f.fkey] = v;
  }
  return { custom: out, problems };
}

export const ticketsModule = {
  id: 'tickets',
  setupLinks: () => [{ group: 'Organisation', href: '/admin/fields', label: 'Extra ticket fields', perm: 'fields.manage' }],
  name: 'Tickets',
  depends: ['accounts', 'geo', 'orgs', 'teams'],
  migrations: [{
    id: '001',
    tables: [
      tbl('tickets', {
        id: 'id', number: 'str:20!', subject: 'str:300!', type: 'str:60', product_area: 'str:60', product_version: 'str:60', environment: 'str:60',
        impact: 'str:60', urgency: 'str:60', priority: 'str:60!', status: 'str:60!', status_cat: 'str:20!', org_id: 'ref!', partner_org_id: 'ref',
        requester_id: 'ref!', assignee_id: 'ref', team_id: 'ref', level: 'str:20', region_id: 'ref', centre_id: 'ref', plan_id: 'ref', source: "str:20!='web'",
        created_at: 'time!', updated_at: 'time!', first_response_at: 'time', resolved_at: 'time', closed_at: 'time', last_partner_at: 'time', last_staff_at: 'time',
        reopen_count: 'int!=0', mgmt_escalated: 'bool!', engineering_ref: 'str:100', merged_into: 'ref', tags: 'str:500', custom: 'json',
      }, {
        unique: [['number']],
        indexes: [['org_id'], ['partner_org_id'], ['assignee_id', 'status_cat'], ['team_id', 'status_cat'], ['region_id', 'status_cat'], ['status_cat', 'updated_at'], ['requester_id']],
      }),
      tbl('ticket_events', { id: 'id', ticket_id: 'ref!', at: 'time!', user_id: 'ref', kind: 'str:20!', body: 'text', internal: 'bool!', data: 'json' }, { indexes: [['ticket_id', 'at']] }),
      tbl('ticket_files', { id: 'id', ticket_id: 'ref!', event_id: 'ref', file_id: 'ref!' }, { indexes: [['ticket_id'], ['file_id']] }),
      tbl('ticket_watchers', { id: 'id', ticket_id: 'ref!', user_id: 'ref!' }, { unique: [['ticket_id', 'user_id']], indexes: [['user_id']] }),
      tbl('ticket_links', { id: 'id', ticket_id: 'ref!', other_id: 'ref!', kind: 'str:20!', created_at: 'time!' }, { unique: [['ticket_id', 'other_id']] }),
      tbl('custom_fields', {
        id: 'id', fkey: 'str:40!', label: 'str:120!', ftype: "str:20!='text'", options: 'json', required: 'bool!', partner_edit: 'bool!=1', active: 'bool!=1', sort: 'int!=0',
      }, { unique: [['fkey']] }),
    ],
  }],
  permissions: [
    { key: 'tickets.view', label: 'See tickets', group: 'Tickets', scopes: ['own', 'company', 'partner', 'team', 'region', 'all'] },
    { key: 'tickets.create', label: 'Raise tickets', group: 'Tickets', scopes: ['company', 'partner', 'all'] },
    { key: 'tickets.reply', label: 'Reply on tickets', group: 'Tickets', scopes: ['own', 'company', 'partner', 'team', 'region', 'all'] },
    { key: 'tickets.internal', label: 'See internal notes and staff fields', group: 'Tickets', scopes: ['team', 'region', 'all'] },
    { key: 'tickets.note', label: 'Write internal notes', group: 'Tickets', scopes: ['team', 'region', 'all'] },
    { key: 'tickets.edit', label: 'Change type, area, priority, tags and fields', group: 'Tickets', scopes: ['team', 'region', 'all'] },
    { key: 'tickets.assign', label: 'Assign tickets to teams and people', group: 'Tickets', scopes: ['own', 'team', 'region', 'all'] },
    { key: 'tickets.close', label: 'Resolve and close tickets', group: 'Tickets', scopes: ['own', 'company', 'partner', 'team', 'region', 'all'] },
    { key: 'tickets.merge', label: 'Merge and link tickets', group: 'Tickets', scopes: ['team', 'region', 'all'] },
    { key: 'fields.manage', label: 'Change custom ticket fields', group: 'Setup' },
  ],
  roles: [
    { code: 'admin', grants: Object.fromEntries(['view', 'create', 'reply', 'internal', 'note', 'edit', 'assign', 'close', 'merge'].map((p) => [`tickets.${p}`, 'all']).concat([['fields.manage', 'all']])) },
    { code: 'support_manager', grants: Object.fromEntries(['view', 'create', 'reply', 'internal', 'note', 'edit', 'assign', 'close', 'merge'].map((p) => [`tickets.${p}`, 'all']).concat([['fields.manage', 'all']])) },
    { code: 'team_lead', grants: { 'tickets.view': 'region', 'tickets.create': 'all', 'tickets.reply': 'region', 'tickets.internal': 'region', 'tickets.note': 'region', 'tickets.edit': 'region', 'tickets.assign': 'region', 'tickets.close': 'region', 'tickets.merge': 'region' } },
    { code: 'l1_agent', grants: { 'tickets.view': 'region', 'tickets.create': 'all', 'tickets.reply': 'region', 'tickets.internal': 'region', 'tickets.note': 'region', 'tickets.edit': 'region', 'tickets.assign': 'own', 'tickets.close': 'region', 'tickets.merge': 'region' } },
    { code: 'l2_engineer', grants: { 'tickets.view': 'region', 'tickets.create': 'all', 'tickets.reply': 'region', 'tickets.internal': 'region', 'tickets.note': 'region', 'tickets.edit': 'region', 'tickets.assign': 'own', 'tickets.close': 'region', 'tickets.merge': 'region' } },
    { code: 'l3_engineer', grants: { 'tickets.view': 'all', 'tickets.create': 'all', 'tickets.reply': 'all', 'tickets.internal': 'all', 'tickets.note': 'all', 'tickets.edit': 'all', 'tickets.assign': 'own', 'tickets.close': 'all', 'tickets.merge': 'all' } },
    { code: 'auditor', grants: { 'tickets.view': 'all', 'tickets.internal': 'all' } },
    { code: 'partner_admin', grants: { 'tickets.view': 'partner', 'tickets.create': 'partner', 'tickets.reply': 'partner', 'tickets.close': 'partner' } },
    { code: 'partner_user', grants: { 'tickets.view': 'partner', 'tickets.create': 'partner', 'tickets.reply': 'partner', 'tickets.close': 'partner' } },
    { code: 'customer_user', grants: { 'tickets.view': 'company', 'tickets.create': 'company', 'tickets.reply': 'company', 'tickets.close': 'company' } },
  ],
  lists: [
    {
      name: 'statuses', label: 'Ticket states', help: 'Each state belongs to a category (meta category: new, open, waiting, resolved, closed). Waiting pauses the targets.',
      items: [
        { code: 'new', label: 'New', meta: { category: 'new' } }, { code: 'open', label: 'Open', meta: { category: 'open' } },
        { code: 'in_progress', label: 'In progress', meta: { category: 'open' } }, { code: 'waiting_partner', label: 'Waiting on you', meta: { category: 'waiting' } },
        { code: 'waiting_engineering', label: 'With engineering', meta: { category: 'open' } }, { code: 'resolved', label: 'Resolved', meta: { category: 'resolved' } },
        { code: 'closed', label: 'Closed', meta: { category: 'closed' } },
      ],
    },
    {
      name: 'ticket_types', label: 'Ticket types',
      items: [{ code: 'problem', label: 'Something does not work' }, { code: 'question', label: 'Question' }, { code: 'request', label: 'Request (licence, access, change)' }, { code: 'defect', label: 'Product defect' }, { code: 'other', label: 'Other' }],
    },
    {
      name: 'impact', label: 'Impact (who is affected)',
      items: [{ code: 'all', label: 'A whole company or production process' }, { code: 'many', label: 'A team or several processes' }, { code: 'one', label: 'One person or a test system' }],
    },
    {
      name: 'urgency', label: 'Urgency (how much work is stopped)',
      items: [{ code: 'critical', label: 'Work has stopped' }, { code: 'high', label: 'Work is hard and there is no workaround' }, { code: 'normal', label: 'There is a workaround' }, { code: 'low', label: 'Question or request, no stop' }],
    },
    {
      name: 'priorities', label: 'Priorities', help: 'Codes critical, high, normal, low are used by the targets; labels may change.',
      items: [{ code: 'critical', label: 'Critical' }, { code: 'high', label: 'High' }, { code: 'normal', label: 'Normal' }, { code: 'low', label: 'Low' }],
    },
    {
      name: 'environments', label: 'Environments',
      items: [{ code: 'production', label: 'Production' }, { code: 'test', label: 'Test or acceptance' }, { code: 'development', label: 'Development' }, { code: 'other', label: 'Other' }],
    },
  ],
  settings: [
    { key: 'tickets.customers_can_raise', value: false, label: 'Every customer may raise tickets directly (otherwise only those marked on their organisation)', group: 'Tickets', type: 'bool' },
    { key: 'tickets.critical_needs_production', value: true, label: 'Critical priority only for production', group: 'Tickets', type: 'bool' },
    { key: 'tickets.reopen_on_reply', value: true, label: 'A partner reply on a waiting or resolved ticket opens it again', group: 'Tickets', type: 'bool' },
    { key: 'tickets.autoclose_days', value: 7, label: 'Days after which resolved tickets close (0 = never)', group: 'Tickets', type: 'int' },
    { key: 'tickets.waiting_reminder_days', value: 3, label: 'Days waiting on the partner before a reminder (0 = never)', group: 'Tickets', type: 'int' },
    { key: 'tickets.waiting_resolve_days', value: 10, label: 'Days waiting on the partner before the ticket is resolved (0 = never)', group: 'Tickets', type: 'int' },
    {
      key: 'tickets.priority_matrix', label: 'Priority from impact (rows) and urgency (columns)', group: 'Tickets', type: 'json',
      value: { all: { critical: 'critical', high: 'high', normal: 'normal', low: 'low' }, many: { critical: 'high', high: 'high', normal: 'normal', low: 'low' }, one: { critical: 'high', high: 'normal', normal: 'normal', low: 'low' } },
    },
    { key: 'files.max_mb', value: 25, label: 'Largest attachment in MB', group: 'Files', type: 'int' },
  ],
  templates: [
    { key: 'ticket.waiting_reminder', label: 'Reminder: waiting on you', subject: '[#{{number}}] We are waiting for your answer: {{subject}}', body: 'Hello {{name}},\n\nTicket {{number}} waits for your answer since {{days}} days. Reply on {{link}}\nWithout an answer the ticket is resolved in {{left}} days.\n' },
  ],
  menu: (ctx) => [
    { href: '/tickets', label: 'Tickets', group: 'Tickets', perm: 'tickets.view', order: 10, icon: 'ticket' },
    { href: '/tickets/new', label: 'New ticket', group: 'Tickets', perm: 'tickets.create', order: 11, icon: 'plus' },
  ],
  jobs: [{
    name: 'housekeeping', every: 15 * 60000,
    async run(S) {
      const db = S.db;
      const day = 86400000;
      const auto = Number(await S.settings.get('tickets.autoclose_days'));
      const closed = await firstStatus(S, 'closed');
      const resolved = await firstStatus(S, 'resolved');
      if (auto > 0) {
        for (const t of await db.all("SELECT * FROM tickets WHERE status_cat = 'resolved' AND resolved_at < ?", [now(new Date(Date.now() - auto * day))])) {
          await changeTicket(S, t, null, { status: closed }, { reason: `Resolved for ${auto} days` });
        }
      }
      const remind = Number(await S.settings.get('tickets.waiting_reminder_days'));
      const give = Number(await S.settings.get('tickets.waiting_resolve_days'));
      const waiting = await db.all("SELECT t.*, (SELECT MAX(at) FROM ticket_events e WHERE e.ticket_id = t.id AND e.kind = 'change') AS since FROM tickets t WHERE status_cat = 'waiting'");
      for (const t of waiting) {
        const since = new Date(`${String(t.since ?? t.updated_at).replace(' ', 'T')}Z`).getTime();
        const days = (Date.now() - since) / day;
        if (give > 0 && days >= give) { await changeTicket(S, t, null, { status: resolved }, { reason: `No answer for ${give} days` }); continue; }
        if (remind > 0 && days >= remind && !(await db.get("SELECT id FROM ticket_events WHERE ticket_id = ? AND kind = 'reminder' AND at > ?", [t.id, now(new Date(since))]))) {
          const u = await db.get('SELECT * FROM users WHERE id = ?', [t.requester_id]);
          if (u?.status === 'active') await S.mail.queue({ to: u.email, template: 'ticket.waiting_reminder', locale: u.locale, ticketId: t.id, vars: { name: u.name, number: t.number, subject: t.subject, days: Math.floor(days), left: Math.max(0, give - Math.floor(days)), link: ticketLink(S, t) } });
          await addEvent(S, t, null, { kind: 'reminder', internal: true });
        }
      }
    },
  }],
  routes(r, S) {
    const db = S.db;

    // ---- list (page kit, look A: queues and states on the left, search, filters, sort, numbered table, paging in SQL) ----
    // "/" is the help centre's (help.mjs): visitors see it, signed-in people go on to /tickets
    r.get('/tickets', need('tickets.view'), async (req, res) => {
      const ctx = req.ctx;
      const u = ctx.user;
      const staff = isStaff(u);
      const L = await labels(S);
      const q = ctx.query;
      const query = new URLSearchParams(Object.entries(req.query ?? {}).map(([k, v]) => [k, String([].concat(v)[0] ?? '')]));
      const views = staff
        ? { mine: 'Assigned to me', team: 'My teams', unassigned: 'Not assigned', open: 'All open', waiting: 'Waiting on partner', watching: 'I follow', closed: 'Resolved and closed', all: 'All' }
        : { open: 'Open', waiting: 'Waiting on us', mine: 'Raised by me', closed: 'Resolved and closed', all: 'All' };
      const view = views[str(q.view, 20)] ? str(q.view, 20) : (staff ? 'mine' : 'open');
      const sc = scopeWhere(u, 'tickets.view', 't');
      const openCats = "t.status_cat IN ('new', 'open', 'waiting')";
      const viewWhere = (v) => ({
        mine: [staff ? `t.assignee_id = ? AND ${openCats}` : 't.requester_id = ?', [u.id]],
        team: u.access.teams.length ? [`t.team_id IN (${u.access.teams.map(() => '?').join(', ')}) AND ${openCats}`, [...u.access.teams]] : ['1 = 0', []],
        unassigned: [`t.assignee_id IS NULL AND ${openCats}`, []],
        open: [openCats, []],
        waiting: ["t.status_cat = 'waiting'", []],
        closed: ["t.status_cat IN ('resolved', 'closed')", []],
        watching: ['t.id IN (SELECT ticket_id FROM ticket_watchers WHERE user_id = ?)', [u.id]],
      })[v] ?? ['1 = 1', []];

      // the filters: only values the person may use (companies: those of the tickets they may see, when there are several)
      const teams = staff ? await db.all('SELECT id, name FROM teams WHERE active = 1 ORDER BY sort') : [];
      const orgs = await db.all(`SELECT DISTINCT o.id, o.name FROM tickets t JOIN organisations o ON o.id = t.org_id WHERE ${sc.sql} ORDER BY o.name`, sc.params);
      const askedOrg = int(q.org);
      if (askedOrg && !orgs.some((o) => Number(o.id) === askedOrg)) { const o = await db.get('SELECT id, name FROM organisations WHERE id = ?', [askedOrg]); if (o) orgs.push(o); }
      const filters = [
        { name: 'status', label: 'State', options: [...L.status].map(([value, label]) => ({ value, label })), col: 't.status' },
        { name: 'priority', label: 'Priority', options: [...L.priority].map(([value, label]) => ({ value, label })), col: 't.priority' },
        { name: 'area', label: 'Product area', options: [...L.area].map(([value, label]) => ({ value, label })), col: 't.product_area' },
        ...(staff ? [{ name: 'team', label: 'Team', options: teams.map((x) => ({ value: String(x.id), label: x.name })), col: 't.team_id', num: true }] : []),
        ...(orgs.length > 1 || askedOrg ? [{ name: 'org', label: 'Company', options: orgs.map((x) => ({ value: String(x.id), label: x.name })), col: 't.org_id', num: true }] : []),
      ];
      const sort = { name: 'sort', label: 'Sort', options: [{ value: 'updated', label: 'Latest change first' }, { value: 'created', label: 'Newest first' }, { value: 'priority', label: 'Highest priority first' }] };
      const state = listState(query, { filters, sort });
      state.q = state.q.slice(0, 100);

      // WHERE for the scope, a view, and the filters (one left out when counting the groups of that filter)
      const whereFor = (v, { skip } = {}) => {
        const where = [sc.sql];
        const p = [...sc.params];
        const [vs, vp] = viewWhere(v);
        where.push(vs); p.push(...vp);
        if (state.q) {
          if (NUMBER_RE.test(state.q.toUpperCase())) { where.push('t.number = ?'); p.push(state.q.toUpperCase()); } else { where.push('(t.subject LIKE ? OR t.number LIKE ?)'); p.push(`%${state.q}%`, `%${state.q}%`); }
        }
        for (const f of filters) {
          if (f.name === skip || state.filters[f.name] === undefined) continue;
          where.push(`${f.col} = ?`); p.push(f.num ? int(state.filters[f.name]) : state.filters[f.name]);
        }
        // older addresses (reports, organisation pages) may still narrow by level, region or the person assigned
        if (q.level) { where.push('t.level = ?'); p.push(str(q.level, 60)); }
        for (const [k, col] of [['region', 'region_id'], ['assignee', 'assignee_id']]) if (int(q[k])) { where.push(`t.${col} = ?`); p.push(int(q[k])); }
        return { sql: where.join(' AND '), params: p };
      };
      const count = async (x) => Number((await db.get(`SELECT COUNT(*) AS n FROM tickets t WHERE ${x.sql}`, x.params))?.n ?? 0);

      const w = whereFor(view);
      const total = await count(w);
      const pages = Math.max(1, Math.ceil(total / state.perPage));
      const page = Math.min(state.page, pages);
      const order = { updated: 't.updated_at DESC, t.id DESC', created: 't.created_at DESC, t.id DESC', priority: "CASE t.priority WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END, t.updated_at DESC, t.id DESC" }[state.sort];
      const rows = total ? await db.all(`SELECT t.*, o.name AS org, a.name AS assignee, tm.name AS team FROM tickets t JOIN organisations o ON o.id = t.org_id
        LEFT JOIN users a ON a.id = t.assignee_id LEFT JOIN teams tm ON tm.id = t.team_id WHERE ${w.sql} ORDER BY ${order} LIMIT ${state.perPage} OFFSET ${(page - 1) * state.perPage}`, w.params) : [];
      const result = { rows, total, pages, page, from: total ? (page - 1) * state.perPage + 1 : 0, to: Math.min(page * state.perPage, total) };
      const extra = new Map();
      for (const m of S.modules) if (S.enabled.has(m.id) && m.ticketListInfo) for (const [k, v] of await m.ticketListInfo(S, rows.map((t) => t.id), ctx)) extra.set(k, [...(extra.get(k) ?? []), v]);

      // the grouped list on the left: the queues (views) and the states, each counted under the other choices
      const queueItems = [];
      for (const [k, label] of Object.entries(views)) queueItems.push({ label, count: await count(whereFor(k)), href: hrefWith('/tickets', query, { view: k }), current: k === view });
      const ws = whereFor(view, { skip: 'status' });
      const byState = new Map((await db.all(`SELECT t.status, COUNT(*) AS n FROM tickets t WHERE ${ws.sql} GROUP BY t.status`, ws.params)).map((x) => [x.status, Number(x.n)]));
      const groups = [
        { label: 'Queues', open: true, items: queueItems },
        { label: 'States', open: true, items: [...L.status].filter(([code]) => byState.get(code)).map(([code, label]) => ({ label, count: byState.get(code), href: hrefWith('/tickets', query, { status: state.filters.status === code ? null : code }), current: state.filters.status === code })) },
      ];

      const actions = [
        has(u, 'tickets.create') ? '<a class="btn" href="/tickets/new">New ticket</a>' : '',
        has(u, 'reports.view') ? `<a class="btn secondary" href="${esc(`/reports/tickets.csv?${query}`)}">CSV</a>` : '',
      ].join('');
      const subject = (t) => `<a href="/tickets/${esc(t.number)}">${esc(t.subject)}</a>${Number(t.mgmt_escalated) ? ` ${badge('Management', 'warn')}` : ''}`;
      const columns = [
        { key: 'number', label: 'Ticket number', width: staff ? 10 : 11, cls: 'mono', href: (t) => `/tickets/${t.number}` },
        { key: 'subject', label: 'Subject', width: staff ? 20 : 30, cls: 'wrap', html: subject },
        { key: 'org', label: 'Company', width: staff ? 12 : 15, cls: 'wrap' },
        { key: 'status', label: 'State', width: 10, html: (t) => String(statusBadge(t, L)) },
        { key: 'priority', label: 'Priority', width: 8, html: (t) => String(prioBadge(t.priority, L)) },
        ...(staff ? [{ key: 'team', label: 'Level, team, assigned', width: 12, cls: 'wrap', html: (t) => `${esc(L.level.get(t.level) ?? t.level ?? '')}${t.team ? ` · ${esc(t.team)}` : ''}<br>${t.assignee ? esc(t.assignee) : '<span class="muted">nobody</span>'}` }] : []),
        { key: 'due', label: 'Due', width: 10, html: (t) => String(html`${extra.get(t.id) ?? ''}`) },
        { key: 'updated_at', label: 'Updated', width: staff ? 12 : 10, html: (t) => String(when(ctx, t.updated_at)) },
      ];
      const body = renderListPage({
        t: frameWords(ctx), base: '/tickets', query, eyebrow: 'Support', title: 'Tickets',
        intro: staff ? 'Your queues: what is assigned to you, your teams and what nobody has yet.' : 'The tickets of your organisation and of the customers you look after.',
        badges: [`${views[view]}: ${total}`], actions,
        search: { placeholder: 'Number or words of the subject' }, filters, sort, state, result, groups, groupsLabel: 'Queues and states',
        columns, empty: { title: 'No tickets in this view.', hint: 'Try another queue, or clear the filters.' },
      });
      render(ctx, { title: 'Tickets', wide: true, body: raw(keepInForm(body, 'view', view)) });
    });

    // ---- new ticket (step 1: subject and area, with suggested articles; step 2: the full form) ----
    r.get('/tickets/new', need('tickets.create'), async (req, res) => {
      const ctx = req.ctx;
      const u = ctx.user;
      const draft = { subject: str(req.query.subject, 300), product_area: str(req.query.area, 60), help: str(req.query.help, 200), version: str(req.query.version, 60) };
      const areas = opts(await S.lists.items('product_areas'));
      if (!draft.subject) {
        return render(ctx, {
          title: 'New ticket',
          hero: heroSlim({ crumbs: [['/tickets', 'Tickets'], 'New ticket'], title: 'New ticket', lead: 'First, in a few words: we look for articles that may answer it at once.' }),
          body: html`<form method="get" action="/tickets/new" class="card narrow">
${draft.help ? html`<input type="hidden" name="help" value="${draft.help}">` : ''}${draft.version ? html`<input type="hidden" name="version" value="${draft.version}">` : ''}
${field('In a few words, what is wrong or what do you need?', input('subject', '', { required: true, max: 300 }))}
${field('Product area', select('area', areas, draft.product_area || null, { required: true, empty: 'Choose…' }))}
<p><button class="btn">Continue</button></p></form>`,
        });
      }
      const sc = u.access.grants.get('tickets.create');
      const orgs = sc.has('all') ? await db.all("SELECT id, name FROM organisations WHERE status = 'active' ORDER BY name")
        : u.org_id ? await db.all(`SELECT id, name FROM organisations WHERE status = 'active' AND id IN (${u.access.partnerOrgs.map(() => '?').join(', ')}) ORDER BY name`, sc.has('partner') ? u.access.partnerOrgs : [u.org_id]) : [];
      const panels = await hookHtml(S, 'newTicketPanel', ctx, draft);
      const cfs = await customFields(S, { partner: !isStaff(u) });
      const staff = isStaff(u);
      const requesters = staff ? await db.all("SELECT u.id, u.name, o.name AS org FROM users u JOIN organisations o ON o.id = u.org_id WHERE u.status = 'active' ORDER BY o.name, u.name LIMIT 2000") : [];
      render(ctx, {
        title: 'New ticket',
        hero: heroSlim({ crumbs: [['/tickets', 'Tickets'], 'New ticket'], title: 'New ticket', lead: html`${draft.subject} · <a href="/tickets/new">change</a>` }),
        body: html`${panels}
${form(ctx, '/tickets/new', html`<section class="card"><h2>Details</h2><div class="form-grid">
${field('Subject', input('subject', draft.subject, { required: true, max: 300 }))}
${field('Organisation', select('org_id', orgs.map((o) => ({ value: o.id, label: o.name })), orgs.length === 1 ? orgs[0].id : u.org_id, { required: true, empty: orgs.length > 1 ? 'Choose…' : null }), 'Partners raise tickets for themselves or for one of their customers.')}
${staff ? field('On behalf of', select('requester_id', requesters.map((x) => ({ value: x.id, label: `${x.name} (${x.org})` })), null, { empty: 'Myself' })) : ''}
${field('Type', select('type', opts(await S.lists.items('ticket_types')), null))}
${field('Product area', select('product_area', areas, draft.product_area))}
${field('Product version', input('product_version', draft.version, { max: 60, placeholder: 'For example 0.2.0' }))}
${field('Environment', select('environment', opts(await S.lists.items('environments')), 'production'))}
${field('Who is affected?', select('impact', opts(await S.lists.items('impact')), 'one'))}
${field('How much work is stopped?', select('urgency', opts(await S.lists.items('urgency')), 'normal'))}
${staff ? field('Priority (empty: from impact and urgency)', select('priority', opts(await S.lists.items('priorities')), null, { empty: 'From impact and urgency' })) : ''}
${cfs.map((f) => field(f.label, customInput(f, '')))}</div></section>
<section class="card"><h2>What happened</h2>
${field('Description', textarea('body', draft.help ? `Opened from the product help: ${draft.help}\n\n` : '', { rows: 10, required: true }), 'What did you do, what happened, what did you expect? Add error codes, the agent name and the time.')}
${field('Attachments', html`<input type="file" name="files" multiple>`, `Logs, screenshots, exported agents. Up to ${await S.settings.get('files.max_mb')} MB each, 10 files.`)}
<p>${button('Raise the ticket')}</p></section>`, { multipart: true })}`,
      });
    });
    r.post('/tickets/new', need('tickets.create'), async (req, res) => {
      const ctx = req.ctx;
      let f;
      try { f = await readForm(S, req, ctx); } catch (e) { if (e.csrf) return ctx.redirect('/tickets/new', e.message, 'error'); throw e; }
      const { custom, problems } = readCustom(f.fields, await customFields(S, { partner: !isStaff(ctx.user) }));
      if (problems.length) return ctx.redirect(`/tickets/new?subject=${encodeURIComponent(str(f.fields.subject, 300))}`, problems.join(' '), 'error');
      try {
        const t = await createTicket(S, ctx.user, { ...f.fields, org_id: int(f.fields.org_id), requester_id: int(f.fields.requester_id), custom, files: f.files });
        await ctx.redirect(`/tickets/${t.number}`, `Ticket ${t.number} raised.${f.problems?.length ? ` Not attached: ${f.problems.join(' ')}` : ''}`, f.problems?.length ? 'warn' : 'ok');
      } catch (e) {
        await ctx.redirect(`/tickets/new?subject=${encodeURIComponent(str(f.fields.subject, 300))}`, e.message, 'error');
      }
    });

    // ---- one ticket ----
    async function viewable(ctx, number, perm = 'tickets.view') {
      const t = await loadTicket(S, String(number).toUpperCase());
      if (!t) return { miss: true };
      if (!can(ctx.user, 'tickets.view', t) || (perm !== 'tickets.view' && !can(ctx.user, perm, t))) return { deny: true };
      return { t };
    }
    r.get('/tickets/:number', need('tickets.view'), async (req, res) => {
      const ctx = req.ctx;
      const u = ctx.user;
      const { t, miss, deny } = await viewable(ctx, req.params.number);
      if (miss) return notFound(ctx);
      if (deny) return forbidden(ctx);
      const L = await labels(S);
      const internal = can(u, 'tickets.internal', t);
      const staff = isStaff(u);
      const events = await db.all(`SELECT e.*, x.name AS author, x.audience FROM ticket_events e LEFT JOIN users x ON x.id = e.user_id
        WHERE e.ticket_id = ?${internal ? '' : ' AND e.internal = 0'} ORDER BY e.at, e.id`, [t.id]);
      const files = await db.all('SELECT tf.event_id, f.* FROM ticket_files tf JOIN files f ON f.id = tf.file_id WHERE tf.ticket_id = ?', [t.id]);
      const org = await db.get('SELECT * FROM organisations WHERE id = ?', [t.org_id]);
      const requester = await db.get('SELECT id, name, email FROM users WHERE id = ?', [t.requester_id]);
      const assignee = t.assignee_id ? await db.get('SELECT id, name FROM users WHERE id = ?', [t.assignee_id]) : null;
      const team = t.team_id ? await db.get('SELECT id, name FROM teams WHERE id = ?', [t.team_id]) : null;
      const region = t.region_id ? await db.get('SELECT name FROM regions WHERE id = ?', [t.region_id]) : null;
      const plan = t.plan_id ? await db.get('SELECT name FROM plans WHERE id = ?', [t.plan_id]) : null;
      const watchers = await db.all('SELECT u.id, u.name FROM ticket_watchers w JOIN users u ON u.id = w.user_id WHERE w.ticket_id = ?', [t.id]);
      const links = await db.all(`SELECT l.kind, o.number, o.subject FROM ticket_links l JOIN tickets o ON o.id = l.other_id WHERE l.ticket_id = ?
        UNION ALL SELECT l.kind, o.number, o.subject FROM ticket_links l JOIN tickets o ON o.id = l.ticket_id WHERE l.other_id = ?`, [t.id, t.id]);
      const merged = t.merged_into ? await db.get('SELECT number FROM tickets WHERE id = ?', [t.merged_into]) : null;
      const cfs = await customFields(S, { partner: !staff });
      const custom = JSON.parse(t.custom ?? '{}');
      const panels = await hookHtml(S, 'ticketPanel', ctx, t);
      const actions = await hookHtml(S, 'ticketActions', ctx, t);
      const canReply = can(u, 'tickets.reply', t) && t.status_cat !== 'closed';
      const macros = staff && S.enabled.has('macros') ? await S.module('macros').forTicket(S, ctx, t) : [];
      const sts = await statuses(S);
      const staffList = staff && can(u, 'tickets.assign', t) ? await db.all("SELECT id, name FROM users WHERE audience = 'staff' AND status = 'active' ORDER BY name") : [];
      const teams = staff && can(u, 'tickets.assign', t) ? await db.all('SELECT id, name FROM teams WHERE active = 1 ORDER BY sort') : [];
      const watching = watchers.some((w) => w.id === u.id);
      const describe = (c) => {
        const lab = { status: L.status, priority: L.priority, type: L.type, product_area: L.area, environment: L.env, impact: L.impact, urgency: L.urgency, level: L.level }[c.field];
        const v = (x) => (x == null || x === '' ? '–' : lab?.get(x) ?? x);
        const name = { status: 'State', priority: 'Priority', type: 'Type', product_area: 'Product area', environment: 'Environment', impact: 'Impact', urgency: 'Urgency', assignee_id: 'Assigned', team_id: 'Team', level: 'Level', tags: 'Tags', engineering_ref: 'Engineering reference', product_version: 'Version', subject: 'Subject', custom: 'Fields', mgmt_escalated: 'Management escalation' }[c.field] ?? c.field;
        if (c.field === 'mgmt_escalated') return `${name} ${Number(c.to) ? 'opened' : 'closed'}`;
        if (c.field === 'assignee_id' || c.field === 'team_id' || c.field === 'custom') return `${name} changed`;
        return `${name}: ${v(c.from)} → ${v(c.to)}`;
      };
      const evHtml = (e) => {
        const data = e.data ? JSON.parse(e.data) : {};
        const fs = files.filter((f) => f.event_id === e.id);
        const fileList = fs.length ? html`<ul class="files">${fs.map((f) => html`<li><a href="/tickets/${t.number}/files/${f.id}">${f.name}</a> <span class="muted">${showSize(Number(f.size))}</span></li>`)}</ul>` : '';
        const who = e.author ?? 'System';
        if (e.kind === 'created' || e.kind === 'reply' || e.kind === 'note') {
          return html`<article class="msg ${e.kind === 'note' ? 'note' : e.audience === 'staff' ? 'staff' : 'partner'}" id="e${e.id}">
<header><span class="avatar" aria-hidden="true">${initials(who)}</span><strong>${who}</strong>${e.audience === 'staff' && !staff ? html` <span class="muted">ONEOFFICEAUTOMATION support</span>` : ''} ${e.kind === 'note' ? badge('Internal note', 'warn') : ''}${data.via ? html` <span class="muted">by ${data.via}</span>` : ''} <span class="muted">${when(ctx, e.at)}</span></header>
<div class="body">${textBlock(e.body ?? '')}</div>${fileList}</article>`;
        }
        const line = e.kind === 'change' ? data.changes.map(describe).join('; ') + (data.reason ? ` (${data.reason})` : '')
          : e.kind === 'escalate' ? `Escalated ${data.from ?? ''} → ${data.to ?? ''}: ${data.reason ?? ''}` : e.kind === 'deescalate' ? `Returned to ${data.to ?? ''}: ${data.reason ?? ''}`
          : e.kind === 'mgmt' ? `Management escalation asked: ${data.reason ?? ''}` : e.kind === 'merge' ? `Ticket ${data.from} was merged into this one`
          : e.kind === 'link' ? `Linked to ${data.number}` : e.kind === 'reminder' ? 'Reminder sent' : e.kind === 'sla' ? data.text ?? 'Target' : e.kind === 'handover' ? `Handed over to ${data.to}` : (data.text ?? e.kind);
        return html`<p class="sys${e.internal ? ' note' : ''}" id="e${e.id}"><span class="muted">${when(ctx, e.at)}</span> ${who}: ${line}${e.body ? html`<br><span class="pre">${e.body}</span>` : ''}${fileList}</p>`;
      };
      render(ctx, {
        title: `${t.number} ${t.subject}`, wide: true,
        hero: heroSlim({
          crumbs: [['/tickets', 'Tickets'], t.number], title: t.subject,
          meta: html`<span class="mono">${t.number}</span> ${statusBadge(t, L)} ${prioBadge(t.priority, L)} ${Number(t.mgmt_escalated) ? badge('Management escalation', 'warn') : ''} ${merged ? html`Merged into <a href="/tickets/${merged.number}">${merged.number}</a>` : ''}`,
        }),
        body: html`<div class="ticket">
<div class="thread"><h2 class="sr-only">Conversation</h2>${events.map(evHtml)}
${canReply ? html`<section class="card" id="reply"><h2>${staff ? 'Reply or note' : 'Reply'}</h2>${form(ctx, `/tickets/${t.number}/reply`, html`
${textarea('body', '', { rows: 7 })}
${macros.length ? field('Standard answer', select('macro_id', macros.map((m) => ({ value: m.id, label: m.title })), null, { empty: 'None' }), 'Its text is added below what you wrote; it may also set the state.') : ''}
<div class="row">${html`<input type="file" name="files" multiple aria-label="Attachments">`}
${staff ? select('status', sts.filter((s) => s.cat !== 'new').map((s) => ({ value: s.code, label: `Then: ${s.label}` })), null, { empty: 'Keep the state' }) : ''}
${staff && can(u, 'tickets.note', t) ? checkbox('internal', false, 'Internal note (partner does not see it)') : ''}</div>
<p>${button('Send')}</p>`, { multipart: true })}</section>` : t.status_cat === 'closed' ? html`<p class="card">This ticket is closed. <a href="/tickets/new?subject=${encodeURIComponent(`Follow-up to ${t.number}`)}">Raise a follow-up</a>.</p>` : ''}
</div>
<aside class="side">
<section class="card"><h2>Details</h2><dl class="kv">
<dt>Organisation</dt><dd>${has(u, 'orgs.view') ? html`<a href="/orgs/${org.id}">${org.name}</a>` : org.name}</dd>
<dt>Raised by</dt><dd>${requester?.name ?? ''}${staff && requester ? html`<br><span class="muted">${requester.email}</span>` : ''}</dd>
<dt>Raised</dt><dd>${when(ctx, t.created_at)} <span class="muted">(${t.source})</span></dd>
<dt>Type</dt><dd>${L.type.get(t.type) ?? t.type ?? ''}</dd><dt>Product area</dt><dd>${L.area.get(t.product_area) ?? t.product_area ?? ''}</dd>
<dt>Version</dt><dd>${t.product_version ?? ''}</dd><dt>Environment</dt><dd>${L.env.get(t.environment) ?? t.environment ?? ''}</dd>
<dt>Impact</dt><dd>${L.impact.get(t.impact) ?? ''}</dd><dt>Urgency</dt><dd>${L.urgency.get(t.urgency) ?? ''}</dd>
<dt>Region</dt><dd>${region?.name ?? ''}</dd><dt>Plan</dt><dd>${plan?.name ?? 'None'}</dd>
${staff ? html`<dt>Level</dt><dd>${L.level.get(t.level) ?? t.level}</dd><dt>Team</dt><dd>${team?.name ?? 'None'}</dd><dt>Assigned</dt><dd>${assignee?.name ?? 'Nobody'}</dd>
<dt>Engineering</dt><dd>${t.engineering_ref ?? ''}</dd><dt>Tags</dt><dd>${t.tags ?? ''}</dd><dt>Reopened</dt><dd>${t.reopen_count}</dd>` : ''}
${cfs.map((f) => html`<dt>${f.label}</dt><dd>${f.ftype === 'checkbox' ? (custom[f.fkey] ? 'Yes' : 'No') : custom[f.fkey] ?? ''}</dd>`)}
</dl></section>
${panels}
${staff && can(u, 'tickets.assign', t) ? html`<section class="card"><h2>Assign</h2>${form(ctx, `/tickets/${t.number}/assign`, html`
${field('Team', select('team_id', teams.map((x) => ({ value: x.id, label: x.name })), t.team_id, { empty: 'None' }))}
${field('Person', select('assignee_id', staffList.map((x) => ({ value: x.id, label: x.name })), t.assignee_id, { empty: 'Nobody' }))}
<p class="row">${button('Save', { kind: 'secondary' })} ${t.assignee_id !== u.id ? button('Take it', { kind: 'secondary', name: 'take', value: '1' }) : ''}</p>`)}</section>`
    : staff && has(u, 'tickets.assign') && t.assignee_id !== u.id && t.status_cat !== 'closed' ? html`<section class="card"><h2>Assign</h2>${form(ctx, `/tickets/${t.number}/assign`, html`
<p class="muted">Assigned to ${assignee?.name ?? 'nobody'}.</p><p>${button('Take it', { kind: 'secondary', name: 'take', value: '1' })}</p>`)}</section>` : ''}
${staff && can(u, 'tickets.edit', t) ? html`<details class="card"><summary>Change details</summary>${form(ctx, `/tickets/${t.number}/edit`, html`
${field('Subject', input('subject', t.subject, { max: 300 }))}
${field('Type', select('type', opts(await S.lists.items('ticket_types')), t.type))}
${field('Product area', select('product_area', opts(await S.lists.items('product_areas')), t.product_area))}
${field('Version', input('product_version', t.product_version, { max: 60 }))}
${field('Environment', select('environment', opts(await S.lists.items('environments')), t.environment, { empty: '' }))}
${field('Impact', select('impact', opts(await S.lists.items('impact')), t.impact))}
${field('Urgency', select('urgency', opts(await S.lists.items('urgency')), t.urgency))}
${field('Priority', select('priority', opts(await S.lists.items('priorities')), t.priority))}
${field('Reason for a priority change', input('reason', ''))}
${field('Engineering reference', input('engineering_ref', t.engineering_ref, { max: 100 }), 'The defect or change number in engineering.')}
${field('Tags (separated by commas)', input('tags', t.tags, { max: 500 }))}
${(await customFields(S)).map((f) => field(f.label, customInput(f, custom[f.fkey] ?? '')))}
<p>${button('Save', { kind: 'secondary' })}</p>`)}</details>` : ''}
${can(u, 'tickets.close', t) && t.status_cat !== 'closed' ? html`<section class="card"><h2>State</h2>${form(ctx, `/tickets/${t.number}/state`, html`
${staff ? select('status', sts.map((s) => ({ value: s.code, label: s.label })), t.status) : html`<input type="hidden" name="status" value="${t.status_cat === 'resolved' ? sts.find((s) => s.cat === 'open')?.code : sts.find((s) => s.cat === 'resolved')?.code}">`}
<p>${button(staff ? 'Change' : t.status_cat === 'resolved' ? 'It is not solved: open again' : 'It is solved: resolve', { kind: 'secondary' })}</p>`)}</section>` : ''}
${actions}
<section class="card"><h2>People following</h2><p>${watchers.map((w) => w.name).join(', ') || 'Nobody'}</p>
${form(ctx, `/tickets/${t.number}/watch`, button(watching ? 'Stop following' : 'Follow', { kind: 'secondary', name: 'on', value: watching ? '0' : '1' }))}</section>
${links.length || (staff && can(u, 'tickets.merge', t)) ? html`<section class="card"><h2>Linked tickets</h2>
${links.length ? html`<ul>${links.map((l) => html`<li>${LINK_KINDS.find((k) => k.value === l.kind)?.label ?? l.kind} <a href="/tickets/${l.number}">${l.number}</a> ${l.subject}</li>`)}</ul>` : ''}
${staff && can(u, 'tickets.merge', t) ? form(ctx, `/tickets/${t.number}/link`, html`<div class="row">${select('kind', [...LINK_KINDS, { value: 'merge', label: 'Merge this ticket into' }], 'related')} ${input('other', '', { placeholder: 'Number', max: 20 })} ${button('Save', { kind: 'secondary' })}</div>`) : ''}</section>` : ''}
</aside></div>`,
      });
    });

    r.post('/tickets/:number/reply', need('tickets.reply'), async (req, res) => {
      const ctx = req.ctx;
      const { t, miss, deny } = await viewable(ctx, req.params.number, 'tickets.reply');
      if (miss) return notFound(ctx);
      if (deny) return forbidden(ctx);
      let f;
      try { f = await readForm(S, req, ctx); } catch (e) { if (e.csrf) return ctx.redirect(`/tickets/${t.number}`, e.message, 'error'); throw e; }
      let body = String(f.fields.body ?? '');
      let status = isStaff(ctx.user) ? str(f.fields.status, 60) || null : null;
      let internal = checked(f.fields.internal);
      if (int(f.fields.macro_id) && S.enabled.has('macros')) {
        const m = await S.module('macros').apply(S, ctx, t, int(f.fields.macro_id));
        if (m) { body = [body.trim(), m.body].filter(Boolean).join('\n\n'); status = status || m.set_status || null; internal = internal || Boolean(Number(m.internal)); }
      }
      if (status && !(await statuses(S)).some((s) => s.code === status)) status = null;
      try {
        await replyTicket(S, t, ctx.user, { body, internal, files: f.files, status });
        await ctx.redirect(`/tickets/${t.number}#reply`, `${internal ? 'Note' : 'Reply'} saved.${f.problems?.length ? ` Not attached: ${f.problems.join(' ')}` : ''}`, f.problems?.length ? 'warn' : 'ok');
      } catch (e) { await ctx.redirect(`/tickets/${t.number}#reply`, e.message, 'error'); }
    });

    r.post('/tickets/:number/assign', need('tickets.assign'), async (req, res) => {
      const ctx = req.ctx;
      // any staff member who may assign in some scope may take a ticket they can see (own scope: take or give back)
      const { t, miss, deny } = await viewable(ctx, req.params.number);
      if (miss) return notFound(ctx);
      if (deny || !isStaff(ctx.user)) return forbidden(ctx);
      const scopes = ctx.user.access.grants.get('tickets.assign');
      let changes;
      if (req.body.take === '1') {
        if (t.status_cat === 'closed') return ctx.redirect(`/tickets/${t.number}`, 'This ticket is closed.', 'error');
        changes = { assignee_id: ctx.user.id };
      } else {
        if (!can(ctx.user, 'tickets.assign', t)) return forbidden(ctx);
        changes = { team_id: int(req.body.team_id), assignee_id: int(req.body.assignee_id) };
        // own scope: may only take or give back tickets, not hand them to others
        if (!scopes.has('all') && !scopes.has('region') && !scopes.has('team') && changes.assignee_id && changes.assignee_id !== ctx.user.id) return ctx.redirect(`/tickets/${t.number}`, 'You may take tickets, not assign them to others.', 'error');
        if (changes.assignee_id && !(await db.get("SELECT id FROM users WHERE id = ? AND audience = 'staff' AND status = 'active'", [changes.assignee_id]))) changes.assignee_id = null;
        if (changes.team_id) { const tm = await db.get('SELECT level FROM teams WHERE id = ?', [changes.team_id]); if (tm) changes.level = tm.level; else changes.team_id = null; }
      }
      await changeTicket(S, t, ctx.user, changes);
      await ctx.redirect(`/tickets/${t.number}`, 'Assignment saved.');
    });

    r.post('/tickets/:number/edit', need('tickets.edit'), async (req, res) => {
      const ctx = req.ctx;
      const { t, miss, deny } = await viewable(ctx, req.params.number, 'tickets.edit');
      if (miss) return notFound(ctx);
      if (deny) return forbidden(ctx);
      const pick = async (list, v, keep) => ((await S.lists.items(list, { all: true })).some((x) => x.code === v) ? v : keep);
      const { custom, problems } = readCustom(req.body, await customFields(S), JSON.parse(t.custom ?? '{}'));
      if (problems.length) return ctx.redirect(`/tickets/${t.number}`, problems.join(' '), 'error');
      const changes = {
        subject: str(req.body.subject, 300) || t.subject, type: await pick('ticket_types', req.body.type, t.type), product_area: await pick('product_areas', req.body.product_area, t.product_area),
        product_version: str(req.body.product_version, 60) || null, environment: await pick('environments', req.body.environment, t.environment),
        impact: await pick('impact', req.body.impact, t.impact), urgency: await pick('urgency', req.body.urgency, t.urgency), priority: await pick('priorities', req.body.priority, t.priority),
        engineering_ref: str(req.body.engineering_ref, 100) || null, tags: str(req.body.tags, 500).split(',').map((x) => x.trim()).filter(Boolean).join(', ') || null,
        custom: JSON.stringify(custom) === (t.custom ?? '{}') ? undefined : custom,
      };
      if (changes.priority === t.priority && (changes.impact !== t.impact || changes.urgency !== t.urgency)) changes.priority = await priorityOf(S, changes.impact, changes.urgency, changes.environment);
      await changeTicket(S, t, ctx.user, changes, { reason: str(req.body.reason, 300) || null });
      await ctx.redirect(`/tickets/${t.number}`, 'Saved.');
    });

    r.post('/tickets/:number/state', need('tickets.close'), async (req, res) => {
      const ctx = req.ctx;
      const { t, miss, deny } = await viewable(ctx, req.params.number, 'tickets.close');
      if (miss) return notFound(ctx);
      if (deny) return forbidden(ctx);
      const st = (await statuses(S)).find((s) => s.code === req.body.status);
      if (!st) return ctx.redirect(`/tickets/${t.number}`, 'Choose a state.', 'error');
      if (!isStaff(ctx.user) && !['resolved', 'open'].includes(st.cat)) return forbidden(ctx);
      if (t.status_cat === 'closed' && !isStaff(ctx.user)) return forbidden(ctx);
      await changeTicket(S, t, ctx.user, { status: st.code });
      await ctx.redirect(`/tickets/${t.number}`, `State: ${st.label}.`);
    });

    r.post('/tickets/:number/watch', need('tickets.view'), async (req, res) => {
      const ctx = req.ctx;
      const { t, miss, deny } = await viewable(ctx, req.params.number);
      if (miss) return notFound(ctx);
      if (deny) return forbidden(ctx);
      if (req.body.on === '1') { if (!(await db.get('SELECT id FROM ticket_watchers WHERE ticket_id = ? AND user_id = ?', [t.id, ctx.user.id]))) await db.insert('ticket_watchers', { ticket_id: t.id, user_id: ctx.user.id }); }
      else await db.run('DELETE FROM ticket_watchers WHERE ticket_id = ? AND user_id = ?', [t.id, ctx.user.id]);
      await ctx.redirect(`/tickets/${t.number}`, req.body.on === '1' ? 'You follow this ticket.' : 'You no longer follow this ticket.');
    });

    r.post('/tickets/:number/link', need('tickets.merge'), async (req, res) => {
      const ctx = req.ctx;
      const { t, miss, deny } = await viewable(ctx, req.params.number, 'tickets.merge');
      if (miss) return notFound(ctx);
      if (deny) return forbidden(ctx);
      const other = await loadTicket(S, str(req.body.other, 20).toUpperCase());
      if (!other || other.id === t.id || !can(ctx.user, 'tickets.view', other)) return ctx.redirect(`/tickets/${t.number}`, 'No such ticket you may see.', 'error');
      if (req.body.kind === 'merge') {
        try { await mergeTickets(S, t, other, ctx.user); } catch (e) { return ctx.redirect(`/tickets/${t.number}`, e.message, 'error'); }
        return ctx.redirect(`/tickets/${other.number}`, `${t.number} merged into this ticket.`);
      }
      const kind = LINK_KINDS.some((k) => k.value === req.body.kind) ? req.body.kind : 'related';
      if (!(await db.get('SELECT id FROM ticket_links WHERE (ticket_id = ? AND other_id = ?) OR (ticket_id = ? AND other_id = ?)', [t.id, other.id, other.id, t.id]))) {
        await db.insert('ticket_links', { ticket_id: t.id, other_id: other.id, kind, created_at: now() });
        await addEvent(S, t, ctx.user, { kind: 'link', internal: true, data: { number: other.number, kind } });
      }
      await ctx.redirect(`/tickets/${t.number}`, 'Linked.');
    });

    r.get('/tickets/:number/files/:id', need('tickets.view'), async (req, res) => {
      const ctx = req.ctx;
      const { t, miss, deny } = await viewable(ctx, req.params.number);
      if (miss) return notFound(ctx);
      if (deny) return forbidden(ctx);
      const f = await db.get(`SELECT f.*, e.internal FROM ticket_files tf JOIN files f ON f.id = tf.file_id LEFT JOIN ticket_events e ON e.id = tf.event_id
        WHERE tf.ticket_id = ? AND f.id = ?`, [t.id, int(req.params.id)]);
      if (!f || (Number(f.internal) && !can(ctx.user, 'tickets.internal', t))) return notFound(ctx);
      sendFile(res, S, f);
    });

    // ---- custom fields ----
    r.get('/admin/fields', need('fields.manage'), async (req, res) => {
      const ctx = req.ctx;
      const fs = await db.all('SELECT * FROM custom_fields ORDER BY sort, id');
      const types = [{ value: 'text', label: 'Text' }, { value: 'number', label: 'Number' }, { value: 'date', label: 'Date' }, { value: 'select', label: 'Choice' }, { value: 'checkbox', label: 'Yes / no' }];
      const row = (f, isNew) => form(ctx, `/admin/fields/${isNew ? 'new' : f.id}`, html`<div class="cols">
${field('Key', input('fkey', f.fkey, { required: true, max: 40 }), 'Letters, digits, underscore; used by the API.')}${field('Label', input('label', f.label, { required: true }))}
${field('Kind', select('ftype', types, f.ftype))}${field('Choices (for Choice, one per line)', textarea('options', JSON.parse(f.options ?? '[]').join('\n'), { rows: 3 }))}
${field('Order', input('sort', f.sort, { type: 'number' }))}</div>
${checkbox('required', Number(f.required), 'Must be filled')} ${checkbox('partner_edit', Number(f.partner_edit), 'Partners fill it in when raising a ticket')} ${checkbox('active', Number(f.active), 'In use')}
<p>${button(isNew ? 'Add' : 'Save', { kind: 'secondary' })}</p>`);
      render(ctx, {
        title: 'Ticket fields', wide: true,
        body: html`<h1>Extra ticket fields</h1><p class="muted">Fields your organisation needs on every ticket, for example a customer reference.</p>
${fs.map((f) => html`<section class="card">${row(f, false)}</section>`)}
<section class="card"><h2>New field</h2>${row({ fkey: '', label: '', ftype: 'text', options: '[]', sort: 100, required: 0, partner_edit: 1, active: 1 }, true)}</section>`,
      });
    });
    r.post('/admin/fields/:id', need('fields.manage'), async (req, res) => {
      const ctx = req.ctx;
      const vals = {
        fkey: str(req.body.fkey, 40).toLowerCase(), label: str(req.body.label, 120), ftype: ['text', 'number', 'date', 'select', 'checkbox'].includes(req.body.ftype) ? req.body.ftype : 'text',
        options: String(req.body.options ?? '').split(/\r?\n/).map((x) => x.trim().slice(0, 100)).filter(Boolean).slice(0, 100), sort: int(req.body.sort) ?? 100,
        required: checked(req.body.required) ? 1 : 0, partner_edit: checked(req.body.partner_edit) ? 1 : 0, active: checked(req.body.active) ? 1 : 0,
      };
      if (!/^[a-z][a-z0-9_]{0,39}$/.test(vals.fkey) || !vals.label) return ctx.redirect('/admin/fields', 'Key (letters, digits, underscore) and label are needed.', 'error');
      const isNew = req.params.id === 'new';
      if (await db.get('SELECT id FROM custom_fields WHERE fkey = ? AND id <> ?', [vals.fkey, isNew ? 0 : int(req.params.id)])) return ctx.redirect('/admin/fields', 'Another field has this key.', 'error');
      const id = isNew ? await db.insert('custom_fields', vals) : (await db.update('custom_fields', int(req.params.id), vals), int(req.params.id));
      await ctx.audit(isNew ? 'field.create' : 'field.update', 'field', id, vals);
      await ctx.redirect('/admin/fields', 'Field saved.');
    });
  },
};
export { CAT_LABEL, CATEGORIES as STATUS_CATEGORIES };
