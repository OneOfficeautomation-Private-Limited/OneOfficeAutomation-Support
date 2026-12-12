import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDb, now } from '@ooa-portals/portal-core/db.mjs';
import { createApp } from '@ooa-portals/portal-core/app.mjs';
import { modules } from '../src/modules/index.mjs';
import { hashPassword, sha256 } from '@ooa-portals/portal-core/auth.mjs';
import { loadAccess, can, scopeWhere } from '@ooa-portals/portal-core/rbac.mjs';
import { grantRoles } from '@ooa-portals/portal-core/modules/accounts.mjs';
import { createTicket, replyTicket, changeTicket, priorityOf } from '../src/modules/tickets.mjs';
import { escalate } from '../src/modules/escalation.mjs';
import { processMessage, stripQuoted } from '../src/modules/inbound.mjs';
import { parseDuration } from '../src/modules/sla.mjs';
import { parseHours } from '../src/modules/geo.mjs';
import { checkWebhookUrl } from '../src/modules/api.mjs';
import { rank } from '../src/modules/knowledge.mjs';

const quiet = { info() {}, warn() {}, error(m) { if (!/job /.test(m)) console.error(m); } };
let dir;
let S;
let db;
let server;
let base;
const PW = 'correct-horse-battery-9';
const P = {};

async function person(email, audience, roles, { org = null, regions = [], teams = [] } = {}) {
  const id = await db.insert('users', { email, name: email.split('@')[0], password_hash: await hashPassword(PW), status: 'active', audience, email_verified: 1, created_at: now(), org_id: org });
  await grantRoles(db, id, roles);
  for (const r of regions) await db.insert('user_regions', { user_id: id, region_id: (await db.get('SELECT id FROM regions WHERE code = ?', [r])).id });
  for (const t of teams) await db.insert('team_members', { team_id: (await db.get('SELECT id FROM teams WHERE name = ?', [t])).id, user_id: id, is_lead: 0, available: 1, active: 1, skills: [] });
  return fresh(id);
}
async function fresh(id) { const u = await db.get('SELECT * FROM users WHERE id = ?', [id]); u.access = await loadAccess(db, u); return u; }
const ticket = (id) => db.get('SELECT * FROM tickets WHERE id = ?', [id]);

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'ooa-support-'));
  // SQLite in memory by default; TEST_DB=mysql runs the same tests on an empty MySQL database (CI, as on the server).
  db = await createDb(process.env.TEST_DB === 'mysql'
    ? { dialect: 'mysql', host: process.env.DB_HOST ?? '127.0.0.1', port: Number(process.env.DB_PORT ?? 3306), user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME }
    : { dialect: 'sqlite' });
  const made = await createApp({ db, config: { site: { id: 'support', name: 'ONEOFFICEAUTOMATION support', cookie: 'ooa_support' }, baseUrl: 'http://127.0.0.1:1', dataDir: dir, docsUrl: '' }, modules, log: quiet });
  S = made.S;
  const reg = async (c) => (await db.get('SELECT id FROM regions WHERE code = ?', [c])).id;
  const premium = (await db.get("SELECT id FROM plans WHERE code = 'premium'")).id;
  const org = (name, kind, country, parent, plan) => db.insert('organisations', { name, kind, country, parent_id: parent, plan_id: plan, status: 'active', created_at: now(), region_id: null });
  P.pA = await org('Partner A', 'partner', 'IN', null, premium);
  P.cA = await org('Customer of A', 'customer', 'IN', P.pA, null);
  P.pB = await org('Partner B', 'partner', 'DE', null, null);
  await db.run('UPDATE organisations SET region_id = ? WHERE id IN (?, ?)', [await reg('IN'), P.pA, P.cA]);
  await db.run('UPDATE organisations SET region_id = ? WHERE id = ?', [await reg('EU'), P.pB]);
  P.a = await person('a@a.test', 'partner', ['partner_user'], { org: P.pA });
  P.b = await person('b@b.test', 'partner', ['partner_user'], { org: P.pB });
  P.cust = await person('c@c.test', 'customer', ['customer_user'], { org: P.cA });
  P.l1 = await person('l1@x.test', 'staff', ['l1_agent'], { regions: ['IN'], teams: ['India L1'] });
  P.l1b = await person('l1b@x.test', 'staff', ['l1_agent'], { regions: ['IN'], teams: ['India L1'] });
  P.l2 = await person('l2@x.test', 'staff', ['l2_engineer'], { regions: ['IN'], teams: ['India L2'] });
  P.eu = await person('eu@x.test', 'staff', ['l1_agent'], { regions: ['EU'], teams: ['Europe L1'] });
  P.admin = await person('admin@x.test', 'staff', ['admin']);
  await new Promise((ok) => { server = made.app.listen(0, '127.0.0.1', ok); });
  base = `http://127.0.0.1:${server.address().port}`;
  S.config.baseUrl = base;
});
after(async () => { server?.close(); await db.close(); await rm(dir, { recursive: true, force: true }); });

test('starting data: regions, plans, targets, teams, roles', async () => {
  assert.deepEqual((await db.all('SELECT code FROM regions ORDER BY sort')).map((r) => r.code), ['IN', 'US', 'EU']);
  assert.equal((await db.all('SELECT * FROM plans')).length, 3);
  const t = await db.get("SELECT s.minutes FROM sla_targets s JOIN plans p ON p.id = s.plan_id WHERE p.code = 'standard' AND s.priority = 'high' AND s.metric = 'first_response'");
  assert.equal(t.minutes, 540);
  const crit = await db.get("SELECT s.clock FROM sla_targets s JOIN plans p ON p.id = s.plan_id WHERE p.code = 'enterprise' AND s.priority = 'critical' AND s.metric = 'first_response'");
  assert.equal(crit.clock, '24x7');
  assert.ok(await db.get("SELECT id FROM roles WHERE code = 'l3_engineer'"));
});

test('priority from impact and urgency; critical only for production', async () => {
  assert.equal(await priorityOf(S, 'all', 'critical', 'production'), 'critical');
  assert.equal(await priorityOf(S, 'all', 'critical', 'test'), 'high');
  assert.equal(await priorityOf(S, 'one', 'low', 'production'), 'low');
});

test('a partner sees its own and its customers\' tickets, never another partner\'s', async () => {
  const ta = await createTicket(S, P.a, { subject: 'A for customer', body: 'x', org_id: P.cA, impact: 'many', urgency: 'high', environment: 'production' });
  const tb = await createTicket(S, P.b, { subject: 'B own', body: 'y', org_id: P.pB });
  assert.match(ta.number, /^IN-\d{6}$/);
  assert.match(tb.number, /^EU-\d{6}$/);
  assert.equal(ta.partner_org_id, P.pA);
  assert.ok(can(P.a, 'tickets.view', ta));
  assert.ok(!can(P.a, 'tickets.view', tb));
  assert.ok(!can(P.b, 'tickets.view', ta));
  assert.ok(can(P.cust, 'tickets.view', ta), 'the customer sees tickets of its company');
  const sc = scopeWhere(P.a, 'tickets.view');
  const seen = (await db.all(`SELECT number FROM tickets t WHERE ${sc.sql}`, sc.params)).map((r) => r.number);
  assert.ok(seen.includes(ta.number) && !seen.includes(tb.number));
  // staff by region
  assert.ok(can(P.l1, 'tickets.view', ta));
  assert.ok(!can(P.l1, 'tickets.view', tb));
  assert.ok(can(P.eu, 'tickets.view', tb));
  await assert.rejects(createTicket(S, P.a, { subject: 's', body: 'b', org_id: P.pB }), /may not raise/);
});

test('customers raise tickets only when allowed', async () => {
  await assert.rejects(createTicket(S, P.cust, { subject: 's', body: 'b', org_id: P.cA }), /partner raises/);
  await db.run('UPDATE organisations SET direct_tickets = 1 WHERE id = ?', [P.cA]);
  const t = await createTicket(S, P.cust, { subject: 'direct', body: 'b', org_id: P.cA });
  assert.equal(t.requester_id, P.cust.id);
  await db.run('UPDATE organisations SET direct_tickets = 0 WHERE id = ?', [P.cA]);
});

test('routing: first-level team of the region, least busy available person', async () => {
  await db.run('UPDATE team_members SET available = 0 WHERE user_id = ?', [P.l1b.id]);
  const t = await createTicket(S, P.a, { subject: 'route me', body: 'x', org_id: P.pA });
  const r = await ticket(t.id);
  assert.equal((await db.get('SELECT name FROM teams WHERE id = ?', [r.team_id])).name, 'India L1');
  assert.equal(r.assignee_id, P.l1.id, 'the person who is away gets nothing');
  await db.run('UPDATE team_members SET available = 1 WHERE user_id = ?', [P.l1b.id]);
  const t2 = await ticket((await createTicket(S, P.a, { subject: 'route me too', body: 'x', org_id: P.pA })).id);
  assert.equal(t2.assignee_id, P.l1b.id, 'the less busy person gets the next one');
});

test('targets: first response from the plan, met by a support reply, paused while waiting', async () => {
  const t = await createTicket(S, P.a, { subject: 'sla', body: 'x', org_id: P.pA, impact: 'many', urgency: 'high', environment: 'production' });
  assert.equal(t.priority, 'high');
  const fr = await db.get("SELECT * FROM ticket_sla WHERE ticket_id = ? AND metric = 'first_response'", [t.id]);
  assert.equal(fr.target_min, 240, 'premium high = 4 h');
  assert.ok(fr.due_at);
  await replyTicket(S, await ticket(t.id), P.l1, { body: 'Please send the log.', status: 'waiting_partner' });
  const met = await db.get("SELECT * FROM ticket_sla WHERE ticket_id = ? AND metric = 'first_response'", [t.id]);
  assert.ok(met.met_at);
  const after1 = await ticket(t.id);
  assert.equal(after1.status_cat, 'waiting');
  assert.ok(after1.first_response_at);
  // the partner answers: the ticket opens again and the next response clock runs
  await replyTicket(S, after1, P.a, { body: 'Here it is.' });
  assert.equal((await ticket(t.id)).status_cat, 'open');
  const next = await db.get("SELECT * FROM ticket_sla WHERE ticket_id = ? AND metric = 'next_response' AND active = 1", [t.id]);
  assert.ok(next && !next.met_at && next.due_at);
  // waiting pauses the running clocks
  await changeTicket(S, await ticket(t.id), P.l1, { status: 'waiting_partner' });
  const paused = await db.get("SELECT * FROM ticket_sla WHERE ticket_id = ? AND metric = 'next_response' AND active = 1", [t.id]);
  assert.ok(paused.paused_at && !paused.due_at);
  await changeTicket(S, await ticket(t.id), P.l1, { status: 'open' });
  const resumed = await db.get("SELECT * FROM ticket_sla WHERE ticket_id = ? AND metric = 'next_response' AND active = 1", [t.id]);
  assert.ok(!resumed.paused_at && resumed.due_at);
});

test('a missed target is found by the job and written to the ticket', async () => {
  const t = await createTicket(S, P.a, { subject: 'late', body: 'x', org_id: P.pA });
  await db.run("UPDATE ticket_sla SET due_at = ? WHERE ticket_id = ? AND metric = 'first_response'", [now(new Date(Date.now() - 60000)), t.id]);
  await S.runJobsOnce();
  const r = await db.get("SELECT breached_at FROM ticket_sla WHERE ticket_id = ? AND metric = 'first_response'", [t.id]);
  assert.ok(r.breached_at);
  assert.ok(await db.get("SELECT id FROM ticket_events WHERE ticket_id = ? AND kind = 'sla'", [t.id]));
});

test('escalation moves the ticket to the next level and records why', async () => {
  const t = await ticket((await createTicket(S, P.a, { subject: 'deep', body: 'x', org_id: P.pA })).id);
  const up = await escalate(S, t, P.l1, { reason: 'expertise', steps: 'Restarted the Runner; same error.' });
  assert.equal(up.level, 'L2');
  assert.equal((await db.get('SELECT name FROM teams WHERE id = ?', [up.team_id])).name, 'India L2');
  assert.equal(up.assignee_id, P.l2.id);
  const ev = await db.get("SELECT * FROM ticket_events WHERE ticket_id = ? AND kind = 'escalate'", [t.id]);
  assert.equal(ev.body, 'Restarted the Runner; same error.');
  assert.equal(Number(ev.internal), 1);
  const down = await escalate(S, up, P.l2, { down: true, reason: 'returned' });
  assert.equal(down.level, 'L1');
});

test('reply by e-mail: the tag finds the ticket, quotes are dropped, strangers and robots are ignored', async () => {
  const t = await createTicket(S, P.a, { subject: 'mail', body: 'x', org_id: P.pA });
  assert.equal(stripQuoted('New text\n\nOn Mon, 1 Dec 2026 at 10:00 Support <s@x> wrote:\n> old'), 'New text');
  const r1 = await processMessage(S, { messageId: '<1@m>', from: 'a@a.test', subject: `Re: [#${t.number}] mail`, text: 'Log attached.\n> quoted', attachments: [{ filename: 'run.log', contentType: 'text/plain', content: Buffer.from('log line') }] });
  assert.equal(r1, `reply ${t.number}`);
  const ev = await db.get("SELECT * FROM ticket_events WHERE ticket_id = ? AND kind = 'reply' ORDER BY id DESC", [t.id]);
  assert.equal(ev.body, 'Log attached.');
  assert.ok(await db.get('SELECT id FROM ticket_files WHERE event_id = ?', [ev.id]));
  assert.equal(await processMessage(S, { messageId: '<1@m>', from: 'a@a.test', subject: `[#${t.number}]`, text: 'again' }), 'seen');
  assert.equal(await processMessage(S, { messageId: '<2@m>', from: 'b@b.test', subject: `[#${t.number}]`, text: 'not mine' }), 'no access');
  assert.equal(await processMessage(S, { messageId: '<3@m>', from: 'x@nowhere.test', subject: `[#${t.number}]`, text: '?' }), 'unknown sender');
  assert.equal(await processMessage(S, { messageId: '<4@m>', from: 'a@a.test', subject: 'Out of office', text: '-', autoSubmitted: 'auto-replied' }), 'automatic');
});

test('notices are queued with the ticket number in the subject; internal notes reach staff only', async () => {
  const t = await createTicket(S, P.a, { subject: 'notice', body: 'x', org_id: P.pA });
  const receipt = await db.get("SELECT * FROM mail_outbox WHERE ticket_id = ? AND template = 'ticket.created'", [t.id]);
  assert.equal(receipt.to_addr, 'a@a.test');
  assert.match(receipt.subject, new RegExp(`\\[#${t.number}\\]`));
  await replyTicket(S, await ticket(t.id), P.l1, { body: 'secret', internal: true });
  const notes = await db.all("SELECT to_addr FROM mail_outbox WHERE ticket_id = ? AND template = 'ticket.note'", [t.id]);
  assert.ok(notes.every((n) => n.to_addr !== 'a@a.test'));
  await assert.rejects(replyTicket(S, await ticket(t.id), P.a, { body: 'x', internal: true }), /internal/);
});

test('small parsers: durations, working hours, webhook addresses, article ranking', async () => {
  assert.equal(parseDuration('4h'), 240);
  assert.equal(parseDuration('1d 2h'), 660);
  assert.equal(parseDuration('30min'), 30);
  assert.equal(parseDuration(''), 0);
  assert.equal(parseDuration('soon'), null);
  assert.deepEqual(parseHours('09:00-13:00, 14:00-18:00'), [['09:00', '13:00'], ['14:00', '18:00']]);
  assert.deepEqual(parseHours('closed'), []);
  assert.equal(parseHours('18:00-09:00'), null);
  assert.match(await checkWebhookUrl('http://example.com/x'), /https/);
  assert.match(await checkWebhookUrl('https://127.0.0.1/x'), /private/);
  assert.match(await checkWebhookUrl('https://[::1]/x'), /private/);
  const pages = [{ t: 'Open workbook', u: '/a', d: 'Opens an Excel file', words: 'open workbook opens an excel file' }, { t: 'Send mail', u: '/b', d: '', words: 'send mail' }];
  assert.equal(rank(pages, 'Excel workbook will not open')[0].u, '/a');
});

// ---------- over HTTP ----------
function cookieJar() {
  let cookie = '';
  return {
    async go(p, opts = {}) {
      const r = await fetch(base + p, { redirect: 'manual', ...opts, headers: { ...(opts.headers ?? {}), ...(cookie ? { cookie } : {}) } });
      const set = r.headers.getSetCookie?.() ?? [];
      for (const c of set) if (c.startsWith('ooa_support=')) cookie = c.split(';')[0];
      return r;
    },
    async csrf(p) { const h = await (await this.go(p)).text(); return h.match(/name="_csrf" value="([^"]+)"/)?.[1]; },
    async post(p, fields, from = p) {
      const _csrf = await this.csrf(from);
      return this.go(p, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf, ...fields }) });
    },
  };
}
async function signedIn(email) {
  const j = cookieJar();
  const r = await j.post('/signin', { email, password: PW });
  assert.equal(r.status, 303);
  assert.equal(r.headers.get('location'), '/');
  return j;
}

test('sign-in: wrong password refused; forms without the CSRF token refused', async () => {
  const j = cookieJar();
  const bad = await j.post('/signin', { email: 'a@a.test', password: 'wrong-password-123' });
  assert.match(bad.headers.get('location'), /^\/signin/);
  const r = await j.go('/signin', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'email=a@a.test&password=x' });
  assert.equal(r.status, 403);
});

test('pages: a partner cannot open another partner\'s ticket; staff see internal notes, partners do not', async () => {
  const ta = await createTicket(S, P.a, { subject: 'visible to A', body: 'x', org_id: P.pA });
  const tb = await createTicket(S, P.b, { subject: 'only B', body: 'y', org_id: P.pB });
  await replyTicket(S, await ticket(ta.id), P.l1, { body: 'INTERNAL-NOTE-TEXT', internal: true });
  const a = await signedIn('a@a.test');
  assert.equal((await a.go(`/tickets/${tb.number}`)).status, 403);
  const page = await (await a.go(`/tickets/${ta.number}`)).text();
  assert.ok(page.includes('visible to A') && !page.includes('INTERNAL-NOTE-TEXT'));
  const list = await (await a.go('/tickets?view=all')).text();
  assert.ok(list.includes(ta.number) && !list.includes(tb.number));
  const staff = await signedIn('l1@x.test');
  assert.ok((await (await staff.go(`/tickets/${ta.number}`)).text()).includes('INTERNAL-NOTE-TEXT'));
  assert.equal((await staff.go(`/tickets/${tb.number}`)).status, 403, 'India L1 does not see Europe');
  assert.equal((await a.go('/admin/settings')).status, 403);
});

test('uploads: allowed kinds are kept and downloadable by viewers only; other kinds refused', async () => {
  const t = await createTicket(S, P.a, { subject: 'files', body: 'x', org_id: P.pA });
  const a = await signedIn('a@a.test');
  const _csrf = await a.csrf(`/tickets/${t.number}`);
  const fd = new FormData();
  fd.append('_csrf', _csrf);
  fd.append('body', 'two files');
  fd.append('files', new Blob(['hello log']), 'run.log');
  fd.append('files', new Blob(['MZ']), 'tool.exe');
  const r = await a.go(`/tickets/${t.number}/reply`, { method: 'POST', body: fd });
  assert.equal(r.status, 303);
  const f = await db.get("SELECT f.* FROM ticket_files tf JOIN files f ON f.id = tf.file_id WHERE tf.ticket_id = ? AND f.name = 'run.log'", [t.id]);
  assert.ok(f, 'the log is kept');
  assert.equal(f.sha256, sha256('hello log'));
  assert.ok(!(await db.get("SELECT id FROM files WHERE name = 'tool.exe'")), 'the program is refused');
  const dl = await a.go(`/tickets/${t.number}/files/${f.id}`);
  assert.equal(dl.status, 200);
  assert.match(dl.headers.get('content-disposition'), /attachment/);
  assert.equal(await dl.text(), 'hello log');
  const b = await signedIn('b@b.test');
  assert.equal((await b.go(`/tickets/${t.number}/files/${f.id}`)).status, 403);
  // without the token the upload is refused
  const fd2 = new FormData();
  fd2.append('body', 'no token');
  fd2.append('files', new Blob(['x']), 'a.txt');
  await a.go(`/tickets/${t.number}/reply`, { method: 'POST', body: fd2 });
  assert.ok(!(await db.get("SELECT id FROM ticket_events WHERE body = 'no token'")));
});

test('API: a key sees only what its owner may see, and only with the ticked permissions', async () => {
  const mk = async (u, perms) => {
    const secret = 'S'.repeat(30);
    const prefix = `k${u.id}${perms.length}xxxxxx`.slice(0, 10);
    await db.insert('api_keys', { name: 't', prefix, key_hash: sha256(secret), user_id: u.id, perms, created_at: now() });
    return { authorization: `Bearer ooa_${prefix}_${secret}` };
  };
  const ka = await mk(P.a, ['tickets.view', 'tickets.create']);
  const list = await (await fetch(`${base}/api/v1/tickets`, { headers: ka })).json();
  assert.ok(list.tickets.length > 0);
  assert.ok(list.tickets.every((t) => [P.pA, P.cA].includes(t.organisation_id)));
  const made = await fetch(`${base}/api/v1/tickets`, { method: 'POST', headers: { ...ka, 'content-type': 'application/json' }, body: JSON.stringify({ subject: 'from api', body: 'b', organisation_id: P.pA }) });
  assert.equal(made.status, 201);
  const num = (await made.json()).number;
  const reply = await fetch(`${base}/api/v1/tickets/${num}/replies`, { method: 'POST', headers: { ...ka, 'content-type': 'application/json' }, body: JSON.stringify({ body: 'x' }) });
  assert.equal(reply.status, 403, 'tickets.reply was not ticked');
  const kb = await mk(P.b, ['tickets.view']);
  assert.equal((await fetch(`${base}/api/v1/tickets/${num}`, { headers: kb })).status, 404);
  assert.equal((await fetch(`${base}/api/v1/tickets`, { headers: { authorization: 'Bearer ooa_nope1234_xxxxxxxxxxxxxxxxxxxxxxxxx' } })).status, 401);
});

test('modules switch off and on; a needed module cannot be switched off', async () => {
  await assert.rejects(S.setModule('routing', false), /need this part/);
  await S.setModule('csat', false);
  assert.ok(!S.enabled.has('csat'));
  assert.equal((await fetch(`${base}/csat/${'x'.repeat(30)}`)).status, 404);
  await S.setModule('csat', true);
  await assert.rejects(S.setModule('tickets', false), /cannot be switched off/);
});

test('privacy: export has no password; removing a person keeps the tickets', async () => {
  const u = await person('gone@a.test', 'partner', ['partner_user'], { org: P.pA });
  const t = await createTicket(S, u, { subject: 'mine', body: 'personal text', org_id: P.pA });
  const { exportPerson, anonymise } = await import('../src/modules/privacy.mjs');
  const data = await exportPerson(S, u.id);
  assert.equal(data.person.password_hash, undefined);
  assert.equal(data.tickets_raised[0].number, t.number);
  await anonymise(S, u.id, { blankMessages: true });
  const after2 = await db.get('SELECT * FROM users WHERE id = ?', [u.id]);
  assert.equal(after2.email, `removed-${u.id}@invalid`);
  assert.ok(await ticket(t.id));
  assert.match((await db.get("SELECT body FROM ticket_events WHERE ticket_id = ? AND kind = 'created'", [t.id])).body, /removed/);
});

test('help centre: public for visitors, with the plans and targets from the database; signed-in people go to their tickets', async () => {
  const home = await fetch(`${base}/`, { redirect: 'manual' });
  assert.equal(home.status, 200, 'no sign-in needed');
  const h = await home.text();
  assert.match(h, /How can we help\?/);
  assert.match(h, /class="of-rail"/, 'the shared frame');
  assert.match(h, /class="of-signin" href="\/signin"/);
  assert.doesNotMatch(h, /Browse by topic/, 'no documentation topics: no links to another portal');
  // the only links to other portals are in More sites (the frame's grid menu)
  assert.doesNotMatch(h.replace(/<details class="of-pop of-sites">[\s\S]*?<\/details>/, ''), /href="https:\/\/(docs|downloads|store|partners|licenses)\./, 'no links to another portal outside More sites');
  assert.match(h, /class="of-pop of-sites"/, 'More sites');
  assert.match(h, /Plans and response times/);
  assert.match(h, /Premium/);
  assert.match(h, /1 working day/, 'Standard, high: 540 working minutes');
  assert.doesNotMatch(h, /style=/, 'no inline styles (the CSP refuses them)');
  assert.match(home.headers.get('content-security-policy'), /style-src 'self'/);
  // the numbers come from the targets set under Setup
  await db.run("UPDATE sla_targets SET minutes = 90 WHERE metric = 'first_response' AND priority = 'critical' AND plan_id = (SELECT id FROM plans WHERE code = 'standard')");
  assert.match(await (await fetch(`${base}/help`)).text(), /90 minutes/);
  // no targets: no block
  await S.setModule('sla', false);
  assert.doesNotMatch(await (await fetch(`${base}/help`)).text(), /Plans and response times/);
  await S.setModule('sla', true);
  // the documentation search is off with the links to the docs site (DOCS_LINKS=on brings it back)
  const s = await fetch(`${base}/help/search?q=schedule`, { redirect: 'manual' });
  assert.equal(s.headers.get('location'), '/help');
  // signed in: on to the tickets; the help centre stays open at /help
  const a = await signedIn('a@a.test');
  const r = await a.go('/');
  assert.equal(r.status, 303);
  assert.equal(r.headers.get('location'), '/tickets');
  const hp = await (await a.go('/help')).text();
  assert.match(hp, /My tickets/);
  assert.match(hp, /class="of-user"/);
  assert.equal((await a.go('/kb?q=x')).headers.get('location'), '/help/search?q=x', 'old links keep working');
});

test('brand: logo, fonts and icons served beside brand.css with their types; no folder listing', async () => {
  const css = await fetch(`${base}/static/brand.css`);
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /text\/css/);
  assert.match(await css.text(), /url\("brand\/fonts\/inter-latin-wght-normal\.woff2"\)/);
  const logo = await fetch(`${base}/static/brand/logo.svg`);
  assert.equal(logo.status, 200);
  assert.match(logo.headers.get('content-type'), /image\/svg\+xml/);
  assert.match(logo.headers.get('cache-control'), /max-age=86400/);
  const font = await fetch(`${base}/static/brand/fonts/inter-latin-wght-normal.woff2`);
  assert.equal(font.status, 200);
  assert.match(font.headers.get('content-type'), /font\/woff2/);
  assert.match((await fetch(`${base}/static/brand/apple-touch-icon.png`)).headers.get('content-type'), /image\/png/);
  assert.equal((await fetch(`${base}/static/brand/fonts/`, { redirect: 'manual' })).status, 404);
  assert.equal((await fetch(`${base}/static/brand/fonts`, { redirect: 'manual' })).status, 404);
  assert.equal((await fetch(`${base}/static/brand/../../src/app.mjs`, { redirect: 'manual' })).status, 404);
  assert.equal((await fetch(`${base}/favicon.ico`, { redirect: 'manual' })).headers.get('location'), '/static/brand/favicon.svg');
  // screenshots appear only when their file exists at start-up
  const home = await (await fetch(`${base}/`)).text();
  assert.equal(home.includes('/static/brand/shots/console-overview.png'), S.shots.has('console-overview.png'));
  assert.ok(!home.includes('/static/brand/shots/documents.png'), 'a missing picture is left out');
  if (S.shots.has('console-overview.png')) assert.match((await fetch(`${base}/static/brand/shots/console-overview.png`)).headers.get('content-type'), /image\/png/);
});

test('the access part: Who has access in the page kit for administrators; it can be switched off', async () => {
  const adm = await signedIn('admin@x.test');
  const r = await adm.go('/admin/access');
  assert.equal(r.status, 200);
  const h = await r.text();
  assert.match(h, /class="ok-page-kit"/);
  assert.match(h, /Who has access/);
  assert.match(h, /l1@x\.test/);
  assert.match(h, /Staff/, 'L1 agent is under the shared role Staff');
  assert.match(h, /Portal admin/);
  assert.doesNotMatch(h, /style=/);
  assert.equal((await adm.go('/admin/permissions')).status, 200);
  const a = await signedIn('a@a.test');
  assert.equal((await a.go('/admin/access')).status, 403, 'partners may not see it');
  await S.setModule('access', false);
  assert.equal((await adm.go('/admin/access')).status, 404);
  await S.setModule('access', true);
});

test('tickets list in the page kit: filters in the address, numbering on page 2, chips, queues, scope kept', async () => {
  for (let i = 0; i < 30; i++) await createTicket(S, P.a, { subject: `kit list ${String(i).padStart(2, '0')}`, body: 'x', org_id: i % 2 ? P.cA : P.pA, impact: 'one', urgency: 'low' });
  await createTicket(S, P.b, { subject: 'kit list other partner', body: 'y', org_id: P.pB });
  const a = await signedIn('a@a.test');
  const h1 = await (await a.go('/tickets?view=all&q=kit+list&per=25')).text();
  assert.match(h1, /class="ok-page-kit"/);
  assert.match(h1, /<td class="ok-num">1<\/td>/);
  assert.doesNotMatch(h1, /kit list other partner/, 'scope kept: never another partner\'s ticket');
  assert.match(h1, /<input type="hidden" name="view" value="all">/, 'the queue stays when the search form is sent');
  assert.match(h1, /href="\/tickets\?view=all&amp;q=kit\+list&amp;per=25&amp;page=2"/, 'page 2 link keeps the filters');
  assert.match(h1, /Showing 1–25 of 30/);
  assert.match(h1, /Queues/);
  assert.match(h1, /name="org"/, 'a partner sees several companies: the company filter');
  assert.doesNotMatch(h1, /style=|<script>/, 'no inline style or script');
  const h2 = await (await a.go('/tickets?view=all&q=kit+list&per=25&page=2')).text();
  assert.match(h2, /<td class="ok-num">26<\/td>/, 'numbering goes on on page 2');
  assert.doesNotMatch(h2, /<td class="ok-num">1<\/td>/);
  // a filter in the address, shown as a chip that removes it
  const h3 = await (await a.go(`/tickets?view=all&q=kit+list&org=${P.cA}`)).text();
  assert.match(h3, /Showing 1–15 of 15/);
  assert.match(h3, /class="ok-chip">Company: Customer of A<a href="\/tickets\?view=all&amp;q=kit\+list"/);
  // a value the person may not choose is ignored
  const h4 = await (await a.go(`/tickets?view=all&q=kit+list&priority=nonsense`)).text();
  assert.match(h4, /of 30/);
  // sort by number of the newest first
  const h5 = await (await a.go('/tickets?view=all&q=kit+list&sort=created')).text();
  assert.ok(h5.indexOf('kit list 29') < h5.indexOf('kit list 28'));
  // staff: the team filter, the queues, and the CSV link for those with reports
  const adm = await signedIn('admin@x.test');
  const s = await (await adm.go('/tickets?view=all&q=kit+list')).text();
  assert.match(s, /name="team"/);
  assert.match(s, /Not assigned/);
  assert.match(s, /href="\/reports\/tickets\.csv\?view=all&amp;q=kit\+list"/);
  assert.match(s, /kit list other partner/);
});

test('the menu has an icon on every entry, so the folded rail can be read', async () => {
  const adm = await signedIn('admin@x.test');
  const h = await (await adm.go('/tickets')).text();
  const tree = h.slice(h.indexOf('<nav class="of-tree"'), h.indexOf('</nav>', h.indexOf('<nav class="of-tree"')));
  const items = tree.match(/<a class="of-item"[\s\S]*?<\/a>/g) ?? [];
  assert.ok(items.length >= 5);
  for (const it of items.filter((x) => !/href="\/admin"/.test(x))) assert.match(it, /<svg class="of-ico"[^>]*>\s*<[a-z]/, `icon for ${it.slice(0, 80)}`);
});
