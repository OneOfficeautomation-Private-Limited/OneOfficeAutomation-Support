// Support levels (L1, L2, L3 as an editable list), teams by level, region, centre and product areas, their members
// (lead, available, skills, open-ticket limit), and the staff list.
import { html, field, select } from '@ooa-portals/portal-core/html.mjs';
import { render, need, str, int, checked } from '@ooa-portals/portal-core/app.mjs';
import { table as tbl } from '@ooa-portals/portal-core/db.mjs';
import { validEmail } from '@ooa-portals/portal-core/mail.mjs';
import { form, input, button, table, checkbox, when, badge } from '@ooa-portals/portal-core/ui.mjs';
import { invite } from '@ooa-portals/portal-core/modules/accounts.mjs';

/** Levels in order (by meta.rank): [{ code, label, rank }]. */
export async function levels(S) {
  return (await S.lists.items('levels')).map((l) => ({ code: l.code, label: l.label, rank: Number(l.meta.rank ?? l.sort) })).sort((a, b) => a.rank - b.rank);
}
export async function nextLevel(S, code, step = 1) {
  const ls = await levels(S);
  const i = ls.findIndex((l) => l.code === code);
  return ls[i + step] ?? null;
}
/** The team for a level, region and product area: area match first, then any team of that level in the region, then any region. */
export async function teamFor(db, { level, regionId, area }) {
  const ts = await db.all('SELECT * FROM teams WHERE active = 1 AND level = ? ORDER BY sort, id', [level]);
  const hasArea = (t) => { const a = JSON.parse(t.product_areas ?? '[]'); return !a.length || a.includes(area); };
  return ts.find((t) => t.region_id === regionId && area && JSON.parse(t.product_areas ?? '[]').includes(area))
    ?? ts.find((t) => t.region_id === regionId && hasArea(t))
    ?? ts.find((t) => !t.region_id && hasArea(t))
    ?? ts.find((t) => hasArea(t)) ?? null;
}

export const teamsModule = {
  id: 'teams',
  setupLinks: () => [
    { group: 'Support', href: '/admin/teams', label: 'Teams and members', perm: 'teams.manage' },
    { group: 'People and access', href: '/staff', label: 'Staff', perm: 'staff.view' },
  ],
  /** On "My account": available or away for new tickets (staff in a team). */
  async profilePanels(ctx) {
    const u = ctx.user;
    if (u.audience !== 'staff') return '';
    const m = await ctx.S.db.get('SELECT MIN(available) AS available, COUNT(*) AS n FROM team_members WHERE user_id = ? AND active = 1', [u.id]);
    if (!Number(m?.n)) return '';
    return form(ctx, '/me/availability', html`<input type="hidden" name="back" value="/me">
<p class="row">${Number(m.available) ? html`You are available for new tickets. ${button('Mark me away', { kind: 'secondary', name: 'available', value: '0' })}` : html`You are away: new tickets go to others. ${button('I am back', { kind: 'secondary', name: 'available', value: '1' })}`}</p>`);
  },
  name: 'Levels and teams',
  depends: ['accounts', 'geo'],
  migrations: [{
    id: '001',
    tables: [
      tbl('teams', {
        id: 'id', name: 'str:120!', level: 'str:20!', region_id: 'ref', centre_id: 'ref', product_areas: 'json', email: 'str:254', active: 'bool!=1', sort: 'int!=0',
        last_assigned_user_id: 'ref', description: 'text',
      }, { indexes: [['level', 'region_id']] }),
      tbl('team_members', {
        id: 'id', team_id: 'ref!', user_id: 'ref!', is_lead: 'bool!', available: 'bool!=1', skills: 'json', active: 'bool!=1', max_open: 'int',
      }, { unique: [['team_id', 'user_id']], indexes: [['user_id']] }),
    ],
  }],
  permissions: [
    { key: 'teams.manage', label: 'Change levels, teams and their members', group: 'Setup' },
    { key: 'staff.view', label: 'See the staff list', group: 'People' },
  ],
  roles: [
    { code: 'admin', grants: { 'teams.manage': 'all', 'staff.view': 'all' } },
    { code: 'support_manager', grants: { 'teams.manage': 'all', 'staff.view': 'all' } },
    { code: 'team_lead', grants: { 'staff.view': 'all' } },
    { code: 'l1_agent', grants: { 'staff.view': 'all' } },
    { code: 'l2_engineer', grants: { 'staff.view': 'all' } },
    { code: 'l3_engineer', grants: { 'staff.view': 'all' } },
    { code: 'auditor', grants: { 'staff.view': 'all' } },
  ],
  lists: [
    {
      name: 'levels', label: 'Support levels', help: 'In order of rank (meta rank). Escalation goes to the next level.',
      items: [
        { code: 'L1', label: 'L1 First line', meta: { rank: 1 } },
        { code: 'L2', label: 'L2 Second line', meta: { rank: 2 } },
        { code: 'L3', label: 'L3 Product experts', meta: { rank: 3 } },
      ],
    },
    {
      name: 'product_areas', label: 'Product areas', help: 'What a ticket is about; teams and skills use the same list.',
      items: [
        { code: 'studio', label: 'Studio (building agents)' }, { code: 'runner', label: 'Runner (running agents)' }, { code: 'console', label: 'Console and scheduling' },
        { code: 'documents', label: 'Document and data intelligence' }, { code: 'assistant', label: 'Assistant' }, { code: 'install', label: 'Installation and upgrade' },
        { code: 'licence', label: 'Licences' }, { code: 'integrations', label: 'Integrations and API' }, { code: 'security', label: 'Security and sign-in' }, { code: 'other', label: 'Other' },
      ],
    },
  ],
  async seed(S) {
    const db = S.db;
    if (await db.get('SELECT id FROM teams LIMIT 1')) return;
    const regions = await db.all('SELECT r.*, (SELECT id FROM centres c WHERE c.region_id = r.id ORDER BY sort, id LIMIT 1) AS centre_id FROM regions r ORDER BY sort');
    let sort = 0;
    for (const g of regions) {
      for (const l of ['L1', 'L2']) await db.insert('teams', { name: `${g.name} ${l}`, level: l, region_id: g.id, centre_id: g.centre_id, product_areas: [], active: 1, sort: (sort += 10) });
    }
    await db.insert('teams', { name: 'Product experts L3', level: 'L3', region_id: null, centre_id: null, product_areas: [], active: 1, sort: (sort += 10) });
  },
  menu: () => [{ href: '/staff', label: 'Staff', group: 'Admin', perm: 'staff.view', order: 40, icon: 'users' }],
  routes(r, S) {
    const db = S.db;
    const m = need('teams.manage');

    r.get('/admin/teams', m, async (req, res) => {
      const ctx = req.ctx;
      const ts = await db.all(`SELECT t.*, r.name AS region, c.name AS centre, (SELECT COUNT(*) FROM team_members tm WHERE tm.team_id = t.id AND tm.active = 1) AS n
        FROM teams t LEFT JOIN regions r ON r.id = t.region_id LEFT JOIN centres c ON c.id = t.centre_id ORDER BY t.sort, t.id`);
      const ls = new Map((await levels(S)).map((l) => [l.code, l.label]));
      const areas = new Map((await S.lists.items('product_areas')).map((a) => [a.code, a.label]));
      render(ctx, {
        title: 'Teams', wide: true,
        body: html`<h1>Teams</h1><p class="muted">Each team works at one level, in one region (or all), optionally for some product areas. Levels and product areas are lists under <a href="/admin/lists">Lists</a>.</p>
${table(ts, [
  { label: 'Team', cell: (t) => html`<a href="/admin/teams/${t.id}">${t.name}</a>${Number(t.active) ? '' : badge('Off', 'warn')}` }, { label: 'Level', cell: (t) => ls.get(t.level) ?? t.level },
  { label: 'Region', cell: (t) => t.region ?? 'All' }, { label: 'Centre', cell: (t) => t.centre ?? '' },
  { label: 'Product areas', cell: (t) => (JSON.parse(t.product_areas ?? '[]').map((a) => areas.get(a) ?? a).join(', ') || 'All') }, { label: 'Members', cell: (t) => t.n, num: true },
])}<p><a class="btn" href="/admin/teams/new">Add a team</a></p>`,
      });
    });
    r.get('/admin/teams/:id', m, async (req, res) => {
      const ctx = req.ctx;
      const isNew = req.params.id === 'new';
      const t = isNew ? { name: '', level: 'L1', region_id: null, centre_id: null, product_areas: '[]', email: '', active: 1, sort: 100, description: '' } : await db.get('SELECT * FROM teams WHERE id = ?', [int(req.params.id)]);
      if (!t) return res.redirect(303, '/admin/teams');
      const regions = await db.all('SELECT id, name FROM regions ORDER BY sort');
      const centres = await db.all('SELECT id, name FROM centres ORDER BY sort');
      const areas = await S.lists.items('product_areas');
      const mine = new Set(JSON.parse(t.product_areas ?? '[]'));
      const members = isNew ? [] : await db.all('SELECT tm.*, u.name, u.email, u.status FROM team_members tm JOIN users u ON u.id = tm.user_id WHERE tm.team_id = ? ORDER BY u.name', [t.id]);
      const staff = await db.all("SELECT id, name FROM users WHERE audience = 'staff' AND status = 'active' ORDER BY name");
      render(ctx, {
        title: isNew ? 'New team' : t.name, wide: true,
        body: html`<h1>${isNew ? 'New team' : t.name}</h1>${form(ctx, `/admin/teams/${isNew ? 'new' : t.id}`, html`<div class="cols">
${field('Name', input('name', t.name, { required: true }))}
${field('Level', select('level', (await levels(S)).map((l) => ({ value: l.code, label: l.label })), t.level))}
${field('Region', select('region_id', regions.map((g) => ({ value: g.id, label: g.name })), t.region_id, { empty: 'All regions' }))}
${field('Centre', select('centre_id', centres.map((c) => ({ value: c.id, label: c.name })), t.centre_id, { empty: 'None' }), 'Working hours used for follow the sun.')}
${field('Team e-mail address', input('email', t.email, { type: 'email', max: 254 }), 'Gets the team\'s notices when no one is assigned.')}
${field('Order', input('sort', t.sort, { type: 'number' }))}</div>
<h3>Product areas</h3><p class="muted">None ticked: all areas.</p><div class="checks">${areas.map((a) => checkbox(`area_${a.code}`, mine.has(a.code), a.label))}</div>
${checkbox('active', Number(t.active), 'In use')}<p>${button('Save')}</p>`)}
${isNew ? '' : html`<section class="card"><h2>Members</h2>${form(ctx, `/admin/teams/${t.id}/members`, html`${table(members, [
  { label: 'Name', cell: (x) => html`<a href="/people/${x.user_id}">${x.name}</a>${x.status !== 'active' ? badge('Off', 'warn') : ''}` },
  { label: 'Lead', cell: (x) => html`<input type="checkbox" name="lead_${x.id}" aria-label="Lead"${Number(x.is_lead) ? html` checked` : ''}>` },
  { label: 'Available', cell: (x) => html`<input type="checkbox" name="avail_${x.id}" aria-label="Available"${Number(x.available) ? html` checked` : ''}>` },
  { label: 'Most open tickets', cell: (x) => html`<input type="number" name="max_${x.id}" value="${x.max_open ?? ''}" min="0" class="short" aria-label="Most open tickets">` },
  { label: 'Skills', cell: (x) => html`<select name="skills_${x.id}" multiple size="3" aria-label="Skills">${areas.map((a) => html`<option value="${a.code}"${JSON.parse(x.skills ?? '[]').includes(a.code) ? html` selected` : ''}>${a.label}</option>`)}</select>` },
  { label: 'In team', cell: (x) => html`<input type="checkbox" name="keep_${x.id}" aria-label="In team"${Number(x.active) ? html` checked` : ''}>` },
], { empty: 'No members yet.' })}
<p class="row">${select('add_user', staff.filter((s) => !members.some((x) => x.user_id === s.id)).map((s) => ({ value: s.id, label: s.name })), null, { empty: 'Add a staff member…' })} ${button('Save members')}</p>`)}</section>`}`,
      });
    });
    r.post('/admin/teams/:id', m, async (req, res) => {
      const ctx = req.ctx;
      const isNew = req.params.id === 'new';
      const areas = (await S.lists.items('product_areas', { all: true })).filter((a) => checked(req.body[`area_${a.code}`])).map((a) => a.code);
      const lv = (await levels(S)).map((l) => l.code);
      const vals = {
        name: str(req.body.name, 120), level: lv.includes(req.body.level) ? req.body.level : lv[0], region_id: int(req.body.region_id), centre_id: int(req.body.centre_id),
        product_areas: areas, email: validEmail(str(req.body.email, 254)) ? str(req.body.email, 254) : null, sort: int(req.body.sort) ?? 100, active: checked(req.body.active) ? 1 : 0,
      };
      if (!vals.name) return ctx.redirect(req.originalUrl, 'A name is needed.', 'error');
      const id = isNew ? await db.insert('teams', vals) : (await db.update('teams', int(req.params.id), vals), int(req.params.id));
      await ctx.audit(isNew ? 'team.create' : 'team.update', 'team', id, vals);
      await ctx.redirect(`/admin/teams/${id}`, 'Team saved.');
    });
    r.post('/admin/teams/:id/members', m, async (req, res) => {
      const ctx = req.ctx;
      const id = int(req.params.id);
      const members = await db.all('SELECT * FROM team_members WHERE team_id = ?', [id]);
      const areas = new Set((await S.lists.items('product_areas', { all: true })).map((a) => a.code));
      for (const x of members) {
        const sk = [].concat(req.body[`skills_${x.id}`] ?? []).filter((s) => areas.has(s));
        const max = int(req.body[`max_${x.id}`]);
        await db.update('team_members', x.id, {
          is_lead: checked(req.body[`lead_${x.id}`]) ? 1 : 0, available: checked(req.body[`avail_${x.id}`]) ? 1 : 0, active: checked(req.body[`keep_${x.id}`]) ? 1 : 0,
          skills: sk, max_open: max != null && max >= 0 ? max : null,
        });
      }
      const add = int(req.body.add_user);
      if (add && (await db.get("SELECT id FROM users WHERE id = ? AND audience = 'staff'", [add])) && !members.some((x) => x.user_id === add)) {
        await db.insert('team_members', { team_id: id, user_id: add, is_lead: 0, available: 1, active: 1, skills: [] });
      }
      await ctx.audit('team.members', 'team', id, { added: add ?? null });
      await ctx.redirect(`/admin/teams/${id}`, 'Members saved.');
    });

    // ---- staff ----
    r.get('/staff', need('staff.view'), async (req, res) => {
      const ctx = req.ctx;
      const staff = await db.all("SELECT * FROM users WHERE audience = 'staff' AND anonymised = 0 ORDER BY status, name");
      const roles = await db.all('SELECT ur.user_id, r.name FROM user_roles ur JOIN roles r ON r.id = ur.role_id');
      const tms = await db.all('SELECT tm.user_id, tm.is_lead, tm.available, t.name FROM team_members tm JOIN teams t ON t.id = tm.team_id WHERE tm.active = 1');
      const regs = await db.all('SELECT ur.user_id, r.code FROM user_regions ur JOIN regions r ON r.id = ur.region_id');
      const by = (rows, uid) => rows.filter((x) => x.user_id === uid);
      const manage = ctx.user.access.grants.get('users.manage')?.has('all');
      const staffRoles = manage ? await db.all("SELECT code, name FROM roles WHERE audience = 'staff' ORDER BY name") : [];
      render(ctx, {
        title: 'Staff', wide: true,
        body: html`<h1>Staff</h1>${table(staff, [
  { label: 'Name', cell: (u) => (manage ? html`<a href="/people/${u.id}">${u.name}</a>` : u.name) }, { label: 'E-mail', cell: (u) => u.email },
  { label: 'Roles', cell: (u) => by(roles, u.id).map((x) => x.name).join(', ') },
  { label: 'Teams', cell: (u) => by(tms, u.id).map((x) => `${x.name}${Number(x.is_lead) ? ' (lead)' : ''}${Number(x.available) ? '' : ' (away)'}`).join(', ') },
  { label: 'Regions', cell: (u) => by(regs, u.id).map((x) => x.code).join(', ') }, { label: 'Time zone', cell: (u) => u.time_zone },
  { label: 'State', cell: (u) => (u.status === 'active' ? 'Active' : u.status) }, { label: 'Last sign-in', cell: (u) => when(ctx, u.last_login_at) },
])}
${manage ? html`<section class="card"><h2>Invite a staff member</h2>${form(ctx, '/staff/invite', html`<div class="cols">
${field('Name', input('name', '', { required: true }))}${field('E-mail address', input('email', '', { type: 'email', required: true, max: 254 }))}
${field('Role', select('role', staffRoles.map((x) => ({ value: x.code, label: x.name })), 'l1_agent'))}</div><p>${button('Send the invitation')}</p>`)}</section>` : ''}`,
      });
    });
    r.post('/staff/invite', need('users.manage'), async (req, res) => {
      const ctx = req.ctx;
      if (!ctx.user.access.grants.get('users.manage').has('all')) return ctx.redirect('/staff', 'Only administrators invite staff.', 'error');
      const email = str(req.body.email, 254).toLowerCase();
      const role = await db.get("SELECT code FROM roles WHERE code = ? AND audience = 'staff'", [str(req.body.role, 60)]);
      if (!validEmail(email) || !str(req.body.name) || !role) return ctx.redirect('/staff', 'Name, e-mail address and role are needed.', 'error');
      try { await invite(S, ctx.user, { email, name: str(req.body.name), audience: 'staff', roles: [role.code] }); } catch (e) { return ctx.redirect('/staff', e.message, 'error'); }
      await ctx.redirect('/staff', `Invitation sent to ${email}. Add the person to teams and regions next.`);
    });

    // a staff member marks themself away or back (routing skips people who are away)
    r.post('/me/availability', need(), async (req, res) => {
      const ctx = req.ctx;
      await db.run('UPDATE team_members SET available = ? WHERE user_id = ?', [req.body.available === '1' ? 1 : 0, ctx.user.id]);
      await ctx.audit('user.availability', 'user', ctx.user.id, { available: req.body.available === '1' });
      await ctx.redirect(str(req.body.back, 200).startsWith('/') ? str(req.body.back, 200) : '/', req.body.available === '1' ? 'You are back: new tickets may come to you.' : 'You are away: new tickets go to others.');
    });
  },
};
