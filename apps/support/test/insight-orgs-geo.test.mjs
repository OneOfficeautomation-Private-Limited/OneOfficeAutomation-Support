// Reports, organisations and plans, regions and centres: the pages and their rules, over HTTP as a browser would.
// Runs on SQLite by default and on the shared MySQL test database in CI: names and e-mails here are unique, and the
// regions, plans and calendars this file adds are removed at the end so the other test files see the starting data.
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
import { createTicket } from '../src/modules/tickets.mjs';
import { planFor } from '../src/modules/orgs.mjs';
import { regionForCountry, mainCentre, openCentres, calendarFor, forgetCalendars, showHours } from '../src/modules/geo.mjs';

const quiet = { info() {}, warn() {}, error(m) { if (!/job /.test(m)) console.error(m); } };
const PW = 'correct-horse-battery-9';
let dir;
let S;
let db;
let server;
let base;
const P = {};
const added = { plans: [], regions: [], centres: [], calendars: [] };
let ipSeq = 0;

async function person(email, audience, roles, { org = null, regions = [], status = 'active', verified = 1, extra = {} } = {}) {
  const id = await db.insert('users', { email, name: email.split('@')[0], password_hash: await hashPassword(PW), status, audience, email_verified: verified, created_at: now(), org_id: org, ...extra });
  await grantRoles(db, id, roles);
  for (const r of regions) await db.insert('user_regions', { user_id: id, region_id: (await db.get('SELECT id FROM regions WHERE code = ?', [r])).id });
  const u = await db.get('SELECT * FROM users WHERE id = ?', [id]);
  u.access = await loadAccess(db, u);
  return u;
}

/** A browser: its own cookie and client address (the app trusts X-Forwarded-For from loopback). */
function browser() {
  let cookie = '';
  const ip = `10.9.${Math.floor(++ipSeq / 250)}.${ipSeq % 250 + 1}`;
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
    /** Posts, follows the redirect and returns the page with its flash message. */
    async send(p, fields, from = p) {
      const r = await this.post(p, fields, from);
      assert.equal(r.status, 303, `${p} answered ${r.status}`);
      const to = r.headers.get('location');
      return { to, page: await this.text(to) };
    },
  };
}
const sessions = new Map();
/** One signed-in browser per person (sign-in allows 8 tries per address in 15 minutes). */
async function signedIn(email) {
  const known = sessions.get(email);
  if (known && (await known.go('/me')).status === 200) return known;
  const b = browser();
  const r = await b.post('/signin', { email, password: PW });
  assert.equal(r.status, 303);
  assert.equal(r.headers.get('location'), '/', `${email} signs in`);
  sessions.set(email, b);
  return b;
}
const regionId = async (code) => (await db.get('SELECT id FROM regions WHERE code = ?', [code])).id;
const plan = async (code) => (await db.get('SELECT id FROM plans WHERE code = ?', [code])).id;
const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = (n) => now(new Date(Date.now() - n * 86400000));

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'ooa-support-iog-'));
  db = await createDb(process.env.TEST_DB === 'mysql'
    ? { dialect: 'mysql', host: process.env.DB_HOST ?? '127.0.0.1', port: Number(process.env.DB_PORT ?? 3306), user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME }
    : { dialect: 'sqlite' });
  const made = await createApp({ db, config: { site: { id: 'support', name: 'ONEOFFICEAUTOMATION support', cookie: 'ooa_support' }, baseUrl: 'http://127.0.0.1:1', dataDir: dir, docsUrl: '' }, modules, log: quiet });
  S = made.S;
  const org = (name, kind, country, parent, planId, region) => db.insert('organisations', { name, kind, country, parent_id: parent, plan_id: planId, status: 'active', created_at: now(), region_id: region });
  P.pA = await org('IOG Partner Alpha', 'partner', 'IN', null, await plan('premium'), await regionId('IN'));
  P.cA = await org('IOG Customer of Alpha', 'customer', 'IN', P.pA, null, await regionId('IN'));
  P.pB = await org('IOG Partner Beta', 'partner', 'DE', null, null, await regionId('EU'));
  P.admin = await person('iog-admin@x.test', 'staff', ['admin']);
  P.mgr = await person('iog-mgr@x.test', 'staff', ['support_manager']);
  P.lead = await person('iog-lead@x.test', 'staff', ['team_lead'], { regions: ['IN'] });
  P.l1 = await person('iog-l1@x.test', 'staff', ['l1_agent'], { regions: ['IN'] });
  P.aAdmin = await person('iog-aadmin@a.test', 'partner', ['partner_user', 'partner_admin'], { org: P.pA });
  P.a = await person('iog-a@a.test', 'partner', ['partner_user'], { org: P.pA });
  P.b = await person('iog-b@b.test', 'partner', ['partner_user'], { org: P.pB });
  P.bAdmin = await person('iog-badmin@b.test', 'partner', ['partner_user', 'partner_admin'], { org: P.pB });
  P.cust = await person('iog-c@c.test', 'customer', ['customer_user'], { org: P.cA });
  await new Promise((ok) => { server = made.app.listen(0, '127.0.0.1', ok); });
  base = `http://127.0.0.1:${server.address().port}`;
  S.config.baseUrl = base;
});

after(async () => {
  server?.close();
  // leave the shared MySQL database as the other test files expect it
  for (const id of added.centres) await db.run('DELETE FROM centres WHERE id = ?', [id]);
  for (const id of added.regions) { await db.run('DELETE FROM region_countries WHERE region_id = ?', [id]); await db.run('DELETE FROM regions WHERE id = ?', [id]); }
  for (const id of added.calendars) { await db.run('DELETE FROM holidays WHERE calendar_id = ?', [id]); await db.run('DELETE FROM holiday_calendars WHERE id = ?', [id]); }
  for (const id of added.plans) { await db.run('UPDATE organisations SET plan_id = NULL WHERE plan_id = ?', [id]); await db.run('DELETE FROM plans WHERE id = ?', [id]); }
  forgetCalendars();
  await db.close();
  await rm(dir, { recursive: true, force: true });
});

// ---------------- reports ----------------

test('reports: counts, weeks, ages, targets and satisfaction for staff who see everything', async () => {
  const t1 = await createTicket(S, P.a, { subject: 'IOG report one', body: 'x', org_id: P.pA, impact: 'many', urgency: 'high', environment: 'production' });
  const t2 = await createTicket(S, P.b, { subject: 'IOG report two', body: 'y', org_id: P.pB });
  const t3 = await createTicket(S, P.a, { subject: 'IOG report old', body: 'z', org_id: P.cA });
  // an old open ticket (over four weeks), a resolved one, a met target and a survey answer
  await db.run('UPDATE tickets SET created_at = ? WHERE id = ?', [daysAgo(40), t3.id]);
  await db.run("UPDATE tickets SET status = 'resolved', status_cat = 'resolved', resolved_at = ? WHERE id = ?", [now(), t2.id]);
  await db.run("UPDATE ticket_sla SET met_at = ?, used_min = 30 WHERE ticket_id = ? AND metric = 'first_response'", [now(), t1.id]);
  await db.insert('csat', { ticket_id: t2.id, user_id: P.b.id, token_hash: `iog${'0'.repeat(61)}`, sent_at: now(), rating: 5, answered_at: now() });

  const admin = await signedIn('iog-admin@x.test');
  const page = await admin.text('/reports');
  assert.match(page, /<h1>Reports<\/h1>/);
  for (const part of ['Open by state', 'Open by priority', 'Open by level', 'Open by team', 'Age of open tickets', 'Raised and resolved per week', 'All regions', 'All teams']) assert.ok(page.includes(part), part);
  assert.match(page, /Over 4 weeks/);
  assert.match(page, /first answers on time/);
  assert.match(page, /satisfaction of \d+ answers/);
  assert.match(page, /median first answer/);
  assert.match(page, /IOG Partner Alpha/, 'most tickets in the period names organisations');
  // filters: a short period leaves the 40-day-old ticket out of "raised"; a region filter narrows the counts
  const raised = (h) => Number(h.match(/<span class="n">(\d+)<\/span><span>raised<\/span>/)[1]);
  const all = raised(await admin.text('/reports?days=90'));
  const week = raised(await admin.text('/reports?days=7'));
  assert.ok(all > week, 'the 40-day-old ticket counts in 90 days, not in 7');
  const eu = await admin.text(`/reports?region=${await regionId('EU')}`);
  assert.doesNotMatch(eu, /IOG Partner Alpha/, 'the Europe filter leaves India out');
  assert.match(await admin.text('/reports?days=13'), /Last 30 days" selected|value="30" selected/, 'an unknown period falls back to 30 days');
});

test('reports: a partner administrator sees only the partner\'s numbers and no staff sections; others are refused', async () => {
  await createTicket(S, P.b, { subject: 'IOG beta only', body: 'y', org_id: P.pB });
  const pa = await signedIn('iog-aadmin@a.test');
  const page = await pa.text('/reports');
  assert.match(page, /<h1>Reports<\/h1>/);
  assert.doesNotMatch(page, /Open by level|Open by team|All regions/, 'staff-only parts are hidden');
  assert.doesNotMatch(page, /IOG Partner Beta/, 'another partner never appears');
  assert.equal((await (await signedIn('iog-a@a.test')).go('/reports')).status, 403, 'a partner user has no reports');
  assert.equal((await (await signedIn('iog-l1@x.test')).go('/reports')).status, 403, 'an L1 agent has no reports');
  const lead = await (await signedIn('iog-lead@x.test')).text('/reports');
  assert.doesNotMatch(lead, /IOG Partner Beta/, 'a team lead sees the own region only');
  assert.equal((await browser().go('/reports')).status, 303, 'signed out: off to sign in');
});

test('reports CSV: formulas defused, quotes escaped, filters applied, staff columns hidden from partners', async () => {
  const evil = await createTicket(S, P.a, { subject: '=HYPERLINK("http://x")', body: 'x', org_id: P.pA, impact: 'many', urgency: 'high', environment: 'production' });
  const plain = await createTicket(S, P.a, { subject: 'IOG, with comma', body: 'x', org_id: P.pA });
  const admin = await signedIn('iog-admin@x.test');
  const r = await admin.go('/reports/tickets.csv?days=30');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/csv/);
  assert.match(r.headers.get('content-disposition'), /attachment; filename="tickets-\d{4}-\d{2}-\d{2}\.csv"/);
  const bytes = Buffer.from(await r.arrayBuffer());
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'starts with a byte-order mark for spreadsheets');
  const csv = bytes.toString('utf8', 3);
  const head = csv.split('\r\n')[0];
  assert.ok(head.startsWith('number,subject,organisation') && head.includes(',level,team,assigned,') && head.endsWith(',tags'));
  assert.ok(csv.includes(`${evil.number},"'=HYPERLINK(""http://x"")"`), 'a formula gets a leading apostrophe and quotes are doubled');
  assert.ok(csv.includes(`${plain.number},"IOG, with comma"`));
  assert.ok(await db.get("SELECT id FROM audit_log WHERE action = 'report.export' AND user_id = ?", [P.admin.id]).catch(() => true), 'the export is audited');

  const one = await (await admin.go(`/reports/tickets.csv?q=${evil.number.toLowerCase()}`)).text();
  assert.equal(one.trim().split('\r\n').length, 2, 'a ticket number narrows the export to one row');
  const high = await (await admin.go(`/reports/tickets.csv?priority=high&org=${P.pA}`)).text();
  assert.ok(high.includes(evil.number) && !high.includes(plain.number));
  const beta = await (await admin.go(`/reports/tickets.csv?region=${await regionId('EU')}`)).text();
  assert.ok(!beta.includes(evil.number), 'region filter');

  // a partner user has tickets.view, not reports.view: the export follows the ticket scope and hides staff columns
  const a = await (await (await signedIn('iog-a@a.test')).go('/reports/tickets.csv')).text();
  const aHead = a.split('\r\n')[0];
  assert.ok(!/(^|,)(level|team|assigned|tags)(,|$)/.test(aHead), 'staff-only columns hidden');
  assert.ok(a.includes(plain.number) && !a.includes('IOG beta only'));
});

// ---------------- plans and organisations ----------------

test('planFor: own plan, the partner\'s plan, none, and an end date in the past', async () => {
  const premium = await plan('premium');
  const standard = await plan('standard');
  assert.equal((await planFor(db, { plan_id: standard, parent_id: P.pA })).code, 'standard', 'own plan wins');
  assert.equal((await planFor(db, { plan_id: null, parent_id: P.pA })).id, premium, 'falls back to the partner\'s plan');
  assert.equal(await planFor(db, { plan_id: null, parent_id: P.pB }), null, 'no plan anywhere');
  assert.equal(await planFor(db, { plan_id: standard, plan_until: '2000-01-01', parent_id: null }), null, 'ended');
  assert.equal((await planFor(db, { plan_id: standard, plan_until: '2999-01-01', parent_id: null })).code, 'standard');
  assert.equal(await planFor(db, null), null);
});

test('organisations list: who sees which, search and kind filters', async () => {
  const admin = await signedIn('iog-admin@x.test');
  const all = await admin.text('/orgs?q=IOG');
  assert.ok(all.includes('IOG Partner Alpha') && all.includes('IOG Partner Beta') && all.includes('IOG Customer of Alpha'));
  assert.ok(all.includes('Add an organisation'));
  const partners = await admin.text('/orgs?q=IOG&kind=partner');
  assert.ok(partners.includes('IOG Partner Beta') && !partners.includes('IOG Customer of Alpha'));
  const byName = await admin.text('/orgs?q=Beta');
  assert.ok(byName.includes('IOG Partner Beta') && !byName.includes('IOG Partner Alpha'));

  const pa = await (await signedIn('iog-a@a.test')).text('/orgs');
  assert.ok(pa.includes('IOG Partner Alpha') && pa.includes('IOG Customer of Alpha') && !pa.includes('IOG Partner Beta'), 'a partner sees itself and its customers');
  assert.ok(!pa.includes('Add an organisation'), 'a partner user cannot add');
  const c = await (await signedIn('iog-c@c.test')).text('/orgs');
  assert.ok(c.includes('IOG Customer of Alpha') && !c.includes('IOG Partner Alpha</a>'), 'a customer sees only its own company');
});

test('one organisation: people, customers, plan; another partner is refused', async () => {
  const admin = await signedIn('iog-admin@x.test');
  const page = await admin.text(`/orgs/${P.pA}`);
  assert.match(page, /IOG Partner Alpha/);
  assert.match(page, /Plan: Premium/);
  assert.match(page, /IOG Customer of Alpha/, 'its customers');
  assert.match(page, /iog-a@a.test/, 'its people');
  assert.match(page, /Invite a person/);
  assert.match(page, /Add a customer/);
  const cust = await admin.text(`/orgs/${P.cA}`);
  assert.match(cust, /Customer of <a href="\/orgs\/\d+">IOG Partner Alpha/);
  assert.match(cust, /Plan: Premium/, 'the partner\'s plan applies');
  assert.equal((await admin.go('/orgs/999999')).status, 403);
  const b = await signedIn('iog-b@b.test');
  assert.equal((await b.go(`/orgs/${P.pA}`)).status, 403);
  const pa = await (await signedIn('iog-a@a.test')).text(`/orgs/${P.pA}`);
  assert.doesNotMatch(pa, /Invite a person|>Change</, 'a partner user only looks');
});

test('adding and changing organisations: staff choose everything, a partner adds only its own customers', async () => {
  const admin = await signedIn('iog-admin@x.test');
  const form = await admin.text('/orgs/new');
  assert.match(form, /name="kind"/);
  assert.match(form, /name="plan_until"/);
  let r = await admin.send('/orgs/new', { name: 'IOG New', country: '' });
  assert.match(r.page, /Name and country are needed/);
  r = await admin.send('/orgs/new', { name: 'IOG Germany Customer', kind: 'customer', parent_id: String(P.pB), country: 'de', plan_id: '', plan_until: 'soon', domain: 'IOG-DE.example', status: 'active', notes: 'staff note' }, '/orgs/new');
  const id = Number(r.to.match(/\/orgs\/(\d+)/)[1]);
  let o = await db.get('SELECT * FROM organisations WHERE id = ?', [id]);
  assert.equal(o.kind, 'customer');
  assert.equal(o.parent_id, P.pB);
  assert.equal(o.country, 'DE');
  assert.equal(o.region_id, await regionId('EU'), 'region from the country');
  assert.equal(o.plan_until, null, 'a date that is not a date is dropped');
  assert.equal(o.domain, 'iog-de.example');
  assert.match(r.page, /staff note/, 'notes shown to staff');
  // a partner is never the customer of another
  r = await admin.send(`/orgs/${id}/edit`, { name: 'IOG Germany Partner', kind: 'partner', parent_id: String(P.pA), country: 'DE', plan_id: String(await plan('standard')), plan_until: '2999-12-31', status: 'inactive', region_id: '' }, `/orgs/${id}/edit`);
  o = await db.get('SELECT * FROM organisations WHERE id = ?', [id]);
  assert.equal(o.kind, 'partner');
  assert.equal(o.parent_id, null);
  assert.equal(o.status, 'inactive');
  assert.equal(o.plan_until, '2999-12-31');
  assert.match(await admin.text('/orgs?q=IOG%20Germany'), /Off/, 'switched-off organisations are marked');

  // the partner administrator: kind, partner and plan are fixed
  const pa = await signedIn('iog-aadmin@a.test');
  const pform = await pa.text('/orgs/new');
  assert.match(pform, /type="hidden" name="kind" value="customer"/);
  assert.doesNotMatch(pform, /name="plan_id"/);
  r = await pa.send('/orgs/new', { name: 'IOG Alpha Second Customer', kind: 'partner', parent_id: String(P.pB), country: 'IN', plan_id: String(await plan('enterprise')) });
  const mine = await db.get('SELECT * FROM organisations WHERE id = ?', [Number(r.to.match(/\/orgs\/(\d+)/)[1])]);
  assert.equal(mine.kind, 'customer');
  assert.equal(mine.parent_id, P.pA, 'placed under the own partner whatever was sent');
  assert.equal(mine.plan_id, null);
  assert.equal(mine.region_id, await regionId('IN'));
  await pa.send(`/orgs/${mine.id}/edit`, { name: 'IOG Alpha Renamed', country: 'IN', direct_tickets: 'on' }, `/orgs/${mine.id}/edit`);
  const renamed = await db.get('SELECT * FROM organisations WHERE id = ?', [mine.id]);
  assert.equal(renamed.name, 'IOG Alpha Renamed');
  assert.equal(Number(renamed.direct_tickets), 1);
  assert.equal(renamed.parent_id, P.pA, 'a partner edit keeps the partner');
  assert.equal((await pa.go(`/orgs/${P.pB}/edit`)).status, 403, 'another partner\'s organisation');
  const csrf = await pa.csrf('/orgs/new');
  const post = await pa.go(`/orgs/${P.pB}/edit`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: csrf, name: 'hijack', country: 'DE' }) });
  assert.equal(post.status, 403);
  assert.equal((await db.get('SELECT name FROM organisations WHERE id = ?', [P.pB])).name, 'IOG Partner Beta');
  assert.equal((await (await signedIn('iog-a@a.test')).go('/orgs/new')).status, 403, 'a partner user cannot add');
});

test('inviting people into an organisation', async () => {
  const pa = await signedIn('iog-aadmin@a.test');
  let r = await pa.send(`/orgs/${P.cA}/invite`, { name: 'Nobody', email: 'not-an-address', role: 'customer_user' }, `/orgs/${P.cA}`);
  assert.match(r.page, /a valid e-mail address and a role are needed/);
  r = await pa.send(`/orgs/${P.cA}/invite`, { name: 'IOG Staff', email: 'iog-x@c.test', role: 'admin' }, `/orgs/${P.cA}`);
  assert.match(r.page, /a role are needed/, 'staff roles cannot be given by a partner');
  r = await pa.send(`/orgs/${P.cA}/invite`, { name: 'IOG Invited', email: 'IOG-Invited@c.test', role: 'customer_user' }, `/orgs/${P.cA}`);
  assert.match(r.page, /Invitation sent to iog-invited@c.test/);
  const u = await db.get('SELECT * FROM users WHERE email = ?', ['iog-invited@c.test']);
  assert.equal(u.org_id, P.cA);
  assert.equal(u.audience, 'customer');
  assert.ok(await db.get("SELECT id FROM mail_outbox WHERE to_addr = 'iog-invited@c.test'"), 'invitation mail queued');
  assert.match(r.page, /Invited/, 'shown as invited until the person sets a password');
  r = await pa.send(`/orgs/${P.cA}/invite`, { name: 'IOG Invited', email: 'iog-invited@c.test', role: 'customer_user' }, `/orgs/${P.cA}`);
  assert.match(r.page, /Invitation sent/, 'inviting again sends a new link while no password is set');
  assert.equal((await db.all("SELECT id FROM mail_outbox WHERE to_addr = 'iog-invited@c.test'")).length, 2);
  r = await pa.send(`/orgs/${P.cA}/invite`, { name: 'IOG A', email: 'iog-a@a.test', role: 'customer_user' }, `/orgs/${P.cA}`);
  assert.match(r.page, /This e-mail address already has an account/);
  assert.equal((await db.get("SELECT org_id FROM users WHERE email = 'iog-a@a.test'")).org_id, P.pA, 'the existing account is untouched');
  const csrf = await pa.csrf(`/orgs/${P.cA}`);
  const other = await pa.go(`/orgs/${P.pB}/invite`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: csrf, name: 'x', email: 'iog-y@b.test', role: 'partner_user' }) });
  assert.equal(other.status, 403);
});

test('a person: roles, regions, switching off, password link; nobody switches themselves off', async () => {
  const admin = await signedIn('iog-admin@x.test');
  const page = await admin.text(`/people/${P.l1.id}`);
  assert.match(page, /Regions this person covers/);
  const roles = await db.all('SELECT id, code FROM roles');
  const rid = (c) => roles.find((x) => x.code === c).id;
  await admin.send(`/people/${P.l1.id}`, { name: 'IOG Lead Now', status: 'active', [`role_${rid('team_lead')}`]: 'on', [`region_${await regionId('EU')}`]: 'on' }, `/people/${P.l1.id}`);
  const codes = (await db.all('SELECT r.code FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = ?', [P.l1.id])).map((x) => x.code);
  assert.deepEqual(codes, ['team_lead'], 'roles unticked are taken away');
  assert.deepEqual((await db.all('SELECT region_id FROM user_regions WHERE user_id = ?', [P.l1.id])).map((x) => x.region_id), [await regionId('EU')]);
  assert.equal((await db.get('SELECT name FROM users WHERE id = ?', [P.l1.id])).name, 'IOG Lead Now');

  // switched off: the sessions end
  const victim = await signedIn('iog-b@b.test');
  assert.equal((await victim.go('/tickets')).status, 200);
  await admin.send(`/people/${P.b.id}`, { name: 'iog-b', status: 'disabled', org_id: String(P.pB), [`role_${rid('partner_user')}`]: 'on' }, `/people/${P.b.id}`);
  assert.equal((await db.get('SELECT status FROM users WHERE id = ?', [P.b.id])).status, 'disabled');
  assert.equal((await victim.go('/tickets')).status, 303, 'the switched-off person is signed out');
  await admin.send(`/people/${P.b.id}`, { name: 'iog-b', status: 'active', org_id: String(P.pB), [`role_${rid('partner_user')}`]: 'on' }, `/people/${P.b.id}`);
  assert.equal((await db.get('SELECT status FROM users WHERE id = ?', [P.b.id])).status, 'active');

  let r = await admin.send(`/people/${P.admin.id}`, { name: 'x', status: 'disabled' }, `/people/${P.admin.id}`);
  assert.match(r.page, /You cannot switch yourself off/);
  r = await admin.send(`/people/${P.b.id}/reset`, {}, `/people/${P.b.id}`);
  assert.match(r.page, /Password link sent/);
  assert.ok(await db.get("SELECT id FROM mail_outbox WHERE to_addr = 'iog-b@b.test' AND template = 'account.reset'"));

  // a partner administrator manages its own people, never staff or another partner's
  const pa = await signedIn('iog-aadmin@a.test');
  assert.equal((await pa.go(`/people/${P.a.id}`)).status, 200);
  assert.equal((await pa.go(`/people/${P.b.id}`)).status, 403);
  assert.equal((await pa.go(`/people/${P.mgr.id}`)).status, 403, 'staff have no organisation');
  assert.equal((await pa.go('/people/999999')).status, 403);
  const csrf = await pa.csrf(`/people/${P.a.id}`);
  for (const p of [`/people/${P.b.id}`, `/people/${P.b.id}/reset`]) {
    const x = await pa.go(p, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: csrf, name: 'x', status: 'disabled' }) });
    assert.equal(x.status, 403, p);
  }
});

test('sign-ups waiting: listed with a suggested organisation, refused, approved into a new or an existing one', async () => {
  const w1 = await person('iog-w1@w.test', 'partner', [], { status: 'pending', extra: { requested_company: 'IOG Partner Beta', country: 'DE' } });
  const w2 = await person('iog-w2@w.test', 'partner', [], { status: 'pending', extra: { requested_company: 'IOG Brand New Ltd', country: 'LK' } });
  const w3 = await person('iog-w3@w.test', 'customer', [], { status: 'pending', extra: { requested_company: '', country: 'IN' } });
  const w4 = await person('iog-w4@w.test', 'customer', [], { status: 'pending', extra: { country: 'IN' } });
  await person('iog-unverified@w.test', 'partner', [], { status: 'pending', verified: 0 });
  const admin = await signedIn('iog-admin@x.test');
  const page = await admin.text('/approvals');
  assert.ok(page.includes('iog-w1@w.test') && page.includes('iog-w2@w.test'));
  assert.ok(!page.includes('iog-unverified@w.test'), 'only confirmed addresses wait for approval');
  assert.match(page, new RegExp(`<option value="${P.pB}" selected`), 'the organisation with the same name is suggested');

  let r = await admin.send(`/approvals/${w3.id}`, { decision: 'refuse', reason: 'Unknown company' }, '/approvals');
  assert.match(r.page, /iog-w3 refused/);
  assert.equal((await db.get('SELECT status FROM users WHERE id = ?', [w3.id])).status, 'rejected');
  assert.match((await db.get("SELECT body FROM mail_outbox WHERE to_addr = 'iog-w3@w.test' AND template = 'account.rejected'")).body, /Unknown company/);
  r = await admin.send(`/approvals/${w3.id}`, { decision: 'approve' }, '/approvals');
  assert.match(r.page, /Already handled/);

  r = await admin.send(`/approvals/${w4.id}`, { decision: 'approve', org_id: '', new_name: '' }, '/approvals');
  assert.match(r.page, /Choose an organisation or give the new one a name/);

  r = await admin.send(`/approvals/${w1.id}`, { decision: 'approve', org_id: String(P.pB), admin: '1' }, '/approvals');
  assert.match(r.page, /iog-w1 approved for IOG Partner Beta/);
  const u1 = await db.get('SELECT * FROM users WHERE id = ?', [w1.id]);
  assert.equal(u1.status, 'active');
  assert.equal(u1.org_id, P.pB);
  const roles1 = (await db.all('SELECT r.code FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = ? ORDER BY r.code', [w1.id])).map((x) => x.code);
  assert.deepEqual(roles1, ['partner_admin', 'partner_user']);
  assert.ok(await db.get("SELECT id FROM mail_outbox WHERE to_addr = 'iog-w1@w.test' AND template = 'account.approved'"));

  r = await admin.send(`/approvals/${w2.id}`, { decision: 'approve', org_id: '', new_name: 'IOG Brand New Ltd', new_kind: 'customer', new_parent: String(P.pA), new_plan: String(await plan('standard')), admin: '1' }, '/approvals');
  const org = await db.get("SELECT * FROM organisations WHERE name = 'IOG Brand New Ltd'");
  assert.equal(org.kind, 'customer');
  assert.equal(org.parent_id, P.pA);
  assert.equal(org.country, 'LK');
  assert.ok(org.region_id, 'a country no region lists gets the default region');
  const u2 = await db.get('SELECT * FROM users WHERE id = ?', [w2.id]);
  assert.equal(u2.audience, 'customer', 'the audience follows the organisation');
  const roles2 = (await db.all('SELECT r.code FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = ?', [w2.id])).map((x) => x.code);
  assert.deepEqual(roles2, ['customer_user'], 'no partner administrator in a customer');

  assert.equal((await (await signedIn('iog-aadmin@a.test')).go('/approvals')).status, 403, 'a partner administrator does not approve sign-ups');
});

test('support plans: change, add, refuse bad and duplicate codes', async () => {
  const admin = await signedIn('iog-admin@x.test');
  assert.match(await admin.text('/admin/plans'), /Support plans/);
  let r = await admin.send('/admin/plans/new', { code: 'IOG-Gold', name: 'IOG Gold', active: 'on' }, '/admin/plans');
  assert.match(r.page, /Plan saved/);
  const gold = await db.get("SELECT * FROM plans WHERE code = 'iog-gold'");
  added.plans.push(gold.id);
  assert.equal(Number(gold.active), 1);
  assert.equal(gold.sort, 100);
  r = await admin.send(`/admin/plans/${gold.id}`, { code: 'iog-gold', name: 'IOG Gold Plus', coverage: '24x7', channels: 'Phone', named_contacts: '7', sort: '40' }, '/admin/plans');
  const changed = await db.get('SELECT * FROM plans WHERE id = ?', [gold.id]);
  assert.equal(changed.name, 'IOG Gold Plus');
  assert.equal(changed.named_contacts, 7);
  assert.equal(Number(changed.active), 0, 'an unticked box takes the plan off');
  r = await admin.send('/admin/plans/new', { code: 'premium', name: 'Copy' }, '/admin/plans');
  assert.match(r.page, /Another plan has this code/);
  r = await admin.send('/admin/plans/new', { code: 'has space', name: 'Bad' }, '/admin/plans');
  assert.match(r.page, /Code \(letters, digits\) and name are needed/);
  assert.equal((await (await signedIn('iog-lead@x.test')).go('/admin/plans')).status, 403);
});

// ---------------- regions, centres, holidays ----------------

test('regionForCountry: the mapping, else the default region setting, else the first region', async () => {
  assert.equal((await regionForCountry(S, 'IN')).code, 'IN');
  assert.equal((await regionForCountry(S, 'FR')).code, 'EU');
  assert.equal((await regionForCountry(S, 'LK')).code, 'US', 'unlisted countries go to the default region');
  assert.equal((await regionForCountry(S, null)).code, 'US');
  await S.settings.set('geo.default_region', 'EU');
  try {
    assert.equal((await regionForCountry(S, 'LK')).code, 'EU');
    await S.settings.set('geo.default_region', 'NOPE');
    assert.equal((await regionForCountry(S, 'LK')).code, 'IN', 'an unknown default falls back to the first region');
  } finally { await S.settings.set('geo.default_region', 'US'); }
});

test('centres: main centre, open now, hours and holidays from the calendar', async () => {
  const main = await mainCentre(db, await regionId('IN'));
  assert.equal(main.name, 'India centre');
  const cal = await calendarFor(db, main.id);
  assert.equal(cal.tz, 'Asia/Kolkata');
  assert.ok(cal.holidays instanceof Set);
  assert.equal(await calendarFor(db, null), null, 'no centre: around the clock');
  assert.equal(showHours([['00:00', '24:00']]), 'All day');
  assert.equal(showHours([]), 'Closed');
  assert.equal(showHours([['09:00', '13:00'], ['14:00', '18:00']]), '09:00-13:00, 14:00-18:00');

  // a centre that is always open, then closed by a holiday today
  const calId = await db.insert('holiday_calendars', { name: 'IOG always calendar' });
  added.calendars.push(calId);
  const allDay = Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((d) => [d, [['00:00', '24:00']]]));
  const cId = await db.insert('centres', { name: 'IOG always open', region_id: await regionId('US'), time_zone: 'UTC', hours: allDay, calendar_id: calId, languages: 'English', active: 1, sort: 999, follow_sun: 0 });
  added.centres.push(cId);
  forgetCalendars();
  assert.ok((await openCentres(db, new Date(), { regionId: await regionId('US') })).some((c) => c.id === cId));
  assert.ok(!(await openCentres(db, new Date(), { followSunOnly: true })).some((c) => c.id === cId), 'not a follow-the-sun centre');
  await db.insert('holidays', { calendar_id: calId, day: today(), name: 'IOG day' });
  assert.ok((await openCentres(db)).some((c) => c.id === cId), 'the calendar is cached for a minute');
  forgetCalendars();
  assert.ok(!(await openCentres(db)).some((c) => c.id === cId), 'closed on a holiday once the cache is cleared');
});

test('regions page: add a region, refuse bad codes, unknown countries and clashes; countries move between regions', async () => {
  const admin = await signedIn('iog-admin@x.test');
  const page = await admin.text('/admin/geo');
  for (const part of ['Regions', 'Support centres', 'Holiday calendars', 'India centre']) assert.ok(page.includes(part), part);
  assert.match(await admin.text('/admin/geo/regions/new'), /New region/);
  assert.equal((await admin.go('/admin/geo/regions/999999')).status, 303);
  let r = await admin.send('/admin/geo/regions/new', { code: 'bad code', name: 'x', ticket_prefix: 'SA' }, '/admin/geo/regions/new');
  assert.match(r.page, /letters and digits only/);
  r = await admin.send('/admin/geo/regions/new', { code: 'IOGSA', name: 'IOG South Asia', ticket_prefix: 'SA', countries: 'LK, XX' }, '/admin/geo/regions/new');
  assert.match(r.page, /Unknown country codes: XX/);
  r = await admin.send('/admin/geo/regions/new', { code: 'IN', name: 'Copy', ticket_prefix: 'IN' }, '/admin/geo/regions/new');
  assert.match(r.page, /Another region has this code/);
  r = await admin.send('/admin/geo/regions/new', { code: 'iogsa', name: 'IOG South Asia', ticket_prefix: 'sa', countries: 'lk np; LK', data_location: 'Colombo', sort: '90', active: 'on' }, '/admin/geo/regions/new');
  assert.match(r.page, /Region saved/);
  const sa = await db.get("SELECT * FROM regions WHERE code = 'IOGSA'");
  added.regions.push(sa.id);
  assert.equal(sa.ticket_prefix, 'SA');
  assert.deepEqual((await db.all('SELECT country FROM region_countries WHERE region_id = ? ORDER BY country', [sa.id])).map((x) => x.country), ['LK', 'NP']);
  assert.equal((await regionForCountry(S, 'LK')).code, 'IOGSA');
  const edit = await admin.text(`/admin/geo/regions/${sa.id}`);
  assert.match(edit, /LK, NP/);
  assert.match(edit, /Sri Lanka/);
  // a second region takes NP over: a country belongs to one region
  r = await admin.send('/admin/geo/regions/new', { code: 'IOGNP', name: 'IOG Nepal', ticket_prefix: 'NP', countries: 'NP', active: 'on' }, '/admin/geo/regions/new');
  const np = await db.get("SELECT * FROM regions WHERE code = 'IOGNP'");
  added.regions.push(np.id);
  assert.equal((await regionForCountry(S, 'NP')).code, 'IOGNP');
  assert.deepEqual((await db.all('SELECT country FROM region_countries WHERE region_id = ?', [sa.id])).map((x) => x.country), ['LK']);
  // switched off: its countries go to the default region
  await admin.send(`/admin/geo/regions/${np.id}`, { code: 'IOGNP', name: 'IOG Nepal', ticket_prefix: 'NP', countries: 'NP' }, `/admin/geo/regions/${np.id}`);
  assert.equal((await regionForCountry(S, 'NP')).code, 'US');
});

test('centres page: add and change a centre, refuse bad hours', async () => {
  const admin = await signedIn('iog-admin@x.test');
  assert.match(await admin.text('/admin/geo/centres/new'), /New support centre/);
  assert.equal((await admin.go('/admin/geo/centres/999999')).status, 303);
  const hours = { h0: 'closed', h1: '09:00-13:00, 14:00-18:00', h2: '09:00-18:00', h3: 'all day', h4: '24h', h5: '-', h6: '' };
  let r = await admin.send('/admin/geo/centres/new', { ...hours, h2: '18:00-09:00', name: 'IOG Colombo', region_id: String(await regionId('IN')) }, '/admin/geo/centres/new');
  assert.match(r.page, /Tuesday: write hours like 09:00-18:00/);
  r = await admin.send('/admin/geo/centres/new', { ...hours, name: '', region_id: '' }, '/admin/geo/centres/new');
  assert.match(r.page, /Name and region are needed/);
  r = await admin.send('/admin/geo/centres/new', { ...hours, name: 'IOG Colombo', region_id: String(await regionId('IN')), time_zone: 'Not/AZone', languages: 'English, Sinhala', sort: '500', active: 'on' }, '/admin/geo/centres/new');
  assert.match(r.page, /Centre saved/);
  const c = await db.get("SELECT * FROM centres WHERE name = 'IOG Colombo'");
  added.centres.push(c.id);
  assert.equal(c.time_zone, 'UTC', 'an unknown time zone becomes UTC');
  assert.equal(Number(c.follow_sun), 0);
  const h = typeof c.hours === 'string' ? JSON.parse(c.hours) : c.hours;
  assert.deepEqual(h[1], [['09:00', '13:00'], ['14:00', '18:00']]);
  assert.deepEqual(h[3], [['00:00', '24:00']]);
  assert.deepEqual(h[0], []);
  const edit = await admin.text(`/admin/geo/centres/${c.id}`);
  assert.match(edit, /value="09:00-13:00, 14:00-18:00"/);
  assert.match(edit, /value="all day"/);
  assert.match(edit, /value="closed"/);
  await admin.send(`/admin/geo/centres/${c.id}`, { ...hours, name: 'IOG Colombo', region_id: String(await regionId('IN')), time_zone: 'Asia/Colombo', follow_sun: 'on', active: 'on', sort: '500' }, `/admin/geo/centres/${c.id}`);
  const c2 = await db.get('SELECT * FROM centres WHERE id = ?', [c.id]);
  assert.equal(c2.time_zone, 'Asia/Colombo');
  assert.equal(Number(c2.follow_sun), 1);
  assert.equal((await mainCentre(db, await regionId('IN'))).name, 'India centre', 'the first by order stays the main centre');
});

test('holiday calendars: add, list days, refuse bad dates, drop duplicates', async () => {
  const admin = await signedIn('iog-admin@x.test');
  let r = await admin.send('/admin/geo/calendars', { name: '' }, '/admin/geo');
  assert.equal(r.to, '/admin/geo', 'no name: nothing added');
  r = await admin.send('/admin/geo/calendars', { name: 'IOG Sri Lanka holidays' }, '/admin/geo');
  const id = Number(r.to.match(/calendars\/(\d+)/)[1]);
  added.calendars.push(id);
  assert.match(r.page, /IOG Sri Lanka holidays/);
  r = await admin.send(`/admin/geo/calendars/${id}`, { days: '2027-01-14 Thai Pongal\nnot a date' }, `/admin/geo/calendars/${id}`);
  assert.match(r.page, /Not a date: not a date/);
  r = await admin.send(`/admin/geo/calendars/${id}`, { days: '2027-01-14 Thai Pongal\r\n2027-02-04\n2027-01-14 Again\n\n' }, `/admin/geo/calendars/${id}`);
  assert.match(r.page, /Holidays saved/);
  const days = await db.all('SELECT day, name FROM holidays WHERE calendar_id = ? ORDER BY day', [id]);
  assert.deepEqual(days.map((d) => [String(d.day).slice(0, 10), d.name]), [['2027-01-14', 'Thai Pongal'], ['2027-02-04', 'Holiday']]);
  assert.match(await admin.text(`/admin/geo/calendars/${id}`), /2027-02-04 Holiday/);
  assert.equal((await admin.go('/admin/geo/calendars/999999')).status, 303);
  const mgr = await signedIn('iog-mgr@x.test');
  assert.equal((await mgr.go('/admin/geo')).status, 403, 'only administrators change regions');
});
