// Reply by e-mail (which messages become replies or tickets, attachments, automatic mail) and response targets
// (clocks started, paused, met, restarted; warnings and breaches; the targets page). The targets use a plan of this
// file with around-the-clock targets so the times do not depend on the hour the tests run. The plan, and the targets
// page's changes, are undone at the end so the shared MySQL test database keeps its starting targets.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDb, now } from '@ooa-portals/portal-core/db.mjs';
import { createApp } from '@ooa-portals/portal-core/app.mjs';
import { hashPassword } from '@ooa-portals/portal-core/auth.mjs';
import { loadAccess } from '@ooa-portals/portal-core/rbac.mjs';
import { grantRoles } from '@ooa-portals/portal-core/modules/accounts.mjs';
import { modules } from '../src/modules/index.mjs';
import { createTicket, replyTicket, changeTicket } from '../src/modules/tickets.mjs';
import { processMessage, stripQuoted } from '../src/modules/inbound.mjs';
import { clocks, startClocks, parseDuration } from '../src/modules/sla.mjs';

const quiet = { info() {}, warn() {}, error(m) { if (!/job /.test(m)) console.error(m); } };
const PW = 'correct-horse-battery-9';
let dir;
let S;
let db;
let server;
let base;
const P = {};
let ipSeq = 0;
let msgSeq = 0;
let savedTargets;

async function person(email, audience, roles, { org = null, regions = [] } = {}) {
  const id = await db.insert('users', { email, name: email.split('@')[0], password_hash: await hashPassword(PW), status: 'active', audience, email_verified: 1, created_at: now(), org_id: org });
  await grantRoles(db, id, roles);
  for (const r of regions) await db.insert('user_regions', { user_id: id, region_id: (await db.get('SELECT id FROM regions WHERE code = ?', [r])).id });
  const u = await db.get('SELECT * FROM users WHERE id = ?', [id]);
  u.access = await loadAccess(db, u);
  return u;
}
const ticket = (id) => db.get('SELECT * FROM tickets WHERE id = ?', [id]);
const raise = async (input = {}) => ticket((await createTicket(S, P.a, { subject: 'ISL ticket', body: 'x', org_id: P.pA, ...input })).id);
const sla = (t, metric) => db.get('SELECT * FROM ticket_sla WHERE ticket_id = ? AND metric = ? AND active = 1', [t.id, metric]);
const mail = (extra) => ({ messageId: `<isl-${++msgSeq}@mail.test>`, from: 'isl-a@a.test', subject: 'Hello', text: 'Body', date: new Date().toISOString(), ...extra });
const minutesAgo = (n) => now(new Date(Date.now() - n * 60000));

function browser() {
  let cookie = '';
  const ip = `10.4.${Math.floor(++ipSeq / 250)}.${ipSeq % 250 + 1}`;
  return {
    async go(p, opts = {}) {
      const r = await fetch(base + p, { redirect: 'manual', ...opts, headers: { 'x-forwarded-for': ip, ...(opts.headers ?? {}), ...(cookie ? { cookie } : {}) } });
      for (const c of r.headers.getSetCookie?.() ?? []) if (c.startsWith('ooa_support=')) cookie = c.split(';')[0];
      return r;
    },
    async text(p) { return (await this.go(p)).text(); },
    async csrf(p) { return (await this.text(p)).match(/name="_csrf" value="([^"]+)"/)?.[1]; },
    async send(p, fields, from = p) {
      const _csrf = await this.csrf(from);
      const r = await this.go(p, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf, ...fields }) });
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
  const _csrf = await b.csrf('/signin');
  const r = await b.go('/signin', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf, email, password: PW }) });
  assert.equal(r.headers.get('location'), '/', `${email} signs in`);
  sessions.set(email, b);
  return b;
}

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'ooa-support-isl-'));
  db = await createDb(process.env.TEST_DB === 'mysql'
    ? { dialect: 'mysql', host: process.env.DB_HOST ?? '127.0.0.1', port: Number(process.env.DB_PORT ?? 3306), user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME }
    : { dialect: 'sqlite' });
  const made = await createApp({ db, config: { site: { id: 'support', name: 'ONEOFFICEAUTOMATION support', cookie: 'ooa_support' }, baseUrl: 'http://127.0.0.1:1', dataDir: dir, docsUrl: '', mailFrom: 'Support <isl-support@x.test>' }, modules, log: quiet });
  S = made.S;
  savedTargets = await db.all('SELECT plan_id, priority, metric, minutes, clock FROM sla_targets');
  // a plan of its own: around the clock, first response 60 min (normal) / 30 min (high), next response 60, resolution 600
  P.plan = await db.insert('plans', { code: 'isl-plan', name: 'ISL plan', active: 1, sort: 900 });
  for (const [priority, metric, minutes] of [['normal', 'first_response', 60], ['high', 'first_response', 30], ['normal', 'next_response', 60], ['high', 'next_response', 60], ['normal', 'resolution', 600], ['high', 'resolution', 600]]) {
    await db.insert('sla_targets', { plan_id: P.plan, priority, metric, minutes, clock: '24x7' });
  }
  const IN = (await db.get("SELECT id FROM regions WHERE code = 'IN'")).id;
  const org = (name, kind, planId, parent = null) => db.insert('organisations', { name, kind, country: 'IN', parent_id: parent, plan_id: planId, status: 'active', created_at: now(), region_id: IN });
  P.pA = await org('ISL Partner', 'partner', P.plan);
  P.cA = await org('ISL Customer', 'customer', null, P.pA);
  P.pB = await org('ISL Other Partner', 'partner', null);
  await db.run('UPDATE organisations SET region_id = (SELECT id FROM regions WHERE code = ?) WHERE id = ?', ['EU', P.pB]);
  P.admin = await person('isl-admin@x.test', 'staff', ['admin']);
  P.l1 = await person('isl-l1@x.test', 'staff', ['l1_agent'], { regions: ['IN'] });
  P.a = await person('isl-a@a.test', 'partner', ['partner_user'], { org: P.pA });
  P.b = await person('isl-b@b.test', 'partner', ['partner_user'], { org: P.pB });
  P.cust = await person('isl-c@c.test', 'customer', ['customer_user'], { org: P.cA });
  await new Promise((ok) => { server = made.app.listen(0, '127.0.0.1', ok); });
  base = `http://127.0.0.1:${server.address().port}`;
  S.config.baseUrl = base;
});

after(async () => {
  server?.close();
  // put every target back as it was, and remove the plan of this file
  await db.run('DELETE FROM sla_targets');
  for (const x of savedTargets) await db.insert('sla_targets', x);
  await db.run('DELETE FROM sla_targets WHERE plan_id = ?', [P.plan]);
  await db.run('UPDATE organisations SET plan_id = NULL WHERE plan_id = ?', [P.plan]);
  await db.run('DELETE FROM plans WHERE id = ?', [P.plan]);
  await db.close();
  await rm(dir, { recursive: true, force: true });
});

// ---------------- reply by e-mail ----------------

test('quoted text: German and Outlook separators, underscores, a From line', () => {
  assert.equal(stripQuoted('New text\r\n\r\n\r\n\r\nmore\nAm 1. Dez. 2026 um 10:00 schrieb Support <s@x.test>:\nold'), 'New text\n\nmore');
  assert.equal(stripQuoted('Hi\n-----Original Message-----\nold'), 'Hi');
  assert.equal(stripQuoted('Hi\n____________\nold'), 'Hi');
  assert.equal(stripQuoted('Hi\nFrom: Support <s@x.test>\nold'), 'Hi');
  assert.equal(stripQuoted(null), '');
});

test('e-mail: each message once; automatic, own and unknown senders ignored', async () => {
  const m = mail({ subject: 'no number' });
  assert.equal(await processMessage(S, m), 'no ticket number');
  assert.equal(await processMessage(S, m), 'seen', 'the same Message-ID again');
  const noId = { from: 'isl-a@a.test', subject: 'ISL no id', text: 'x', date: '2026-12-14T10:00:00Z' };
  await processMessage(S, noId);
  assert.equal(await processMessage(S, { ...noId }), 'seen', 'without a Message-ID: sender, subject and date identify it');
  assert.equal(await processMessage(S, mail({ autoSubmitted: 'auto-replied' })), 'automatic');
  assert.equal(await processMessage(S, mail({ from: 'MAILER-DAEMON@a.test' })), 'automatic');
  assert.equal(await processMessage(S, mail({ from: 'noreply@a.test' })), 'automatic');
  assert.equal(await processMessage(S, mail({ precedence: 'bulk' })), 'automatic');
  assert.equal(await processMessage(S, mail({ precedence: 'auto_reply' })), 'automatic');
  assert.equal(await processMessage(S, mail({ from: 'isl-support@x.test' })), 'own', 'our own mail coming back');
  assert.equal(await processMessage(S, mail({ from: 'stranger@nowhere.test' })), 'unknown sender');
  await db.run("UPDATE users SET status = 'disabled' WHERE id = ?", [P.b.id]);
  assert.equal(await processMessage(S, mail({ from: 'isl-b@b.test' })), 'unknown sender', 'switched-off people are unknown');
  await db.run("UPDATE users SET status = 'active' WHERE id = ?", [P.b.id]);
});

test('e-mail with a ticket number: a reply with its allowed attachments, only on tickets the sender may answer', async () => {
  const t = await raise({ subject: 'ISL by mail' });
  const big = Buffer.alloc(2 * 1048576, 1);
  const r = await processMessage(S, mail({
    subject: `Re: [#${t.number}] ISL by mail`, text: 'ISL answer by mail\n\nOn Mon, 14 Dec 2026 Support wrote:\n> old',
    attachments: [
      { filename: 'isl.log', contentType: 'text/plain', content: Buffer.from('ISL log') },
      { filename: 'isl.exe', contentType: 'application/octet-stream', content: Buffer.from('MZ') },
      { filename: 'empty.txt', content: Buffer.alloc(0) },
      { filename: '', content: Buffer.from('x') },
      { filename: 'big.zip', content: big },
    ],
  }));
  assert.equal(r, `reply ${t.number}`);
  const ev = await db.get("SELECT * FROM ticket_events WHERE ticket_id = ? AND kind = 'reply' ORDER BY id DESC", [t.id]);
  assert.equal(ev.body, 'ISL answer by mail', 'the quoted part is dropped');
  assert.equal(ev.user_id, P.a.id);
  const names = (await db.all('SELECT f.name FROM ticket_files tf JOIN files f ON f.id = tf.file_id WHERE tf.ticket_id = ?', [t.id])).map((x) => x.name);
  assert.ok(names.includes('isl.log'));
  assert.ok(names.includes('big.zip'), 'under the size limit');
  assert.ok(!names.includes('isl.exe') && !names.includes('empty.txt'));
  const before = await S.settings.get('files.max_mb');
  await S.settings.set('files.max_mb', 1);
  try {
    await processMessage(S, mail({ subject: `[#${t.number}]`, text: '', attachments: [{ filename: 'big2.zip', content: big }] }));
    assert.equal(await db.get("SELECT id FROM files WHERE name = 'big2.zip'"), undefined, 'over the size limit');
    assert.equal((await db.get("SELECT body FROM ticket_events WHERE ticket_id = ? AND kind = 'reply' ORDER BY id DESC", [t.id])).body, '(no text)');
  } finally { await S.settings.set('files.max_mb', before); }

  assert.equal(await processMessage(S, mail({ from: 'isl-b@b.test', subject: `[#${t.number}] hijack` })), 'no access', 'another partner');
  assert.equal(await processMessage(S, mail({ subject: '[#IN-999999] lost' })), 'no access', 'no such ticket');
  await changeTicket(S, await ticket(t.id), P.l1, { status: 'closed' });
  assert.equal(await processMessage(S, mail({ subject: `[#${t.number}] too late` })), 'closed');
});

test('e-mail without a number: a new ticket when allowed, from people of an organisation', async () => {
  assert.equal(await processMessage(S, mail({ subject: 'ISL please help' })), 'no ticket number', 'switched off by default');
  const before = await S.settings.get('inbound.create_tickets');
  await S.settings.set('inbound.create_tickets', true);
  try {
    const r = await processMessage(S, mail({ subject: 'Re: FWD: aw: ISL workbook broken', text: 'ISL details' }));
    assert.match(r, /^created IN-\d{6}$/);
    const t = await db.get('SELECT * FROM tickets WHERE number = ?', [r.slice(8)]);
    assert.equal(t.subject, 'ISL workbook broken', 'reply and forward prefixes dropped');
    assert.equal(t.source, 'email');
    assert.equal(t.org_id, P.pA);
    const blank = await processMessage(S, mail({ subject: '  ', text: '' }));
    assert.equal((await db.get('SELECT subject FROM tickets WHERE number = ?', [blank.slice(8)])).subject, 'E-mail without subject');
    assert.equal(await processMessage(S, mail({ from: 'isl-l1@x.test', subject: 'ISL staff mail' })), 'no ticket number', 'staff belong to no organisation');
    assert.match(await processMessage(S, mail({ from: 'isl-c@c.test', subject: 'ISL from a customer' })), /^refused: Your partner raises tickets/);
  } finally { await S.settings.set('inbound.create_tickets', before); }
});

test('the mailbox job does nothing without a mailbox configured', async () => {
  const job = S.module('inbound').jobs.find((j) => j.name === 'imap');
  S.config.inbound = undefined;
  await assert.doesNotReject(job.run(S));
  S.config.inbound = { host: 'imap.example.test' };
  await assert.doesNotReject(job.run(S), 'no user: nothing to read');
  S.config.inbound = undefined;
});

// ---------------- response targets ----------------

test('targets: durations, clocks started from the plan, the default plan, and no targets', async () => {
  assert.equal(parseDuration('1d 2h'), 540 + 120);
  assert.equal(parseDuration('1.5h'), 90);
  assert.equal(parseDuration('30m'), 30);
  assert.equal(parseDuration('-'), 0);
  assert.equal(parseDuration('2 weeks'), null);
  const t = await raise();
  const fr = await sla(t, 'first_response');
  assert.equal(fr.target_min, 60);
  assert.equal(fr.clock, '24x7');
  assert.ok((await sla(t, 'resolution')).due_at);
  assert.equal(await sla(t, 'next_response'), undefined, 'the next response starts later');
  // the customer has no plan, nor does its partner here: the default plan applies
  await db.run('UPDATE organisations SET plan_id = NULL WHERE id = ?', [P.pA]);
  try {
    const d = await raise({ org_id: P.cA });
    assert.ok(await sla(d, 'first_response'), 'standard targets');
    const before = await S.settings.get('sla.default_plan');
    await S.settings.set('sla.default_plan', 'isl-none');
    try {
      const none = await raise({ org_id: P.cA });
      assert.equal(await sla(none, 'first_response'), undefined, 'no plan: no clocks');
      const page = await (await signedIn('isl-l1@x.test')).text(`/tickets/${none.number}`);
      assert.match(page, /No targets for this plan and priority/);
      assert.doesNotMatch(await (await signedIn('isl-a@a.test')).text(`/tickets/${none.number}`), /<h2>Targets<\/h2>/, 'partners see nothing then');
    } finally { await S.settings.set('sla.default_plan', before); }
  } finally { await db.run('UPDATE organisations SET plan_id = ? WHERE id = ?', [P.plan, P.pA]); }
});

test('targets: waiting pauses, an answer resumes; replies meet and start clocks; resolving meets, reopening restarts', async () => {
  const t = await raise();
  await db.run("UPDATE ticket_sla SET running_since = ? WHERE ticket_id = ? AND metric = 'resolution'", [minutesAgo(20), t.id]);
  await changeTicket(S, await ticket(t.id), P.l1, { status: 'waiting_partner' });
  let res = await sla(t, 'resolution');
  assert.ok(res.paused_at);
  assert.equal(res.due_at, null);
  assert.ok(res.used_min >= 19 && res.used_min <= 21, 'the time used so far is kept');
  assert.equal((await clocks(S, t.id)).find((c) => c.metric === 'resolution').state, 'paused');
  await changeTicket(S, await ticket(t.id), P.l1, { status: 'open' });
  res = await sla(t, 'resolution');
  assert.equal(res.paused_at, null);
  const left = (new Date(`${String(res.due_at).replace(' ', 'T')}Z`) - Date.now()) / 60000;
  assert.ok(left > 575 && left < 585, `the clock goes on with what is left (${left})`);

  await replyTicket(S, await ticket(t.id), P.l1, { body: 'ISL internal', internal: true });
  assert.equal((await sla(t, 'first_response')).met_at, null, 'internal notes meet nothing');
  await replyTicket(S, await ticket(t.id), P.l1, { body: 'ISL answer' });
  assert.ok((await sla(t, 'first_response')).met_at);
  await replyTicket(S, await ticket(t.id), P.a, { body: 'ISL more' });
  const next = await sla(t, 'next_response');
  assert.ok(next && !next.met_at && next.due_at, 'the partner wrote: next response runs');
  await replyTicket(S, await ticket(t.id), P.a, { body: 'ISL even more' });
  assert.equal((await db.all("SELECT id FROM ticket_sla WHERE ticket_id = ? AND metric = 'next_response'", [t.id])).length, 1, 'one next-response clock at a time');
  await replyTicket(S, await ticket(t.id), P.l1, { body: 'ISL second answer' });
  assert.ok((await sla(t, 'next_response')).met_at);
  await replyTicket(S, await ticket(t.id), P.a, { body: 'ISL new question' });
  assert.equal((await db.all("SELECT id FROM ticket_sla WHERE ticket_id = ? AND metric = 'next_response' AND active = 1", [t.id])).length, 1, 'the old one is put away');

  await changeTicket(S, await ticket(t.id), P.l1, { status: 'resolved' });
  assert.ok((await sla(t, 'resolution')).met_at);
  assert.equal(await sla(t, 'next_response'), undefined, 'an open next response is dropped on resolving');
  await changeTicket(S, await ticket(t.id), P.l1, { status: 'open' });
  const again = await sla(t, 'resolution');
  assert.equal(again.met_at, null, 'reopened: the resolution clock runs again');
  assert.ok(again.due_at);
});

test('targets: a priority change applies the new target with the time already used, or ends a clock without target', async () => {
  const t = await raise();
  await db.run("UPDATE ticket_sla SET running_since = ? WHERE ticket_id = ? AND metric = 'first_response'", [minutesAgo(10), t.id]);
  await changeTicket(S, await ticket(t.id), P.l1, { priority: 'high' });
  const fr = await sla(t, 'first_response');
  assert.equal(fr.target_min, 30);
  const left = (new Date(`${String(fr.due_at).replace(' ', 'T')}Z`) - Date.now()) / 60000;
  assert.ok(left > 18 && left < 22, `30 minutes counted from when the clock started (${left})`);
  // with a next response running, it follows too
  await replyTicket(S, await ticket(t.id), P.l1, { body: 'ISL answer' });
  await replyTicket(S, await ticket(t.id), P.a, { body: 'ISL more' });
  await changeTicket(S, await ticket(t.id), P.l1, { priority: 'low' });
  assert.equal(await sla(t, 'resolution'), undefined, 'no target for low: the clock ends');
  assert.equal(await sla(t, 'next_response'), undefined);
  const met = await sla(t, 'first_response');
  assert.ok(met?.met_at, 'a met target stays on the ticket, though low has no target');
  assert.equal(met.target_min, 30, 'with the target it was met against');
  const panel = await (await signedIn('isl-l1@x.test')).text(`/tickets/${t.number}`);
  assert.match(panel, /First response/, 'and the ticket page still shows it');
  // a paused clock keeps no due time when its target changes
  const w = await raise();
  await changeTicket(S, w, P.l1, { status: 'waiting_partner' });
  await startClocks(S, await ticket(w.id));
  assert.equal((await sla(w, 'first_response')).due_at, null);
});

test('targets: the check job warns once and marks misses; the page and the list show the state', async () => {
  const job = S.module('sla').jobs.find((j) => j.name === 'check');
  const t = await raise({ subject: 'ISL at risk' });
  const late = await raise({ subject: 'ISL late' });
  const fine = await raise({ subject: 'ISL fine' });
  await db.run("UPDATE ticket_sla SET due_at = ? WHERE ticket_id = ? AND metric = 'first_response'", [now(new Date(Date.now() + 5 * 60000)), t.id]);
  await db.run("UPDATE ticket_sla SET due_at = ? WHERE ticket_id = ? AND metric = 'first_response'", [minutesAgo(5), late.id]);
  const breached = [];
  const warned = [];
  S.events.on?.('sla.breached', (p) => breached.push(p));
  S.events.on?.('sla.warning', (p) => warned.push(p));
  await job.run(S);
  await job.run(S);
  const risk = await sla(t, 'first_response');
  assert.ok(risk.warned_at && !risk.breached_at);
  assert.equal((await db.all("SELECT id FROM ticket_events WHERE ticket_id = ? AND kind = 'sla'", [t.id])).length, 1, 'warned once');
  assert.match((await db.get("SELECT data FROM ticket_events WHERE ticket_id = ? AND kind = 'sla'", [t.id])).data, /First response target at risk/);
  assert.ok((await sla(late, 'first_response')).breached_at);
  assert.match((await db.get("SELECT data FROM ticket_events WHERE ticket_id = ? AND kind = 'sla'", [late.id])).data, /First response target missed/);
  assert.equal((await sla(fine, 'first_response')).warned_at, null, 'plenty of time left');
  if (S.events.on) {
    assert.ok(breached.some((p) => p.ticketId === late.id && p.metric === 'first_response'));
    assert.ok(warned.some((p) => p.ticketId === t.id));
  }
  const states = new Map((await clocks(S, t.id)).map((c) => [c.metric, c]));
  assert.equal(states.get('first_response').state, 'at risk');
  assert.ok(states.get('first_response').left > 0);
  const lateClock = (await clocks(S, late.id)).find((c) => c.metric === 'first_response');
  assert.equal(lateClock.state, 'breached');
  assert.ok(lateClock.left < 0);
  await replyTicket(S, await ticket(late.id), P.l1, { body: 'ISL sorry' });
  assert.equal((await clocks(S, late.id)).find((c) => c.metric === 'first_response').state, 'met late');
  await replyTicket(S, await ticket(fine.id), P.l1, { body: 'ISL quick' });
  assert.equal((await clocks(S, fine.id)).find((c) => c.metric === 'first_response').state, 'met');

  const l1 = await signedIn('isl-l1@x.test');
  const page = await l1.text(`/tickets/${t.number}`);
  assert.match(page, /<h2>Targets<\/h2>/);
  assert.match(page, /at risk/);
  assert.match(page, /left<br><span class="muted">due /);
  assert.match(page, /\(around the clock\)/);
  assert.match(await l1.text(`/tickets/${late.number}`), /met late/);
  const list = await l1.text('/tickets?view=all&q=ISL+at+risk');
  assert.match(list, /<span class="warn">/, 'the list marks a ticket at risk');
  await db.run("UPDATE ticket_sla SET breached_at = ?, due_at = ? WHERE ticket_id = ? AND metric = 'resolution'", [now(), minutesAgo(1), fine.id]);
  assert.match(await l1.text('/tickets?view=all&q=ISL+fine'), /<span class="bad">/, 'and one that is late');
  assert.match(await l1.text(`/tickets/${fine.number}`), /late<br>/);
});

test('targets page: shows the targets, saves times and clocks, drops empty ones, reports what it did not understand', async () => {
  const admin = await signedIn('isl-admin@x.test');
  const page = await admin.text('/admin/sla');
  assert.match(page, /Response targets/);
  assert.match(page, new RegExp(`name="t_${P.plan}_normal_first_response" value="1h"`));
  assert.match(page, new RegExp(`name="c_${P.plan}_normal_first_response"[^>]*><option value="business">working hours</option><option value="24x7" selected>`));
  // send the page back with three changes for the plan of this file
  const fields = {};
  for (const m of page.matchAll(/<input name="(t_[^"]+)" value="([^"]*)"/g)) fields[m[1]] = m[2];
  for (const m of page.matchAll(/<select name="(c_[^"]+)"[^>]*>(?:(?!<\/select>).)*?<option value="([^"]+)" selected/gs)) fields[m[1]] = m[2];
  fields[`t_${P.plan}_low_first_response`] = '2h 30min';
  fields[`c_${P.plan}_low_first_response`] = 'business';
  fields[`t_${P.plan}_normal_resolution`] = '';
  fields[`t_${P.plan}_critical_first_response`] = 'soon';
  const r = await admin.send('/admin/sla', fields, '/admin/sla');
  assert.match(r.page, /Saved; not understood and left out: soon/);
  const get = (priority, metric) => db.get('SELECT * FROM sla_targets WHERE plan_id = ? AND priority = ? AND metric = ?', [P.plan, priority, metric]);
  assert.deepEqual([(await get('low', 'first_response')).minutes, (await get('low', 'first_response')).clock], [150, 'business']);
  assert.equal(await get('normal', 'resolution'), undefined, 'empty: no target');
  assert.equal(await get('critical', 'first_response'), undefined, 'not understood: left out');
  assert.equal((await get('normal', 'first_response')).minutes, 60, 'unchanged values stay');
  const prem = await db.get("SELECT s.minutes FROM sla_targets s JOIN plans p ON p.id = s.plan_id WHERE p.code = 'premium' AND s.priority = 'high' AND s.metric = 'first_response'");
  assert.equal(prem.minutes, 240, 'other plans keep their targets');
  const ok = await admin.send('/admin/sla', { ...fields, [`t_${P.plan}_critical_first_response`]: '' }, '/admin/sla');
  assert.match(ok.page, /Targets saved/);
  assert.equal((await (await signedIn('isl-l1@x.test')).go('/admin/sla')).status, 403);
});
