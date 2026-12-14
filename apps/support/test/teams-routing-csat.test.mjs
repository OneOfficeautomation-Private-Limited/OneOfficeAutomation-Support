// Teams and staff, standard answers, routing (rules, picking a person, follow the sun) and the satisfaction survey.
// Everything here happens in a region of its own (TRX) so the other test files' routing is untouched on the shared
// MySQL test database; the region, its centres, teams, rules and standard answers are removed at the end.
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
import { levels, nextLevel, teamFor } from '../src/modules/teams.mjs';
import { pickPerson, routeTicket } from '../src/modules/routing.mjs';
import { forgetCalendars } from '../src/modules/geo.mjs';

const quiet = { info() {}, warn() {}, error(m) { if (!/job /.test(m)) console.error(m); } };
const PW = 'correct-horse-battery-9';
let dir;
let S;
let db;
let server;
let base;
const P = {};
const T = {};
let ipSeq = 0;

async function person(email, audience, roles, { org = null, regions = [] } = {}) {
  const id = await db.insert('users', { email, name: email.split('@')[0], password_hash: await hashPassword(PW), status: 'active', audience, email_verified: 1, created_at: now(), org_id: org });
  await grantRoles(db, id, roles);
  for (const r of regions) await db.insert('user_regions', { user_id: id, region_id: r });
  return fresh(id);
}
async function fresh(id) { const u = await db.get('SELECT * FROM users WHERE id = ?', [id]); u.access = await loadAccess(db, u); return u; }
const ticket = (id) => db.get('SELECT * FROM tickets WHERE id = ?', [id]);
const member = (team, user, extra = {}) => db.insert('team_members', { team_id: team, user_id: user, is_lead: 0, available: 1, active: 1, skills: [], ...extra });
const allDay = Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((d) => [d, [['00:00', '24:00']]]));
const closed = Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((d) => [d, []]));

function browser() {
  let cookie = '';
  const ip = `10.8.${Math.floor(++ipSeq / 250)}.${ipSeq % 250 + 1}`;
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
      const body = new URLSearchParams({ _csrf });
      for (const [k, v] of Object.entries(fields)) for (const x of [].concat(v)) body.append(k, x);
      return this.go(p, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body });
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
  dir = await mkdtemp(path.join(tmpdir(), 'ooa-support-trc-'));
  db = await createDb(process.env.TEST_DB === 'mysql'
    ? { dialect: 'mysql', host: process.env.DB_HOST ?? '127.0.0.1', port: Number(process.env.DB_PORT ?? 3306), user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME }
    : { dialect: 'sqlite' });
  const made = await createApp({ db, config: { site: { id: 'support', name: 'ONEOFFICEAUTOMATION support', cookie: 'ooa_support' }, baseUrl: 'http://127.0.0.1:1', dataDir: dir, docsUrl: '' }, modules, log: quiet });
  S = made.S;
  // a region of its own, with a centre that is always open and one that is always closed
  T.region = await db.insert('regions', { code: 'TRX', name: 'TRX test region', ticket_prefix: 'TRX', data_location: 'Test', active: 1, sort: 900 });
  T.open = await db.insert('centres', { name: 'TRX open centre', region_id: T.region, time_zone: 'UTC', hours: allDay, calendar_id: null, languages: 'English', active: 1, sort: 900, follow_sun: 1 });
  T.shut = await db.insert('centres', { name: 'TRX closed centre', region_id: T.region, time_zone: 'UTC', hours: closed, calendar_id: null, languages: 'English', active: 1, sort: 901, follow_sun: 1 });
  forgetCalendars();
  const team = (name, level, extra = {}) => db.insert('teams', { name, level, region_id: T.region, centre_id: null, product_areas: [], active: 1, sort: 900, ...extra });
  T.l1 = await team('TRX L1', 'L1', { centre_id: T.shut });
  T.l1studio = await team('TRX L1 Studio', 'L1', { product_areas: ['studio'], sort: 950 });
  T.l2 = await team('TRX L2', 'L2');
  T.org = await db.insert('organisations', { name: 'TRX Partner', kind: 'partner', country: 'IN', parent_id: null, plan_id: null, status: 'active', created_at: now(), region_id: T.region });
  P.admin = await person('trc-admin@x.test', 'staff', ['admin']);
  P.mgr = await person('trc-mgr@x.test', 'staff', ['support_manager'], { regions: [T.region] });
  P.lead = await person('trc-lead@x.test', 'staff', ['team_lead'], { regions: [T.region] });
  P.s1 = await person('trc-s1@x.test', 'staff', ['l1_agent'], { regions: [T.region] });
  P.s2 = await person('trc-s2@x.test', 'staff', ['l1_agent'], { regions: [T.region] });
  P.s3 = await person('trc-s3@x.test', 'staff', ['l1_agent'], { regions: [T.region] });
  P.p = await person('trc-p@p.test', 'partner', ['partner_user'], { org: T.org });
  P.pAdmin = await person('trc-padmin@p.test', 'partner', ['partner_user', 'partner_admin'], { org: T.org });
  for (const u of [P.s1, P.s2, P.s3]) await member(T.l1, u.id);
  await new Promise((ok) => { server = made.app.listen(0, '127.0.0.1', ok); });
  base = `http://127.0.0.1:${server.address().port}`;
  S.config.baseUrl = base;
});

after(async () => {
  server?.close();
  const teams = (await db.all('SELECT id FROM teams WHERE region_id = ? OR name LIKE ?', [T.region, 'TRX%'])).map((x) => x.id);
  for (const id of teams) {
    await db.run('DELETE FROM team_members WHERE team_id = ?', [id]);
    await db.run('DELETE FROM macros WHERE team_id = ?', [id]);
    await db.run('DELETE FROM teams WHERE id = ?', [id]);
  }
  await db.run('DELETE FROM routing_rules WHERE name LIKE ?', ['TRX%']);
  await db.run('DELETE FROM macros WHERE title LIKE ?', ['TRX%']);
  await db.run('DELETE FROM centres WHERE region_id = ?', [T.region]);
  await db.run('DELETE FROM user_regions WHERE region_id = ?', [T.region]);
  await db.run('DELETE FROM regions WHERE id = ?', [T.region]);
  forgetCalendars();
  await db.close();
  await rm(dir, { recursive: true, force: true });
});

// ---------------- levels and teams ----------------

test('levels in rank order; the next level and two levels up', async () => {
  assert.deepEqual((await levels(S)).map((l) => l.code), ['L1', 'L2', 'L3']);
  assert.equal((await nextLevel(S, 'L1')).code, 'L2');
  assert.equal((await nextLevel(S, 'L1', 2)).code, 'L3');
  assert.equal(await nextLevel(S, 'L3'), null);
});

test('teamFor: a team for the product area first, then the region\'s team, then a team for all regions', async () => {
  assert.equal((await teamFor(db, { level: 'L1', regionId: T.region, area: 'studio' })).id, T.l1studio, 'the area team wins');
  assert.equal((await teamFor(db, { level: 'L1', regionId: T.region, area: 'runner' })).id, T.l1, 'otherwise the region\'s general team');
  assert.equal((await teamFor(db, { level: 'L1', regionId: T.region, area: null })).id, T.l1);
  assert.equal((await teamFor(db, { level: 'L3', regionId: T.region, area: 'runner' })).name, 'Product experts L3', 'a team without region serves all');
  assert.equal(await teamFor(db, { level: 'L9', regionId: T.region, area: null }), null);
});

test('teams page: add a team, refuse an empty name, members with lead, skills, limits and leaving', async () => {
  const admin = await signedIn('trc-admin@x.test');
  const list = await admin.text('/admin/teams');
  assert.match(list, /TRX L1 Studio/);
  assert.match(list, /Studio \(building agents\)/, 'product areas by their label');
  assert.match(await admin.text('/admin/teams/new'), /New team/);
  assert.equal((await admin.go('/admin/teams/999999')).status, 303);
  let r = await admin.send('/admin/teams/new', { name: '', level: 'L1' }, '/admin/teams/new');
  assert.match(r.page, /A name is needed/);
  r = await admin.send('/admin/teams/new', { name: 'TRX Night', level: 'L7', region_id: String(T.region), centre_id: String(T.open), email: 'not mail', sort: '', area_runner: 'on', area_nope: 'on', active: 'on' }, '/admin/teams/new');
  assert.match(r.page, /Team saved/);
  const id = Number(r.to.match(/teams\/(\d+)/)[1]);
  let t = await db.get('SELECT * FROM teams WHERE id = ?', [id]);
  assert.equal(t.level, 'L1', 'an unknown level becomes the first');
  assert.equal(t.email, null, 'a bad address is dropped');
  assert.equal(t.sort, 100);
  assert.deepEqual(JSON.parse(t.product_areas), ['runner']);
  r = await admin.send(`/admin/teams/${id}`, { name: 'TRX Night', level: 'L2', email: 'night@x.test', sort: '5' }, `/admin/teams/${id}`);
  t = await db.get('SELECT * FROM teams WHERE id = ?', [id]);
  assert.equal(t.level, 'L2');
  assert.equal(Number(t.active), 0);
  assert.match(await admin.text('/admin/teams'), /TRX Night<\/a><span class="badge warn">Off/);

  // members: add one, then set lead, skills (unknown ones dropped), a limit; a partner cannot be added
  await admin.send(`/admin/teams/${id}/members`, { add_user: String(P.s1.id) }, `/admin/teams/${id}`);
  await admin.send(`/admin/teams/${id}/members`, { add_user: String(P.p.id) }, `/admin/teams/${id}`);
  let ms = await db.all('SELECT * FROM team_members WHERE team_id = ?', [id]);
  assert.deepEqual(ms.map((m) => m.user_id), [P.s1.id], 'only staff join teams');
  const m = ms[0].id;
  await admin.send(`/admin/teams/${id}/members`, { [`lead_${m}`]: 'on', [`keep_${m}`]: 'on', [`skills_${m}`]: ['runner', 'nope', 'studio'], [`max_${m}`]: '3', add_user: String(P.s1.id) }, `/admin/teams/${id}`);
  ms = await db.all('SELECT * FROM team_members WHERE team_id = ?', [id]);
  assert.equal(ms.length, 1, 'adding someone twice does nothing');
  assert.equal(Number(ms[0].is_lead), 1);
  assert.equal(Number(ms[0].available), 0, 'an unticked box means away');
  assert.equal(ms[0].max_open, 3);
  assert.deepEqual(JSON.parse(ms[0].skills), ['runner', 'studio']);
  const page = await admin.text(`/admin/teams/${id}`);
  assert.match(page, new RegExp(`name="lead_${m}" aria-label="Lead" checked`));
  assert.match(page, /<option value="runner" selected>/);
  await admin.send(`/admin/teams/${id}/members`, { [`max_${m}`]: '-2' }, `/admin/teams/${id}`);
  const gone = await db.get('SELECT * FROM team_members WHERE id = ?', [m]);
  assert.equal(Number(gone.active), 0, 'unticking "In team" takes the person out');
  assert.equal(gone.max_open, null, 'a negative limit means none');
  assert.equal((await (await signedIn('trc-lead@x.test')).go('/admin/teams')).status, 403);
});

test('staff list and inviting staff', async () => {
  await db.run('UPDATE team_members SET is_lead = 1 WHERE team_id = ? AND user_id = ?', [T.l1, P.s2.id]);
  await db.run('UPDATE team_members SET available = 0 WHERE team_id = ? AND user_id = ?', [T.l1, P.s3.id]);
  const admin = await signedIn('trc-admin@x.test');
  const page = await admin.text('/staff');
  assert.match(page, /TRX L1 \(lead\)/);
  assert.match(page, /TRX L1 \(away\)/);
  assert.match(page, /Invite a staff member/);
  assert.match(page, new RegExp(`<a href="/people/${P.s1.id}">`));
  const s1 = await (await signedIn('trc-s1@x.test')).text('/staff');
  assert.ok(s1.includes('trc-s2@x.test') && !s1.includes('Invite a staff member'), 'agents see the list, no invitations');
  assert.equal((await (await signedIn('trc-p@p.test')).go('/staff')).status, 403);

  let r = await admin.send('/staff/invite', { name: 'TRX New', email: 'bad', role: 'l1_agent' }, '/staff');
  assert.match(r.page, /Name, e-mail address and role are needed/);
  r = await admin.send('/staff/invite', { name: 'TRX New', email: 'trc-new@x.test', role: 'partner_user' }, '/staff');
  assert.match(r.page, /role are needed/, 'only staff roles');
  r = await admin.send('/staff/invite', { name: 'TRX New', email: 'TRC-New@x.test', role: 'l2_engineer' }, '/staff');
  assert.match(r.page, /Invitation sent to trc-new@x.test/);
  const u = await db.get("SELECT * FROM users WHERE email = 'trc-new@x.test'");
  assert.equal(u.audience, 'staff');
  r = await admin.send('/staff/invite', { name: 'TRX Again', email: 'trc-s1@x.test', role: 'l1_agent' }, '/staff');
  assert.match(r.page, /already has an account/);
  const pa = await signedIn('trc-padmin@p.test');
  r = await pa.send('/staff/invite', { name: 'Sneaky', email: 'trc-sneak@x.test', role: 'admin' }, '/me');
  assert.match(r.page, /Only administrators invite staff/);
  assert.equal(await db.get("SELECT id FROM users WHERE email = 'trc-sneak@x.test'"), undefined);
});

test('available or away from "My account"', async () => {
  await db.run('UPDATE team_members SET available = 1 WHERE user_id = ?', [P.s3.id]);
  const s3 = await signedIn('trc-s3@x.test');
  assert.match(await s3.text('/me'), /You are available for new tickets/);
  let r = await s3.send('/me/availability', { available: '0', back: '/me' }, '/me');
  assert.equal(r.to, '/me');
  assert.match(r.page, /You are away: new tickets go to others/);
  assert.equal(Number((await db.get('SELECT available FROM team_members WHERE user_id = ?', [P.s3.id])).available), 0);
  r = await s3.send('/me/availability', { available: '1', back: 'https://evil.example/' }, '/me');
  assert.equal(r.to, '/', 'only paths on this site are followed');
  assert.equal(Number((await db.get('SELECT available FROM team_members WHERE user_id = ?', [P.s3.id])).available), 1);
  assert.doesNotMatch(await (await signedIn('trc-p@p.test')).text('/me'), /available for new tickets/, 'partners have no such panel');
});

// ---------------- picking a person and routing ----------------

test('pickPerson: least busy, each in turn, skills first, limits and people who are away', async () => {
  const team = await db.get('SELECT * FROM teams WHERE id = ?', [T.l1]);
  const t = { product_area: 'runner' };
  assert.equal(await pickPerson(S, null, t, 'least_busy'), null);
  assert.equal(await pickPerson(S, team, t, 'none'), null);
  // give s1 two open tickets, s2 one: s3 is least busy
  for (const [u, n] of [[P.s1, 2], [P.s2, 1]]) for (let i = 0; i < n; i++) {
    const x = await createTicket(S, P.p, { subject: `TRX load ${u.email} ${i}`, body: 'x', org_id: T.org });
    await db.run('UPDATE tickets SET assignee_id = ? WHERE id = ?', [u.id, x.id]);
  }
  await db.run("UPDATE tickets SET assignee_id = NULL WHERE subject LIKE 'TRX load%' AND assignee_id = ?", [P.s3.id]);
  await db.run('UPDATE tickets SET assignee_id = NULL WHERE assignee_id = ? AND subject NOT LIKE ?', [P.s3.id, 'TRX load%']);
  assert.equal(await pickPerson(S, team, t, 'least_busy'), P.s3.id);
  await db.run('UPDATE team_members SET available = 0 WHERE team_id = ? AND user_id = ?', [T.l1, P.s3.id]);
  const busy = await db.all('SELECT assignee_id, COUNT(*) AS n FROM tickets WHERE assignee_id IN (?, ?) AND status_cat IN (\'new\', \'open\', \'waiting\') GROUP BY assignee_id', [P.s1.id, P.s2.id]);
  const lighter = busy.sort((a, b) => Number(a.n) - Number(b.n) || a.assignee_id - b.assignee_id)[0].assignee_id;
  assert.equal(await pickPerson(S, team, t, 'least_busy'), lighter, 'away people are skipped');
  // a limit: the lighter one is full
  await db.run('UPDATE team_members SET max_open = 0 WHERE team_id = ? AND user_id = ?', [T.l1, lighter]);
  const other = lighter === P.s1.id ? P.s2.id : P.s1.id;
  assert.equal(await pickPerson(S, team, t, 'least_busy'), other, 'full people are skipped');
  await db.run('UPDATE team_members SET max_open = NULL, available = 1 WHERE team_id = ?', [T.l1]);
  // skills: the one with the area gets it even when busier
  await db.run('UPDATE team_members SET skills = ? WHERE team_id = ? AND user_id = ?', ['["documents"]', T.l1, P.s1.id]);
  assert.equal(await pickPerson(S, team, { product_area: 'documents' }, 'least_busy'), P.s1.id);
  await db.run('UPDATE team_members SET skills = ? WHERE team_id = ?', ['[]', T.l1]);
  // each in turn: s1, s2, s3, then s1 again
  await db.run('UPDATE teams SET last_assigned_user_id = NULL WHERE id = ?', [T.l1]);
  const turns = [];
  for (let i = 0; i < 4; i++) turns.push(await pickPerson(S, await db.get('SELECT * FROM teams WHERE id = ?', [T.l1]), t, 'round_robin'));
  assert.deepEqual(turns, [P.s1.id, P.s2.id, P.s3.id, P.s1.id]);
  // nobody available
  await db.run('UPDATE team_members SET available = 0 WHERE team_id = ?', [T.l1]);
  assert.equal(await pickPerson(S, team, t, 'least_busy'), null);
  await db.run('UPDATE team_members SET available = 1 WHERE team_id = ?', [T.l1]);
});

test('routing rules: the first match chooses team, person and priority; otherwise level, region and area decide', async () => {
  const plain = await ticket((await createTicket(S, P.p, { subject: 'TRX plain', body: 'x', org_id: T.org, product_area: 'runner' })).id);
  assert.equal(plain.team_id, T.l1, 'no rule: the region\'s first-level team');
  assert.ok([P.s1.id, P.s2.id, P.s3.id].includes(plain.assignee_id));
  const studio = await ticket((await createTicket(S, P.p, { subject: 'TRX studio', body: 'x', org_id: T.org, product_area: 'studio' })).id);
  assert.equal(studio.team_id, T.l1studio, 'the area team');
  assert.equal(studio.assignee_id, null, 'the area team has nobody');

  await db.insert('routing_rules', { name: 'TRX off rule', sort: -10, active: 0, cond: {}, team_id: T.l2, assign: 'none' });
  await db.insert('routing_rules', { name: 'TRX defects to L2', sort: -5, active: 1, cond: { types: ['defect'], regions: [T.region] }, team_id: T.l2, assign: 'none', set_priority: 'critical' });
  try {
    const d = await ticket((await createTicket(S, P.p, { subject: 'TRX defect', body: 'x', org_id: T.org, type: 'defect' })).id);
    assert.equal(d.team_id, T.l2);
    assert.equal(d.level, 'L2');
    assert.equal(d.assignee_id, null);
    assert.equal(d.priority, 'critical');
    const q = await ticket((await createTicket(S, P.p, { subject: 'TRX question', body: 'x', org_id: T.org, type: 'question' })).id);
    assert.equal(q.team_id, T.l1, 'the rule does not match a question; the switched-off rule is ignored');
    // routing to a given level skips the rules; keepPerson leaves the assignee
    const up = await routeTicket(S, q, { level: 'L2', actor: P.lead, reason: 'TRX escalated', keepPerson: true });
    assert.equal(up.team_id, T.l2);
    assert.equal(up.assignee_id, q.assignee_id);
  } finally { await db.run('DELETE FROM routing_rules WHERE name LIKE ?', ['TRX%']); }
});

test('routing rules page: add with conditions, change, delete; only managers', async () => {
  const mgr = await signedIn('trc-mgr@x.test');
  assert.match(await mgr.text('/admin/routing'), /Routing rules/);
  assert.match(await mgr.text('/admin/routing/new'), /New routing rule/);
  assert.equal((await mgr.go('/admin/routing/999999')).status, 303);
  let r = await mgr.send('/admin/routing/new', { name: '' }, '/admin/routing/new');
  assert.match(r.page, /A name is needed/);
  r = await mgr.send('/admin/routing/new', {
    name: 'TRX security', sort: '7', active: 'on', areas: ['security', 'install'], priorities: 'high', regions: [String(T.region)], plans: [],
    team_id: String(T.l2), assign: 'round_robin', set_priority: 'critical',
  }, '/admin/routing/new');
  assert.match(r.page, /Rule saved/);
  assert.match(r.page, /TRX security/);
  assert.match(r.page, /Each in turn/);
  const rule = await db.get("SELECT * FROM routing_rules WHERE name = 'TRX security'");
  const cond = typeof rule.cond === 'string' ? JSON.parse(rule.cond) : rule.cond;
  assert.deepEqual(cond, { areas: ['security', 'install'], priorities: ['high'], regions: [T.region] });
  assert.equal(rule.assign, 'round_robin');
  const edit = await mgr.text(`/admin/routing/${rule.id}`);
  assert.match(edit, /<option value="security" selected>/);
  assert.match(edit, /Delete the rule/);
  await mgr.send(`/admin/routing/${rule.id}`, { name: 'TRX security', assign: 'bogus' }, `/admin/routing/${rule.id}`);
  const changed = await db.get('SELECT * FROM routing_rules WHERE id = ?', [rule.id]);
  assert.equal(changed.assign, null, 'an unknown way of picking means the default');
  assert.equal(Number(changed.active), 0);
  assert.match(await mgr.text('/admin/routing'), /TRX security<\/a><span class="badge warn">Off/);
  r = await mgr.send(`/admin/routing/${rule.id}/delete`, {}, `/admin/routing/${rule.id}`);
  assert.match(r.page, /Rule deleted/);
  assert.equal(await db.get('SELECT id FROM routing_rules WHERE id = ?', [rule.id]), undefined);
  assert.equal((await (await signedIn('trc-lead@x.test')).go('/admin/routing')).status, 403);
});

test('follow the sun: urgent open tickets leave a closed centre for a team of the same level in an open one', async () => {
  const job = S.module('routing').jobs.find((j) => j.name === 'follow-sun');
  const night = await db.insert('teams', { name: 'TRX L1 open centre', level: 'L1', region_id: T.region, centre_id: T.open, product_areas: [], active: 1, sort: -1000 });
  await member(night, P.s2.id);
  const t = await createTicket(S, P.p, { subject: 'TRX urgent at night', body: 'x', org_id: T.org });
  await db.run("UPDATE tickets SET team_id = ?, level = 'L1', priority = 'critical' WHERE id = ?", [T.l1, t.id]);
  const calm = await createTicket(S, P.p, { subject: 'TRX calm at night', body: 'x', org_id: T.org });
  await db.run("UPDATE tickets SET team_id = ?, level = 'L1', priority = 'low' WHERE id = ?", [T.l1, calm.id]);
  const before = { follow: await S.settings.get('routing.follow_sun'), prios: await S.settings.get('routing.follow_sun_priorities') };
  try {
    await job.run(S);
    assert.equal((await ticket(t.id)).team_id, T.l1, 'switched off: nothing moves');
    await S.settings.set('routing.follow_sun', true);
    await S.settings.set('routing.follow_sun_priorities', []);
    await job.run(S);
    assert.equal((await ticket(t.id)).team_id, T.l1, 'no priorities chosen: nothing moves');
    await S.settings.set('routing.follow_sun_priorities', ['critical']);
    forgetCalendars();
    await job.run(S);
    const moved = await ticket(t.id);
    assert.equal(moved.team_id, night, 'moved to the open centre\'s team');
    assert.equal(moved.assignee_id, P.s2.id);
    assert.ok(await db.get("SELECT id FROM ticket_events WHERE ticket_id = ? AND kind = 'handover'", [t.id]));
    assert.equal((await ticket(calm.id)).team_id, T.l1, 'low priority stays');
  } finally {
    await db.run('UPDATE teams SET active = 0 WHERE id = ?', [night]);
    await S.settings.set('routing.follow_sun', before.follow);
    await S.settings.set('routing.follow_sun_priorities', before.prios);
  }
});

// ---------------- standard answers ----------------

test('standard answers: pages, team-only answers, and a reply that uses one', async () => {
  const lead = await signedIn('trc-lead@x.test');
  assert.match(await lead.text('/admin/macros'), /Ask for logs/);
  assert.match(await lead.text('/admin/macros/new'), /New standard answer/);
  assert.equal((await lead.go('/admin/macros/999999')).status, 303);
  let r = await lead.send('/admin/macros/new', { title: 'TRX empty', body: '' }, '/admin/macros/new');
  assert.match(r.page, /Title and text are needed/);
  await lead.send('/admin/macros/new', { title: 'TRX hello', body: 'Hello {{name}} of {{org}}, ticket {{number}}. Regards, {{agent}}', set_status: 'waiting_partner', team_id: String(T.l1), internal: 'on', active: 'on', sort: '1' }, '/admin/macros/new');
  await lead.send('/admin/macros/new', { title: 'TRX studio only', body: 'For studio', team_id: String(T.l1studio), active: 'on' }, '/admin/macros/new');
  await lead.send('/admin/macros/new', { title: 'TRX switched off', body: 'Never', team_id: String(T.l1) }, '/admin/macros/new');
  const hello = await db.get("SELECT * FROM macros WHERE title = 'TRX hello'");
  const off = await db.get("SELECT * FROM macros WHERE title = 'TRX switched off'");
  assert.equal(Number(hello.internal), 1);
  assert.equal(Number(off.active), 0);
  const list = await lead.text('/admin/macros');
  assert.match(list, /TRX switched off<\/a><span class="badge warn">Off/);
  assert.match(list, /TRX L1/);
  await lead.send(`/admin/macros/${hello.id}`, { title: 'TRX hello', body: hello.body, set_status: 'waiting_partner', team_id: String(T.l1), internal: 'on', active: 'on', sort: '1' }, `/admin/macros/${hello.id}`);
  assert.match(await lead.text(`/admin/macros/${hello.id}`), /TRX hello/);

  // on a ticket of team L1: its answers and everyone's, not the studio team's nor the switched-off one
  const t = await ticket((await createTicket(S, P.p, { subject: 'TRX needs an answer', body: 'x', org_id: T.org })).id);
  assert.equal(t.team_id, T.l1);
  const mod = S.module('macros');
  const titles = (await mod.forTicket(S, null, t)).map((m) => m.title);
  assert.ok(titles.includes('TRX hello') && titles.includes('Ask for logs') && !titles.includes('TRX studio only') && !titles.includes('TRX switched off'));
  assert.equal(await mod.apply(S, { user: P.s1 }, t, off.id), null, 'a switched-off answer is not used');

  const s1 = await signedIn('trc-s1@x.test');
  const page = await s1.text(`/tickets/${t.number}`);
  assert.match(page, /Standard answer/);
  const fd = new FormData();
  fd.append('_csrf', page.match(/name="_csrf" value="([^"]+)"/)[1]);
  fd.append('body', 'TRX my own words.');
  fd.append('macro_id', String(hello.id));
  const res = await s1.go(`/tickets/${t.number}/reply`, { method: 'POST', body: fd });
  assert.equal(res.status, 303);
  const ev = await db.get("SELECT * FROM ticket_events WHERE ticket_id = ? AND body LIKE 'TRX my own words.%'", [t.id]);
  assert.equal(ev.body, `TRX my own words.\n\nHello trc-p of TRX Partner, ticket ${t.number}. Regards, trc-s1`);
  assert.equal(Number(ev.internal), 1, 'an internal answer makes an internal note');
  assert.equal((await ticket(t.id)).status, 'waiting_partner', 'the answer sets the state');
  assert.equal((await (await signedIn('trc-s2@x.test')).go('/admin/macros')).status, 403, 'agents use answers, they do not change them');
});

// ---------------- satisfaction ----------------

test('satisfaction: a link when resolved, one answer that can be changed, shown to staff only', async () => {
  const t = await ticket((await createTicket(S, P.p, { subject: 'TRX survey', body: 'x', org_id: T.org })).id);
  await changeTicket(S, t, P.s1, { status: 'resolved' });
  const c = await db.get('SELECT * FROM csat WHERE ticket_id = ?', [t.id]);
  assert.ok(c, 'a survey is sent');
  assert.equal(c.user_id, P.p.id);
  const mail = await db.get("SELECT * FROM mail_outbox WHERE template = 'csat.ask' AND ticket_id = ?", [t.id]);
  assert.match(mail.subject, new RegExp(`How did we do\\? \\[#${t.number}\\]`));
  const tk = mail.body.match(/\/csat\/([\w-]+)/)[1];
  // opened again and resolved again within a week: no second survey
  await changeTicket(S, await ticket(t.id), P.s1, { status: 'open' });
  await changeTicket(S, await ticket(t.id), P.s1, { status: 'resolved' });
  assert.equal((await db.all('SELECT id FROM csat WHERE ticket_id = ?', [t.id])).length, 1);

  const v = browser();
  const form = await v.text(`/csat/${tk}?r=4`);
  assert.match(form, new RegExp(`Ticket ${t.number}: TRX survey`));
  assert.match(form, /value="4" checked/, 'the rating from the e-mail link is chosen');
  assert.match(await v.text(`/csat/${'z'.repeat(30)}`), /This link is old or not valid/);
  assert.match(await v.text('/csat/short'), /This link is old or not valid/);
  const csrf = form.match(/name="_csrf" value="([^"]+)"/)[1];
  const post = (fields) => v.go(`/csat/${tk}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: csrf, ...fields }) });
  let r = await post({ rating: '9' });
  assert.equal(r.status, 303, 'a rating outside 1-5 is refused');
  assert.match(await v.text(r.headers.get('location')), /Choose a rating/);
  r = await post({ rating: '2', comment: 'TRX slow' });
  assert.match(await r.text(), /Thank you/);
  r = await post({ rating: '5', comment: '' });
  assert.match(await r.text(), /Thank you/);
  const answered = await db.get('SELECT * FROM csat WHERE id = ?', [c.id]);
  assert.equal(answered.rating, 5);
  assert.equal(answered.comment, null);
  assert.equal((await db.all("SELECT id FROM ticket_events WHERE ticket_id = ? AND kind = 'csat'", [t.id])).length, 1, 'one note on the ticket, at the first answer');
  assert.match(await v.text(`/csat/${tk}`), /value="5" checked/, 'the form shows the answer given');

  const staff = await (await signedIn('trc-s1@x.test')).text(`/tickets/${t.number}`);
  assert.match(staff, /<h2>Satisfaction<\/h2><p><strong>5 \/ 5<\/strong> Very good/);
  assert.doesNotMatch(await (await signedIn('trc-p@p.test')).text(`/tickets/${t.number}`), /<h2>Satisfaction<\/h2>/);

  // old links stop working after 30 days
  await db.run('UPDATE csat SET sent_at = ? WHERE id = ?', [now(new Date(Date.now() - 31 * 86400000)), c.id]);
  assert.match(await v.text(`/csat/${tk}`), /This link is old or not valid/);
  // staff who raise a ticket get no survey
  const own = await ticket((await createTicket(S, P.s1, { subject: 'TRX staff own', body: 'x', org_id: T.org })).id);
  await changeTicket(S, own, P.s1, { status: 'resolved' });
  assert.equal(await db.get('SELECT id FROM csat WHERE ticket_id = ?', [own.id]), undefined);
});
