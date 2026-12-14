// Sign-up for the support portal (partner or customer, joining an organisation by e-mail domain, approvers told)
// and escalation (to the next level and back, management escalation, escalation on a missed target).
// Names and e-mails are unique so the shared MySQL test database in CI is safe; settings changed here are put back.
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
import { createTicket, changeTicket } from '../src/modules/tickets.mjs';
import { onVerified } from '../src/modules/accounts.mjs';
import { escalate } from '../src/modules/escalation.mjs';

const quiet = { info() {}, warn() {}, error(m) { if (!/job /.test(m)) console.error(m); } };
const PW = 'correct-horse-battery-9';
let dir;
let S;
let db;
let server;
let base;
const P = {};
let ipSeq = 0;

async function person(email, audience, roles, { org = null, regions = [], status = 'active' } = {}) {
  const id = await db.insert('users', { email, name: email.split('@')[0], password_hash: await hashPassword(PW), status, audience, email_verified: 1, created_at: now(), org_id: org });
  await grantRoles(db, id, roles);
  for (const r of regions) await db.insert('user_regions', { user_id: id, region_id: (await db.get('SELECT id FROM regions WHERE code = ?', [r])).id });
  const u = await db.get('SELECT * FROM users WHERE id = ?', [id]);
  u.access = await loadAccess(db, u);
  return u;
}
const ticket = (id) => db.get('SELECT * FROM tickets WHERE id = ?', [id]);
const roleCodes = async (id) => (await db.all('SELECT r.code FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = ? ORDER BY r.code', [id])).map((x) => x.code);
async function withSetting(key, value, fn) {
  const before = await S.settings.get(key);
  await S.settings.set(key, value);
  try { return await fn(); } finally { await S.settings.set(key, before); }
}

function browser() {
  let cookie = '';
  const ip = `10.6.${Math.floor(++ipSeq / 250)}.${ipSeq % 250 + 1}`;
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
  dir = await mkdtemp(path.join(tmpdir(), 'ooa-support-ace-'));
  db = await createDb(process.env.TEST_DB === 'mysql'
    ? { dialect: 'mysql', host: process.env.DB_HOST ?? '127.0.0.1', port: Number(process.env.DB_PORT ?? 3306), user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME }
    : { dialect: 'sqlite' });
  const made = await createApp({ db, config: { site: { id: 'support', name: 'ONEOFFICEAUTOMATION support', cookie: 'ooa_support' }, baseUrl: 'http://127.0.0.1:1', dataDir: dir, docsUrl: '' }, modules, log: quiet });
  S = made.S;
  const IN = (await db.get("SELECT id FROM regions WHERE code = 'IN'")).id;
  const org = (name, kind, domain, status = 'active') => db.insert('organisations', { name, kind, country: 'IN', parent_id: null, plan_id: null, status, created_at: now(), region_id: IN, domain });
  P.pA = await org('ACE Partner', 'partner', 'ace-partner.test');
  P.cust = await org('ACE Customer', 'customer', 'ace-customer.test');
  P.off = await org('ACE Switched Off', 'partner', 'ace-off.test', 'inactive');
  P.admin = await person('ace-admin@x.test', 'staff', ['admin']);
  P.mgr = await person('ace-mgr@x.test', 'staff', ['support_manager']);
  P.lead = await person('ace-lead@x.test', 'staff', ['team_lead'], { regions: ['IN'] });
  P.l1 = await person('ace-l1@x.test', 'staff', ['l1_agent'], { regions: ['IN'] });
  P.eu = await person('ace-eu@x.test', 'staff', ['l1_agent'], { regions: ['EU'] });
  P.a = await person('ace-a@ace-partner.test', 'partner', ['partner_user'], { org: P.pA });
  await new Promise((ok) => { server = made.app.listen(0, '127.0.0.1', ok); });
  base = `http://127.0.0.1:${server.address().port}`;
  S.config.baseUrl = base;
});

after(async () => {
  server?.close();
  await db.close();
  await rm(dir, { recursive: true, force: true });
});

// ---------------- sign-up ----------------

test('sign-up page: partners only, unless customers may ask too', async () => {
  const v = browser();
  const page = await v.text('/signup');
  assert.match(page, /Partners of ONEOFFICEAUTOMATION ask for an account here/);
  assert.match(page, /Customers get their account from their partner/);
  assert.doesNotMatch(page, /name="audience"/);
  await withSetting('accounts.customer_signup', true, async () => {
    const open = await v.text('/signup');
    assert.match(open, /Customers may ask too/);
    assert.match(open, /<select name="audience"/);
  });
  await withSetting('accounts.signup_open', false, async () => {
    assert.match(await v.text('/signup'), /Accounts are given by invitation/);
  });
});

test('sign-up: the audience follows the setting; confirming the address tells the approvers', async () => {
  const signUp = async (email, audience) => {
    const v = browser();
    const r = await v.send('/signup', { name: 'ACE New', email, company: 'ACE Somewhere', country: 'IN', audience, password: PW }, '/signup');
    assert.match(r.page, /Check your e-mail/);
    return db.get('SELECT * FROM users WHERE email = ?', [email]);
  };
  const p = await signUp('ace-new1@elsewhere.test', 'customer');
  assert.equal(p.audience, 'partner', 'customers may not sign up while the setting is off');
  assert.equal(p.status, 'pending');
  const c = await withSetting('accounts.customer_signup', true, () => signUp('ace-new2@elsewhere.test', 'customer'));
  assert.equal(c.audience, 'customer');

  // the link in the e-mail confirms the address; nobody matches the domain, so the approvers are told
  const mail = await db.get("SELECT body FROM mail_outbox WHERE to_addr = 'ace-new1@elsewhere.test' AND template = 'account.verify'");
  const link = mail.body.match(/\/verify\?token=[\w-]+/)[0];
  const before = (await db.all("SELECT id FROM mail_outbox WHERE to_addr = 'ace-admin@x.test'")).length;
  const r = await browser().go(link);
  assert.equal(r.headers.get('location'), '/signin');
  const after1 = await db.get('SELECT * FROM users WHERE id = ?', [p.id]);
  assert.equal(Number(after1.email_verified), 1);
  assert.equal(after1.status, 'pending', 'still waiting for approval');
  assert.ok((await db.all("SELECT id FROM mail_outbox WHERE to_addr = 'ace-admin@x.test'")).length > before, 'an administrator hears of it');
  assert.ok(await db.get("SELECT id FROM mail_outbox WHERE to_addr = 'ace-mgr@x.test' AND created_at >= ?", [now(new Date(Date.now() - 60000))]), 'a support manager approves too');
});

test('joining by e-mail domain: partner or customer by the organisation; a switched-off organisation or the setting off means waiting', async () => {
  const pending = async (email) => {
    const id = await db.insert('users', { email, name: email.split('@')[0], status: 'pending', audience: 'partner', email_verified: 1, created_at: now(), locale: 'en' });
    return db.get('SELECT * FROM users WHERE id = ?', [id]);
  };
  // setting off: the domain is ignored
  const u0 = await pending('ace-j0@ace-partner.test');
  await onVerified(S, u0);
  assert.equal((await db.get('SELECT status FROM users WHERE id = ?', [u0.id])).status, 'pending');

  await withSetting('accounts.auto_join_domain', true, async () => {
    const u1 = await pending('ace-j1@ace-partner.test');
    await onVerified(S, u1);
    const j1 = await db.get('SELECT * FROM users WHERE id = ?', [u1.id]);
    assert.equal(j1.status, 'active');
    assert.equal(j1.org_id, P.pA);
    assert.equal(j1.audience, 'partner');
    assert.deepEqual(await roleCodes(u1.id), ['partner_user']);
    assert.match((await db.get("SELECT body FROM mail_outbox WHERE to_addr = 'ace-j1@ace-partner.test' AND template = 'account.approved'")).body, /ACE Partner/);
    assert.ok(await db.get("SELECT id FROM audit_log WHERE action = 'user.auto_join' AND object_id = ?", [String(u1.id)]));

    const u2 = await pending('ace-j2@ace-customer.test');
    await onVerified(S, u2);
    const j2 = await db.get('SELECT * FROM users WHERE id = ?', [u2.id]);
    assert.equal(j2.audience, 'customer');
    assert.deepEqual(await roleCodes(u2.id), ['customer_user']);

    const u3 = await pending('ace-j3@ace-off.test');
    await onVerified(S, u3);
    assert.equal((await db.get('SELECT status FROM users WHERE id = ?', [u3.id])).status, 'pending', 'a switched-off organisation takes nobody');
    const u4 = await pending('ace-j4@unknown-domain.test');
    await onVerified(S, u4);
    assert.equal((await db.get('SELECT status FROM users WHERE id = ?', [u4.id])).status, 'pending');
  });
});

test('support roles from the accounts module: managers approve and manage people, auditors read the log', async () => {
  const mgr = await signedIn('ace-mgr@x.test');
  assert.equal((await mgr.go('/approvals')).status, 200);
  assert.equal((await mgr.go(`/people/${P.a.id}`)).status, 200);
  const auditor = await person('ace-auditor@x.test', 'staff', ['auditor']);
  assert.ok(auditor.access.grants.get('audit.view')?.has('all'));
  assert.ok(!auditor.access.grants.has('users.manage'));
  assert.equal((await (await signedIn('ace-l1@x.test')).go('/approvals')).status, 403);
});

// ---------------- escalation ----------------

test('escalate(): up a level with the team of that level, down again, never past the ends', async () => {
  const t = await createTicket(S, P.a, { subject: 'ACE up and down', body: 'x', org_id: P.pA });
  assert.equal((await ticket(t.id)).level, 'L1');
  const up = await escalate(S, await ticket(t.id), P.l1, { reason: 'expertise', steps: 'ACE tried a restart' });
  assert.equal(up.level, 'L2');
  assert.equal((await db.get('SELECT name FROM teams WHERE id = ?', [up.team_id])).name, 'India L2');
  const ev = await db.get("SELECT * FROM ticket_events WHERE ticket_id = ? AND kind = 'escalate'", [t.id]);
  assert.equal(ev.body, 'ACE tried a restart');
  assert.equal(Number(ev.internal), 1);
  assert.deepEqual(JSON.parse(ev.data), { from: 'L1', to: 'L2', reason: 'expertise' });
  assert.ok(await db.get("SELECT id FROM audit_log WHERE action = 'ticket.escalate' AND object_id = ?", [t.number]));
  const top = await escalate(S, up, P.l1, { toLevel: 'L3', reason: 'defect' });
  assert.equal(top.level, 'L3');
  assert.equal((await db.get('SELECT name FROM teams WHERE id = ?', [top.team_id])).name, 'Product experts L3');
  await assert.rejects(escalate(S, top, P.l1, { reason: 'x' }), /already at the highest level/);
  const down = await escalate(S, top, P.l1, { down: true, reason: 'returned', steps: 'ACE not a defect' });
  assert.equal(down.level, 'L2');
  assert.ok(await db.get("SELECT id FROM ticket_events WHERE ticket_id = ? AND kind = 'deescalate'", [t.id]));
  const bottom = await escalate(S, down, P.l1, { down: true, reason: 'returned' });
  assert.equal(bottom.level, 'L1');
  await assert.rejects(escalate(S, bottom, P.l1, { down: true, reason: 'x' }), /already at the first level/);
  await assert.rejects(escalate(S, bottom, P.l1, { toLevel: 'L9', reason: 'x' }), /highest level/);
});

test('escalation on the ticket page: steps needed, levels offered, returning, and who may', async () => {
  const t = await createTicket(S, P.a, { subject: 'ACE page escalation', body: 'x', org_id: P.pA });
  const l1 = await signedIn('ace-l1@x.test');
  const page = await l1.text(`/tickets/${t.number}`);
  assert.match(page, /Escalate or return/);
  assert.match(page, /<option value="L2" selected>/);
  assert.match(page, /<option value="L3"/);
  assert.doesNotMatch(page, /Back to the previous level because/, 'nothing below L1');
  let r = await l1.send(`/tickets/${t.number}/escalate`, { level: 'L2', reason: 'expertise', steps: '' }, `/tickets/${t.number}`);
  assert.match(r.page, /Write what was tried before escalating/);
  assert.equal((await ticket(t.id)).level, 'L1');
  r = await l1.send(`/tickets/${t.number}/escalate`, { level: 'L2', reason: 'reproduce', steps: 'ACE logs read' }, `/tickets/${t.number}`);
  assert.match(r.page, /Escalated\./);
  assert.match(r.page, /Escalated L1 → L2: reproduce/);
  assert.equal((await ticket(t.id)).level, 'L2');
  // the steps may be left out when the setting says so
  await withSetting('escalation.require_steps', false, async () => {
    r = await l1.send(`/tickets/${t.number}/escalate`, { level: 'L3', reason: 'defect' }, `/tickets/${t.number}`);
    assert.match(r.page, /Escalated\./);
  });
  assert.equal((await ticket(t.id)).level, 'L3');
  assert.match(r.page, /Highest level\./);
  r = await l1.send(`/tickets/${t.number}/escalate`, { level: 'L9', reason: 'other', steps: 'x' }, `/tickets/${t.number}`);
  assert.match(r.page, /already at the highest level/);
  r = await l1.send(`/tickets/${t.number}/deescalate`, { steps: 'ACE back' }, `/tickets/${t.number}`);
  assert.match(r.page, /Returned to the previous level/);
  assert.equal((await ticket(t.id)).level, 'L2');
  await escalate(S, await ticket(t.id), P.l1, { down: true, reason: 'x' });
  const csrf = await l1.csrf(`/tickets/${t.number}`);
  const post = (b, p) => b.go(p, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: csrf, steps: 'x' }) });
  r = await post(l1, `/tickets/${t.number}/deescalate`);
  assert.match(await l1.text(r.headers.get('location')), /already at the first level/);

  assert.equal((await post(l1, '/tickets/IN-999999/escalate')).status, 404);
  const eu = await signedIn('ace-eu@x.test');
  const euCsrf = await eu.csrf('/tickets');
  const euPost = await eu.go(`/tickets/${t.number}/escalate`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: euCsrf, steps: 'x' }) });
  assert.equal(euPost.status, 403, 'staff of another region');
  const a = await signedIn('ace-a@ace-partner.test');
  const aCsrf = await a.csrf(`/tickets/${t.number}`);
  assert.equal((await a.go(`/tickets/${t.number}/escalate`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: aCsrf, steps: 'x' }) })).status, 403, 'partners do not move levels');
  assert.doesNotMatch(await a.text(`/tickets/${t.number}`), /Escalate or return/);
  // resolved tickets are not escalated
  await changeTicket(S, await ticket(t.id), P.l1, { status: 'resolved' });
  assert.doesNotMatch(await l1.text(`/tickets/${t.number}`), /Escalate or return/);
});

test('management escalation: the partner asks once with a reason, a lead closes it', async () => {
  const t = await createTicket(S, P.a, { subject: 'ACE management', body: 'x', org_id: P.pA });
  const a = await signedIn('ace-a@ace-partner.test');
  assert.match(await a.text(`/tickets/${t.number}`), /Ask for management attention/);
  assert.doesNotMatch(await (await signedIn('ace-l1@x.test')).text(`/tickets/${t.number}`), /Ask for management attention/, 'staff do not ask');
  let r = await a.send(`/tickets/${t.number}/mgmt`, { reason: '' }, `/tickets/${t.number}`);
  assert.match(r.page, /Write why\./);
  r = await a.send(`/tickets/${t.number}/mgmt`, { reason: 'ACE production down for a week' }, `/tickets/${t.number}`);
  assert.match(r.page, /A support manager will review the ticket/);
  assert.match(r.page, /Management escalation asked: ACE production down for a week/);
  assert.doesNotMatch(r.page, /Ask for management attention/, 'asked once');
  assert.equal(Number((await ticket(t.id)).mgmt_escalated), 1);
  assert.ok(await db.get("SELECT id FROM audit_log WHERE action = 'ticket.mgmt_escalate' AND object_id = ?", [t.number]));
  r = await a.send(`/tickets/${t.number}/mgmt`, { reason: 'again' }, `/tickets/${t.number}`);
  assert.match(r.page, /Write why\./, 'a second request is refused');

  const l1 = await signedIn('ace-l1@x.test');
  assert.doesNotMatch(await l1.text(`/tickets/${t.number}`), /Close the escalation/);
  const csrf = await l1.csrf(`/tickets/${t.number}`);
  assert.equal((await l1.go(`/tickets/${t.number}/mgmt-clear`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: csrf, reason: 'x' }) })).status, 403);
  const lead = await signedIn('ace-lead@x.test');
  assert.match(await lead.text(`/tickets/${t.number}`), /Close the escalation/);
  r = await lead.send(`/tickets/${t.number}/mgmt-clear`, { reason: 'ACE called the partner' }, `/tickets/${t.number}`);
  assert.match(r.page, /Management escalation closed/);
  assert.equal(Number((await ticket(t.id)).mgmt_escalated), 0);
});

test('a missed first-response target escalates only when switched on, and only open tickets', async () => {
  const fire = (t, metric = 'first_response') => S.events.emit('sla.breached', { ticketId: t.id, metric });
  const t = await createTicket(S, P.a, { subject: 'ACE breach', body: 'x', org_id: P.pA });
  await fire(t);
  assert.equal((await ticket(t.id)).level, 'L1', 'switched off');
  await withSetting('escalation.on_breach', true, async () => {
    await fire(t, 'resolution');
    assert.equal((await ticket(t.id)).level, 'L1', 'only the first-response target');
    await fire(t);
    const up = await ticket(t.id);
    assert.equal(up.level, 'L2');
    assert.match((await db.get("SELECT body FROM ticket_events WHERE ticket_id = ? AND kind = 'escalate'", [t.id])).body, /First-response target missed/);
    const w = await createTicket(S, P.a, { subject: 'ACE waiting', body: 'x', org_id: P.pA });
    await changeTicket(S, await ticket(w.id), P.l1, { status: 'waiting_partner' });
    await fire(w);
    assert.equal((await ticket(w.id)).level, 'L1', 'waiting tickets stay');
    await db.run("UPDATE tickets SET level = 'L3' WHERE id = ?", [t.id]);
    await assert.doesNotReject(fire(await ticket(t.id)), 'at the top level nothing happens');
    assert.equal((await ticket(t.id)).level, 'L3');
  });
});
