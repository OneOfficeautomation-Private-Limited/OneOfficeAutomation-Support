// Roles and permissions. Every permission is granted with a scope that says which tickets (or records) it covers:
//   own      tickets the person raised or is assigned to
//   company  tickets of the person's own organisation
//   partner  tickets of the person's organisation and of the customers under it
//   team     tickets in the person's teams
//   region   tickets in the person's regions
//   all      everything
// A role is an editable set of (permission, scope). A person may hold several roles; their grants add up.

export const SCOPES = ['own', 'company', 'partner', 'team', 'region', 'all'];
export const SCOPE_LABELS = {
  own: 'Own records', company: 'Own organisation', partner: 'Own organisation and its customers', team: 'Own teams', region: 'Own regions', all: 'Everything',
};

/** The catalogue, filled by the modules: key -> { key, label, group, scopes } */
export const PERMISSIONS = new Map();
export function definePermissions(list) {
  for (const p of list) PERMISSIONS.set(p.key, { scopes: ['all'], ...p });
}

/** Built-in role templates, filled by the modules: code -> { code, name, audience, description, grants: {perm: scope} } */
export const ROLE_TEMPLATES = new Map();
export function defineRole(r) {
  const prev = ROLE_TEMPLATES.get(r.code);
  // several modules may add grants to one role; the one that names it gives its name, audience and description
  ROLE_TEMPLATES.set(r.code, prev ? { ...prev, ...r, grants: { ...prev.grants, ...r.grants } } : r);
}

/** Loads what a person may do: grants, organisations, teams, regions. */
export async function loadAccess(db, user) {
  const rows = await db.all(
    `SELECT rp.permission, rp.scope FROM user_roles ur JOIN role_permissions rp ON rp.role_id = ur.role_id WHERE ur.user_id = ?`, [user.id]);
  const grants = new Map();
  for (const r of rows) (grants.get(r.permission) ?? grants.set(r.permission, new Set()).get(r.permission)).add(r.scope);
  const teams = (await db.all('SELECT team_id FROM team_members WHERE user_id = ? AND active = 1', [user.id]).catch(() => [])).map((r) => r.team_id);
  const regions = (await db.all('SELECT region_id FROM user_regions WHERE user_id = ?', [user.id]).catch(() => [])).map((r) => r.region_id);
  const customers = user.org_id
    ? (await db.all('SELECT id FROM organisations WHERE parent_id = ?', [user.org_id]).catch(() => [])).map((r) => r.id)
    : [];
  return { grants, teams, regions, partnerOrgs: user.org_id ? [user.org_id, ...customers] : [] };
}

/** May the person do this at all (any scope)? */
export function has(u, perm) { return Boolean(u?.access?.grants.get(perm)?.size); }

/** May the person do this to this ticket (or ticket-like record with org_id, partner_org_id, team_id, region_id, requester_id, assignee_id)? */
export function can(u, perm, t) {
  const scopes = u?.access?.grants.get(perm);
  if (!scopes?.size) return false;
  if (!t || scopes.has('all')) return true;
  const a = u.access;
  for (const s of scopes) {
    if (s === 'own' && (t.requester_id === u.id || t.assignee_id === u.id)) return true;
    if (s === 'company' && u.org_id && t.org_id === u.org_id) return true;
    if (s === 'partner' && u.org_id && (a.partnerOrgs.includes(t.org_id) || t.partner_org_id === u.org_id)) return true;
    if (s === 'team' && t.team_id && a.teams.includes(t.team_id)) return true;
    if (s === 'region' && t.region_id && a.regions.includes(t.region_id)) return true;
  }
  return false;
}

/** SQL that limits a ticket query (alias t) to what the person may see with this permission. */
export function scopeWhere(u, perm, alias = 't') {
  const scopes = u?.access?.grants.get(perm);
  if (!scopes?.size) return { sql: '1 = 0', params: [] };
  if (scopes.has('all')) return { sql: '1 = 1', params: [] };
  const a = u.access;
  const parts = [];
  const params = [];
  const inList = (col, ids) => { if (!ids.length) return; parts.push(`${alias}.${col} IN (${ids.map(() => '?').join(', ')})`); params.push(...ids); };
  for (const s of scopes) {
    if (s === 'own') { parts.push(`(${alias}.requester_id = ? OR ${alias}.assignee_id = ?)`); params.push(u.id, u.id); }
    if (s === 'company' && u.org_id) { parts.push(`${alias}.org_id = ?`); params.push(u.org_id); }
    if (s === 'partner' && u.org_id) { inList('org_id', a.partnerOrgs); parts.push(`${alias}.partner_org_id = ?`); params.push(u.org_id); }
    if (s === 'team') inList('team_id', a.teams);
    if (s === 'region') inList('region_id', a.regions);
  }
  return parts.length ? { sql: `(${parts.join(' OR ')})`, params } : { sql: '1 = 0', params: [] };
}

/** Creates the built-in roles that are missing, and adds new permissions a release brings to built-in roles. */
export async function seedRoles(db) {
  for (const r of ROLE_TEMPLATES.values()) {
    if (!r.name) continue; // grants for a role that no module of this portal defines
    let role = await db.get('SELECT * FROM roles WHERE code = ?', [r.code]);
    if (!role) {
      const id = await db.insert('roles', { code: r.code, name: r.name, description: r.description ?? '', audience: r.audience, built_in: 1 });
      role = { id };
    }
    const have = new Set((await db.all('SELECT permission FROM role_permissions WHERE role_id = ?', [role.id])).map((x) => x.permission));
    const known = new Set((await db.all('SELECT permission FROM role_permission_seen WHERE role_id = ?', [role.id])).map((x) => x.permission));
    for (const [perm, scope] of Object.entries(r.grants)) {
      // a permission an admin removed from a built-in role is not added back: role_permission_seen remembers what was offered
      if (!have.has(perm) && !known.has(perm)) await db.insert('role_permissions', { role_id: role.id, permission: perm, scope });
      if (!known.has(perm)) await db.insert('role_permission_seen', { role_id: role.id, permission: perm });
    }
  }
}
