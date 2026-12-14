// Documentation suggestions (page list from the docs site, panels, old /kb links) and the ticket pages: the list
// with its queues, filters and search, raising a ticket with extra fields and files, the ticket page, assigning,
// changing details and state, following, linking and merging, attachments, replies, housekeeping and the extra
// fields page. Names are unique and the team and fields added are removed, so the shared MySQL test database is safe.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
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
import { docPages } from '../src/modules/knowledge.mjs';

const quiet = { info() {}, warn() {}, error(m) { if (!/job /.test(m)) console.error(m); } };
const PW = 'correct-horse-battery-9';
let dir;
let S;
let db;
let server;
let base;
let docs;
let docsAnswer = 200;
let docsHits = 0;
const P = {};
let ipSeq = 0;

async function person(email, audience, roles, { org = null, regions = [] } = {}) {
  const id = await db.insert('users', { email, name: email.split('@')[0], password_hash: await hashPassword(PW), status: 'active', audience, email_verified: 1, created_at: now(), org_id: org });
  await grantRoles(db, id, roles);
  for (const r of regions) await db.insert('user_regions', { user_id: id, region_id: (await db.get('SELECT id FROM regions WHERE code = ?', [r])).id });
  return fresh(id);
}
async function fresh(id) { const u = await db.get('SELECT * FROM users WHERE id = ?', [id]); u.access = await loadAccess(db, u); return u; }
const ticket = (id) => db.get('SELECT * FROM tickets WHERE id = ?', [id]);
const raise = async (by, input) => ticket((await createTicket(S, by, { body: 'x', org_id: P.pA, ...input })).id);

function browser() {
  let cookie = '';
  const ip = `10.5.${Math.floor(++ipSeq / 250)}.${ipSeq % 250 + 1}`;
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
    /** A multipart form (files allowed); returns the redirect and the page with its message. */
    async multipart(p, fields, from, files = []) {
      const fd = new FormData();
      const token = await this.csrf(from);
      if (token && fields._csrf !== null) fd.append('_csrf', token);
      for (const [k, v] of Object.entries(fields)) if (v !== null && k !== '_csrf') fd.append(k, v);
      for (const [name, content] of files) fd.append('files', new Blob([content]), name);
      const r = await this.go(p, { method: 'POST', body: fd });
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
const numbersIn = (page) => new Set(page.match(/[A-Z]{2,3}-\d{6}/g) ?? []);

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'ooa-support-kt-'));
  // the docs site: a page list
  docs = createServer((req, res) => {
    docsHits += 1;
    if (req.url !== '/latest/pages.json' || docsAnswer !== 200) return res.writeHead(docsAnswer === 200 ? 404 : docsAnswer).end();
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify([
      { t: 'Excel workbook will not open', u: '/latest/excel-open.html', d: 'When a workbook stays closed' },
      { t: 'Scheduling runs', u: '/latest/schedule.html', d: 'Run agents at set times' },
      { t: 'Licence activation', u: '/latest/licence.html', d: '' },
    ]));
  });
  await new Promise((ok) => docs.listen(0, '127.0.0.1', ok));
  db = await createDb(process.env.TEST_DB === 'mysql'
    ? { dialect: 'mysql', host: process.env.DB_HOST ?? '127.0.0.1', port: Number(process.env.DB_PORT ?? 3306), user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME }
    : { dialect: 'sqlite' });
  const made = await createApp({ db, config: { site: { id: 'support', name: 'ONEOFFICEAUTOMATION support', cookie: 'ooa_support' }, baseUrl: 'http://127.0.0.1:1', dataDir: dir, docsUrl: `http://127.0.0.1:${docs.address().port}`, docsLinks: true }, modules, log: quiet });
  S = made.S;
  const IN = (await db.get("SELECT id FROM regions WHERE code = 'IN'")).id;
  const org = (name, kind, parent = null) => db.insert('organisations', { name, kind, country: 'IN', parent_id: parent, plan_id: null, status: 'active', created_at: now(), region_id: IN });
  P.pA = await org('KT Partner', 'partner');
  P.cA = await org('KT Customer', 'customer', P.pA);
  P.pB = await org('KT Other Partner', 'partner');
  await db.run('UPDATE organisations SET region_id = (SELECT id FROM regions WHERE code = ?) WHERE id = ?', ['EU', P.pB]);
  P.team = await db.insert('teams', { name: 'KT team', level: 'L1', region_id: IN, centre_id: null, product_areas: [], active: 1, sort: 9999 });
  P.admin = await person('kt-admin@x.test', 'staff', ['admin']);
  P.lead = await person('kt-lead@x.test', 'staff', ['team_lead'], { regions: ['IN'] });
  P.l1 = await person('kt-l1@x.test', 'staff', ['l1_agent'], { regions: ['IN'] });
  await db.insert('team_members', { team_id: P.team, user_id: P.l1.id, is_lead: 0, available: 0, active: 1, skills: [] });
  P.l1 = await fresh(P.l1.id);
  P.l2 = await person('kt-l2@x.test', 'staff', ['l2_engineer'], { regions: ['IN'] });
  P.a = await person('kt-a@a.test', 'partner', ['partner_user'], { org: P.pA });
  P.a2 = await person('kt-a2@a.test', 'partner', ['partner_user'], { org: P.pA });
  P.b = await person('kt-b@b.test', 'partner', ['partner_user'], { org: P.pB });
  await new Promise((ok) => { server = made.app.listen(0, '127.0.0.1', ok); });
  base = `http://127.0.0.1:${server.address().port}`;
  S.config.baseUrl = base;
});

after(async () => {
  server?.close();
  docs?.close();
  await db.run('DELETE FROM team_members WHERE team_id = ?', [P.team]);
  await db.run('UPDATE tickets SET team_id = NULL WHERE team_id = ?', [P.team]);
  await db.run('DELETE FROM teams WHERE id = ?', [P.team]);
  await db.run("DELETE FROM custom_fields WHERE fkey LIKE 'kt_%'");
  await db.close();
  await rm(dir, { recursive: true, force: true });
});

// ---------------- documentation suggestions ----------------

test('documentation: suggested while raising a ticket and to staff on a ticket; old /kb links go to the help centre', async () => {
  const a = await signedIn('kt-a@a.test');
  const step2 = await a.text('/tickets/new?subject=Excel+workbook+does+not+open&area=documents');
  assert.match(step2, /These articles may answer it/);
  assert.match(step2, new RegExp(`href="http://127.0.0.1:${docs.address().port}/latest/excel-open.html"`));
  assert.doesNotMatch(step2, /Licence activation/, 'pages with nothing in common are not offered');
  assert.doesNotMatch(await a.text('/tickets/new?subject=zzz+qqq'), /These articles may answer it/);
  const t = await raise(P.a, { subject: 'KT Scheduling runs stopped' });
  assert.match(await (await signedIn('kt-l1@x.test')).text(`/tickets/${t.number}`), /<summary>Documentation pages<\/summary>/);
  assert.doesNotMatch(await a.text(`/tickets/${t.number}`), /Documentation pages/, 'partners get the suggestions while raising, not on the ticket');
  S.config.docsLinks = false;
  try {
    assert.doesNotMatch(await a.text('/tickets/new?subject=Excel+workbook'), /These articles may answer it/, 'off unless DOCS_LINKS is on');
  } finally { S.config.docsLinks = true; }
  assert.equal((await a.go('/kb?q=excel%20open')).headers.get('location'), '/help/search?q=excel%20open');
  assert.equal((await a.go('/kb')).headers.get('location'), '/help/search');
  assert.match((await browser().go('/kb')).headers.get('location'), /^\/signin/);
});

test('documentation page list: kept 6 hours, the old list kept when the docs site fails, retried after 30 minutes', async (t) => {
  const hits = docsHits;
  const pages = await docPages(S);
  assert.equal(pages.length, 3);
  assert.equal(pages[0].words, 'excel workbook will not open when a workbook stays closed');
  assert.equal(docsHits, hits, 'still fresh: no new fetch');
  const real = Date.now();
  let offset = 7 * 3600000;
  t.mock.method(Date, 'now', () => real + offset);
  docsAnswer = 500;
  assert.equal((await docPages(S)).length, 3, 'the docs site fails: the old list stays');
  assert.equal(docsHits, hits + 1);
  await docPages(S);
  assert.equal(docsHits, hits + 1, 'no new try within 30 minutes');
  offset += 31 * 60000;
  docsAnswer = 200;
  assert.equal((await docPages(S)).length, 3);
  assert.equal(docsHits, hits + 2, 'tried again after 30 minutes');
  offset += 7 * 3600000;
  const url = S.config.docsUrl;
  S.config.docsUrl = '';
  try { assert.deepEqual(await docPages(S), [], 'no docs site configured'); } finally { S.config.docsUrl = url; }
});

// ---------------- the ticket list ----------------

test('ticket list: queues for staff and partners, filters, search, sort and old addresses', async () => {
  const t1 = await raise(P.a, { subject: 'KT list alpha', impact: 'all', urgency: 'critical', environment: 'production', product_area: 'studio' });
  const t2 = await raise(P.a, { subject: 'KT list beta', org_id: P.cA, product_area: 'runner' });
  const t3 = await raise(P.b, { subject: 'KT list other partner', org_id: P.pB });
  const t4 = await raise(P.a2, { subject: 'KT list waiting' });
  await db.run('UPDATE tickets SET assignee_id = ?, team_id = ? WHERE id = ?', [P.l1.id, P.team, t1.id]);
  await db.run('UPDATE tickets SET assignee_id = NULL WHERE id = ?', [t2.id]);
  await changeTicket(S, t4, P.l1, { status: 'waiting_partner' });
  await db.insert('ticket_watchers', { ticket_id: t2.id, user_id: P.l1.id });

  const l1 = await signedIn('kt-l1@x.test');
  const has = async (q, yes, no = []) => {
    const n = numbersIn(await l1.text(`/tickets${q}`));
    for (const t of yes) assert.ok(n.has(t.number), `${q} shows ${t.subject}`);
    for (const t of no) assert.ok(!n.has(t.number), `${q} hides ${t.subject}`);
  };
  const page = await l1.text('/tickets');
  assert.match(page, /Assigned to me/);
  assert.match(page, /Waiting on partner/);
  await has('', [t1], [t2, t3]);
  await has('?view=team', [t1], [t2]);
  await has('?view=unassigned', [t2], [t1]);
  await has('?view=waiting', [t4], [t1]);
  await has('?view=watching', [t2], [t1]);
  await has('?view=all', [t1, t2, t4], [t3]);
  await has('?view=bogus', [t1], [t2]);
  await has(`?view=all&q=${t2.number.toLowerCase()}`, [t2], [t1]);
  await has('?view=all&q=KT+list+beta', [t2], [t1]);
  await has('?view=all&priority=critical', [t1], [t2]);
  await has('?view=all&area=runner', [t2], [t1]);
  await has(`?view=all&team=${P.team}`, [t1], [t2]);
  await has(`?view=all&org=${P.cA}`, [t2], [t1]);
  await has('?view=all&status=waiting_partner', [t4], [t1]);
  await has('?view=all&level=L1&region=0', [t1, t2]);
  await has(`?view=all&assignee=${P.l1.id}`, [t1], [t2]);
  await has('?view=all&sort=priority', [t1]);
  await has('?view=all&sort=created', [t1]);
  await changeTicket(S, await ticket(t2.id), P.l1, { status: 'resolved' });
  await has('?view=closed', [t2], [t1]);
  // no team at all: the team queue is empty
  const l2 = await signedIn('kt-l2@x.test');
  assert.ok(!numbersIn(await l2.text('/tickets?view=team')).has(t1.number));

  const a = await signedIn('kt-a@a.test');
  const ap = await a.text('/tickets');
  assert.match(ap, /Raised by me/);
  assert.doesNotMatch(ap, /Assigned to me/);
  const an = numbersIn(await a.text('/tickets?view=all'));
  assert.ok(an.has(t1.number) && an.has(t4.number) && !an.has(t3.number));
  const mine = numbersIn(await a.text('/tickets?view=mine'));
  assert.ok(mine.has(t1.number) && !mine.has(t4.number), 'raised by me');
  const asked = numbersIn(await a.text(`/tickets?view=all&org=${P.pB}`));
  assert.ok(!asked.has(t3.number), 'asking for another partner\'s company shows nothing of it');
  assert.match(await (await signedIn('kt-admin@x.test')).text('/tickets'), /href="\/reports\/tickets\.csv\?/);
});

// ---------------- raising a ticket ----------------

test('new ticket: two steps, extra fields checked, files kept or refused, staff raise for others', async () => {
  await db.insert('custom_fields', { fkey: 'kt_ref', label: 'KT reference', ftype: 'text', options: [], required: 1, partner_edit: 1, active: 1, sort: 1 });
  await db.insert('custom_fields', { fkey: 'kt_count', label: 'KT count', ftype: 'number', options: [], required: 0, partner_edit: 1, active: 1, sort: 2 });
  await db.insert('custom_fields', { fkey: 'kt_kind', label: 'KT kind', ftype: 'select', options: ['red', 'blue'], required: 0, partner_edit: 1, active: 1, sort: 3 });
  await db.insert('custom_fields', { fkey: 'kt_flag', label: 'KT flag', ftype: 'checkbox', options: [], required: 0, partner_edit: 1, active: 1, sort: 4 });
  await db.insert('custom_fields', { fkey: 'kt_staff', label: 'KT staff only', ftype: 'date', options: [], required: 0, partner_edit: 0, active: 1, sort: 5 });
  const a = await signedIn('kt-a@a.test');
  const one = await a.text('/tickets/new?help=E-123&version=1.2');
  assert.match(one, /In a few words, what is wrong/);
  assert.match(one, /name="help" value="E-123"/);
  const from = '/tickets/new?subject=KT+raised+here&area=runner&help=E-123';
  const two = await a.text(from);
  assert.match(two, /Opened from the product help: E-123/);
  assert.match(two, /name="cf_kt_ref"[^>]*required/);
  assert.match(two, /<input type="checkbox" name="cf_kt_flag">/);
  assert.doesNotMatch(two, /cf_kt_staff/, 'staff-only fields are not asked of partners');
  assert.doesNotMatch(two, /On behalf of/);
  assert.match(two, /KT Customer/, 'a partner raises for its customers too');

  const base = { subject: 'KT raised here', org_id: String(P.pA), type: 'problem', product_area: 'runner', environment: 'test', impact: 'one', urgency: 'normal', body: 'KT what happened' };
  let r = await a.multipart('/tickets/new', { ...base, cf_kt_ref: '' }, from);
  assert.match(r.to, /^\/tickets\/new\?subject=KT%20raised%20here/);
  assert.match(r.page, /KT reference is needed/);
  r = await a.multipart('/tickets/new', { ...base, cf_kt_ref: 'R1', cf_kt_count: 'many' }, from);
  assert.match(r.page, /KT count: a number is needed/);
  r = await a.multipart('/tickets/new', { ...base, cf_kt_ref: 'R1', cf_kt_kind: 'green' }, from);
  assert.match(r.page, /KT kind: choose from the list/);
  r = await a.multipart('/tickets/new', { ...base, org_id: String(P.pB), cf_kt_ref: 'R1' }, from);
  assert.match(r.page, /may not raise tickets for this organisation/);
  r = await a.multipart('/tickets/new', { ...base, cf_kt_ref: 'R1', _csrf: null }, from);
  assert.equal(r.to, '/tickets/new');
  assert.match(r.page, /The form was too old/);
  r = await a.multipart('/tickets/new', { ...base, cf_kt_ref: 'R1', cf_kt_count: '3', cf_kt_kind: 'blue', cf_kt_flag: 'on' }, from, [['kt.log', 'KT log line'], ['kt.exe', 'MZ']]);
  assert.match(r.page, /Ticket [A-Z]+-\d{6} raised\. Not attached:/, 'the program is refused, the ticket is raised');
  const number = r.to.match(/\/tickets\/([A-Z]+-\d{6})/)[1];
  const t = await db.get('SELECT * FROM tickets WHERE number = ?', [number]);
  assert.deepEqual(JSON.parse(t.custom), { kt_ref: 'R1', kt_count: '3', kt_kind: 'blue', kt_flag: true });
  assert.equal(t.environment, 'test');
  assert.ok(await db.get("SELECT f.id FROM ticket_files tf JOIN files f ON f.id = tf.file_id WHERE tf.ticket_id = ? AND f.name = 'kt.log'", [t.id]));
  assert.match(r.page, /KT reference<\/dt><dd>R1/);
  assert.match(r.page, /KT flag<\/dt><dd>Yes/);

  // staff: on behalf of a partner, priority chosen, staff-only fields
  const admin = await signedIn('kt-admin@x.test');
  const sfrom = '/tickets/new?subject=KT+for+a+partner';
  const sform = await admin.text(sfrom);
  assert.match(sform, /On behalf of/);
  assert.match(sform, /From impact and urgency/);
  assert.match(sform, /cf_kt_staff/);
  r = await admin.multipart('/tickets/new', { ...base, subject: 'KT for a partner', requester_id: String(P.a2.id), priority: 'high', cf_kt_ref: 'S1' }, sfrom);
  const st = await db.get('SELECT * FROM tickets WHERE number = ?', [r.to.match(/\/tickets\/([A-Z]+-\d{6})/)[1]]);
  assert.equal(st.requester_id, P.a2.id);
  await db.run("UPDATE custom_fields SET active = 0 WHERE fkey LIKE 'kt_%'");
});

// ---------------- one ticket ----------------

test('ticket page: details for staff, a resolve button for partners, a closed ticket offers a follow-up', async () => {
  const t = await raise(P.a, { subject: 'KT page', product_version: '9.9' });
  const a = await signedIn('kt-a@a.test');
  let page = await a.text(`/tickets/${t.number}`);
  assert.match(page, /It is solved: resolve/);
  assert.doesNotMatch(page, /<dt>Level<\/dt>|Change details|<h2>Assign<\/h2>/);
  const staff = await (await signedIn('kt-lead@x.test')).text(`/tickets/${t.number}`);
  for (const part of ['<dt>Level</dt>', '<dt>Team</dt>', 'Change details', '<h2>Assign</h2>', 'kt-a@a.test', 'Reply or note', 'Internal note (partner does not see it)']) assert.ok(staff.includes(part), part);
  let r = await a.send(`/tickets/${t.number}/state`, { status: 'resolved' }, `/tickets/${t.number}`);
  assert.match(r.page, /State: Resolved/);
  assert.match(r.page, /It is not solved: open again/);
  r = await a.send(`/tickets/${t.number}/state`, { status: 'open' }, `/tickets/${t.number}`);
  assert.match(r.page, /State: Open/);
  assert.equal((await ticket(t.id)).reopen_count, 1);
  const csrf = await a.csrf(`/tickets/${t.number}`);
  const post = (b, p, fields) => b.go(p, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: csrf, ...fields }) });
  assert.equal((await post(a, `/tickets/${t.number}/state`, { status: 'waiting_partner' })).status, 403, 'partners only resolve or reopen');
  r = await a.send(`/tickets/${t.number}/state`, { status: 'nope' }, `/tickets/${t.number}`);
  assert.match(r.page, /Choose a state/);
  await changeTicket(S, await ticket(t.id), P.lead, { status: 'closed' });
  page = await a.text(`/tickets/${t.number}`);
  assert.match(page, /This ticket is closed\. <a href="\/tickets\/new\?subject=Follow-up%20to%20/);
  assert.doesNotMatch(page, /<h2>Reply<\/h2>|<h2>State<\/h2>/);
  assert.equal((await post(a, `/tickets/${t.number}/state`, { status: 'open' })).status, 403, 'a closed ticket stays closed for partners');
  r = await (await signedIn('kt-lead@x.test')).send(`/tickets/${t.number}/state`, { status: 'open' }, `/tickets/${t.number}`);
  assert.match(r.page, /State: Open/, 'staff may open it again');
  assert.equal((await a.go('/tickets/IN-999999')).status, 404);
  assert.equal((await post(a, '/tickets/IN-999999/state', { status: 'open' })).status, 404);
  assert.equal((await (await signedIn('kt-b@b.test')).go(`/tickets/${t.number}`)).status, 403);
});

test('assigning: staff take tickets they see, only team and region scope hand them on, unknown people and teams are ignored', async () => {
  const t = await raise(P.a, { subject: 'KT assign' });
  const lead = await signedIn('kt-lead@x.test');
  let r = await lead.send(`/tickets/${t.number}/assign`, { take: '1' }, `/tickets/${t.number}`);
  assert.match(r.page, /Assignment saved/);
  assert.equal((await ticket(t.id)).assignee_id, P.lead.id, 'a lead takes a ticket');
  // an agent (own scope) takes a ticket of the region from the page; may not hand it to others, may give it back
  const l1 = await signedIn('kt-l1@x.test');
  const agentPage = await l1.text(`/tickets/${t.number}`);
  assert.match(agentPage, /Assigned to kt-lead\./);
  assert.match(agentPage, /name="take" value="1"/);
  assert.doesNotMatch(agentPage, /name="assignee_id"/, 'no choice of person for an agent');
  r = await l1.send(`/tickets/${t.number}/assign`, { take: '1' }, `/tickets/${t.number}`);
  assert.match(r.page, /Assignment saved/);
  assert.equal((await ticket(t.id)).assignee_id, P.l1.id, 'the agent took it');
  r = await l1.send(`/tickets/${t.number}/assign`, { team_id: '', assignee_id: String(P.l2.id) }, `/tickets/${t.number}`);
  assert.match(r.page, /You may take tickets, not assign them to others/);
  assert.equal((await ticket(t.id)).assignee_id, P.l1.id);
  r = await l1.send(`/tickets/${t.number}/assign`, { team_id: '', assignee_id: '' }, `/tickets/${t.number}`);
  assert.match(r.page, /Assignment saved/);
  assert.equal((await ticket(t.id)).assignee_id, null, 'given back');
  await lead.send(`/tickets/${t.number}/assign`, { team_id: String(P.team), assignee_id: String(P.l2.id) }, `/tickets/${t.number}`);
  let x = await ticket(t.id);
  assert.equal(x.assignee_id, P.l2.id);
  assert.equal(x.team_id, P.team);
  assert.equal(x.level, 'L1');
  await lead.send(`/tickets/${t.number}/assign`, { team_id: '999999', assignee_id: String(P.a.id) }, `/tickets/${t.number}`);
  x = await ticket(t.id);
  assert.equal(x.assignee_id, null, 'a partner cannot be assigned');
  assert.equal(x.team_id, null, 'an unknown team is ignored');
  // an agent cannot take what they do not see, nor a closed ticket; nor change the team of a ticket that is not theirs
  const eu = await raise(P.b, { subject: 'KT assign Europe', org_id: P.pB });
  const l1csrf = await l1.csrf(`/tickets/${t.number}`);
  const l1post = (p, fields) => l1.go(p, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: l1csrf, ...fields }) });
  assert.equal((await l1post(`/tickets/${eu.number}/assign`, { take: '1' })).status, 403);
  assert.equal((await l1post(`/tickets/${t.number}/assign`, { team_id: String(P.team), assignee_id: '' })).status, 403, 'not assigned to the agent any more');
  await changeTicket(S, await ticket(t.id), P.lead, { status: 'closed' });
  assert.doesNotMatch(await l1.text(`/tickets/${t.number}`), /name="take"/);
  r = await l1.send(`/tickets/${t.number}/assign`, { take: '1' }, `/tickets/${t.number}`);
  assert.match(r.page, /This ticket is closed/);
  assert.equal((await ticket(t.id)).assignee_id, null);
  const a = await signedIn('kt-a@a.test');
  const csrf = await a.csrf(`/tickets/${t.number}`);
  assert.equal((await a.go(`/tickets/${t.number}/assign`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: csrf, take: '1' }) })).status, 403);
  const lc = await lead.csrf(`/tickets/${t.number}`);
  assert.equal((await lead.go('/tickets/IN-999999/assign', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: lc, take: '1' }) })).status, 404);
});

test('changing details: priority follows impact and urgency unless chosen, unknown values kept, tags tidied, extra fields checked', async () => {
  await db.run("UPDATE custom_fields SET active = 1 WHERE fkey = 'kt_count'");
  const t = await raise(P.a, { subject: 'KT edit', impact: 'one', urgency: 'normal', environment: 'production' });
  assert.equal(t.priority, 'normal');
  const lead = await signedIn('kt-lead@x.test');
  const same = { subject: 'KT edit', type: t.type, product_area: t.product_area, environment: 'production', impact: 'one', urgency: 'normal', priority: 'normal' };
  await lead.send(`/tickets/${t.number}/edit`, { ...same, impact: 'all', urgency: 'critical' }, `/tickets/${t.number}`);
  assert.equal((await ticket(t.id)).priority, 'critical', 'impact and urgency set the priority');
  let r = await lead.send(`/tickets/${t.number}/edit`, { ...same, impact: 'all', urgency: 'critical', priority: 'low', reason: 'KT agreed with the partner' }, `/tickets/${t.number}`);
  assert.equal((await ticket(t.id)).priority, 'low', 'a chosen priority wins');
  assert.match(r.page, /Priority: Critical → Low \(KT agreed with the partner\)/);
  await lead.send(`/tickets/${t.number}/edit`, { subject: '', type: 'nope', product_area: 'nope', environment: 'nope', impact: 'nope', urgency: 'nope', priority: 'nope', product_version: '2.0', engineering_ref: 'ENG-7', tags: ' a, ,b ,c ', cf_kt_count: '4' }, `/tickets/${t.number}`);
  const x = await ticket(t.id);
  assert.equal(x.subject, 'KT edit');
  assert.equal(x.type, t.type);
  assert.equal(x.environment, 'production');
  assert.equal(x.priority, 'low');
  assert.equal(x.product_version, '2.0');
  assert.equal(x.engineering_ref, 'ENG-7');
  assert.equal(x.tags, 'a, b, c');
  assert.equal(JSON.parse(x.custom).kt_count, '4');
  r = await lead.send(`/tickets/${t.number}/edit`, { ...same, priority: 'low', cf_kt_count: 'four' }, `/tickets/${t.number}`);
  assert.match(r.page, /KT count: a number is needed/);
  assert.equal(JSON.parse((await ticket(t.id)).custom).kt_count, '4');
  const a = await signedIn('kt-a@a.test');
  const csrf = await a.csrf(`/tickets/${t.number}`);
  assert.equal((await a.go(`/tickets/${t.number}/edit`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: csrf, subject: 'hijack' }) })).status, 403);
  await db.run("UPDATE custom_fields SET active = 0 WHERE fkey LIKE 'kt_%'");
});

test('following, linking and merging tickets', async () => {
  const t = await raise(P.a, { subject: 'KT merge from' });
  const u = await raise(P.a2, { subject: 'KT merge into' });
  const v = await raise(P.a, { subject: 'KT related' });
  const other = await raise(P.b, { subject: 'KT not visible', org_id: P.pB });
  const l1 = await signedIn('kt-l1@x.test');
  let r = await l1.send(`/tickets/${t.number}/watch`, { on: '1' }, `/tickets/${t.number}`);
  assert.match(r.page, /You follow this ticket/);
  assert.match(r.page, /Stop following/);
  await l1.send(`/tickets/${t.number}/watch`, { on: '1' }, `/tickets/${t.number}`);
  assert.equal((await db.all('SELECT id FROM ticket_watchers WHERE ticket_id = ? AND user_id = ?', [t.id, P.l1.id])).length, 1);
  r = await l1.send(`/tickets/${t.number}/watch`, { on: '0' }, `/tickets/${t.number}`);
  assert.match(r.page, /You no longer follow this ticket/);
  await l1.send(`/tickets/${t.number}/watch`, { on: '1' }, `/tickets/${t.number}`);

  r = await l1.send(`/tickets/${t.number}/link`, { kind: 'duplicate', other: v.number.toLowerCase() }, `/tickets/${t.number}`);
  assert.match(r.page, /Linked\./);
  assert.match(r.page, new RegExp(`Duplicate of <a href="/tickets/${v.number}">`));
  await l1.send(`/tickets/${v.number}/link`, { kind: 'caused_by', other: t.number }, `/tickets/${v.number}`);
  assert.equal((await db.all('SELECT id FROM ticket_links WHERE (ticket_id = ? AND other_id = ?) OR (ticket_id = ? AND other_id = ?)', [t.id, v.id, v.id, t.id])).length, 1, 'linked once');
  assert.match(await l1.text(`/tickets/${v.number}`), new RegExp(`<a href="/tickets/${t.number}">`), 'the link shows on both tickets');
  await l1.send(`/tickets/${v.number}/link`, { kind: 'weird', other: u.number }, `/tickets/${v.number}`);
  assert.equal((await db.get('SELECT kind FROM ticket_links WHERE ticket_id = ? AND other_id = ?', [v.id, u.id])).kind, 'related');
  for (const o of [t.number, other.number, 'IN-999999', 'nonsense']) {
    r = await l1.send(`/tickets/${t.number}/link`, { kind: 'related', other: o }, `/tickets/${t.number}`);
    assert.match(r.page, /No such ticket you may see/, o);
  }
  r = await l1.send(`/tickets/${t.number}/link`, { kind: 'merge', other: u.number }, `/tickets/${t.number}`);
  assert.equal(r.to, `/tickets/${u.number}`);
  assert.match(r.page, new RegExp(`${t.number} merged into this ticket`));
  assert.match(r.page, new RegExp(`Ticket ${t.number} was merged into this one`));
  const from = await ticket(t.id);
  assert.equal(from.merged_into, u.id);
  assert.equal(from.status_cat, 'closed');
  const watchers = (await db.all('SELECT user_id FROM ticket_watchers WHERE ticket_id = ?', [u.id])).map((w) => w.user_id);
  assert.ok(watchers.includes(P.a.id) && watchers.includes(P.l1.id), 'watchers move to the ticket merged into');
  assert.match(await l1.text(`/tickets/${t.number}`), new RegExp(`Merged into <a href="/tickets/${u.number}">`));
  r = await l1.send(`/tickets/${v.number}/link`, { kind: 'merge', other: t.number }, `/tickets/${v.number}`);
  assert.match(r.page, /Choose another open ticket/, 'not into a ticket that was merged itself');
  const a = await signedIn('kt-a@a.test');
  const csrf = await a.csrf(`/tickets/${v.number}`);
  assert.equal((await a.go(`/tickets/${v.number}/link`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: csrf, other: u.number }) })).status, 403);
  assert.equal((await a.go('/tickets/IN-999999/watch', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: csrf, on: '1' }) })).status, 404);
  assert.equal((await a.go(`/tickets/${other.number}/watch`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: csrf, on: '1' }) })).status, 403);
});

test('replies: files on internal notes stay internal, partner replies reopen, closed tickets take none', async () => {
  const t = await raise(P.a, { subject: 'KT replies' });
  const l1 = await signedIn('kt-l1@x.test');
  let r = await l1.multipart(`/tickets/${t.number}/reply`, { body: 'KT secret log', internal: 'on' }, `/tickets/${t.number}`, [['kt-secret.log', 'secret']]);
  assert.match(r.page, /Note saved/);
  const f = await db.get("SELECT f.id FROM ticket_files tf JOIN files f ON f.id = tf.file_id WHERE tf.ticket_id = ? AND f.name = 'kt-secret.log'", [t.id]);
  assert.equal((await l1.go(`/tickets/${t.number}/files/${f.id}`)).status, 200);
  const a = await signedIn('kt-a@a.test');
  assert.equal((await a.go(`/tickets/${t.number}/files/${f.id}`)).status, 404, 'a file of an internal note is not the partner\'s');
  assert.equal((await a.go(`/tickets/${t.number}/files/999999`)).status, 404);
  assert.equal((await a.go(`/tickets/IN-999999/files/${f.id}`)).status, 404);
  assert.equal((await (await signedIn('kt-b@b.test')).go(`/tickets/${t.number}/files/${f.id}`)).status, 403);
  assert.equal((await ticket(t.id)).status_cat, 'new', 'an internal note does not open a new ticket');
  r = await l1.multipart(`/tickets/${t.number}/reply`, { body: 'KT first answer' }, `/tickets/${t.number}`, [['kt.exe', 'MZ']]);
  assert.match(r.page, /Reply saved\. Not attached:/);
  assert.equal((await ticket(t.id)).status_cat, 'open', 'a staff answer opens a new ticket');
  r = await l1.multipart(`/tickets/${t.number}/reply`, { body: 'KT bad status', status: 'nope' }, `/tickets/${t.number}`);
  assert.equal((await ticket(t.id)).status, 'open', 'an unknown state is ignored');
  r = await l1.multipart(`/tickets/${t.number}/reply`, { body: 'x', _csrf: null }, `/tickets/${t.number}`);
  assert.match(r.page, /The form was too old/);

  await changeTicket(S, await ticket(t.id), P.l1, { status: 'resolved' });
  await replyTicket(S, await ticket(t.id), P.a, { body: 'KT still broken' });
  assert.equal((await ticket(t.id)).status_cat, 'open', 'the partner\'s reply opens it again');
  await changeTicket(S, await ticket(t.id), P.l1, { status: 'waiting_partner' });
  const before = await S.settings.get('tickets.reopen_on_reply');
  await S.settings.set('tickets.reopen_on_reply', false);
  try {
    await replyTicket(S, await ticket(t.id), P.a, { body: 'KT here you go' });
    assert.equal((await ticket(t.id)).status_cat, 'waiting', 'stays waiting when the setting is off');
  } finally { await S.settings.set('tickets.reopen_on_reply', before); }
  await changeTicket(S, await ticket(t.id), P.l1, { status: 'closed' });
  await assert.rejects(replyTicket(S, await ticket(t.id), P.a, { body: 'x' }), /This ticket is closed/);
  const csrf = await a.csrf(`/tickets/${t.number}`);
  assert.equal((await a.go(`/tickets/${t.number}/reply`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: csrf, body: 'x' }) })).status, 303);
  assert.match(await a.text(`/tickets/${t.number}`), /This ticket is closed\. Raise a new ticket/);
});

test('housekeeping: resolved tickets close, waiting tickets get a reminder once and are resolved in the end', async () => {
  const job = S.module('tickets').jobs.find((j) => j.name === 'housekeeping');
  const old = (d) => now(new Date(Date.now() - d * 86400000));
  const resolved = await raise(P.a, { subject: 'KT resolved long ago' });
  await db.run("UPDATE tickets SET status = 'resolved', status_cat = 'resolved', resolved_at = ? WHERE id = ?", [old(8), resolved.id]);
  const fresh1 = await raise(P.a, { subject: 'KT resolved today' });
  await changeTicket(S, fresh1, P.l1, { status: 'resolved' });
  const remind = await raise(P.a, { subject: 'KT waiting 4 days' });
  await changeTicket(S, remind, P.l1, { status: 'waiting_partner' });
  await db.run("UPDATE ticket_events SET at = ? WHERE ticket_id = ? AND kind = 'change'", [old(4), remind.id]);
  const give = await raise(P.a, { subject: 'KT waiting 11 days' });
  await changeTicket(S, give, P.l1, { status: 'waiting_partner' });
  await db.run("UPDATE ticket_events SET at = ? WHERE ticket_id = ? AND kind = 'change'", [old(11), give.id]);

  const saved = {};
  for (const k of ['tickets.autoclose_days', 'tickets.waiting_reminder_days', 'tickets.waiting_resolve_days']) saved[k] = await S.settings.get(k);
  try {
    for (const k of Object.keys(saved)) await S.settings.set(k, 0);
    await job.run(S);
    assert.equal((await ticket(resolved.id)).status_cat, 'resolved', 'all switched off: nothing happens');
    for (const [k, v] of Object.entries({ 'tickets.autoclose_days': 7, 'tickets.waiting_reminder_days': 3, 'tickets.waiting_resolve_days': 10 })) await S.settings.set(k, v);
    await job.run(S);
    assert.equal((await ticket(resolved.id)).status_cat, 'closed');
    assert.equal((await ticket(fresh1.id)).status_cat, 'resolved');
    assert.equal((await ticket(give.id)).status_cat, 'resolved', 'no answer for 10 days');
    assert.equal((await ticket(remind.id)).status_cat, 'waiting');
    const mail = await db.get("SELECT * FROM mail_outbox WHERE template = 'ticket.waiting_reminder' AND ticket_id = ?", [remind.id]);
    assert.match(mail.subject, /We are waiting for your answer/);
    assert.match(mail.body, /resolved in 6 days/);
    await job.run(S);
    assert.equal((await db.all("SELECT id FROM ticket_events WHERE ticket_id = ? AND kind = 'reminder'", [remind.id])).length, 1, 'one reminder');
  } finally {
    for (const [k, v] of Object.entries(saved)) await S.settings.set(k, v);
  }
});

test('extra ticket fields page: add, change, refuse bad and duplicate keys', async () => {
  const admin = await signedIn('kt-admin@x.test');
  assert.match(await admin.text('/admin/fields'), /Extra ticket fields/);
  let r = await admin.send('/admin/fields/new', { fkey: '9bad', label: 'x' }, '/admin/fields');
  assert.match(r.page, /Key \(letters, digits, underscore\) and label are needed/);
  r = await admin.send('/admin/fields/new', { fkey: 'KT_Colour', label: 'KT colour', ftype: 'select', options: 'red\r\n\r\n blue \nred', required: 'on', partner_edit: 'on', active: 'on', sort: '' }, '/admin/fields');
  assert.match(r.page, /Field saved/);
  const f = await db.get("SELECT * FROM custom_fields WHERE fkey = 'kt_colour'");
  assert.deepEqual(JSON.parse(f.options), ['red', 'blue', 'red']);
  assert.equal(f.sort, 100);
  assert.equal(Number(f.required), 1);
  r = await admin.send('/admin/fields/new', { fkey: 'kt_colour', label: 'again' }, '/admin/fields');
  assert.match(r.page, /Another field has this key/);
  await admin.send(`/admin/fields/${f.id}`, { fkey: 'kt_colour', label: 'KT colour', ftype: 'weird' }, '/admin/fields');
  const g = await db.get('SELECT * FROM custom_fields WHERE id = ?', [f.id]);
  assert.equal(g.ftype, 'text', 'an unknown kind becomes text');
  assert.equal(Number(g.active), 0);
  assert.equal((await (await signedIn('kt-l1@x.test')).go('/admin/fields')).status, 403);
});
