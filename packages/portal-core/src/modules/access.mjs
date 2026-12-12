// Who has access, and the permission table (list items 30-33, 12 Dec 2026). Its own module: own switch (it is optional
// and on by default), no tables of its own (it reads users, roles, role_permissions, audit_log), and it imports only the
// core and the shared frame package, never another module.
//
// - /admin/access: every person with a role on this portal, in the page kit (look A): grouped by the shared role list
//   (Viewer, Member, Customer admin, Partner admin, Staff, Portal admin, or the portal's own role), filters for role,
//   company and status, numbered, 25/50/100 a page, all in the address.
// - /admin/permissions: the permission table, shared roles across, permissions down, the reach in each cell. The same
//   table is in the repository as permissions.json (`npm run permissions` writes it; a test checks it is current).
// - With PERMISSIONS_FROM_COM=on (and single sign-on on), every 15 minutes the portal sends its catalogue to .com and
//   takes back the table the .com Admin screen keeps. Only built-in roles change; every change is in the audit log.
import { raw } from '../html.mjs';
import { render, need } from '../app.mjs';
import { PERMISSIONS, ROLE_TEMPLATES, SCOPE_LABELS } from '../rbac.mjs';
import { listState, applyList, renderListPage } from '@ooa-portals/portal-frame/kit.mjs';
import { SHARED_ROLES, OWN_ROLE, sharedRoleOf } from '@ooa-portals/portal-frame/roles.mjs';
import { frameWords } from '../frame.mjs';

/** The permission table of this portal: built-in roles with their shared role, and every permission with its reach. */
export function permissionTable() {
  const roles = [...ROLE_TEMPLATES.values()].filter((r) => r.name).map((r) => ({ code: r.code, name: r.name, shared: sharedRoleOf(r).code, grants: r.grants }));
  const order = (r) => { const i = SHARED_ROLES.findIndex((x) => x.code === r.shared); return i < 0 ? 99 : i; };
  roles.sort((a, b) => order(a) - order(b) || a.name.localeCompare(b.name));
  const permissions = [...PERMISSIONS.values()].map((p) => ({ key: p.key, label: p.label, group: p.group ?? '', scopes: p.scopes }))
    .sort((a, b) => a.group.localeCompare(b.group) || a.key.localeCompare(b.key));
  return { roles, permissions };
}

/** Applies .com's table to the built-in roles: { roles: { code: { perm: scope | null } } }. Returns the changes. */
export async function applyComTable(S, table) {
  const changes = [];
  for (const [code, grants] of Object.entries(table?.roles ?? {})) {
    const role = await S.db.get('SELECT id, built_in FROM roles WHERE code = ?', [code]);
    if (!role || !Number(role.built_in)) continue;
    const have = new Map((await S.db.all('SELECT id, permission, scope FROM role_permissions WHERE role_id = ?', [role.id])).map((x) => [x.permission, x]));
    for (const [perm, scope] of Object.entries(grants ?? {})) {
      const p = PERMISSIONS.get(perm);
      if (!p) continue;
      const cur = have.get(perm);
      if (scope === null && cur) { await S.db.run('DELETE FROM role_permissions WHERE id = ?', [cur.id]); changes.push({ role: code, perm, from: cur.scope, to: null }); }
      else if (scope && p.scopes.includes(scope) && cur?.scope !== scope) {
        if (cur) await S.db.run('UPDATE role_permissions SET scope = ? WHERE id = ?', [scope, cur.id]);
        else await S.db.insert('role_permissions', { role_id: role.id, permission: perm, scope });
        changes.push({ role: code, perm, from: cur?.scope ?? null, to: scope });
      }
    }
  }
  for (const c of changes) await S.audit({ ip: null }, 'permissions.from_com', 'role', null, c);
  return changes;
}

export const accessModule = {
  id: 'access',
  name: 'Who has access and the permission table',
  optional: true,
  depends: ['accounts', 'admin'],
  permissions: [{ key: 'access.view', label: 'See who has access and the permission table', group: 'Setup' }],
  roles: [{ code: 'admin', grants: { 'access.view': 'all' } }],
  setupLinks: () => [
    { group: 'People and access', href: '/admin/access', label: 'Who has access', perm: 'access.view', icon: 'users' },
    { group: 'People and access', href: '/admin/permissions', label: 'Permission table', perm: 'access.view', icon: 'key' },
  ],
  jobs: [{
    name: 'permissions-from-com', every: 15 * 60000,
    async run(S) {
      const sso = S.config.sso;
      if (!sso?.enabled || String(S.config.env?.PERMISSIONS_FROM_COM ?? process.env.PERMISSIONS_FROM_COM ?? 'off').toLowerCase() !== 'on') return;
      const auth = `Basic ${Buffer.from(`${encodeURIComponent(sso.clientId)}:${encodeURIComponent(sso.clientSecret)}`).toString('base64')}`;
      const url = `${sso.issuer}/api/identity/portals/${sso.portal}/permissions`;
      const send = await fetch(url, { method: 'PUT', headers: { Authorization: auth, 'Content-Type': 'application/json' }, body: JSON.stringify(permissionTable()), signal: AbortSignal.timeout(8000) });
      if (!send.ok) throw new Error(`.com refused the catalogue (${send.status})`);
      const got = await fetch(url, { headers: { Authorization: auth, Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
      if (!got.ok) throw new Error(`.com did not give the table (${got.status})`);
      await applyComTable(S, await got.json());
    },
  }],
  routes(r, S) {
    const db = S.db;

    r.get('/admin/access', need('access.view'), async (req, res) => {
      const ctx = req.ctx;
      const t = frameWords(ctx);
      const rows = await db.all(`SELECT u.id, u.name, u.email, u.status, u.last_login_at, o.name AS company, r.code AS role_code, r.name AS role_name
        FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id LEFT JOIN organisations o ON o.id = u.org_id ORDER BY u.name`).catch(() => []);
      const tpl = (code) => ROLE_TEMPLATES.get(code) ?? { code };
      const people = rows.map((x) => ({ ...x, shared: sharedRoleOf(tpl(x.role_code)).label, company: x.company ?? '' }));
      const sharedLabels = [...SHARED_ROLES, OWN_ROLE].map((x) => x.label);
      const filters = [
        { name: 'shared', label: 'Shared role', options: sharedLabels.filter((l) => people.some((p) => p.shared === l)).map((l) => ({ value: l, label: l })) },
        { name: 'role', label: 'Portal role', key: 'role_name', options: [...new Set(people.map((p) => p.role_name))].sort().map((l) => ({ value: l, label: l })) },
        { name: 'company', label: 'Company', options: [...new Set(people.map((p) => p.company).filter(Boolean))].sort().map((l) => ({ value: l, label: l })) },
        { name: 'status', label: 'Status', options: [...new Set(people.map((p) => p.status))].map((l) => ({ value: l, label: l })) },
      ];
      const sorts = { name: (a, b) => a.name.localeCompare(b.name), recent: (a, b) => String(b.last_login_at ?? '').localeCompare(String(a.last_login_at ?? '')) };
      const sort = { name: 'sort', label: 'Sort', options: [{ value: 'name', label: 'Name' }, { value: 'recent', label: 'Last sign-in' }] };
      const state = listState(req.query, { filters, sort });
      const result = applyList(people, state, { searchIn: ['name', 'email', 'company', 'role_name'], filters, sorts });
      const groups = [{ label: 'Shared roles', open: true, items: sharedLabels.map((l) => ({ label: l, count: people.filter((p) => p.shared === l).length, href: `/admin/access?shared=${encodeURIComponent(l)}`, current: state.filters.shared === l })).filter((g) => g.count) }];
      render(ctx, {
        title: 'Who has access', wide: true,
        body: raw(renderListPage({
          t, base: '/admin/access', query: new URLSearchParams(req.query), eyebrow: 'Setup', title: 'Who has access',
          intro: 'Everyone with a role on this portal. Access itself is given on oneofficeautomation.com; roles here say what each person may do.',
          badges: [`${new Set(people.map((p) => p.id)).size} people`, `${new Set(people.map((p) => p.company).filter(Boolean)).size} companies`],
          search: { placeholder: 'Name, e-mail, company or role' }, filters, sort, state, result, groups, groupsLabel: 'Shared roles',
          columns: [
            { key: 'name', label: 'Person', width: 22, html: (x) => `${esc(x.name)}<br><span class="muted">${esc(x.email)}</span>` },
            { key: 'company', label: 'Company', width: 18 },
            { key: 'shared', label: 'Shared role', width: 14, html: (x) => `<span class="ok-tag">${esc(x.shared)}</span>` },
            { key: 'role_name', label: 'Portal role', width: 16 },
            { key: 'status', label: 'Status', width: 10 },
            { key: 'last_login_at', label: 'Last sign-in', width: 14, html: (x) => esc(String(x.last_login_at ?? '').slice(0, 10) || '—') },
          ],
          empty: { title: 'Nobody matches these filters.' },
        })),
      });
    });

    r.get('/admin/permissions', need('access.view'), async (req, res) => {
      const ctx = req.ctx;
      const live = new Map((await db.all('SELECT r.code, rp.permission, rp.scope FROM role_permissions rp JOIN roles r ON r.id = rp.role_id').catch(() => []))
        .map((x) => [`${x.code}|${x.permission}`, x.scope]));
      const { roles, permissions } = permissionTable();
      const fromCom = String(S.config.env?.PERMISSIONS_FROM_COM ?? process.env.PERMISSIONS_FROM_COM ?? 'off').toLowerCase() === 'on';
      let group = null;
      const rowsHtml = permissions.map((p) => {
        const head = p.group !== group ? `<tr><th colspan="${roles.length + 1}" scope="colgroup" class="perm-group">${esc(p.group || 'Other')}</th></tr>` : '';
        group = p.group;
        return `${head}<tr><th scope="row">${esc(p.label)}<br><span class="muted ok-mono">${esc(p.key)}</span></th>${roles.map((r) => { const s = live.get(`${r.code}|${p.key}`); return `<td>${s ? esc(SCOPE_LABELS[s] ?? s) : '<span class="muted">—</span>'}</td>`; }).join('')}</tr>`;
      }).join('');
      render(ctx, {
        title: 'Permission table', wide: true,
        body: raw(`<div class="ok-page-kit"><header class="ok-head"><div class="ok-head-text"><div class="ok-eyebrow">Setup</div><h1 class="ok-title">Permission table</h1>
<p class="ok-intro">What each role may do on this portal, and how far it reaches. ${fromCom ? 'Kept on oneofficeautomation.com (Admin → Portal permissions); changes there arrive here within 15 minutes and are logged.' : 'Change a role under Setup → Roles and permissions; every change is logged.'}</p></div>
<div class="ok-head-side"><span class="ok-badge">${roles.length} roles</span><span class="ok-badge">${permissions.length} permissions</span></div></header>
<div class="ok-table-box"><table class="ok-table"><thead><tr><th scope="col">Permission</th>${roles.map((r) => `<th scope="col">${esc(r.name)}<br><span class="muted">${esc(sharedRoleOf(r).label)}</span></th>`).join('')}</tr></thead><tbody>${rowsHtml}</tbody></table></div></div>`),
      });
    });
  },
};

const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
