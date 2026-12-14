// REST API (/api/v1) with personal keys: a key acts as its owner, limited to the permissions chosen for it.
// Webhooks: signed POSTs to HTTPS addresses when tickets change; retries with growing waits.
import { express } from '@ooa-portals/portal-core/app.mjs';
import { createHmac } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { html, field } from '@ooa-portals/portal-core/html.mjs';
import { render, need, str, int, checked } from '@ooa-portals/portal-core/app.mjs';
import { now, toDate, table as tbl } from '@ooa-portals/portal-core/db.mjs';
import { loadAccess, can, scopeWhere, PERMISSIONS } from '@ooa-portals/portal-core/rbac.mjs';
import { sha256, token, rateLimiter } from '@ooa-portals/portal-core/auth.mjs';
import { form, input, button, table, when, checkbox, badge } from '@ooa-portals/portal-core/ui.mjs';
import { createTicket, replyTicket, changeTicket, loadTicket, statuses, isStaff, ticketLink } from './tickets.mjs';

const perMinute = rateLimiter({ max: 600, windowMs: 60000 });
const iso = (t) => (t ? toDate(t).toISOString() : null);
export const WEBHOOK_EVENTS = ['ticket.created', 'ticket.updated', 'ticket.status', 'ticket.replied', 'ticket.assigned', 'ticket.escalated', 'ticket.mgmt', 'sla.warning', 'sla.breached'];

// ---------- addresses we refuse to call (private networks) ----------
function privateAddress(ip) {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const w = ipv6Words(ip);
  if (!w) return true;
  // an IPv4 address inside IPv6 (::ffff:a.b.c.d, ::a.b.c.d, 64:ff9b::a.b.c.d), also when written in hex (::ffff:7f00:1)
  const zero = (from, to) => w.slice(from, to).every((x) => x === 0);
  if ((zero(0, 5) && (w[5] === 0xffff || w[5] === 0)) || (w[0] === 0x64 && w[1] === 0xff9b && zero(2, 6))) {
    if (zero(0, 8) || (zero(0, 7) && w[7] === 1)) return true; // :: and ::1
    return privateAddress(`${w[6] >> 8}.${w[6] & 255}.${w[7] >> 8}.${w[7] & 255}`);
  }
  return (w[0] & 0xfe00) === 0xfc00 || (w[0] & 0xffc0) === 0xfe80 || (w[0] & 0xff00) === 0xff00;
}
/** The eight 16-bit words of an IPv6 address; null when it is not one. */
function ipv6Words(ip) {
  let x = String(ip).toLowerCase().replace(/%.*$/, '');
  if (isIP(x) !== 6) return null;
  const v4 = x.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) { const [a, b, c, d] = v4.slice(1).map(Number); x = `${x.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`; }
  const [head, tail] = x.includes('::') ? x.split('::') : [x, null];
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const words = tail === null ? h : [...h, ...Array(8 - h.length - t.length).fill('0'), ...t];
  return words.length === 8 ? words.map((s) => parseInt(s, 16)) : null;
}
export async function checkWebhookUrl(url, { allowHttp = false } = {}) {
  let u;
  try { u = new URL(url); } catch { return 'Not a web address.'; }
  if (u.protocol !== 'https:' && !(allowHttp && u.protocol === 'http:')) return 'Use an https address.';
  if (u.username || u.password) return 'No user name or password in the address.';
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addrs = isIP(host) ? [{ address: host }] : await lookup(host, { all: true }).catch(() => []);
  if (!addrs.length) return 'The host name does not resolve.';
  if (!allowHttp && addrs.some((a) => privateAddress(a.address))) return 'The address points to a private network.';
  return null;
}

function ticketJson(S, t, u, L) {
  const out = {
    number: t.number, subject: t.subject, type: t.type, product_area: t.product_area, product_version: t.product_version, environment: t.environment,
    impact: t.impact, urgency: t.urgency, priority: t.priority, status: t.status, status_label: L?.get(t.status) ?? t.status, status_category: t.status_cat,
    organisation_id: t.org_id, partner_id: t.partner_org_id, requester_id: t.requester_id, source: t.source, custom: JSON.parse(t.custom ?? '{}'),
    created_at: iso(t.created_at), updated_at: iso(t.updated_at), first_response_at: iso(t.first_response_at), resolved_at: iso(t.resolved_at), closed_at: iso(t.closed_at),
    url: ticketLink(S, t),
  };
  if (isStaff(u)) Object.assign(out, { level: t.level, team_id: t.team_id, assignee_id: t.assignee_id, tags: t.tags, engineering_ref: t.engineering_ref, management_escalation: Boolean(Number(t.mgmt_escalated)) });
  return out;
}

const OPENAPI = {
  openapi: '3.1.0',
  info: { title: 'ONEOFFICEAUTOMATION support API', version: '1' },
  servers: [{ url: '/api/v1' }],
  components: { securitySchemes: { key: { type: 'http', scheme: 'bearer', description: 'A key from My account > API keys: ooa_<id>_<secret>' } } },
  security: [{ key: [] }],
  paths: {
    '/me': { get: { summary: 'The person the key acts as, and its permissions' } },
    '/tickets': {
      get: { summary: 'Tickets the key may see', parameters: ['status_category', 'updated_since', 'page'].map((n) => ({ name: n, in: 'query', schema: { type: 'string' } })) },
      post: { summary: 'Raise a ticket', requestBody: { content: { 'application/json': { schema: { type: 'object', required: ['subject', 'body', 'organisation_id'], properties: Object.fromEntries(['subject', 'body', 'type', 'product_area', 'product_version', 'environment', 'impact', 'urgency'].map((k) => [k, { type: 'string' }]).concat([['organisation_id', { type: 'integer' }]])) } } } } },
    },
    '/tickets/{number}': {
      get: { summary: 'One ticket with its messages', parameters: [{ name: 'number', in: 'path', required: true, schema: { type: 'string' } }] },
      patch: { summary: 'Change state, priority, team or assignee (staff)', parameters: [{ name: 'number', in: 'path', required: true, schema: { type: 'string' } }] },
    },
    '/tickets/{number}/replies': { post: { summary: 'Reply (or internal note for staff: internal true)', parameters: [{ name: 'number', in: 'path', required: true, schema: { type: 'string' } }] } },
    '/lists/{name}': { get: { summary: 'Values of a list: statuses, ticket_types, product_areas, impact, urgency, priorities, environments' } },
  },
};

export const apiModule = {
  id: 'api',
  setupLinks: () => [
    { group: 'Connections and records', href: '/admin/webhooks', label: 'Webhooks', perm: 'webhooks.manage' },
    { group: 'Connections and records', href: '/me/api-keys', label: 'My API keys', perm: 'api.keys' },
  ],
  profileLinks: (ctx) => (ctx.user.access.grants.get('api.keys')?.size ? html`<a href="/me/api-keys">API keys</a>` : ''),
  name: 'API and webhooks',
  optional: true,
  depends: ['tickets'],
  migrations: [{
    id: '001',
    tables: [
      tbl('api_keys', {
        id: 'id', name: 'str:120!', prefix: 'str:16!', key_hash: 'str:64!', user_id: 'ref!', perms: 'json', created_at: 'time!', last_used_at: 'time', expires_at: 'time', revoked_at: 'time',
      }, { unique: [['prefix']], indexes: [['user_id']] }),
      tbl('webhooks', { id: 'id', name: 'str:120!', url: 'str:500!', secret: 'str:100!', events: 'json', active: 'bool!=1', created_at: 'time!', failures: 'int!=0' }),
      tbl('webhook_deliveries', {
        id: 'id', webhook_id: 'ref!', event: 'str:40!', payload: 'json!', status: "str:20!='queued'", attempts: 'int!=0', next_try_at: 'time!', last_code: 'int', last_error: 'text', created_at: 'time!', sent_at: 'time',
      }, { indexes: [['status', 'next_try_at'], ['webhook_id']] }),
    ],
  }],
  permissions: [
    { key: 'api.keys', label: 'Make API keys for themselves', group: 'API' },
    { key: 'webhooks.manage', label: 'Change webhooks', group: 'API' },
  ],
  roles: [
    { code: 'admin', grants: { 'api.keys': 'all', 'webhooks.manage': 'all' } }, { code: 'support_manager', grants: { 'api.keys': 'all' } },
    { code: 'partner_admin', grants: { 'api.keys': 'all' } },
  ],
  listen(S, on) {
    on('*', async (payload, name) => {
      if (!WEBHOOK_EVENTS.includes(name) || payload.internal) return;
      const hooks = (await S.db.all('SELECT * FROM webhooks WHERE active = 1')).filter((h) => { const ev = JSON.parse(h.events ?? '[]'); return !ev.length || ev.includes(name); });
      if (!hooks.length) return;
      const t = payload.ticketId ? await S.db.get('SELECT * FROM tickets WHERE id = ?', [payload.ticketId]) : null;
      const body = {
        event: name, at: new Date().toISOString(),
        ticket: t ? { number: t.number, subject: t.subject, status: t.status, status_category: t.status_cat, priority: t.priority, level: t.level, organisation_id: t.org_id, url: ticketLink(S, t) } : null,
        data: Object.fromEntries(Object.entries(payload).filter(([k]) => !['ticketId', 'eventId'].includes(k))),
      };
      for (const h of hooks) await S.db.insert('webhook_deliveries', { webhook_id: h.id, event: name, payload: body, status: 'queued', attempts: 0, next_try_at: now(), created_at: now() });
    });
  },
  jobs: [{
    name: 'webhooks', every: 20000,
    async run(S) {
      const db = S.db;
      const due = await db.all("SELECT d.*, w.url, w.secret, w.active FROM webhook_deliveries d JOIN webhooks w ON w.id = d.webhook_id WHERE d.status = 'queued' AND d.next_try_at <= ? ORDER BY d.id LIMIT 50", [now()]);
      for (const d of due) {
        if (!Number(d.active)) { await db.update('webhook_deliveries', d.id, { status: 'dropped' }); continue; }
        const n = d.attempts + 1;
        const fail = async (code, err) => {
          await db.update('webhook_deliveries', d.id, { attempts: n, last_code: code, last_error: String(err).slice(0, 500), status: n >= 8 ? 'failed' : 'queued', next_try_at: now(new Date(Date.now() + 2 ** n * 30000)) });
          await db.run('UPDATE webhooks SET failures = failures + 1 WHERE id = ?', [d.webhook_id]);
        };
        const problem = await checkWebhookUrl(d.url, { allowHttp: S.config.allowHttpWebhooks });
        if (problem) { await fail(null, problem); continue; }
        const ts = Math.floor(Date.now() / 1000);
        const sig = createHmac('sha256', d.secret).update(`${ts}.${d.payload}`).digest('hex');
        try {
          const r = await fetch(d.url, {
            method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10000),
            headers: { 'Content-Type': 'application/json', 'User-Agent': 'ooa-support-webhooks/1', 'X-OOA-Event': d.event, 'X-OOA-Delivery': String(d.id), 'X-OOA-Timestamp': String(ts), 'X-OOA-Signature': `sha256=${sig}` },
            body: d.payload,
          });
          if (r.status >= 200 && r.status < 300) { await db.update('webhook_deliveries', d.id, { status: 'sent', attempts: n, last_code: r.status, sent_at: now() }); await db.update('webhooks', d.webhook_id, { failures: 0 }); }
          else await fail(r.status, `HTTP ${r.status}`);
        } catch (e) { await fail(null, e.message); }
      }
      await db.run("DELETE FROM webhook_deliveries WHERE status <> 'queued' AND created_at < ?", [now(new Date(Date.now() - 30 * 86400000))]);
    },
  }],
  routes(r, S) {
    const db = S.db;
    // ---- the API ----
    const api = express.Router();
    api.use(express.json({ limit: '2mb' }));
    api.get('/openapi.json', (req, res) => res.json(OPENAPI));
    api.use(async (req, res, next) => {
      const m = String(req.get('authorization') ?? '').match(/^Bearer ooa_([A-Za-z0-9]{8,16})_([\w-]{20,100})$/);
      if (!m) return res.status(401).json({ error: 'key_missing', message: 'Send Authorization: Bearer <key>' });
      const k = await db.get('SELECT * FROM api_keys WHERE prefix = ?', [m[1]]);
      if (!k || k.revoked_at || k.key_hash !== sha256(m[2]) || (k.expires_at && toDate(k.expires_at) < new Date())) return res.status(401).json({ error: 'key_invalid' });
      if (!perMinute(k.id)) return res.status(429).json({ error: 'too_many_requests' });
      const u = await db.get("SELECT * FROM users WHERE id = ? AND status = 'active'", [k.user_id]);
      if (!u) return res.status(401).json({ error: 'key_owner_inactive' });
      u.access = await loadAccess(db, u);
      const allowed = JSON.parse(k.perms ?? '[]');
      if (allowed.length) for (const p of [...u.access.grants.keys()]) if (!allowed.includes(p)) u.access.grants.delete(p);
      req.ctx.user = u;
      req.ctx.ip = req.ip;
      if (!k.last_used_at || Date.now() - toDate(k.last_used_at).getTime() > 60000) await db.update('api_keys', k.id, { last_used_at: now() });
      next();
    });
    const bad = (res, code, message) => res.status(code).json({ error: code === 404 ? 'not_found' : code === 403 ? 'forbidden' : 'invalid', message });
    api.get('/me', (req, res) => {
      const u = req.ctx.user;
      res.json({ id: u.id, name: u.name, email: u.email, audience: u.audience, organisation_id: u.org_id, permissions: Object.fromEntries([...u.access.grants].map(([k, v]) => [k, [...v]])) });
    });
    api.get('/lists/:name', async (req, res) => {
      const ok = ['statuses', 'ticket_types', 'product_areas', 'impact', 'urgency', 'priorities', 'environments', 'levels'];
      if (!ok.includes(req.params.name)) return bad(res, 404, 'Unknown list');
      res.json((await S.lists.items(req.params.name)).map((x) => ({ code: x.code, label: x.label, ...(x.meta.category ? { category: x.meta.category } : {}) })));
    });
    api.get('/tickets', async (req, res) => {
      const u = req.ctx.user;
      const sc = scopeWhere(u, 'tickets.view', 't');
      const where = [sc.sql];
      const p = [...sc.params];
      if (['new', 'open', 'waiting', 'resolved', 'closed'].includes(req.query.status_category)) { where.push('t.status_cat = ?'); p.push(req.query.status_category); }
      if (req.query.updated_since) { const d = new Date(String(req.query.updated_since)); if (Number.isNaN(d.getTime())) return bad(res, 400, 'updated_since: ISO date and time'); where.push('t.updated_at >= ?'); p.push(now(d)); }
      const page = Math.max(1, int(req.query.page) ?? 1);
      const rows = await db.all(`SELECT t.* FROM tickets t WHERE ${where.join(' AND ')} ORDER BY t.updated_at DESC, t.id DESC LIMIT 101 OFFSET ?`, [...p, (page - 1) * 100]);
      const L = new Map((await statuses(S)).map((s) => [s.code, s.label]));
      res.json({ page, more: rows.length > 100, tickets: rows.slice(0, 100).map((t) => ticketJson(S, t, u, L)) });
    });
    const one = async (req, res, perm) => {
      const t = await loadTicket(S, String(req.params.number).toUpperCase());
      if (!t || !can(req.ctx.user, 'tickets.view', t)) { bad(res, 404, 'No such ticket'); return null; }
      if (perm && !can(req.ctx.user, perm, t)) { bad(res, 403, `Needs ${perm}`); return null; }
      return t;
    };
    api.get('/tickets/:number', async (req, res) => {
      const t = await one(req, res);
      if (!t) return;
      const u = req.ctx.user;
      const internal = can(u, 'tickets.internal', t);
      const ev = await db.all(`SELECT e.*, x.name AS author FROM ticket_events e LEFT JOIN users x ON x.id = e.user_id WHERE e.ticket_id = ? AND e.kind IN ('created', 'reply', 'note')${internal ? '' : ' AND e.internal = 0'} ORDER BY e.at, e.id`, [t.id]);
      const L = new Map((await statuses(S)).map((s) => [s.code, s.label]));
      res.json({ ...ticketJson(S, t, u, L), messages: ev.map((e) => ({ at: iso(e.at), kind: e.kind, author: e.author ?? 'System', internal: Boolean(Number(e.internal)), body: e.body })) });
    });
    api.post('/tickets', async (req, res) => {
      const u = req.ctx.user;
      if (!u.access.grants.get('tickets.create')?.size) return bad(res, 403, 'Needs tickets.create');
      const b = req.body ?? {};
      try {
        const t = await createTicket(S, u, { ...b, org_id: int(b.organisation_id) ?? u.org_id, custom: typeof b.custom === 'object' && b.custom ? b.custom : {} }, { source: 'api' });
        res.status(201).json(ticketJson(S, t, u));
      } catch (e) { bad(res, 400, e.message); }
    });
    api.post('/tickets/:number/replies', async (req, res) => {
      const t = await one(req, res, 'tickets.reply');
      if (!t) return;
      try {
        await replyTicket(S, t, req.ctx.user, { body: String(req.body?.body ?? ''), internal: req.body?.internal === true, via: 'API' });
        res.status(201).json({ ok: true });
      } catch (e) { bad(res, 400, e.message); }
    });
    api.patch('/tickets/:number', async (req, res) => {
      const t = await one(req, res);
      if (!t) return;
      const u = req.ctx.user;
      const b = req.body ?? {};
      const changes = {};
      if (b.status !== undefined) {
        if (!can(u, 'tickets.close', t) && !isStaff(u)) return bad(res, 403, 'Needs tickets.close');
        const st = (await statuses(S)).find((s) => s.code === b.status);
        if (!st || (!isStaff(u) && !['resolved', 'open'].includes(st.cat))) return bad(res, 400, 'Unknown or not allowed state');
        changes.status = st.code;
      }
      if (b.priority !== undefined) {
        if (!can(u, 'tickets.edit', t)) return bad(res, 403, 'Needs tickets.edit');
        if (!(await S.lists.items('priorities')).some((x) => x.code === b.priority)) return bad(res, 400, 'Unknown priority');
        changes.priority = b.priority;
      }
      for (const k of ['team_id', 'assignee_id']) {
        if (b[k] === undefined) continue;
        if (!can(u, 'tickets.assign', t)) return bad(res, 403, 'Needs tickets.assign');
        changes[k] = b[k] === null ? null : int(b[k]);
      }
      await changeTicket(S, t, u, changes, { reason: 'API' });
      res.json(ticketJson(S, await db.get('SELECT * FROM tickets WHERE id = ?', [t.id]), u));
    });
    api.use((err, req, res, _next) => { if (err.type === 'entity.parse.failed') return bad(res, 400, 'Body is not valid JSON'); S.log.error?.(err.stack); res.status(500).json({ error: 'server_error' }); });
    r.use('/api/v1', api);

    // ---- API keys of the person ----
    r.get('/me/api-keys', need('api.keys'), async (req, res) => {
      const ctx = req.ctx;
      const keys = await db.all('SELECT * FROM api_keys WHERE user_id = ? ORDER BY created_at DESC', [ctx.user.id]);
      const mine = [...ctx.user.access.grants.keys()].sort();
      render(ctx, {
        title: 'API keys', wide: true,
        body: html`<h1>API keys</h1><p class="muted">A key acts as you, limited to the permissions you tick. The API is described at <a href="/api/v1/openapi.json">/api/v1/openapi.json</a>. The key is shown once.</p>
${table(keys, [
  { label: 'Name', cell: (k) => html`${k.name}${k.revoked_at ? badge('Revoked', 'warn') : ''}` }, { label: 'Key starts', cell: (k) => html`<span class="mono">ooa_${k.prefix}_…</span>` },
  { label: 'Made', cell: (k) => when(ctx, k.created_at) }, { label: 'Last used', cell: (k) => when(ctx, k.last_used_at) }, { label: 'Ends', cell: (k) => when(ctx, k.expires_at) },
  { label: '', cell: (k) => (k.revoked_at ? '' : form(ctx, `/me/api-keys/${k.id}/revoke`, button('Revoke', { kind: 'secondary' }))) },
])}
<section class="card"><h2>New key</h2>${form(ctx, '/me/api-keys', html`<div class="cols">${field('Name', input('name', '', { required: true, placeholder: 'What uses it' }))}
${field('Valid for days', input('days', '365', { type: 'number' }), 'Empty: no end.')}</div>
<h3>Permissions</h3><div class="checks">${mine.map((p) => checkbox(`p_${p}`, ['tickets.view', 'tickets.create', 'tickets.reply'].includes(p), html`${PERMISSIONS.get(p)?.label ?? p} <span class="mono muted">${p}</span>`))}</div>
<p>${button('Make the key')}</p>`)}</section>`,
      });
    });
    r.post('/me/api-keys', need('api.keys'), async (req, res) => {
      const ctx = req.ctx;
      const name = str(req.body.name, 120);
      const perms = [...ctx.user.access.grants.keys()].filter((p) => checked(req.body[`p_${p}`]));
      if (!name || !perms.length) return ctx.redirect('/me/api-keys', 'Give a name and tick at least one permission.', 'error');
      const prefix = token(8).replace(/[^A-Za-z0-9]/g, '').slice(0, 10).padEnd(8, 'x');
      const secret = token(30);
      const days = int(req.body.days);
      await db.insert('api_keys', { name, prefix, key_hash: sha256(secret), user_id: ctx.user.id, perms, created_at: now(), expires_at: days > 0 ? now(new Date(Date.now() + days * 86400000)) : null });
      await ctx.audit('api_key.create', 'api_key', prefix, { name, perms });
      render(ctx, { title: 'New key', body: html`<h1>Your new key</h1><p>Copy it now; it is not shown again.</p><pre class="card mono">ooa_${prefix}_${secret}</pre><p><a href="/me/api-keys">Back to the keys</a></p>` });
    });
    r.post('/me/api-keys/:id/revoke', need('api.keys'), async (req, res) => {
      const ctx = req.ctx;
      await db.run('UPDATE api_keys SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL', [now(), int(req.params.id), ctx.user.id]);
      await ctx.audit('api_key.revoke', 'api_key', int(req.params.id));
      await ctx.redirect('/me/api-keys', 'Key revoked.');
    });

    // ---- webhooks ----
    r.get('/admin/webhooks', need('webhooks.manage'), async (req, res) => {
      const ctx = req.ctx;
      const hooks = await db.all('SELECT * FROM webhooks ORDER BY name');
      const recent = await db.all('SELECT d.*, w.name FROM webhook_deliveries d JOIN webhooks w ON w.id = d.webhook_id ORDER BY d.id DESC LIMIT 30');
      render(ctx, {
        title: 'Webhooks', wide: true,
        body: html`<h1>Webhooks</h1><p class="muted">Each change is POSTed as JSON. Check it with the secret: X-OOA-Signature is sha256= HMAC of "timestamp.body" (timestamp in X-OOA-Timestamp).</p>
${hooks.map((h) => html`<section class="card">${form(ctx, `/admin/webhooks/${h.id}`, html`<div class="cols">${field('Name', input('name', h.name, { required: true }))}${field('Address', input('url', h.url, { required: true, max: 500 }))}</div>
<div class="checks">${WEBHOOK_EVENTS.map((e) => checkbox(`e_${e}`, JSON.parse(h.events ?? '[]').includes(e), e))}</div>
${checkbox('active', Number(h.active), 'In use')} <span class="muted">Secret: <span class="mono">${h.secret}</span> · failures in a row: ${h.failures}</span>
<p class="row">${button('Save', { kind: 'secondary' })} ${button('Delete', { kind: 'secondary', name: 'delete', value: '1' })}</p>`)}</section>`)}
<section class="card"><h2>New webhook</h2>${form(ctx, '/admin/webhooks/new', html`<div class="cols">${field('Name', input('name', '', { required: true }))}${field('Address (https)', input('url', '', { required: true, max: 500 }))}</div>
<p class="muted">No event ticked: every event.</p><div class="checks">${WEBHOOK_EVENTS.map((e) => checkbox(`e_${e}`, false, e))}</div><input type="hidden" name="active" value="on"><p>${button('Add')}</p>`)}</section>
<section class="card"><h2>Latest deliveries</h2>${table(recent, [
  { label: 'When', cell: (d) => when(ctx, d.created_at) }, { label: 'Webhook', cell: (d) => d.name }, { label: 'Event', cell: (d) => d.event },
  { label: 'State', cell: (d) => d.status }, { label: 'Tries', cell: (d) => d.attempts, num: true }, { label: 'Answer', cell: (d) => d.last_code ?? d.last_error ?? '' },
])}</section>`,
      });
    });
    r.post('/admin/webhooks/:id', need('webhooks.manage'), async (req, res) => {
      const ctx = req.ctx;
      const isNew = req.params.id === 'new';
      if (!isNew && req.body.delete === '1') {
        await db.run('DELETE FROM webhook_deliveries WHERE webhook_id = ?', [int(req.params.id)]);
        await db.run('DELETE FROM webhooks WHERE id = ?', [int(req.params.id)]);
        await ctx.audit('webhook.delete', 'webhook', int(req.params.id));
        return ctx.redirect('/admin/webhooks', 'Deleted.');
      }
      const url = str(req.body.url, 500);
      const problem = await checkWebhookUrl(url, { allowHttp: S.config.allowHttpWebhooks });
      if (problem) return ctx.redirect('/admin/webhooks', problem, 'error');
      const vals = { name: str(req.body.name, 120) || url, url, events: WEBHOOK_EVENTS.filter((e) => checked(req.body[`e_${e}`])), active: checked(req.body.active) ? 1 : 0 };
      const id = isNew ? await db.insert('webhooks', { ...vals, secret: token(24), created_at: now() }) : (await db.update('webhooks', int(req.params.id), vals), int(req.params.id));
      await ctx.audit(isNew ? 'webhook.create' : 'webhook.update', 'webhook', id, { url, events: vals.events });
      await ctx.redirect('/admin/webhooks', 'Saved.');
    });
  },
};
