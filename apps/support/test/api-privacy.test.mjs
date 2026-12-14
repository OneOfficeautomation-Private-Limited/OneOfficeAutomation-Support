// The REST API (keys, tickets, replies, changes), API keys and webhooks (signed deliveries, retries, refused
// addresses), and privacy (export, removing a person, keeping data only as long as set).
// Names and e-mails are unique so the shared MySQL test database in CI is safe; webhooks and settings changed here
// are put back at the end.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHmac } from 'node:crypto';
import { mkdtemp, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDb, now } from '@ooa-portals/portal-core/db.mjs';
import { createApp } from '@ooa-portals/portal-core/app.mjs';
import { hashPassword, sha256 } from '@ooa-portals/portal-core/auth.mjs';
import { loadAccess } from '@ooa-portals/portal-core/rbac.mjs';
import { grantRoles } from '@ooa-portals/portal-core/modules/accounts.mjs';
import { modules } from '../src/modules/index.mjs';
import { createTicket, replyTicket, changeTicket } from '../src/modules/tickets.mjs';
import { checkWebhookUrl } from '../src/modules/api.mjs';
import { exportPerson } from '../src/modules/privacy.mjs';

const quiet = { info() {}, warn() {}, error(m) { if (!/job /.test(m)) console.error(m); } };
const PW = 'correct-horse-battery-9';
let dir;
let S;
let db;
let server;
let base;
const P = {};
let ipSeq = 0;
let keySeq = 0;

async function person(email, audience, roles, { org = null, regions = [] } = {}) {
  const id = await db.insert('users', { email, name: email.split('@')[0], password_hash: await hashPassword(PW), status: 'active', audience, email_verified: 1, created_at: now(), org_id: org });
  await grantRoles(db, id, roles);
  for (const r of regions) await db.insert('user_regions', { user_id: id, region_id: (await db.get('SELECT id FROM regions WHERE code = ?', [r])).id });
  const u = await db.get('SELECT * FROM users WHERE id = ?', [id]);
  u.access = await loadAccess(db, u);
  return u;
}
const ticket = (id) => db.get('SELECT * FROM tickets WHERE id = ?', [id]);

/** A key for a person straight in the database; returns the request headers. */
async function key(u, perms = [], extra = {}) {
  const secret = `apv-secret-${'x'.repeat(20)}`;
  const prefix = `apv${++keySeq}${u.id}`.padEnd(8, 'q').slice(0, 16);
  const id = await db.insert('api_keys', { name: 'apv', prefix, key_hash: sha256(secret), user_id: u.id, perms, created_at: now(), ...extra });
  return { id, h: { authorization: `Bearer ooa_${prefix}_${secret}` } };
}
async function call(h, method, p, body) {
  const r = await fetch(`${base}/api/v1${p}`, { method, headers: { ...h, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, json, text };
}

function browser() {
  let cookie = '';
  const ip = `10.7.${Math.floor(++ipSeq / 250)}.${ipSeq % 250 + 1}`;
  return {
    async go(p, opts = {}) {
      const r = await fetch(base + p, { redirect: 'manual', ...opts, headers: { 'x-forwarded-for': ip, ...(opts.headers ?? {}), ...(cookie ? { cookie } : {}) } });
      for (const c of r.headers.getSetCookie?.() ?? []) if (c.startsWith('ooa_support=')) cookie = c.split(';')[0];
      return r;
    },
    async text(p) { return (await this.go(p)).text(); },
    async csrf(p) { return (await this.text(p)).match(/name="_csrf" value="([^"]+)"/)?.[1]; },
    async post(p, fields, from = p) {
      const _csrf = await this.csrf(from);
      return this.go(p, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf, ...fields }) });
    },
    async send(p, fields, from = p) {
      const r = await this.post(p, fields, from);
      assert.equal(r.status, 303, `${p} answered ${r.status}`);
      const to = r.headers.get('location');
      return { to, page: await this.text(to) };
    },
  };
}
const sessions = new Map();
async function signedIn(email) {
  const known = sessions.get(email);
  if (known && (await known.go('/me')).status === 200) return known;
  const b = browser();
  const r = await b.post('/signin', { email, password: PW });
  assert.equal(r.headers.get('location'), '/', `${email} signs in`);
  sessions.set(email, b);
  return b;
}

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'ooa-support-apv-'));
  db = await createDb(process.env.TEST_DB === 'mysql'
    ? { dialect: 'mysql', host: process.env.DB_HOST ?? '127.0.0.1', port: Number(process.env.DB_PORT ?? 3306), user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME }
    : { dialect: 'sqlite' });
  const made = await createApp({ db, config: { site: { id: 'support', name: 'ONEOFFICEAUTOMATION support', cookie: 'ooa_support' }, baseUrl: 'http://127.0.0.1:1', dataDir: dir, docsUrl: '' }, modules, log: quiet });
  S = made.S;
  const IN = (await db.get("SELECT id FROM regions WHERE code = 'IN'")).id;
  const EU = (await db.get("SELECT id FROM regions WHERE code = 'EU'")).id;
  const org = (name, country, region) => db.insert('organisations', { name, kind: 'partner', country, parent_id: null, plan_id: null, status: 'active', created_at: now(), region_id: region });
  P.pA = await org('APV Partner A', 'IN', IN);
  P.pB = await org('APV Partner B', 'DE', EU);
  P.admin = await person('apv-admin@x.test', 'staff', ['admin']);
  P.l1 = await person('apv-l1@x.test', 'staff', ['l1_agent'], { regions: ['IN'] });
  P.auditor = await person('apv-audit@x.test', 'staff', ['auditor']);
  P.a = await person('apv-a@a.test', 'partner', ['partner_user'], { org: P.pA });
  P.aAdmin = await person('apv-aadmin@a.test', 'partner', ['partner_user', 'partner_admin'], { org: P.pA });
  P.b = await person('apv-b@b.test', 'partner', ['partner_user'], { org: P.pB });
  await new Promise((ok) => { server = made.app.listen(0, '127.0.0.1', ok); });
  base = `http://127.0.0.1:${server.address().port}`;
  S.config.baseUrl = base;
});

after(async () => {
  server?.close();
  await db.run("DELETE FROM webhook_deliveries WHERE webhook_id IN (SELECT id FROM webhooks WHERE name LIKE 'APV%')");
  await db.run("DELETE FROM webhooks WHERE name LIKE 'APV%'");
  await db.close();
  await rm(dir, { recursive: true, force: true });
});

// ---------------- the API ----------------

test('API keys: missing, malformed, unknown, revoked, expired and switched-off owners are refused', async () => {
  assert.equal((await call({}, 'GET', '/me')).json.error, 'key_missing');
  assert.equal((await call({ authorization: 'Bearer nonsense' }, 'GET', '/me')).status, 401);
  assert.equal((await call({ authorization: `Bearer ooa_unknown1_${'y'.repeat(25)}` }, 'GET', '/me')).json.error, 'key_invalid');
  const good = await key(P.a);
  const wrong = { authorization: good.h.authorization.replace(/_[^_]+$/, `_${'z'.repeat(25)}`) };
  assert.equal((await call(wrong, 'GET', '/me')).json.error, 'key_invalid', 'right prefix, wrong secret');
  const revoked = await key(P.a, [], { revoked_at: now() });
  assert.equal((await call(revoked.h, 'GET', '/me')).status, 401);
  const expired = await key(P.a, [], { expires_at: now(new Date(Date.now() - 60000)) });
  assert.equal((await call(expired.h, 'GET', '/me')).status, 401);
  const later = await key(P.a, [], { expires_at: now(new Date(Date.now() + 86400000)) });
  assert.equal((await call(later.h, 'GET', '/me')).status, 200);
  const gone = await person('apv-gone@a.test', 'partner', ['partner_user'], { org: P.pA });
  const gk = await key(gone);
  await db.run("UPDATE users SET status = 'disabled' WHERE id = ?", [gone.id]);
  assert.equal((await call(gk.h, 'GET', '/me')).json.error, 'key_owner_inactive');
  // the description needs no key
  const spec = await (await fetch(`${base}/api/v1/openapi.json`)).json();
  assert.equal(spec.openapi, '3.1.0');
  assert.ok(spec.paths['/tickets/{number}/replies']);
  // first use is remembered
  assert.ok((await db.get('SELECT last_used_at FROM api_keys WHERE id = ?', [good.id])).last_used_at === null);
  await call(good.h, 'GET', '/me');
  assert.ok((await db.get('SELECT last_used_at FROM api_keys WHERE id = ?', [good.id])).last_used_at);
});

test('API /me and /lists: the person, the key\'s permissions, list values', async () => {
  const k = await key(P.a, ['tickets.view']);
  const me = (await call(k.h, 'GET', '/me')).json;
  assert.equal(me.email, 'apv-a@a.test');
  assert.equal(me.organisation_id, P.pA);
  assert.deepEqual(Object.keys(me.permissions), ['tickets.view'], 'only the ticked permissions');
  assert.deepEqual(me.permissions['tickets.view'], ['partner']);
  const all = (await call((await key(P.a)).h, 'GET', '/me')).json;
  assert.ok(Object.keys(all.permissions).length > 1, 'no permissions ticked: everything the owner has');
  const st = (await call(k.h, 'GET', '/lists/statuses')).json;
  assert.deepEqual(st.find((s) => s.code === 'resolved'), { code: 'resolved', label: 'Resolved', category: 'resolved' });
  const pr = (await call(k.h, 'GET', '/lists/priorities')).json;
  assert.ok(pr.length && !('category' in pr[0]));
  assert.equal((await call(k.h, 'GET', '/lists/users')).status, 404);
});

test('API tickets: list with filters, one ticket with its messages, staff fields only for staff', async () => {
  const t1 = await createTicket(S, P.a, { subject: 'APV first', body: 'apv body', org_id: P.pA });
  const t2 = await createTicket(S, P.b, { subject: 'APV other partner', body: 'x', org_id: P.pB });
  await replyTicket(S, await ticket(t1.id), P.l1, { body: 'APV-INTERNAL', internal: true });
  await replyTicket(S, await ticket(t1.id), P.l1, { body: 'APV public answer', status: 'waiting_partner' });
  const ka = (await key(P.a, ['tickets.view'])).h;
  const list = (await call(ka, 'GET', '/tickets')).json;
  assert.equal(list.page, 1);
  assert.equal(list.more, false);
  const nums = list.tickets.map((t) => t.number);
  assert.ok(nums.includes(t1.number) && !nums.includes(t2.number));
  const row = list.tickets.find((t) => t.number === t1.number);
  assert.equal(row.status_label, 'Waiting on you');
  assert.ok(!('assignee_id' in row) && !('level' in row), 'partners get no staff fields');
  assert.match(row.url, new RegExp(`/tickets/${t1.number}$`));
  assert.match(row.created_at, /^\d{4}-\d{2}-\d{2}T/);
  const waiting = (await call(ka, 'GET', '/tickets?status_category=waiting')).json.tickets;
  assert.ok(waiting.every((t) => t.status_category === 'waiting') && waiting.some((t) => t.number === t1.number));
  assert.equal((await call(ka, 'GET', '/tickets?status_category=closed')).json.tickets.filter((t) => t.number === t1.number).length, 0);
  assert.equal((await call(ka, 'GET', '/tickets?updated_since=yesterday-ish')).status, 400);
  const future = new Date(Date.now() + 86400000).toISOString();
  assert.equal((await call(ka, 'GET', `/tickets?updated_since=${future}`)).json.tickets.length, 0);
  assert.equal((await call(ka, 'GET', '/tickets?page=50')).json.tickets.length, 0);

  const one = (await call(ka, 'GET', `/tickets/${t1.number.toLowerCase()}`)).json;
  assert.equal(one.number, t1.number);
  const bodies = one.messages.map((m) => m.body);
  assert.ok(bodies.includes('apv body') && bodies.includes('APV public answer') && !bodies.includes('APV-INTERNAL'));
  assert.equal(one.messages[0].kind, 'created');
  assert.equal((await call(ka, 'GET', `/tickets/${t2.number}`)).status, 404, 'another partner\'s ticket does not exist for the key');
  assert.equal((await call(ka, 'GET', '/tickets/IN-999999')).status, 404);
  const staff = (await call((await key(P.l1)).h, 'GET', `/tickets/${t1.number}`)).json;
  assert.ok(staff.messages.some((m) => m.body === 'APV-INTERNAL' && m.internal === true), 'staff see internal notes');
  assert.ok('assignee_id' in staff && staff.management_escalation === false);
});

test('API: raising, replying and changing tickets, each within the key\'s permissions', async () => {
  const ka = (await key(P.a, ['tickets.view', 'tickets.create', 'tickets.reply', 'tickets.close'])).h;
  let r = await call(ka, 'POST', '/tickets', { subject: 'APV from api', body: 'b', organisation_id: P.pA, custom: { apv: 1 }, product_area: 'runner' });
  assert.equal(r.status, 201);
  const num = r.json.number;
  const row = await db.get('SELECT * FROM tickets WHERE number = ?', [num]);
  assert.equal(row.source, 'api');
  r = await call(ka, 'POST', '/tickets', { subject: 'APV wrong org', body: 'b', organisation_id: P.pB });
  assert.equal(r.status, 400);
  assert.match(r.json.message, /may not raise/);
  r = await call(ka, 'POST', '/tickets', 'not json {');
  assert.equal(r.status, 400);
  assert.match(r.json.message, /not valid JSON/);
  assert.equal((await call((await key(P.auditor)).h, 'POST', '/tickets', { subject: 's', body: 'b', organisation_id: P.pA })).status, 403, 'the auditor cannot raise tickets');
  assert.equal((await call((await key(P.a, ['tickets.view'])).h, 'POST', '/tickets', { subject: 's', body: 'b' })).status, 403, 'tickets.create not ticked');

  r = await call(ka, 'POST', `/tickets/${num}/replies`, { body: 'APV reply by api' });
  assert.equal(r.status, 201);
  assert.match((await db.get("SELECT body FROM ticket_events WHERE ticket_id = ? AND body LIKE 'APV reply by api%'", [row.id])).body, /APV reply by api/);
  assert.equal((await call(ka, 'POST', `/tickets/${num}/replies`, { body: '' })).status, 400, 'an empty reply');
  assert.equal((await call(ka, 'POST', `/tickets/${num}/replies`, { body: 'secret', internal: true })).status, 400, 'partners write no internal notes');

  // a partner may resolve or reopen, nothing else, and may not change priority or assignment
  r = await call(ka, 'PATCH', `/tickets/${num}`, { status: 'waiting_partner' });
  assert.equal(r.status, 400);
  r = await call(ka, 'PATCH', `/tickets/${num}`, { status: 'nope' });
  assert.equal(r.status, 400);
  r = await call(ka, 'PATCH', `/tickets/${num}`, { status: 'resolved' });
  assert.equal(r.status, 200);
  assert.equal(r.json.status, 'resolved');
  assert.equal((await call(ka, 'PATCH', `/tickets/${num}`, { priority: 'low' })).status, 403);
  assert.equal((await call(ka, 'PATCH', `/tickets/${num}`, { assignee_id: P.l1.id })).status, 403);
  assert.equal((await call((await key(P.a, ['tickets.view'])).h, 'PATCH', `/tickets/${num}`, { status: 'open' })).status, 403, 'tickets.close not ticked');

  // staff change state, priority, team and assignee
  const ks = (await key(P.admin)).h;
  assert.equal((await call(ks, 'PATCH', `/tickets/${num}`, { priority: 'urgent-ish' })).status, 400);
  const team = (await db.get("SELECT id FROM teams WHERE name = 'India L2'")).id;
  r = await call(ks, 'PATCH', `/tickets/${num}`, { status: 'waiting_engineering', priority: 'low', team_id: team, assignee_id: P.l1.id });
  assert.equal(r.status, 200);
  assert.equal(r.json.status, 'waiting_engineering');
  assert.equal(r.json.priority, 'low');
  assert.equal(r.json.team_id, team);
  assert.equal(r.json.assignee_id, P.l1.id);
  r = await call(ks, 'PATCH', `/tickets/${num}`, { assignee_id: null });
  assert.equal(r.json.assignee_id, null);
  r = await call(ks, 'POST', `/tickets/${num}/replies`, { body: 'APV staff note', internal: true });
  assert.equal(r.status, 201);
  assert.equal(Number((await db.get("SELECT internal FROM ticket_events WHERE ticket_id = ? AND body = 'APV staff note'", [row.id])).internal), 1);
});

test('API keys page: make a key with chosen permissions, use it once shown, revoke it', async () => {
  const pa = await signedIn('apv-aadmin@a.test');
  const page = await pa.text('/me/api-keys');
  assert.match(page, /name="p_tickets.view" id="p_tickets.view" checked|name="p_tickets.view"[^>]*checked/);
  assert.match(page, /\/api\/v1\/openapi\.json/);
  let r = await pa.send('/me/api-keys', { name: '' }, '/me/api-keys');
  assert.match(r.page, /Give a name and tick at least one permission/);
  // making a key answers with the page itself (200), not a redirect
  const res = await pa.post('/me/api-keys', { name: 'APV tool', 'p_tickets.view': 'on', 'p_users.manage': 'on', p_not_mine: 'on', days: '0' }, '/me/api-keys');
  assert.equal(res.status, 200);
  const shown = (await res.text()).match(/ooa_[A-Za-z0-9]+_[\w-]+/)[0];
  const row = await db.get("SELECT * FROM api_keys WHERE user_id = ? AND name = 'APV tool' ORDER BY id DESC", [P.aAdmin.id]);
  assert.deepEqual(JSON.parse(row.perms).sort(), ['tickets.view', 'users.manage'], 'only permissions the person has');
  assert.equal(row.expires_at, null, '0 days: no end');
  const h = { authorization: `Bearer ${shown}` };
  assert.equal((await call(h, 'GET', '/me')).status, 200);
  await pa.post('/me/api-keys', { name: 'APV short', 'p_tickets.view': 'on', days: '30' }, '/me/api-keys');
  assert.ok((await db.get("SELECT expires_at FROM api_keys WHERE user_id = ? AND name = 'APV short'", [P.aAdmin.id])).expires_at);
  // someone else's key cannot be revoked through this person's page
  const other = await key(P.a);
  await pa.send(`/me/api-keys/${other.id}/revoke`, {}, '/me/api-keys');
  assert.equal((await db.get('SELECT revoked_at FROM api_keys WHERE id = ?', [other.id])).revoked_at, null);
  r = await pa.send(`/me/api-keys/${row.id}/revoke`, {}, '/me/api-keys');
  assert.match(r.page, /Key revoked/);
  assert.match(r.page, /Revoked/);
  assert.equal((await call(h, 'GET', '/me')).status, 401);
  assert.equal((await (await signedIn('apv-a@a.test')).go('/me/api-keys')).status, 403, 'a partner user makes no keys');
  assert.match(await pa.text('/me'), /href="\/me\/api-keys"/, 'linked from My account');
});

// ---------------- webhooks ----------------

test('webhook addresses: https only, no passwords, nothing private, must resolve', async () => {
  assert.match(await checkWebhookUrl('not a url'), /Not a web address/);
  assert.match(await checkWebhookUrl('ftp://8.8.8.8/x'), /https/);
  assert.match(await checkWebhookUrl('https://u:p@8.8.8.8/x'), /No user name/);
  for (const ip of ['10.1.2.3', '127.0.0.1', '0.0.0.0', '169.254.1.1', '172.20.0.1', '192.168.1.1', '100.64.0.1', '224.0.0.1', '[::1]', '[fd00::1]', '[fe80::1]', '[ff02::1]', '[::ffff:10.0.0.1]', '[::ffff:127.0.0.1]', '[::ffff:169.254.169.254]', '[::127.0.0.1]', '[64:ff9b::10.0.0.1]', '[::]']) {
    assert.match(await checkWebhookUrl(`https://${ip}/hook`), /private network/, ip);
  }
  for (const ip of ['8.8.8.8', '172.32.0.1', '[2001:4860:4860::8888]', '[::ffff:8.8.8.8]', '[64:ff9b::8.8.8.8]', '[2001:db8::ffff:a00:1]']) assert.equal(await checkWebhookUrl(`https://${ip}/hook`), null, ip);
  assert.match(await checkWebhookUrl('https://[fe80::1%25eth0]/hook'), /Not a web address/, 'an address with a zone is refused too');
  assert.match(await checkWebhookUrl('https://apv-does-not-exist.invalid/hook'), /does not resolve/);
  assert.equal(await checkWebhookUrl('http://127.0.0.1:9/hook', { allowHttp: true }), null, 'allowed on a test server');
});

test('webhooks: page, signed deliveries, retries on failure, dropped when off, deleted with the webhook', async () => {
  const got = [];
  let answer = 200;
  const hook = createServer((req, res) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => { got.push({ headers: req.headers, body: b }); res.writeHead(answer).end(); });
  });
  await new Promise((ok) => hook.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${hook.address().port}/hook`;
  const job = S.module('api').jobs.find((j) => j.name === 'webhooks');
  const admin = await signedIn('apv-admin@x.test');
  try {
    S.config.allowHttpWebhooks = false;
    let r = await admin.send('/admin/webhooks/new', { name: 'APV hook', url, active: 'on' }, '/admin/webhooks');
    assert.match(r.page, /Use an https address/, 'plain http refused on a real server');
    S.config.allowHttpWebhooks = true;
    r = await admin.send('/admin/webhooks/new', { name: 'APV hook', url, 'e_ticket.created': 'on', 'e_ticket.replied': 'on', active: 'on' }, '/admin/webhooks');
    assert.match(r.page, /Saved/);
    const h = await db.get("SELECT * FROM webhooks WHERE name = 'APV hook'");
    assert.deepEqual(JSON.parse(h.events), ['ticket.created', 'ticket.replied']);
    assert.ok(h.secret.length >= 20);
    assert.ok(r.page.includes(h.secret), 'the secret is shown to administrators');

    const t = await createTicket(S, P.a, { subject: 'APV hooked', body: 'x', org_id: P.pA });
    await replyTicket(S, await ticket(t.id), P.l1, { body: 'APV hidden', internal: true });
    await changeTicket(S, await ticket(t.id), P.l1, { priority: 'low' });
    const queued = await db.all('SELECT * FROM webhook_deliveries WHERE webhook_id = ? ORDER BY id', [h.id]);
    assert.deepEqual(queued.map((d) => d.event), ['ticket.created'], 'internal notes and events not chosen are not sent');
    await replyTicket(S, await ticket(t.id), P.l1, { body: 'APV public' });
    await job.run(S);
    assert.equal(got.length, 2);
    const first = got[0];
    assert.equal(first.headers['x-ooa-event'], 'ticket.created');
    assert.equal(first.headers['content-type'], 'application/json');
    const expect = createHmac('sha256', h.secret).update(`${first.headers['x-ooa-timestamp']}.${first.body}`).digest('hex');
    assert.equal(first.headers['x-ooa-signature'], `sha256=${expect}`, 'signed with the secret');
    const body = JSON.parse(first.body);
    assert.equal(body.ticket.number, t.number);
    assert.ok(!('ticketId' in body.data));
    assert.equal((await db.get('SELECT status FROM webhook_deliveries WHERE id = ?', [queued[0].id])).status, 'sent');

    // the receiver fails: the delivery waits and the failures add up; success resets them
    answer = 500;
    await replyTicket(S, await ticket(t.id), P.l1, { body: 'APV again' });
    await job.run(S);
    const failed = await db.get("SELECT * FROM webhook_deliveries WHERE webhook_id = ? AND status = 'queued'", [h.id]);
    assert.equal(failed.attempts, 1);
    assert.equal(failed.last_code, 500);
    assert.equal(failed.last_error, 'HTTP 500');
    assert.equal((await db.get('SELECT failures FROM webhooks WHERE id = ?', [h.id])).failures, 1);
    assert.match(await admin.text('/admin/webhooks'), /failures in a row: 1/);
    answer = 200;
    await db.run('UPDATE webhook_deliveries SET next_try_at = ? WHERE id = ?', [now(new Date(Date.now() - 1000)), failed.id]);
    await job.run(S);
    assert.equal((await db.get('SELECT status FROM webhook_deliveries WHERE id = ?', [failed.id])).status, 'sent');
    assert.equal((await db.get('SELECT failures FROM webhooks WHERE id = ?', [h.id])).failures, 0);
    // the eighth failed try gives up
    await db.run("UPDATE webhook_deliveries SET status = 'queued', attempts = 7, next_try_at = ? WHERE id = ?", [now(new Date(Date.now() - 1000)), failed.id]);
    answer = 503;
    await job.run(S);
    assert.equal((await db.get('SELECT status FROM webhook_deliveries WHERE id = ?', [failed.id])).status, 'failed');
    // an address that becomes refused, and a receiver that is gone
    S.config.allowHttpWebhooks = false;
    await db.run("UPDATE webhook_deliveries SET status = 'queued', attempts = 0, next_try_at = ? WHERE id = ?", [now(new Date(Date.now() - 1000)), failed.id]);
    await job.run(S);
    assert.equal((await db.get('SELECT last_error FROM webhook_deliveries WHERE id = ?', [failed.id])).last_error, 'Use an https address.');
    S.config.allowHttpWebhooks = true;
    await db.run("UPDATE webhooks SET url = 'http://127.0.0.1:9/closed' WHERE id = ?", [h.id]);
    await db.run("UPDATE webhook_deliveries SET status = 'queued', next_try_at = ? WHERE id = ?", [now(new Date(Date.now() - 1000)), failed.id]);
    await job.run(S);
    assert.ok((await db.get('SELECT last_error FROM webhook_deliveries WHERE id = ?', [failed.id])).last_error, 'a connection error is kept');

    // changed on the page and switched off: what is queued is dropped
    r = await admin.send(`/admin/webhooks/${h.id}`, { name: 'APV hook', url }, '/admin/webhooks');
    assert.equal(Number((await db.get('SELECT active FROM webhooks WHERE id = ?', [h.id])).active), 0);
    assert.equal(JSON.parse((await db.get('SELECT events FROM webhooks WHERE id = ?', [h.id])).events).length, 0);
    await db.run("UPDATE webhook_deliveries SET status = 'queued', next_try_at = ? WHERE id = ?", [now(new Date(Date.now() - 1000)), failed.id]);
    await job.run(S);
    assert.equal((await db.get('SELECT status FROM webhook_deliveries WHERE id = ?', [failed.id])).status, 'dropped');
    // old finished deliveries are cleaned up
    await db.run('UPDATE webhook_deliveries SET created_at = ? WHERE id = ?', [now(new Date(Date.now() - 31 * 86400000)), queued[0].id]);
    await job.run(S);
    assert.equal(await db.get('SELECT id FROM webhook_deliveries WHERE id = ?', [queued[0].id]), undefined);
    r = await admin.send(`/admin/webhooks/${h.id}`, { delete: '1' }, '/admin/webhooks');
    assert.match(r.page, /Deleted/);
    assert.equal(await db.get('SELECT id FROM webhooks WHERE id = ?', [h.id]), undefined);
    assert.equal((await db.all('SELECT id FROM webhook_deliveries WHERE webhook_id = ?', [h.id])).length, 0);
    assert.equal((await (await signedIn('apv-l1@x.test')).go('/admin/webhooks')).status, 403);
  } finally {
    S.config.allowHttpWebhooks = false;
    await new Promise((ok) => hook.close(ok));
  }
});

// ---------------- privacy ----------------

test('privacy: download my own data unless switched off; administrators find, export and remove people', async () => {
  const t = await createTicket(S, P.b, { subject: 'APV privacy', body: 'APV my words', org_id: P.pB });
  await db.insert('csat', { ticket_id: t.id, user_id: P.b.id, token_hash: `apv${'1'.repeat(61)}`, sent_at: now(), rating: 3, comment: 'APV comment', answered_at: now() });
  const b = await signedIn('apv-b@b.test');
  assert.match(await b.text('/me'), /Download my data/);
  const r = await b.go('/me/data');
  assert.match(r.headers.get('content-disposition'), new RegExp(`person-${P.b.id}\\.json`));
  const mine = await r.json();
  assert.equal(mine.person.email, 'apv-b@b.test');
  assert.equal(mine.person.password_hash, undefined, 'no password');
  assert.ok(mine.tickets_raised.some((x) => x.number === t.number));
  assert.ok(mine.messages.some((m) => m.body === 'APV my words'));
  assert.equal(mine.satisfaction_answers[0].comment, 'APV comment');
  assert.ok(mine.sessions.length >= 1 && mine.roles.some((x) => x.code === 'partner_user'));
  await S.settings.set('privacy.self_export', false);
  try {
    const off = await b.go('/me/data');
    assert.equal(off.headers.get('location'), '/me');
    assert.match(await b.text('/me'), /Ask an administrator for your data/);
  } finally { await S.settings.set('privacy.self_export', true); }
  assert.equal(await exportPerson(S, 99999999), null);

  const admin = await signedIn('apv-admin@x.test');
  const found = await admin.text('/admin/privacy?q=APV-B@');
  assert.match(found, /apv-b@b.test/);
  assert.match(found, /Type REMOVE to confirm/);
  assert.doesNotMatch(await admin.text('/admin/privacy?q=apv-admin'), /Type REMOVE to confirm/, 'nobody removes themselves');
  assert.match(await admin.text('/admin/privacy?q=nobody-at-all-apv'), /Nobody found/);
  const ex = await admin.go(`/admin/privacy/${P.b.id}/export`);
  assert.equal((await ex.json()).person.id, P.b.id);
  assert.ok(await db.get("SELECT id FROM audit_log WHERE action = 'privacy.export' AND user_id = ?", [P.admin.id]));
  const missing = await admin.go('/admin/privacy/99999999/export');
  assert.equal(missing.headers.get('location'), '/admin/privacy');
  assert.match(await admin.text('/admin/privacy'), /Not found/);

  let x = await admin.send(`/admin/privacy/${P.b.id}/remove`, { confirm: 'remove' }, `/admin/privacy?q=apv-b`);
  assert.match(x.page, /Type REMOVE to confirm/);
  x = await admin.send(`/admin/privacy/${P.admin.id}/remove`, { confirm: 'REMOVE' }, `/admin/privacy?q=apv-b`);
  assert.match(x.page, /Type REMOVE to confirm/, 'not oneself');
  const bk = await key(P.b);
  x = await admin.send(`/admin/privacy/${P.b.id}/remove`, { confirm: 'REMOVE', blank: 'on' }, `/admin/privacy?q=apv-b`);
  assert.match(x.page, /The person was removed/);
  const u = await db.get('SELECT * FROM users WHERE id = ?', [P.b.id]);
  assert.equal(u.email, `removed-${P.b.id}@invalid`);
  assert.equal(u.status, 'disabled');
  assert.equal(u.password_hash, null);
  assert.equal((await db.all('SELECT id FROM sessions WHERE user_id = ?', [P.b.id])).length, 0);
  assert.equal((await db.all('SELECT id FROM user_roles WHERE user_id = ?', [P.b.id])).length, 0);
  assert.ok((await db.get('SELECT revoked_at FROM api_keys WHERE id = ?', [bk.id])).revoked_at, 'API keys revoked');
  assert.equal((await db.get('SELECT comment FROM csat WHERE user_id = ?', [P.b.id])).comment, null);
  assert.match((await db.get("SELECT body FROM ticket_events WHERE ticket_id = ? AND kind = 'created'", [t.id])).body, /removed at the person's request/);
  assert.ok(await ticket(t.id), 'the ticket stays');
  assert.equal((await b.go('/tickets')).status, 303, 'signed out');
  assert.doesNotMatch(await admin.text('/admin/privacy?q=removed-'), new RegExp(`removed-${P.b.id}@`), 'removed people are not listed');
  assert.equal((await (await signedIn('apv-l1@x.test')).go('/admin/privacy')).status, 403);
});

test('keeping data: old attachments, old closed tickets, old audit entries, sent mail and old links go', async () => {
  const job = S.module('privacy').jobs.find((j) => j.name === 'retention');
  const a = await signedIn('apv-a@a.test');
  // a ticket with an attachment, closed long ago
  const t = await createTicket(S, P.a, { subject: 'APV old with file', body: 'x', org_id: P.pA });
  const fd = new FormData();
  fd.append('_csrf', await a.csrf(`/tickets/${t.number}`));
  fd.append('body', 'APV file');
  fd.append('files', new Blob([`apv unique ${Date.now()}`]), 'apv.log');
  assert.equal((await a.go(`/tickets/${t.number}/reply`, { method: 'POST', body: fd })).status, 303);
  const f = await db.get("SELECT f.* FROM ticket_files tf JOIN files f ON f.id = tf.file_id WHERE tf.ticket_id = ? AND f.name = 'apv.log'", [t.id]);
  const onDisk = path.join(dir, 'files', f.path);
  await access(onDisk);
  const long = now(new Date(Date.now() - 400 * 86400000));
  await db.run("UPDATE tickets SET status = 'closed', status_cat = 'closed', closed_at = ? WHERE id = ?", [long, t.id]);
  const t2 = await createTicket(S, P.a, { subject: 'APV old no file', body: 'x', org_id: P.pA });
  await db.run("UPDATE tickets SET status = 'closed', status_cat = 'closed', closed_at = ? WHERE id = ?", [long, t2.id]);
  const t3 = await createTicket(S, P.a, { subject: 'APV recent', body: 'x', org_id: P.pA });
  await db.insert('ticket_links', { ticket_id: t3.id, other_id: t2.id, kind: 'related', created_at: now() });
  await db.run("UPDATE tickets SET status = 'closed', status_cat = 'closed', closed_at = ? WHERE id = ?", [now(), t3.id]);
  const oldAudit = await db.insert('audit_log', { at: long, user_id: P.a.id, action: 'apv.old' });
  const oldMail = await db.insert('mail_outbox', { to_addr: 'apv@x.test', subject: 's', body: 'b', template: 'x', status: 'sent', attempts: 1, created_at: long, next_try_at: long });
  const queuedMail = await db.insert('mail_outbox', { to_addr: 'apv@x.test', subject: 's', body: 'b', template: 'x', status: 'queued', attempts: 0, created_at: long, next_try_at: long });
  const oldToken = await db.insert('email_tokens', { token_hash: sha256(`apv${Date.now()}`), user_id: P.a.id, purpose: 'reset', expires_at: long });

  const saved = { files: await S.settings.get('privacy.files_days'), tickets: await S.settings.get('privacy.tickets_days'), audit: await S.settings.get('privacy.audit_days') };
  try {
    await S.settings.set('privacy.files_days', 0);
    await S.settings.set('privacy.tickets_days', 0);
    await S.settings.set('privacy.audit_days', 0);
    await job.run(S);
    assert.ok(await ticket(t.id), '0 days: everything is kept');
    assert.ok(await db.get('SELECT id FROM audit_log WHERE id = ?', [oldAudit]));
    assert.equal(await db.get('SELECT id FROM mail_outbox WHERE id = ?', [oldMail]), undefined, 'sent mail older than 90 days always goes');
    assert.ok(await db.get('SELECT id FROM mail_outbox WHERE id = ?', [queuedMail]), 'unsent mail stays');
    assert.equal(await db.get('SELECT id FROM email_tokens WHERE id = ?', [oldToken]), undefined);

    await S.settings.set('privacy.files_days', 365);
    await job.run(S);
    assert.equal(await db.get('SELECT id FROM files WHERE id = ?', [f.id]), undefined, 'the attachment of the old ticket is gone');
    await assert.rejects(access(onDisk), 'and its file on disk');
    assert.ok(await ticket(t.id), 'the ticket itself stays');

    await S.settings.set('privacy.tickets_days', 365);
    await S.settings.set('privacy.audit_days', 365);
    await job.run(S);
    assert.equal(await ticket(t.id), undefined);
    assert.equal(await ticket(t2.id), undefined);
    assert.equal((await db.all('SELECT id FROM ticket_events WHERE ticket_id IN (?, ?)', [t.id, t2.id])).length, 0);
    assert.equal((await db.all('SELECT id FROM ticket_links WHERE other_id = ?', [t2.id])).length, 0);
    assert.ok(await ticket(t3.id), 'recently closed stays');
    assert.ok(await db.get("SELECT id FROM audit_log WHERE action = 'ticket.delete_by_retention' AND object_id = ?", [t.number]));
    assert.equal(await db.get('SELECT id FROM audit_log WHERE id = ?', [oldAudit]), undefined);
  } finally {
    await S.settings.set('privacy.files_days', saved.files);
    await S.settings.set('privacy.tickets_days', saved.tickets);
    await S.settings.set('privacy.audit_days', saved.audit);
  }
});
