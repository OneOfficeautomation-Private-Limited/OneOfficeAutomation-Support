// Organisations (partners and the customers under them), support plans and their end dates, the people of each
// organisation, and the queue of sign-ups waiting for approval.
import { html, field, select } from '@ooa-portals/portal-core/html.mjs';
import { render, need, str, int, checked, forbidden } from '@ooa-portals/portal-core/app.mjs';
import { now, table as tbl } from '@ooa-portals/portal-core/db.mjs';
import { can, has } from '@ooa-portals/portal-core/rbac.mjs';
import { validEmail } from '@ooa-portals/portal-core/mail.mjs';
import { form, input, button, table, when, countrySelect, countryName, textarea, checkbox, pager, pageOf, badge } from '@ooa-portals/portal-core/ui.mjs';
import { grantRoles, invite } from '@ooa-portals/portal-core/modules/accounts.mjs';
import { regionForCountry } from './geo.mjs';

const KINDS = [{ value: 'partner', label: 'Partner' }, { value: 'customer', label: 'Customer' }];
export const orgTarget = (o) => ({ org_id: o.id, partner_org_id: o.parent_id });

/** The plan in force for an organisation: its own, else its partner's; null when the end date has passed. */
export async function planFor(db, org) {
  let o = org;
  for (let i = 0; i < 3 && o; i++) {
    if (o.plan_id) {
      if (o.plan_until && o.plan_until < new Date().toISOString().slice(0, 10)) return null;
      return db.get('SELECT * FROM plans WHERE id = ?', [o.plan_id]);
    }
    o = o.parent_id ? await db.get('SELECT * FROM organisations WHERE id = ?', [o.parent_id]) : null;
  }
  return null;
}

/** Roles a person may give: staff roles need users.manage over everything. */
async function givableRoles(ctx, audience) {
  const all = has(ctx.user, 'users.manage') && ctx.user.access.grants.get('users.manage').has('all');
  const rows = await ctx.S.db.all('SELECT * FROM roles ORDER BY name');
  return rows.filter((r) => (all ? (audience === 'staff' ? r.audience === 'staff' : r.audience !== 'staff') : r.audience === audience));
}

export const orgsModule = {
  id: 'orgs',
  setupLinks: () => [
    { group: 'Support', href: '/admin/plans', label: 'Support plans', perm: 'plans.manage' },
    { group: 'People and access', href: '/approvals', label: 'Sign-ups waiting', perm: 'users.approve' },
  ],
  name: 'Organisations and plans',
  depends: ['accounts', 'geo'],
  migrations: [{
    id: '001',
    tables: [
      tbl('plans', {
        id: 'id', code: 'str:30!', name: 'str:120!', coverage: 'str:200', named_contacts: 'int', channels: 'str:200', notes: 'text', active: 'bool!=1', sort: 'int!=0',
      }, { unique: [['code']] }),
    ],
  }],
  permissions: [
    { key: 'orgs.view', label: 'See organisations and their people', group: 'Organisations', scopes: ['company', 'partner', 'all'] },
    { key: 'orgs.manage', label: 'Add and change organisations (partners: their customers)', group: 'Organisations', scopes: ['partner', 'all'] },
    { key: 'plans.manage', label: 'Change support plans', group: 'Setup' },
  ],
  roles: [
    { code: 'admin', grants: { 'orgs.view': 'all', 'orgs.manage': 'all', 'plans.manage': 'all' } },
    { code: 'support_manager', grants: { 'orgs.view': 'all', 'orgs.manage': 'all', 'plans.manage': 'all' } },
    { code: 'team_lead', name: 'Team lead', audience: 'staff', shared: 'staff', description: 'Leads a team: assigns, escalates, watches targets.', grants: { 'orgs.view': 'all' } },
    { code: 'l1_agent', name: 'L1 agent', audience: 'staff', shared: 'staff', description: 'First line: takes new tickets, answers, collects facts, escalates.', grants: { 'orgs.view': 'all' } },
    { code: 'l2_engineer', name: 'L2 engineer', audience: 'staff', shared: 'staff', description: 'Second line: deeper analysis, reproduces, works around.', grants: { 'orgs.view': 'all' } },
    { code: 'l3_engineer', name: 'L3 engineer', audience: 'staff', shared: 'staff', description: 'Third line: product experts, fixes with engineering.', grants: { 'orgs.view': 'all' } },
    { code: 'auditor', name: 'Auditor', audience: 'staff', description: 'Reads everything, changes nothing.', grants: { 'orgs.view': 'all' } },
    { code: 'partner_admin', grants: { 'orgs.view': 'partner', 'orgs.manage': 'partner' } },
    { code: 'partner_user', name: 'Partner user', audience: 'partner', shared: 'member', description: 'Raises and follows tickets for the partner and its customers.', grants: { 'orgs.view': 'partner' } },
    { code: 'customer_user', name: 'Customer user', audience: 'customer', shared: 'member', description: 'Follows the tickets of the own company.', grants: { 'orgs.view': 'company' } },
  ],
  async seed(S) {
    if (await S.db.get('SELECT id FROM plans LIMIT 1')) return;
    const plans = [
      { code: 'standard', name: 'Standard', coverage: 'Working hours of the region', channels: 'Portal, e-mail', named_contacts: 2, sort: 10 },
      { code: 'premium', name: 'Premium', coverage: 'Working hours of the region; faster targets', channels: 'Portal, e-mail', named_contacts: 5, sort: 20 },
      { code: 'enterprise', name: 'Enterprise', coverage: 'Critical tickets around the clock; working hours for the rest', channels: 'Portal, e-mail', named_contacts: 10, sort: 30 },
    ];
    for (const p of plans) await S.db.insert('plans', { ...p, active: 1 });
  },
  menu: () => [
    { href: '/orgs', label: 'Organisations', group: 'Customers', perm: 'orgs.view', order: 30, icon: 'building' },
    { href: '/approvals', label: 'Approvals', group: 'Customers', perm: 'users.approve', order: 60, icon: 'check2' },
  ],
  routes(r, S) {
    const db = S.db;

    // ---- list ----
    r.get('/orgs', need('orgs.view'), async (req, res) => {
      const ctx = req.ctx;
      const u = ctx.user;
      const scopes = u.access.grants.get('orgs.view');
      const where = [];
      const p = [];
      if (!scopes.has('all')) {
        const visible = scopes.has('partner') ? u.access.partnerOrgs : [u.org_id];
        if (!visible.length) { where.push('1 = 0'); } else { where.push(`o.id IN (${visible.map(() => '?').join(', ')})`); p.push(...visible); }
      }
      const q = str(req.query.q, 100);
      if (q) { where.push('(o.name LIKE ? OR o.domain LIKE ?)'); p.push(`%${q}%`, `%${q}%`); }
      if (req.query.kind === 'partner' || req.query.kind === 'customer') { where.push('o.kind = ?'); p.push(req.query.kind); }
      const page = pageOf(ctx);
      const rows = await db.all(`SELECT o.*, par.name AS parent, r.name AS region, pl.name AS plan,
        (SELECT COUNT(*) FROM users x WHERE x.org_id = o.id AND x.status = 'active') AS people
        FROM organisations o LEFT JOIN organisations par ON par.id = o.parent_id LEFT JOIN regions r ON r.id = o.region_id LEFT JOIN plans pl ON pl.id = o.plan_id
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY o.name LIMIT 51 OFFSET ?`, [...p, (page - 1) * 50]);
      const canAdd = has(u, 'orgs.manage');
      render(ctx, {
        title: 'Organisations', wide: true,
        body: html`<h1>Organisations</h1>
<form class="filters" method="get" action="/orgs">${input('q', q, { placeholder: 'Name or domain' })} ${select('kind', KINDS, req.query.kind, { empty: 'Partners and customers' })} <button class="btn secondary">Show</button>
${canAdd ? html`<a class="btn" href="/orgs/new">Add an organisation</a>` : ''}</form>
${table(rows.slice(0, 50), [
  { label: 'Name', cell: (o) => html`<a href="/orgs/${o.id}">${o.name}</a>${o.status !== 'active' ? badge('Off', 'warn') : ''}` },
  { label: 'Kind', cell: (o) => (o.kind === 'partner' ? 'Partner' : 'Customer') }, { label: 'Partner', cell: (o) => o.parent ?? '' },
  { label: 'Country', cell: (o) => countryName(o.country) }, { label: 'Region', cell: (o) => o.region ?? '' },
  { label: 'Plan', cell: (o) => (o.plan ? html`${o.plan}${o.plan_until ? html` <span class="muted">to ${o.plan_until}</span>` : ''}` : '') },
  { label: 'People', cell: (o) => o.people, num: true },
])}${pager(ctx, { page, more: rows.length > 50 })}`,
      });
    });

    // ---- one organisation ----
    async function loadOrg(ctx, id, perm) {
      const o = await db.get('SELECT * FROM organisations WHERE id = ?', [id]);
      if (!o || !can(ctx.user, perm, orgTarget(o))) return null;
      return o;
    }
    r.get('/orgs/:id', need('orgs.view'), async (req, res) => {
      const ctx = req.ctx;
      if (req.params.id === 'new') return orgForm(ctx, null);
      const o = await loadOrg(ctx, int(req.params.id), 'orgs.view');
      if (!o) return forbidden(ctx);
      const people = await db.all(`SELECT u.*, (SELECT GROUP_CONCAT(r.name, ', ') FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = u.id) AS roles
        FROM users u WHERE u.org_id = ? AND u.anonymised = 0 ORDER BY u.name`.replace("GROUP_CONCAT(r.name, ', ')", db.dialect === 'mysql' ? "GROUP_CONCAT(r.name SEPARATOR ', ')" : "GROUP_CONCAT(r.name, ', ')"), [o.id]);
      const customers = await db.all('SELECT * FROM organisations WHERE parent_id = ? ORDER BY name', [o.id]);
      const parent = o.parent_id ? await db.get('SELECT id, name FROM organisations WHERE id = ?', [o.parent_id]) : null;
      const region = o.region_id ? await db.get('SELECT * FROM regions WHERE id = ?', [o.region_id]) : null;
      const plan = await planFor(db, o);
      const manage = can(ctx.user, 'users.manage', { org_id: o.id, partner_org_id: o.parent_id });
      const edit = can(ctx.user, 'orgs.manage', orgTarget(o));
      const roles = manage ? await givableRoles(ctx, o.kind === 'customer' ? 'customer' : 'partner') : [];
      render(ctx, {
        title: o.name, wide: true,
        body: html`<h1>${o.name} ${badge(o.kind === 'partner' ? 'Partner' : 'Customer')}${o.status !== 'active' ? badge('Off', 'warn') : ''}</h1>
<p class="muted">${parent ? html`Customer of <a href="/orgs/${parent.id}">${parent.name}</a> · ` : ''}${countryName(o.country)}${region ? html` · Region ${region.name} (data kept in ${region.data_location ?? region.name})` : ''}
· Plan: ${plan ? plan.name : 'none in force'}${o.plan_until ? html` to ${o.plan_until}` : ''}${o.domain ? html` · ${o.domain}` : ''}</p>
<p class="row">${edit ? html`<a class="btn secondary" href="/orgs/${o.id}/edit">Change</a>` : ''} <a class="btn secondary" href="/tickets?org=${o.id}">Tickets</a>
${edit && o.kind === 'partner' ? html`<a class="btn secondary" href="/orgs/new?parent=${o.id}">Add a customer</a>` : ''}</p>
${o.notes && has(ctx.user, 'orgs.manage') ? html`<p class="pre card">${o.notes}</p>` : ''}
<section class="card"><h2>People</h2>${table(people, [
  { label: 'Name', cell: (p) => (manage ? html`<a href="/people/${p.id}">${p.name}</a>` : p.name) }, { label: 'E-mail', cell: (p) => p.email },
  { label: 'Roles', cell: (p) => p.roles ?? '' }, { label: 'State', cell: (p) => (p.status === 'active' ? (p.password_hash || Number(p.email_verified) ? 'Active' : 'Invited') : p.status) },
  { label: 'Last sign-in', cell: (p) => when(ctx, p.last_login_at) },
])}
${manage ? form(ctx, `/orgs/${o.id}/invite`, html`<h3>Invite a person</h3><div class="cols">
${field('Name', input('name', '', { required: true }))}${field('E-mail address', input('email', '', { type: 'email', required: true, max: 254 }))}
${field('Role', select('role', roles.map((x) => ({ value: x.code, label: x.name })), o.kind === 'customer' ? 'customer_user' : 'partner_user'))}</div>
<p>${button('Send the invitation')}</p>`) : ''}</section>
${o.kind === 'partner' ? html`<section class="card"><h2>Customers</h2>${table(customers, [
  { label: 'Name', cell: (c) => html`<a href="/orgs/${c.id}">${c.name}</a>` }, { label: 'Country', cell: (c) => countryName(c.country) },
  { label: 'May raise tickets themselves', cell: (c) => (Number(c.direct_tickets) ? 'Yes' : 'Through the partner') },
], { empty: 'No customers yet.' })}</section>` : ''}`,
      });
    });

    async function orgForm(ctx, o) {
      if (!has(ctx.user, 'orgs.manage')) return forbidden(ctx);
      const all = ctx.user.access.grants.get('orgs.manage').has('all');
      const isNew = !o;
      const parentId = isNew ? int(ctx.query.parent) ?? (all ? null : ctx.user.org_id) : o.parent_id;
      const x = o ?? { name: '', kind: all ? (parentId ? 'customer' : 'partner') : 'customer', parent_id: parentId, country: '', plan_id: null, plan_until: '', status: 'active', domain: '', notes: '', direct_tickets: 0, region_id: null };
      const partners = all ? await db.all("SELECT id, name FROM organisations WHERE kind = 'partner' ORDER BY name") : [];
      const plans = await db.all('SELECT id, name FROM plans WHERE active = 1 ORDER BY sort');
      const regions = await db.all('SELECT id, name FROM regions WHERE active = 1 ORDER BY sort');
      render(ctx, {
        title: isNew ? 'New organisation' : x.name,
        body: html`<h1>${isNew ? 'New organisation' : x.name}</h1>${form(ctx, isNew ? '/orgs/new' : `/orgs/${x.id}/edit`, html`<div class="cols">
${field('Name', input('name', x.name, { required: true }))}
${all ? field('Kind', select('kind', KINDS, x.kind)) : html`<input type="hidden" name="kind" value="customer">`}
${all ? field('Partner (for a customer)', select('parent_id', partners.map((p) => ({ value: p.id, label: p.name })), x.parent_id, { empty: 'None' })) : ''}
${field('Country', countrySelect('country', x.country, { required: true }))}
${all ? field('Region', select('region_id', regions.map((g) => ({ value: g.id, label: g.name })), x.region_id, { empty: 'From the country' })) : ''}
${all ? field('Plan', select('plan_id', plans.map((p) => ({ value: p.id, label: p.name })), x.plan_id, { empty: 'The partner\'s plan' })) : ''}
${all ? field('Plan ends on', input('plan_until', x.plan_until, { type: 'date' }), 'Empty: no end date.') : ''}
${all ? field('E-mail domain', input('domain', x.domain, { placeholder: 'example.com' }), 'Used to place sign-ups when that setting is on.') : ''}
${all ? field('State', select('status', [{ value: 'active', label: 'Active' }, { value: 'inactive', label: 'Off' }], x.status)) : ''}</div>
${checkbox('direct_tickets', Number(x.direct_tickets), 'Customer may raise tickets directly (when the site allows it)')}
${all ? field('Notes for staff', textarea('notes', x.notes, { rows: 3 })) : ''}
<p>${button('Save')}</p>`)}`,
      });
    }
    r.get('/orgs/:id/edit', need('orgs.manage'), async (req, res) => {
      const o = await loadOrg(req.ctx, int(req.params.id), 'orgs.manage');
      return o ? orgForm(req.ctx, o) : forbidden(req.ctx);
    });
    const saveOrg = async (req, res) => {
      const ctx = req.ctx;
      const isNew = req.params.id === undefined;
      const all = ctx.user.access.grants.get('orgs.manage').has('all');
      const before = isNew ? null : await loadOrg(ctx, int(req.params.id), 'orgs.manage');
      if (!isNew && !before) return forbidden(ctx);
      const country = str(req.body.country, 2).toUpperCase();
      const vals = { name: str(req.body.name), country, direct_tickets: checked(req.body.direct_tickets) ? 1 : 0 };
      if (all) {
        Object.assign(vals, {
          kind: req.body.kind === 'partner' ? 'partner' : 'customer', parent_id: int(req.body.parent_id), plan_id: int(req.body.plan_id),
          plan_until: /^\d{4}-\d{2}-\d{2}$/.test(req.body.plan_until ?? '') ? req.body.plan_until : null, domain: str(req.body.domain).toLowerCase() || null,
          status: req.body.status === 'inactive' ? 'inactive' : 'active', notes: str(req.body.notes, 5000) || null, region_id: int(req.body.region_id),
        });
        if (vals.kind === 'partner') vals.parent_id = null;
      } else if (isNew) {
        Object.assign(vals, { kind: 'customer', parent_id: ctx.user.org_id });
      }
      if (!vals.name || !/^[A-Z]{2}$/.test(country)) return ctx.redirect(req.originalUrl, 'Name and country are needed.', 'error');
      if (!vals.region_id && (isNew || all)) vals.region_id = (await regionForCountry(S, country))?.id ?? null;
      let id;
      if (isNew) id = await db.insert('organisations', { ...vals, status: vals.status ?? 'active', created_at: now() });
      else { id = before.id; await db.update('organisations', id, vals); }
      await ctx.audit(isNew ? 'org.create' : 'org.update', 'org', id, vals);
      await ctx.redirect(`/orgs/${id}`, 'Saved.');
    };
    r.post('/orgs/new', need('orgs.manage'), saveOrg);
    r.post('/orgs/:id/edit', need('orgs.manage'), saveOrg);

    r.post('/orgs/:id/invite', need('users.manage'), async (req, res) => {
      const ctx = req.ctx;
      const o = await db.get('SELECT * FROM organisations WHERE id = ?', [int(req.params.id)]);
      if (!o || !can(ctx.user, 'users.manage', { org_id: o.id, partner_org_id: o.parent_id })) return forbidden(ctx);
      const email = str(req.body.email, 254).toLowerCase();
      const name = str(req.body.name);
      const audience = o.kind === 'customer' ? 'customer' : 'partner';
      const role = (await givableRoles(ctx, audience)).find((x) => x.code === req.body.role);
      if (!validEmail(email) || !name || !role) return ctx.redirect(`/orgs/${o.id}`, 'Name, a valid e-mail address and a role are needed.', 'error');
      try { await invite(S, ctx.user, { email, name, orgId: o.id, audience, roles: [role.code] }); } catch (e) { return ctx.redirect(`/orgs/${o.id}`, e.message, 'error'); }
      await ctx.redirect(`/orgs/${o.id}`, `Invitation sent to ${email}.`);
    });

    // ---- a person ----
    r.get('/people/:id', need('users.manage'), async (req, res) => {
      const ctx = req.ctx;
      const p = await db.get('SELECT * FROM users WHERE id = ?', [int(req.params.id)]);
      const o = p?.org_id ? await db.get('SELECT * FROM organisations WHERE id = ?', [p.org_id]) : null;
      if (!p || !can(ctx.user, 'users.manage', o ? { org_id: o.id, partner_org_id: o.parent_id } : { org_id: -1 })) return forbidden(ctx);
      const roles = await givableRoles(ctx, p.audience);
      const have = new Set((await db.all('SELECT role_id FROM user_roles WHERE user_id = ?', [p.id])).map((x) => x.role_id));
      const all = ctx.user.access.grants.get('users.manage').has('all');
      const orgs = all ? await db.all('SELECT id, name FROM organisations ORDER BY name') : [];
      const regions = p.audience === 'staff' ? await db.all('SELECT id, name FROM regions ORDER BY sort') : [];
      const mine = new Set((await db.all('SELECT region_id FROM user_regions WHERE user_id = ?', [p.id])).map((x) => x.region_id));
      render(ctx, {
        title: p.name,
        body: html`<h1>${p.name}</h1><p class="muted">${p.email}${o ? html` · <a href="/orgs/${o.id}">${o.name}</a>` : ' · Staff'} · since ${when(ctx, p.created_at)}</p>
${form(ctx, `/people/${p.id}`, html`<div class="cols">
${field('Name', input('name', p.name, { required: true }))}
${field('State', select('status', [{ value: 'active', label: 'Active' }, { value: 'disabled', label: 'Switched off' }], p.status === 'disabled' ? 'disabled' : 'active'))}
${all && p.audience !== 'staff' ? field('Organisation', select('org_id', orgs.map((x) => ({ value: x.id, label: x.name })), p.org_id)) : ''}</div>
<h3>Roles</h3><div class="checks">${roles.map((x) => checkbox(`role_${x.id}`, have.has(x.id), html`${x.name} <span class="muted">${x.description ?? ''}</span>`))}</div>
${p.audience === 'staff' ? html`<h3>Regions this person covers</h3><div class="checks">${regions.map((g) => checkbox(`region_${g.id}`, mine.has(g.id), g.name))}</div>` : ''}
<p>${button('Save')}</p>`)}
${form(ctx, `/people/${p.id}/reset`, button('Send a password link', { kind: 'secondary' }))}`,
      });
    });
    r.post('/people/:id', need('users.manage'), async (req, res) => {
      const ctx = req.ctx;
      const p = await db.get('SELECT * FROM users WHERE id = ?', [int(req.params.id)]);
      const o = p?.org_id ? await db.get('SELECT * FROM organisations WHERE id = ?', [p.org_id]) : null;
      if (!p || !can(ctx.user, 'users.manage', o ? { org_id: o.id, partner_org_id: o.parent_id } : { org_id: -1 })) return forbidden(ctx);
      if (p.id === ctx.user.id && req.body.status === 'disabled') return ctx.redirect(`/people/${p.id}`, 'You cannot switch yourself off.', 'error');
      const all = ctx.user.access.grants.get('users.manage').has('all');
      const vals = { name: str(req.body.name) || p.name, status: req.body.status === 'disabled' ? 'disabled' : (p.status === 'disabled' ? 'active' : p.status) };
      if (all && p.audience !== 'staff' && int(req.body.org_id)) vals.org_id = int(req.body.org_id);
      const givable = await givableRoles(ctx, p.audience);
      const chosen = givable.filter((x) => checked(req.body[`role_${x.id}`])).map((x) => x.id);
      await db.tx(async (t) => {
        await t.update('users', p.id, vals);
        for (const x of givable) {
          const on = chosen.includes(x.id);
          if (on) { if (!(await t.get('SELECT id FROM user_roles WHERE user_id = ? AND role_id = ?', [p.id, x.id]))) await t.insert('user_roles', { user_id: p.id, role_id: x.id }); }
          else await t.run('DELETE FROM user_roles WHERE user_id = ? AND role_id = ?', [p.id, x.id]);
        }
        if (p.audience === 'staff' && all) {
          await t.run('DELETE FROM user_regions WHERE user_id = ?', [p.id]);
          for (const g of await t.all('SELECT id FROM regions')) if (checked(req.body[`region_${g.id}`])) await t.insert('user_regions', { user_id: p.id, region_id: g.id });
        }
        if (vals.status === 'disabled') await t.run('DELETE FROM sessions WHERE user_id = ?', [p.id]);
      });
      await ctx.audit('user.update', 'user', p.id, { ...vals, roles: chosen });
      await ctx.redirect(`/people/${p.id}`, 'Saved.');
    });
    r.post('/people/:id/reset', need('users.manage'), async (req, res) => {
      const ctx = req.ctx;
      const p = await db.get('SELECT * FROM users WHERE id = ?', [int(req.params.id)]);
      const o = p?.org_id ? await db.get('SELECT * FROM organisations WHERE id = ?', [p.org_id]) : null;
      if (!p || !can(ctx.user, 'users.manage', o ? { org_id: o.id, partner_org_id: o.parent_id } : { org_id: -1 })) return forbidden(ctx);
      const { makeEmailToken } = await import('@ooa-portals/portal-core/auth.mjs');
      const t = await makeEmailToken(db, p.id, 'reset', 24);
      await S.mail.queue({ to: p.email, template: 'account.reset', locale: p.locale, vars: { name: p.name, link: `${S.config.baseUrl}/reset?token=${t}` } });
      await ctx.audit('user.reset_sent', 'user', p.id);
      await ctx.redirect(`/people/${p.id}`, 'Password link sent.');
    });

    // ---- approvals ----
    r.get('/approvals', need('users.approve'), async (req, res) => {
      const ctx = req.ctx;
      const waiting = await db.all("SELECT * FROM users WHERE status = 'pending' AND email_verified = 1 ORDER BY created_at");
      const orgs = await db.all("SELECT id, name, kind FROM organisations WHERE status = 'active' ORDER BY name");
      const partners = orgs.filter((o) => o.kind === 'partner');
      const plans = await db.all('SELECT id, name FROM plans WHERE active = 1 ORDER BY sort');
      render(ctx, {
        title: 'Approvals', wide: true,
        body: html`<h1>Sign-ups waiting</h1><p class="muted">Place each person in an existing organisation, or create the organisation from what they wrote.</p>
${waiting.length ? waiting.map((p) => html`<section class="card"><h2>${p.name} <span class="muted">${p.email}</span></h2>
<p>Company: <strong>${p.requested_company ?? '(not given)'}</strong> · ${countryName(p.country)} · ${p.audience === 'customer' ? 'Says: customer' : 'Says: partner'} · asked ${when(ctx, p.created_at)}</p>
${form(ctx, `/approvals/${p.id}`, html`<div class="cols">
${field('Place in', select('org_id', orgs.map((o) => ({ value: o.id, label: `${o.name} (${o.kind})` })), suggestOrg(orgs, p), { empty: 'A new organisation (below)' }))}
${field('New organisation name', input('new_name', p.requested_company ?? ''))}
${field('Kind of the new one', select('new_kind', KINDS, p.audience === 'customer' ? 'customer' : 'partner'))}
${field('Partner of the new customer', select('new_parent', partners.map((o) => ({ value: o.id, label: o.name })), null, { empty: 'None' }))}
${field('Plan of the new one', select('new_plan', plans.map((x) => ({ value: x.id, label: x.name })), null, { empty: 'None yet' }))}
${field('Make this person', select('admin', [{ value: '0', label: 'User' }, { value: '1', label: 'Administrator of the organisation' }], '0'))}</div>
<p class="row">${button('Approve', { name: 'decision', value: 'approve' })} ${input('reason', '', { placeholder: 'Reason, if refused (sent to the person)' })} ${button('Refuse', { kind: 'secondary', name: 'decision', value: 'refuse' })}</p>`)}</section>`)
    : html`<p class="muted">No one is waiting.</p>`}`,
      });
    });
    r.post('/approvals/:id', need('users.approve'), async (req, res) => {
      const ctx = req.ctx;
      const p = await db.get("SELECT * FROM users WHERE id = ? AND status = 'pending'", [int(req.params.id)]);
      if (!p) return ctx.redirect('/approvals', 'Already handled.', 'warn');
      if (req.body.decision === 'refuse') {
        await db.update('users', p.id, { status: 'rejected' });
        const reason = str(req.body.reason, 500);
        await S.mail.queue({ to: p.email, template: 'account.rejected', locale: p.locale, vars: { name: p.name, reason: reason ? ` ${reason}` : '' } });
        await ctx.audit('user.reject', 'user', p.id, { reason });
        return ctx.redirect('/approvals', `${p.name} refused.`);
      }
      let org = int(req.body.org_id) ? await db.get('SELECT * FROM organisations WHERE id = ?', [int(req.body.org_id)]) : null;
      if (!org) {
        const name = str(req.body.new_name);
        if (!name) return ctx.redirect('/approvals', 'Choose an organisation or give the new one a name.', 'error');
        const kind = req.body.new_kind === 'customer' ? 'customer' : 'partner';
        const vals = {
          name, kind, parent_id: kind === 'customer' ? int(req.body.new_parent) : null, country: p.country, plan_id: int(req.body.new_plan),
          region_id: (await regionForCountry(S, p.country))?.id ?? null, status: 'active', created_at: now(), domain: null,
        };
        const id = await db.insert('organisations', vals);
        await ctx.audit('org.create', 'org', id, vals);
        org = { id, ...vals };
      }
      const audience = org.kind === 'customer' ? 'customer' : 'partner';
      await db.update('users', p.id, { status: 'active', org_id: org.id, audience });
      const roles = [audience === 'customer' ? 'customer_user' : 'partner_user'];
      if (req.body.admin === '1' && audience === 'partner') roles.push('partner_admin');
      await grantRoles(db, p.id, roles);
      await S.mail.queue({ to: p.email, template: 'account.approved', locale: p.locale, vars: { name: p.name, org: org.name } });
      await ctx.audit('user.approve', 'user', p.id, { org: org.id, roles });
      await ctx.redirect('/approvals', `${p.name} approved for ${org.name}.`);
    });

    // ---- plans ----
    r.get('/admin/plans', need('plans.manage'), async (req, res) => {
      const ctx = req.ctx;
      const plans = await db.all('SELECT * FROM plans ORDER BY sort, id');
      render(ctx, {
        title: 'Support plans', wide: true,
        body: html`<h1>Support plans</h1><p class="muted">The plan of an organisation (or of its partner) sets its response targets. Targets per plan and priority are under <a href="/admin/sla">Targets</a>.</p>
${plans.map((p) => html`<section class="card">${form(ctx, `/admin/plans/${p.id}`, html`<div class="cols">
${field('Code', input('code', p.code, { required: true, max: 30 }))}${field('Name', input('name', p.name, { required: true }))}
${field('Coverage', input('coverage', p.coverage))}${field('Channels', input('channels', p.channels))}
${field('Named contacts', input('named_contacts', p.named_contacts, { type: 'number' }))}${field('Order', input('sort', p.sort, { type: 'number' }))}</div>
${checkbox('active', Number(p.active), 'Offered')}<p>${button('Save')}</p>`)}</section>`)}
<section class="card"><h2>Add a plan</h2>${form(ctx, '/admin/plans/new', html`<div class="cols">${field('Code', input('code', '', { required: true, max: 30 }))}${field('Name', input('name', '', { required: true }))}</div><input type="hidden" name="active" value="on"><p>${button('Add')}</p>`)}</section>`,
      });
    });
    r.post('/admin/plans/:id', need('plans.manage'), async (req, res) => {
      const ctx = req.ctx;
      const vals = {
        code: str(req.body.code, 30).toLowerCase(), name: str(req.body.name, 120), coverage: str(req.body.coverage) || null, channels: str(req.body.channels) || null,
        named_contacts: int(req.body.named_contacts), sort: int(req.body.sort) ?? 100, active: checked(req.body.active) ? 1 : 0,
      };
      if (!/^[a-z0-9_-]+$/.test(vals.code) || !vals.name) return ctx.redirect('/admin/plans', 'Code (letters, digits) and name are needed.', 'error');
      const isNew = req.params.id === 'new';
      if (await db.get('SELECT id FROM plans WHERE code = ? AND id <> ?', [vals.code, isNew ? 0 : int(req.params.id)])) return ctx.redirect('/admin/plans', 'Another plan has this code.', 'error');
      const id = isNew ? await db.insert('plans', vals) : (await db.update('plans', int(req.params.id), vals), int(req.params.id));
      await ctx.audit(isNew ? 'plan.create' : 'plan.update', 'plan', id, vals);
      await ctx.redirect('/admin/plans', 'Plan saved.');
    });
  },
};

function suggestOrg(orgs, p) {
  const want = (p.requested_company ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!want) return null;
  return orgs.find((o) => o.name.toLowerCase().replace(/[^a-z0-9]/g, '') === want)?.id ?? null;
}
