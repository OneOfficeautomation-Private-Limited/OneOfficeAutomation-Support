// The administration module (Setup, settings, parts on and off, lists, roles, audit log, mail texts) and the access
// module (who has access, the permission table, the table from .com) through their pages, as an administrator and as a
// person without those permissions.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { now } from '../src/db.mjs';
import { hashPassword } from '../src/auth.mjs';
import { createAccountsModule, grantRoles } from '../src/modules/accounts.mjs';
import { adminModule } from '../src/modules/admin.mjs';
import { accessModule, permissionTable, applyComTable } from '../src/modules/access.mjs';
import { startPortal, uniq } from './helpers.mjs';

const PW = 'long-enough-pass-42';
const D = '@admin.test';
const LIST = `unit_colours_${process.pid}`;

/** A small optional part with its own settings, a list and a role, to have something to change. */
const extra = {
  id: 'extra', name: 'Extra part', optional: true, depends: ['admin'],
  permissions: [{ key: 'extra.view', label: 'See the extra part', group: 'Extra', scopes: ['own', 'all'] }],
  roles: [{ code: 'extra_viewer', name: 'Extra viewer', audience: 'partner', grants: { 'extra.view': 'own' } }],
  settings: [
    { key: 'extra.count', value: 3, label: 'How many', group: 'Extra', type: 'int' },
    { key: 'extra.mode', value: 'fast', label: 'Mode', group: 'Extra', options: ['fast', 'slow'] },
    { key: 'extra.map', value: { a: 1 }, label: 'Map', group: 'Extra', type: 'json' },
    { key: 'extra.on', value: false, label: 'Switch', group: 'Extra', type: 'bool' },
    { key: 'extra.tz', value: 'UTC', label: 'Zone', group: 'Extra', type: 'tz' },
  ],
  lists: [{ name: LIST, label: 'Colours', help: 'For the unit tests', items: [{ code: 'red', label: 'Red', meta: { rank: 1 } }, { code: 'blue', label: 'Blue', meta: { rank: 2 } }] }],
  templates: [{ key: 'extra.hello', label: 'Hello from extra', subject: 'Hello {{name}}', body: 'Hi {{name}}' }],
  setupLinks: () => [{ group: 'Organisation', href: '/admin/extra', label: 'Extra things', perm: 'extra.view' }],
};

let P; // the portal
let admin; // { id, email, b } an administrator, signed in
let plain; // a signed-in person with no role
before(async () => {
  P = await startPortal({ modules: [createAccountsModule({ approval: false, audience: 'member', askCompany: false }), adminModule, accessModule, extra] });
  const person = async (name, roles) => {
    const email = `${uniq(name)}${D}`.toLowerCase();
    const id = await P.db.insert('users', { email, name, password_hash: await hashPassword(PW), status: 'active', audience: 'staff', email_verified: 1, created_at: now(), time_zone: 'UTC', locale: 'en' });
    await grantRoles(P.db, id, roles);
    const b = P.browser();
    const r = await b.submit('/signin', '/signin', { email, password: PW, next: '/admin' });
    assert.equal(r.location, '/admin');
    return { id, email, b };
  };
  admin = await person('Ada', ['admin']);
  plain = await person('Pat', []);
});
after(async () => { await P?.close(); });

const csrfOf = (text) => text.match(/name="_csrf" value="([^"]+)"/)?.[1];

// ---------- who may open what ----------

test('every admin and access page needs its permission: signed out goes to sign-in, without it 403', async () => {
  const pages = ['/admin/settings', '/admin/modules', '/admin/lists', `/admin/lists/${LIST}`, '/admin/roles', '/admin/audit', '/admin/mail', '/admin/access', '/admin/permissions'];
  for (const p of pages) {
    assert.match((await P.browser().go(p)).location, /^\/signin\?next=/, p);
    assert.equal((await plain.b.go(p)).status, 403, p);
    assert.equal((await admin.b.go(p)).status, 200, p);
  }
  const csrf = csrfOf((await plain.b.go('/me')).text);
  assert.equal((await plain.b.go('/admin/settings', { method: 'POST', form: { _csrf: csrf } })).status, 403, 'posting needs it too');
});

test('Setup shows only the tiles a person may open', async () => {
  const a = (await admin.b.go('/admin')).text;
  for (const label of ['Settings', 'Parts on and off', 'Lists', 'Roles and permissions', 'Mail texts and outbox', 'Audit log', 'Who has access', 'Permission table']) assert.match(a, new RegExp(label), label);
  assert.doesNotMatch(a, /Extra things/, 'the administrator does not have extra.view');
  const p = (await plain.b.go('/admin')).text;
  assert.doesNotMatch(p, /Roles and permissions|Audit log/);
});

// ---------- settings ----------

test('settings: each type is read and checked; bad values are named and kept, and the change is logged', async () => {
  const page = (await admin.b.go('/admin/settings')).text;
  for (const name of ['s_extra.count', 's_extra.mode', 's_extra.map', 's_extra.on', 's_extra.tz', 's_accounts.signup_open']) assert.match(page, new RegExp(`name="${name.replace('.', '\\.')}"`), name);
  const ok = await admin.b.submit('/admin/settings', '/admin/settings', {
    's_extra.count': '7', 's_extra.mode': 'slow', 's_extra.map': '{"b":2}', 's_extra.on': 'on', 's_extra.tz': 'Asia/Kolkata', 's_accounts.signup_open': 'on', 's_site.default_tz': 'UTC',
  });
  assert.match(ok.next, /Saved \(\d+ changed\)/);
  assert.equal(await P.S.settings.get('extra.count'), 7);
  assert.equal(await P.S.settings.get('extra.mode'), 'slow');
  assert.deepEqual(await P.S.settings.get('extra.map'), { b: 2 });
  assert.equal(await P.S.settings.get('extra.on'), true);
  assert.equal(await P.S.settings.get('extra.tz'), 'Asia/Kolkata');

  const bad = await admin.b.submit('/admin/settings', '/admin/settings', {
    's_extra.count': '-1', 's_extra.mode': 'sideways', 's_extra.map': '{not json', 's_extra.tz': 'Mars/Base', 's_accounts.signup_open': 'on',
  });
  assert.match(bad.next, /Saved, except: How many; Mode; Map/);
  assert.equal(await P.S.settings.get('extra.count'), 7, 'a bad number keeps the old value');
  assert.equal(await P.S.settings.get('extra.mode'), 'slow');
  assert.deepEqual(await P.S.settings.get('extra.map'), { b: 2 });
  assert.equal(await P.S.settings.get('extra.on'), false, 'an unticked box is off');
  assert.equal(await P.S.settings.get('extra.tz'), 'UTC', 'an unknown zone becomes UTC');
  const log = await P.db.get("SELECT * FROM audit_log WHERE action = 'settings.update' AND user_id = ? ORDER BY id DESC LIMIT 1", [admin.id]);
  assert.match(log.detail, /extra\.on/);
});

// ---------- parts on and off ----------

test('parts: optional parts switch off and on; a part others need cannot go off; switched-off settings are hidden', async () => {
  const page = (await admin.b.go('/admin/modules')).text;
  assert.match(page, /Extra part/);
  assert.match(page, /Always on/, 'accounts and admin cannot be switched');
  const off = await admin.b.submit('/admin/modules', '/admin/modules/extra', { on: '0' });
  assert.match(off.next, /Saved/);
  assert.ok(!P.S.enabled.has('extra'));
  assert.doesNotMatch((await admin.b.go('/admin/settings')).text, /s_extra\.count/, 'its settings are hidden while off');
  await admin.b.submit('/admin/modules', '/admin/modules/extra', { on: '1' });
  assert.ok(P.S.enabled.has('extra'));
  assert.match((await admin.b.submit('/admin/modules', '/admin/modules/accounts', { on: '0' })).next, /cannot be switched off/);
  await P.S.setModule('access', false);
  try {
    assert.ok(!P.S.enabled.has('access'));
    await assert.rejects(P.S.setModule('extra', true).then(() => P.S.setModule('admin', false)), /cannot be switched off/);
  } finally { await P.S.setModule('access', true); }
  assert.ok(P.S.enabled.has('access'));
  const log = await P.db.get("SELECT * FROM audit_log WHERE action = 'module.switch' AND object_id = 'extra' ORDER BY id DESC LIMIT 1");
  assert.match(log.detail, /"on":true/);
});

// ---------- lists ----------

test('lists: labels, order, meta and "in use" change; a new item needs a new simple code', async () => {
  assert.match((await admin.b.go('/admin/lists')).text, new RegExp(`/admin/lists/${LIST}`));
  assert.equal((await admin.b.go('/admin/lists/no_such_list')).location, '/admin/lists');
  const items = await P.S.lists.items(LIST, { all: true });
  const red = items.find((i) => i.code === 'red');
  const blue = items.find((i) => i.code === 'blue');
  const fields = { [`label_${red.id}`]: 'Crimson', [`sort_${red.id}`]: '50', [`meta_${red.id}_rank`]: '9', [`active_${red.id}`]: 'on', [`label_${blue.id}`]: 'Blue', [`sort_${blue.id}`]: '20', new_code: 'Green', new_label: 'Green', new_sort: '30', new_meta_rank: '3' };
  assert.match((await admin.b.submit(`/admin/lists/${LIST}`, `/admin/lists/${LIST}`, fields)).next, /Saved/);
  const after1 = await P.S.lists.items(LIST, { all: true });
  assert.deepEqual(after1.map((i) => i.code), ['blue', 'green', 'red'], 'ordered by the new sort');
  const red2 = after1.find((i) => i.code === 'red');
  assert.equal(red2.label, 'Crimson');
  assert.equal(red2.meta.rank, 9, 'digits become a number');
  assert.equal(Number(after1.find((i) => i.code === 'blue').active), 0, 'unticked: not in use');
  assert.deepEqual((await P.S.lists.items(LIST)).map((i) => i.code), ['green', 'red'], 'only items in use for everyone else');
  assert.equal(await P.S.lists.label(LIST, 'red'), 'Crimson');

  for (const code of ['green', 'no spaces!']) {
    const r = await admin.b.submit(`/admin/lists/${LIST}`, `/admin/lists/${LIST}`, { new_code: code, new_label: 'X' });
    assert.match(r.next, /must be new and use letters/, code);
  }
});

// ---------- roles ----------

test('roles: a new role (optionally a copy), permissions only at reaches they allow, delete; built-in roles stay', async () => {
  const code = uniq('helper_').toLowerCase();
  assert.match((await admin.b.submit('/admin/roles', '/admin/roles/new', { code: 'Bad Code!', name: 'X', audience: 'staff' })).next, /A new code/);
  const viewer = await P.db.get("SELECT id FROM roles WHERE code = 'extra_viewer'");
  const made = await admin.b.submit('/admin/roles', '/admin/roles/new', { code, name: 'Helper', audience: 'nobody-knows', copy: String(viewer.id) });
  assert.match(made.location, /^\/admin\/roles\/\d+$/);
  const role = await P.db.get('SELECT * FROM roles WHERE code = ?', [code]);
  assert.equal(role.audience, 'staff', 'an unknown audience becomes staff');
  assert.equal(Number(role.built_in), 0);
  assert.deepEqual(await P.db.all('SELECT permission, scope FROM role_permissions WHERE role_id = ?', [role.id]), [{ permission: 'extra.view', scope: 'own' }], 'copied');
  assert.match((await admin.b.submit('/admin/roles', '/admin/roles/new', { code, name: 'Again' })).next, /A new code/, 'codes are unique');

  await admin.b.submit(`/admin/roles/${role.id}`, `/admin/roles/${role.id}`, { name: 'Helper role', description: 'Helps', 'p_extra.view': 'all', 'p_audit.view': 'all', 'p_admin.settings': 'galaxy' });
  const grants = Object.fromEntries((await P.db.all('SELECT permission, scope FROM role_permissions WHERE role_id = ?', [role.id])).map((g) => [g.permission, g.scope]));
  assert.deepEqual(grants, { 'extra.view': 'all', 'audit.view': 'all' }, 'an unknown reach is not saved');
  assert.equal((await P.db.get('SELECT name FROM roles WHERE id = ?', [role.id])).name, 'Helper role');
  assert.match((await admin.b.go('/admin/roles')).text, /Helper role/);

  assert.match((await admin.b.submit(`/admin/roles/${role.id}`, `/admin/roles/${role.id}/delete`, {})).next, /Role deleted/);
  assert.equal(await P.db.get('SELECT id FROM roles WHERE id = ?', [role.id]), undefined);
  const adminRole = await P.db.get("SELECT id FROM roles WHERE code = 'admin'");
  assert.doesNotMatch((await admin.b.go(`/admin/roles/${adminRole.id}`)).text, /Delete the role/);
  const csrf = csrfOf((await admin.b.go('/admin/roles')).text);
  const r = await admin.b.go(`/admin/roles/${adminRole.id}/delete`, { method: 'POST', form: { _csrf: csrf } });
  assert.equal(r.location, '/admin/roles');
  assert.ok(await P.db.get('SELECT id FROM roles WHERE id = ?', [adminRole.id]), 'built-in roles cannot be deleted');
  assert.equal((await admin.b.go('/admin/roles/999999')).location, '/admin/roles');
});

test('roles: the last role that may change roles cannot lose that permission', async () => {
  const adminRole = await P.db.get("SELECT id FROM roles WHERE code = 'admin'");
  const before1 = await P.db.all('SELECT permission, scope FROM role_permissions WHERE role_id = ? ORDER BY permission', [adminRole.id]);
  const r = await admin.b.submit(`/admin/roles/${adminRole.id}`, `/admin/roles/${adminRole.id}`, { name: 'Administrator', 'p_audit.view': 'all' });
  assert.match(r.next, /No other active person could change roles/);
  assert.deepEqual(await P.db.all('SELECT permission, scope FROM role_permissions WHERE role_id = ? ORDER BY permission', [adminRole.id]), before1, 'nothing changed');
});

// ---------- audit log ----------

test('audit log: newest first, filters by action, object and e-mail', async () => {
  const all = (await admin.b.go('/admin/audit')).text;
  assert.match(all, /settings\.update/);
  assert.match(all, /role\.create/);
  const byAction = (await admin.b.go('/admin/audit?action=role.')).text;
  assert.match(byAction, /role\.create/);
  assert.doesNotMatch(byAction, /settings\.update/);
  assert.match((await admin.b.go('/admin/audit?object=extra')).text, /module\.switch/);
  assert.doesNotMatch((await admin.b.go(`/admin/audit?who=${encodeURIComponent('nobody-at-all')}`)).text, /settings\.update/);
});

// ---------- mail texts ----------

test('mail: a text can be changed per language, used by the outbox, and put back', async () => {
  const page = (await admin.b.go('/admin/mail')).text;
  assert.match(page, /Hello from extra/);
  assert.match(page, /written to the log only/, 'no SMTP server in the tests');
  assert.equal((await admin.b.go('/admin/mail/nope')).location, '/admin/mail');
  await admin.b.submit('/admin/mail/extra.hello?locale=de', '/admin/mail/extra.hello', { locale: 'de', subject: 'Hallo {{name}}', body: 'Servus {{name}}' });
  const o = await P.db.get("SELECT * FROM mail_templates WHERE tkey = 'extra.hello' AND locale = 'de'");
  assert.equal(o.subject, 'Hallo {{name}}');
  assert.match((await admin.b.go('/admin/mail')).text, /de/);
  const to = `${uniq('mail')}${D}`;
  await P.S.mail.queue({ to, template: 'extra.hello', locale: 'de', vars: { name: 'Uli' } });
  assert.equal((await P.db.get('SELECT subject FROM mail_outbox WHERE to_addr = ?', [to])).subject, 'Hallo Uli');
  await admin.b.submit('/admin/mail/extra.hello?locale=de', '/admin/mail/extra.hello', { locale: 'de', reset: '1' });
  assert.equal(await P.db.get("SELECT * FROM mail_templates WHERE tkey = 'extra.hello' AND locale = 'de'"), undefined, 'back to the starting text');
  await admin.b.submit('/admin/mail/extra.hello?locale=../x', '/admin/mail/extra.hello', { locale: '../x', subject: '', body: '' });
  const en = await P.db.get("SELECT * FROM mail_templates WHERE tkey = 'extra.hello' AND locale = 'en'");
  assert.equal(en.subject, 'Hello {{name}}', 'an odd language becomes en, empty fields keep the starting text');
});

// ---------- who has access, and the permission table ----------

test('who has access: everyone with a role, with filters and search in the address', async () => {
  const page = (await admin.b.go('/admin/access')).text;
  assert.match(page, new RegExp(admin.email.replace(/[.@]/g, '\\$&')));
  assert.doesNotMatch(page, new RegExp(plain.email.replace(/[.@]/g, '\\$&')), 'no role: not listed');
  const searched = (await admin.b.go(`/admin/access?q=${encodeURIComponent('nobody-matches-this')}`)).text;
  assert.match(searched, /Nobody matches these filters/);
});

test('permission table: built-in roles across, permissions down, the live reach in each cell', async () => {
  const t = permissionTable();
  assert.ok(t.roles.some((r) => r.code === 'admin'));
  assert.ok(t.permissions.some((p) => p.key === 'extra.view'));
  const groups = t.permissions.map((p) => p.group);
  assert.deepEqual(groups, [...groups].sort((a, b) => a.localeCompare(b)), 'grouped');
  const page = (await admin.b.go('/admin/permissions')).text;
  assert.match(page, /extra\.view/);
  assert.match(page, /Change a role under Setup/, 'the table is kept here while PERMISSIONS_FROM_COM is off');
});

test('applyComTable: changes, removals, refusals', async () => {
  const viewer = await P.db.get("SELECT id FROM roles WHERE code = 'extra_viewer'");
  const grants = async () => Object.fromEntries((await P.db.all('SELECT permission, scope FROM role_permissions WHERE role_id = ?', [viewer.id])).map((g) => [g.permission, g.scope]));
  await P.db.run('DELETE FROM role_permissions WHERE role_id = ?', [viewer.id]);
  await P.db.insert('role_permissions', { role_id: viewer.id, permission: 'extra.view', scope: 'own' });
  const custom = uniq('custom_').toLowerCase();
  const customId = await P.db.insert('roles', { code: custom, name: 'Custom', description: '', audience: 'staff', built_in: 0 });

  const c1 = await applyComTable(P.S, { roles: {
    extra_viewer: { 'extra.view': 'all', 'no.such.perm': 'all' },
    [custom]: { 'extra.view': 'all' },
    no_such_role: { 'extra.view': 'all' },
  } });
  assert.deepEqual(c1, [{ role: 'extra_viewer', perm: 'extra.view', from: 'own', to: 'all' }]);
  assert.deepEqual(await grants(), { 'extra.view': 'all' });
  assert.deepEqual(await P.db.all('SELECT permission FROM role_permissions WHERE role_id = ?', [customId]), [], 'a role made on the portal is left alone');

  assert.deepEqual(await applyComTable(P.S, { roles: { extra_viewer: { 'extra.view': 'company' } } }), [], 'a reach the permission does not have is refused');
  assert.deepEqual(await applyComTable(P.S, { roles: { extra_viewer: { 'extra.view': 'all' } } }), [], 'no change, nothing logged');
  assert.deepEqual(await applyComTable(P.S, { roles: { extra_viewer: { 'audit.view': 'all' } } }), [{ role: 'extra_viewer', perm: 'audit.view', from: null, to: 'all' }], 'a new grant');
  assert.deepEqual(await applyComTable(P.S, { roles: { extra_viewer: { 'extra.view': null, 'mail.manage': null } } }), [{ role: 'extra_viewer', perm: 'extra.view', from: 'all', to: null }], 'removed; removing what is not there does nothing');
  assert.deepEqual(await grants(), { 'audit.view': 'all' });
  assert.deepEqual(await applyComTable(P.S, null), []);
  const logged = await P.db.all("SELECT detail FROM audit_log WHERE action = 'permissions.from_com' ORDER BY id DESC LIMIT 3");
  assert.equal(logged.length, 3);
  assert.match(logged[0].detail, /"to":null/);
});

test('the permissions job: off unless PERMISSIONS_FROM_COM=on with single sign-on; then sends the catalogue and applies the answer', async () => {
  const job = accessModule.jobs[0];
  const seen = [];
  let answer = { roles: { extra_viewer: { 'extra.view': 'own' } } };
  let refuse = 0;
  const com = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
    if (refuse) { res.writeHead(refuse); return res.end(); }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(req.method === 'PUT' ? '{}' : JSON.stringify(answer));
  });
  await new Promise((r) => com.listen(0, '127.0.0.1', r));
  const issuer = `http://127.0.0.1:${com.address().port}`;
  const S = { ...P.S, config: { ...P.S.config, sso: { enabled: true, issuer, portal: 'unit', clientId: 'unit client', clientSecret: 's&cret' }, env: { PERMISSIONS_FROM_COM: 'off' } } };
  try {
    await job.run(S);
    assert.equal(seen.length, 0, 'off: nothing sent');
    await job.run({ ...S, config: { ...S.config, sso: { enabled: false }, env: { PERMISSIONS_FROM_COM: 'on' } } });
    assert.equal(seen.length, 0, 'single sign-on off: nothing sent');

    S.config.env.PERMISSIONS_FROM_COM = 'ON';
    await job.run(S);
    assert.deepEqual(seen.map((x) => `${x.method} ${x.url}`), ['PUT /api/identity/portals/unit/permissions', 'GET /api/identity/portals/unit/permissions']);
    assert.equal(seen[0].auth, `Basic ${Buffer.from('unit%20client:s%26cret').toString('base64')}`);
    const sent = JSON.parse(seen[0].body);
    assert.ok(sent.roles.length && sent.permissions.length, 'the catalogue is sent');
    const viewer = await P.db.get("SELECT id FROM roles WHERE code = 'extra_viewer'");
    assert.equal((await P.db.get("SELECT scope FROM role_permissions WHERE role_id = ? AND permission = 'extra.view'", [viewer.id])).scope, 'own', 'the answer is applied');

    refuse = 503;
    await assert.rejects(job.run(S), /refused the catalogue \(503\)/);
  } finally { com.close(); }
});
