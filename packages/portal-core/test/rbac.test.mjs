// Roles and permissions with scopes (src/rbac.mjs).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { now } from '../src/db.mjs';
import { SCOPES, PERMISSIONS, ROLE_TEMPLATES, definePermissions, defineRole, loadAccess, has, can, scopeWhere, seedRoles } from '../src/rbac.mjs';
import { coreApp, uniq } from './helpers.mjs';

const person = (grants, extra = {}) => ({
  id: 10, org_id: 100, ...extra,
  access: { grants: new Map(Object.entries(grants).map(([k, v]) => [k, new Set([].concat(v))])), teams: [7], regions: [3], partnerOrgs: [100, 101, 102], ...extra.access },
});
const ticket = (t) => ({ requester_id: 1, assignee_id: 2, org_id: 999, partner_org_id: 998, team_id: 55, region_id: 66, ...t });

test('the scopes', () => { assert.deepEqual(SCOPES, ['own', 'company', 'partner', 'team', 'region', 'all']); });

test('definePermissions defaults the scopes to all', () => {
  definePermissions([{ key: 'unit.view', label: 'View' }, { key: 'unit.edit', label: 'Edit', scopes: ['own', 'all'] }]);
  assert.deepEqual(PERMISSIONS.get('unit.view').scopes, ['all']);
  assert.deepEqual(PERMISSIONS.get('unit.edit').scopes, ['own', 'all']);
});

test('defineRole merges grants from several modules; the naming module gives the name', () => {
  defineRole({ code: 'unit_role', grants: { 'a.x': 'all' } });
  defineRole({ code: 'unit_role', name: 'Unit role', audience: 'staff', grants: { 'b.y': 'own' } });
  defineRole({ code: 'unit_role', grants: { 'c.z': 'team' } });
  const r = ROLE_TEMPLATES.get('unit_role');
  assert.equal(r.name, 'Unit role');
  assert.deepEqual(r.grants, { 'a.x': 'all', 'b.y': 'own', 'c.z': 'team' });
});

test('has: any scope counts; no access means no', () => {
  assert.equal(has(person({ 'p.view': 'own' }), 'p.view'), true);
  assert.equal(has(person({ 'p.view': 'own' }), 'p.edit'), false);
  assert.equal(has({}, 'p.view'), false);
  assert.equal(has(null, 'p.view'), false);
});

test('can, per scope', () => {
  assert.equal(can(person({ p: 'all' }), 'p', ticket()), true);
  assert.equal(can(person({ p: 'own' }), 'p'), true, 'without a record: has()');
  assert.equal(can(person({}), 'p'), false);
  // own
  assert.equal(can(person({ p: 'own' }), 'p', ticket({ requester_id: 10 })), true);
  assert.equal(can(person({ p: 'own' }), 'p', ticket({ assignee_id: 10 })), true);
  assert.equal(can(person({ p: 'own' }), 'p', ticket()), false);
  // company
  assert.equal(can(person({ p: 'company' }), 'p', ticket({ org_id: 100 })), true);
  assert.equal(can(person({ p: 'company' }), 'p', ticket({ org_id: 101 })), false);
  assert.equal(can(person({ p: 'company' }, { org_id: null }), 'p', ticket({ org_id: null })), false, 'no organisation, no company scope');
  // partner: own org, its customers, or tickets naming the partner
  assert.equal(can(person({ p: 'partner' }), 'p', ticket({ org_id: 102 })), true);
  assert.equal(can(person({ p: 'partner' }), 'p', ticket({ partner_org_id: 100 })), true);
  assert.equal(can(person({ p: 'partner' }), 'p', ticket()), false);
  assert.equal(can(person({ p: 'partner' }, { org_id: null }), 'p', ticket({ partner_org_id: null })), false);
  // team and region
  assert.equal(can(person({ p: 'team' }), 'p', ticket({ team_id: 7 })), true);
  assert.equal(can(person({ p: 'team' }), 'p', ticket({ team_id: null })), false);
  assert.equal(can(person({ p: 'region' }), 'p', ticket({ region_id: 3 })), true);
  assert.equal(can(person({ p: 'region' }), 'p', ticket()), false);
  // several scopes add up
  assert.equal(can(person({ p: ['own', 'team'] }), 'p', ticket({ team_id: 7 })), true);
});

test('scopeWhere builds SQL that matches can()', () => {
  assert.deepEqual(scopeWhere(person({}), 'p'), { sql: '1 = 0', params: [] });
  assert.deepEqual(scopeWhere(person({ p: 'all' }), 'p'), { sql: '1 = 1', params: [] });
  assert.deepEqual(scopeWhere(person({ p: 'own' }), 'p', 'x'), { sql: '((x.requester_id = ? OR x.assignee_id = ?))', params: [10, 10] });
  assert.deepEqual(scopeWhere(person({ p: 'company' }), 'p'), { sql: '(t.org_id = ?)', params: [100] });
  assert.deepEqual(scopeWhere(person({ p: 'partner' }), 'p'), { sql: '(t.org_id IN (?, ?, ?) OR t.partner_org_id = ?)', params: [100, 101, 102, 100] });
  assert.deepEqual(scopeWhere(person({ p: ['team', 'region'] }), 'p'), { sql: '(t.team_id IN (?) OR t.region_id IN (?))', params: [7, 3] });
  // scopes that give nothing: no organisation, no teams
  assert.deepEqual(scopeWhere(person({ p: ['company', 'team'] }, { org_id: null, access: { teams: [] } }), 'p'), { sql: '1 = 0', params: [] });
});

test('scopeWhere runs on the database and returns what can() allows', async () => {
  const { db } = await coreApp();
  try {
    await db.exec('CREATE TABLE unit_tickets (id INTEGER PRIMARY KEY, requester_id INT, assignee_id INT, org_id INT, partner_org_id INT, team_id INT, region_id INT)').catch(() => {});
    await db.run('DELETE FROM unit_tickets');
    const rows = [
      { id: 1, requester_id: 10 }, { id: 2, org_id: 100 }, { id: 3, org_id: 101 }, { id: 4, partner_org_id: 100 }, { id: 5, team_id: 7 }, { id: 6, region_id: 3 }, { id: 7, org_id: 5 },
    ];
    for (const r of rows) await db.run('INSERT INTO unit_tickets (id, requester_id, org_id, partner_org_id, team_id, region_id) VALUES (?, ?, ?, ?, ?, ?)', [r.id, r.requester_id ?? null, r.org_id ?? null, r.partner_org_id ?? null, r.team_id ?? null, r.region_id ?? null]);
    for (const g of ['own', 'company', 'partner', 'team', 'region', 'all']) {
      const u = person({ p: g });
      const w = scopeWhere(u, 'p');
      const got = (await db.all(`SELECT t.* FROM unit_tickets t WHERE ${w.sql} ORDER BY id`, w.params)).map((r) => r.id);
      const want = rows.filter((r) => can(u, 'p', { requester_id: null, assignee_id: null, org_id: null, partner_org_id: null, team_id: null, region_id: null, ...r })).map((r) => r.id);
      assert.deepEqual(got, want, g);
    }
    await db.exec('DROP TABLE unit_tickets');
  } finally { await db.close(); }
});

test('loadAccess collects grants, teams, regions and the partner\'s customers', async () => {
  const { db } = await coreApp();
  try {
    const org = await db.insert('organisations', { name: 'Partner Co', kind: 'partner', created_at: now() });
    const cust = await db.insert('organisations', { name: 'Customer Co', parent_id: org, created_at: now() });
    const uid = await db.insert('users', { email: `${uniq()}@rbac.test`, name: 'R', status: 'active', org_id: org, created_at: now() });
    const r1 = await db.insert('roles', { code: uniq('r'), name: 'R1', audience: 'staff' });
    const r2 = await db.insert('roles', { code: uniq('r'), name: 'R2', audience: 'staff' });
    await db.insert('role_permissions', { role_id: r1, permission: 'x.view', scope: 'own' });
    await db.insert('role_permissions', { role_id: r2, permission: 'x.view', scope: 'company' });
    await db.insert('role_permissions', { role_id: r2, permission: 'x.edit', scope: 'all' });
    await db.insert('user_roles', { user_id: uid, role_id: r1 });
    await db.insert('user_roles', { user_id: uid, role_id: r2 });
    const a = await loadAccess(db, { id: uid, org_id: org });
    assert.deepEqual([...a.grants.get('x.view')].sort(), ['company', 'own']);
    assert.deepEqual([...a.grants.get('x.edit')], ['all']);
    assert.deepEqual(a.teams, [], 'no team tables in core: empty, not an error');
    assert.deepEqual(a.regions, []);
    assert.deepEqual(a.partnerOrgs, [org, cust]);
    const none = await loadAccess(db, { id: uid, org_id: null });
    assert.deepEqual(none.partnerOrgs, []);
  } finally { await db.close(); }
});

test('seedRoles adds missing roles and new permissions, but never re-adds one an admin removed', async () => {
  const { db } = await coreApp();
  try {
    const code = uniq('seed');
    defineRole({ code, name: 'Seeded', audience: 'staff', grants: { 's.one': 'all' } });
    defineRole({ code: uniq('noname'), grants: { 's.x': 'all' } }); // a role no module names: skipped
    await seedRoles(db);
    const role = await db.get('SELECT * FROM roles WHERE code = ?', [code]);
    assert.equal(role.name, 'Seeded');
    assert.equal(Number(role.built_in), 1);
    const perms = async () => (await db.all('SELECT permission, scope FROM role_permissions WHERE role_id = ? ORDER BY permission', [role.id])).map((r) => `${r.permission}:${r.scope}`);
    assert.deepEqual(await perms(), ['s.one:all']);
    // the admin removes s.one; a release brings s.two
    await db.run('DELETE FROM role_permissions WHERE role_id = ? AND permission = ?', [role.id, 's.one']);
    defineRole({ code, grants: { 's.two': 'own' } });
    await seedRoles(db);
    assert.deepEqual(await perms(), ['s.two:own']);
    await seedRoles(db);
    assert.deepEqual(await perms(), ['s.two:own'], 'idempotent');
    assert.equal((await db.all('SELECT id FROM roles WHERE code = ?', [code])).length, 1);
  } finally { await db.close(); }
});
