// Fills a local database with sample people, organisations and tickets for trying the portal.
// Never run it against the server database. The sign-ins are written to data/sample-logins.txt (not committed).
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createDb, now } from '@ooa-portals/portal-core/db.mjs';
import { createApp } from '@ooa-portals/portal-core/app.mjs';
import { configFromEnv } from '../src/config.mjs';
import { modules } from '../src/modules/index.mjs';
import { hashPassword } from '@ooa-portals/portal-core/auth.mjs';
import { loadAccess } from '@ooa-portals/portal-core/rbac.mjs';
import { grantRoles } from '@ooa-portals/portal-core/modules/accounts.mjs';
import { createTicket, replyTicket, changeTicket } from '../src/modules/tickets.mjs';

const config = configFromEnv();
if (config.db.dialect !== 'sqlite') { console.error('Sample data goes only into a local SQLite database.'); process.exit(1); }
await mkdir(config.dataDir, { recursive: true });
const db = await createDb(config.db);
const { S } = await createApp({ db, config, modules, log: { info() {}, warn() {}, error: console.error } });
if (await db.get("SELECT id FROM users WHERE email LIKE '%@example.test' LIMIT 1")) { console.log('Sample data is already there.'); process.exit(0); }

const password = `Sample-${randomBytes(6).toString('hex')}`;
const hash = await hashPassword(password);
const region = async (code) => (await db.get('SELECT id FROM regions WHERE code = ?', [code])).id;
const plan = async (code) => (await db.get('SELECT id FROM plans WHERE code = ?', [code])).id;
const person = async (email, name, audience, roles, extra = {}) => {
  const id = await db.insert('users', { email, name, password_hash: hash, status: 'active', audience, email_verified: 1, created_at: now(), time_zone: extra.tz ?? 'UTC', locale: 'en', org_id: extra.org ?? null });
  await grantRoles(db, id, roles);
  for (const r of extra.regions ?? []) await db.insert('user_regions', { user_id: id, region_id: await region(r) });
  for (const t of extra.teams ?? []) {
    const team = await db.get('SELECT id FROM teams WHERE name = ?', [t.name]);
    await db.insert('team_members', { team_id: team.id, user_id: id, is_lead: t.lead ? 1 : 0, available: 1, active: 1, skills: [] });
  }
  const u = await db.get('SELECT * FROM users WHERE id = ?', [id]);
  u.access = await loadAccess(db, u);
  return u;
};

const admin = await person('admin@example.test', 'Asha Admin', 'staff', ['admin'], { tz: 'Asia/Kolkata', regions: ['IN', 'US', 'EU'] });
await person('lead.in@example.test', 'Ravi Lead', 'staff', ['team_lead'], { tz: 'Asia/Kolkata', regions: ['IN'], teams: [{ name: 'India L1', lead: true }, { name: 'India L2', lead: true }] });
const l1 = await person('l1.in@example.test', 'Meera First-line', 'staff', ['l1_agent'], { tz: 'Asia/Kolkata', regions: ['IN'], teams: [{ name: 'India L1' }] });
await person('l2.in@example.test', 'Arjun Second-line', 'staff', ['l2_engineer'], { tz: 'Asia/Kolkata', regions: ['IN'], teams: [{ name: 'India L2' }] });
await person('l1.eu@example.test', 'Lena First-line', 'staff', ['l1_agent'], { tz: 'Europe/Berlin', regions: ['EU'], teams: [{ name: 'Europe L1' }] });
await person('l1.us@example.test', 'Sam First-line', 'staff', ['l1_agent'], { tz: 'America/New_York', regions: ['US'], teams: [{ name: 'United States L1' }] });
await person('l3@example.test', 'Priya Expert', 'staff', ['l3_engineer'], { tz: 'Asia/Kolkata', teams: [{ name: 'Product experts L3' }] });
await person('manager@example.test', 'Maya Manager', 'staff', ['support_manager'], { tz: 'Europe/Berlin', regions: ['IN', 'US', 'EU'] });

const orgs = {};
for (const o of [
  { key: 'p1', name: 'Bharat Automation Partners', kind: 'partner', country: 'IN', region: 'IN', plan: 'premium' },
  { key: 'c1', name: 'Kaveri Textiles', kind: 'customer', country: 'IN', region: 'IN', parent: 'p1' },
  { key: 'c2', name: 'Deccan Logistics', kind: 'customer', country: 'IN', region: 'IN', parent: 'p1', plan: 'enterprise' },
  { key: 'p2', name: 'Rhein Process GmbH', kind: 'partner', country: 'DE', region: 'EU', plan: 'standard' },
  { key: 'c3', name: 'Main Versicherung AG', kind: 'customer', country: 'DE', region: 'EU', parent: 'p2' },
]) {
  orgs[o.key] = await db.insert('organisations', {
    name: o.name, kind: o.kind, country: o.country, region_id: await region(o.region), parent_id: o.parent ? orgs[o.parent] : null,
    plan_id: o.plan ? await plan(o.plan) : null, status: 'active', created_at: now(), direct_tickets: o.key === 'c2' ? 1 : 0,
  });
}
const pa = await person('admin@bharat.example.test', 'Kiran Partner-admin', 'partner', ['partner_admin', 'partner_user'], { org: orgs.p1, tz: 'Asia/Kolkata' });
const pu = await person('user@bharat.example.test', 'Divya Partner', 'partner', ['partner_user'], { org: orgs.p1, tz: 'Asia/Kolkata' });
const eu = await person('user@rhein.example.test', 'Jonas Partner', 'partner', ['partner_user'], { org: orgs.p2, tz: 'Europe/Berlin' });
await person('it@kaveri.example.test', 'Lakshmi Customer', 'customer', ['customer_user'], { org: orgs.c1, tz: 'Asia/Kolkata' });

const t1 = await createTicket(S, pu, { subject: 'Excel step fails with FILE_LOCKED on the nightly run', body: 'The agent "Invoice import" stops at Open workbook since yesterday.\nError: FILE_LOCKED\nRunner 0.2.0 on Windows Server 2022.', org_id: orgs.c1, type: 'problem', product_area: 'runner', product_version: '0.2.0', environment: 'production', impact: 'many', urgency: 'high' });
const t2 = await createTicket(S, pa, { subject: 'Licence for 5 more Runners', body: 'Please extend our licence by five Runner seats from next month.', org_id: orgs.p1, type: 'request', product_area: 'licence', environment: 'production', impact: 'one', urgency: 'low' });
const t3 = await createTicket(S, pu, { subject: 'Production agents all stopped after upgrade', body: 'After the upgrade to 0.2.0 no agent starts. The console shows the Runner offline.', org_id: orgs.c2, type: 'problem', product_area: 'install', product_version: '0.2.0', environment: 'production', impact: 'all', urgency: 'critical' });
const t4 = await createTicket(S, eu, { subject: 'How to read a PDF table into a data table?', body: 'Which command reads a table from a PDF invoice?', org_id: orgs.c3, type: 'question', product_area: 'documents', environment: 'development', impact: 'one', urgency: 'low' });
await replyTicket(S, await db.get('SELECT * FROM tickets WHERE id = ?', [t1.id]), l1, { body: 'Thank you. Is another program (Excel itself, a backup tool) holding the file open at the time of the run? Please attach the Runner log of the failed run.', status: 'waiting_partner' });
await replyTicket(S, await db.get('SELECT * FROM tickets WHERE id = ?', [t1.id]), l1, { body: 'Known pattern: a file share scan locks the file at 02:00. Asked the partner for the log.', internal: true });
await changeTicket(S, await db.get('SELECT * FROM tickets WHERE id = ?', [t4.id]), admin, { status: 'resolved' }, { reason: 'Answered with the documentation page' });
void t2; void t3;

const lines = ['Sample sign-ins (local only). Password for all:', password, '', ...(await db.all("SELECT email, name FROM users WHERE email LIKE '%example.test'")).map((u) => `${u.email}  ${u.name}`)];
await writeFile(path.join(config.dataDir, 'sample-logins.txt'), `${lines.join('\n')}\n`);
console.log(`Sample data added. Sign-ins are in ${path.join(config.dataDir, 'sample-logins.txt')}`);
await db.close();
