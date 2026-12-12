// Administration: the setup overview, settings (from every module), editable lists, roles and their permissions with
// scopes, parts on and off, the audit log, mail templates and the outbox.
import { html, field, select, raw } from '../html.mjs';
import { render, need, str, int, checked, collect } from '../app.mjs';
import { SETTING_DEFS, LIST_DEFS } from '../kernel.mjs';
import { PERMISSIONS, SCOPES, SCOPE_LABELS } from '../rbac.mjs';
import { MAIL_TEMPLATES } from '../mail.mjs';
import { validTz } from '../time.mjs';
import { form, input, button, table, when, checkbox, textarea, badge, pager, pageOf, zoneSelect, tile, heroSlim } from '../ui.mjs';

/** The icon of a Setup tile: the link's own (icon: '...'), else one that fits its address. */
const SETUP_ICONS = [[/settings/, 'settings'], [/modules/, 'toggle'], [/lists|fields/, 'list'], [/roles/, 'key'], [/mail/, 'mail'], [/audit/, 'book'],
  [/geo/, 'globe'], [/plans/, 'shield'], [/sla/, 'clock'], [/teams|staff|people/, 'users'], [/routing/, 'route'], [/macros/, 'chat'], [/webhooks|api/, 'plug'],
  [/privacy/, 'shield'], [/approvals/, 'user'], [/publishers/, 'check'], [/catalogue/, 'layers'], [/review/, 'inbox']];
export const setupIcon = (l) => l.icon ?? SETUP_ICONS.find(([re]) => re.test(l.href))?.[1] ?? 'settings';

const ADMIN_PERMS = ['admin.settings', 'admin.lists', 'admin.roles', 'admin.modules', 'audit.view', 'mail.manage'];

/** Who a role is for: config.site.audiences ([[code, label]]) or staff, partners, customers. */
const audiences = (S) => S.config.site?.audiences ?? [['staff', 'Staff'], ['partner', 'Partners'], ['customer', 'Customers']];
const audienceLabel = (S, a) => audiences(S).find(([v]) => v === a)?.[1] ?? a;

/** Every permission that opens a Setup link of an enabled module (the Setup menu entry shows with any of them). */
function setupPerms(ctx) {
  const out = new Set(ADMIN_PERMS);
  for (const m of ctx.S.modules) {
    if (!ctx.S.enabled.has(m.id) || typeof m.setupLinks !== 'function') continue;
    const got = m.setupLinks(ctx);
    if (Array.isArray(got)) for (const l of got) if (l?.perm) out.add(l.perm);
  }
  return [...out];
}

export const adminModule = {
  id: 'admin',
  name: 'Administration',
  depends: ['accounts'],
  permissions: [
    { key: 'admin.settings', label: 'Change settings', group: 'Setup' }, { key: 'admin.lists', label: 'Change lists', group: 'Setup' },
    { key: 'admin.roles', label: 'Change roles and permissions', group: 'Setup' }, { key: 'admin.modules', label: 'Switch parts on and off', group: 'Setup' },
    { key: 'audit.view', label: 'Read the audit log', group: 'Setup' }, { key: 'mail.manage', label: 'Change mail texts, see the outbox', group: 'Setup' },
  ],
  roles: [
    { code: 'admin', grants: Object.fromEntries(ADMIN_PERMS.map((p) => [p, 'all'])) },
  ],
  // The Setup page lists what every enabled module offers through setupLinks(ctx): [{ group, href, label, perm }].
  setupLinks: () => [
    { group: 'Organisation', href: '/admin/settings', label: 'Settings', perm: 'admin.settings' },
    { group: 'Organisation', href: '/admin/modules', label: 'Parts on and off', perm: 'admin.modules' },
    { group: 'Organisation', href: '/admin/lists', label: 'Lists', perm: 'admin.lists' },
    { group: 'People and access', href: '/admin/roles', label: 'Roles and permissions', perm: 'admin.roles' },
    { group: 'Connections and records', href: '/admin/mail', label: 'Mail texts and outbox', perm: 'mail.manage' },
    { group: 'Connections and records', href: '/admin/audit', label: 'Audit log', perm: 'audit.view' },
  ],
  menu: (ctx) => [{ href: '/admin', label: 'Setup', group: 'Admin', icon: 'cog', perm: setupPerms(ctx), order: 90 }],
  routes(r, S) {
    const db = S.db;
    const has = (ctx, p) => ctx.user.access.grants.get(p)?.size;

    r.get('/admin', need(), async (req, res) => {
      const ctx = req.ctx;
      const links = (await collect(ctx, 'setupLinks')).filter((l) => has(ctx, l.perm));
      const groups = [...new Set(['Organisation', ...links.map((l) => l.group), 'People and access', 'Connections and records'])];
      render(ctx, {
        title: 'Setup', wide: true,
        hero: heroSlim({ crumbs: [['/', 'Home'], 'Setup'], title: 'Setup', lead: 'Settings, people and access, and the connections of this site. You see the parts your roles allow.' }),
        body: html`${groups.map((g) => {
          const mine = links.filter((l) => l.group === g);
          return mine.length ? html`<section class="tile-group"><h2>${g}</h2><div class="cols">${mine.map((l) => tile({ href: l.href, icon: setupIcon(l), title: l.label, desc: l.desc }))}</div></section>` : '';
        })}`,
      });
    });

    // ---- settings ----
    r.get('/admin/settings', need('admin.settings'), async (req, res) => {
      const ctx = req.ctx;
      const groups = new Map();
      for (const d of SETTING_DEFS.values()) {
        const owner = S.modules.find((m) => (m.settings ?? []).some((s) => s.key === d.key));
        if (owner && !S.enabled.has(owner.id)) continue;
        (groups.get(d.group) ?? groups.set(d.group, []).get(d.group)).push(d);
      }
      const ctl = async (d) => {
        const v = await S.settings.get(d.key);
        const name = `s_${d.key}`;
        if (d.type === 'bool') return checkbox(name, Boolean(v), d.label);
        if (d.type === 'tz') return field(d.label, zoneSelect(name, v));
        if (d.type === 'json') return field(d.label, textarea(name, JSON.stringify(v, null, 1), { rows: 4 }), 'JSON');
        if (d.options) return field(d.label, select(name, d.options.map((o) => ({ value: o, label: o })), v));
        return field(d.label, input(name, v, { type: d.type === 'int' ? 'number' : 'text', max: 500 }));
      };
      const sections = [];
      for (const [g, list] of [...groups].sort((a, b) => a[0].localeCompare(b[0]))) {
        const ctls = [];
        for (const d of list) ctls.push(await ctl(d));
        sections.push(html`<section class="card" id="${g}"><h2>${g}</h2>${ctls}</section>`);
      }
      render(ctx, { title: 'Settings', wide: true, body: html`<h1>Settings</h1>${form(ctx, '/admin/settings', html`${sections}<p>${button('Save the settings')}</p>`)}` });
    });
    r.post('/admin/settings', need('admin.settings'), async (req, res) => {
      const ctx = req.ctx;
      const problems = [];
      const changed = [];
      for (const d of SETTING_DEFS.values()) {
        const owner = S.modules.find((m) => (m.settings ?? []).some((s) => s.key === d.key));
        if (owner && !S.enabled.has(owner.id)) continue;
        const raw2 = req.body[`s_${d.key}`];
        let v;
        if (d.type === 'bool') v = checked(raw2);
        else if (raw2 === undefined) continue;
        else if (d.type === 'int') { v = int(raw2); if (v == null || v < 0) { problems.push(d.label); continue; } }
        else if (d.type === 'json') { try { v = JSON.parse(raw2); } catch { problems.push(d.label); continue; } }
        else if (d.type === 'tz') { v = validTz(raw2) ? raw2 : 'UTC'; }
        else { v = str(raw2, 500); if (d.options && !d.options.includes(v)) { problems.push(d.label); continue; } }
        if (JSON.stringify(v) !== JSON.stringify(await S.settings.get(d.key))) { await S.settings.set(d.key, v); changed.push(d.key); }
      }
      await ctx.audit('settings.update', 'settings', null, { changed });
      await ctx.redirect('/admin/settings', problems.length ? `Saved, except: ${problems.join('; ')}` : `Saved (${changed.length} changed).`, problems.length ? 'warn' : 'ok');
    });

    // ---- parts on and off ----
    r.get('/admin/modules', need('admin.modules'), async (req, res) => {
      const ctx = req.ctx;
      render(ctx, {
        title: 'Parts', wide: true,
        body: html`<h1>Parts on and off</h1><p class="muted">Parts marked always on are the base of this site. Switching a part off hides it and stops its jobs; its data stays.</p>
${table(S.modules.filter((m) => m.id !== 'core'), [
  { label: 'Part', cell: (m) => m.name }, { label: 'Needs', cell: (m) => (m.depends ?? []).map((d) => S.module(d)?.name ?? d).join(', ') },
  { label: 'State', cell: (m) => (S.enabled.has(m.id) ? html`<span class="ok">On</span>` : html`<span class="muted">Off</span>`) },
  { label: '', cell: (m) => (m.optional ? form(ctx, `/admin/modules/${m.id}`, button(S.enabled.has(m.id) ? 'Switch off' : 'Switch on', { kind: 'secondary', name: 'on', value: S.enabled.has(m.id) ? '0' : '1' })) : html`<span class="muted">Always on</span>`) },
])}`,
      });
    });
    r.post('/admin/modules/:id', need('admin.modules'), async (req, res) => {
      const ctx = req.ctx;
      try { await S.setModule(req.params.id, req.body.on === '1'); } catch (e) { return ctx.redirect('/admin/modules', e.message, 'error'); }
      await ctx.audit('module.switch', 'module', req.params.id, { on: req.body.on === '1' });
      await ctx.redirect('/admin/modules', 'Saved.');
    });

    // ---- lists ----
    r.get('/admin/lists', need('admin.lists'), async (req, res) => {
      const ctx = req.ctx;
      render(ctx, {
        title: 'Lists',
        body: html`<h1>Lists</h1><p class="muted">The choices people see. Codes stay; labels, order and "in use" may change. Every list may get new items.</p>
<ul>${[...LIST_DEFS.values()].map((l) => html`<li><a href="/admin/lists/${l.name}">${l.label}</a>${l.help ? html` <span class="muted">${l.help}</span>` : ''}</li>`)}</ul>`,
      });
    });
    r.get('/admin/lists/:name', need('admin.lists'), async (req, res) => {
      const ctx = req.ctx;
      const def = LIST_DEFS.get(req.params.name);
      if (!def) return res.redirect(303, '/admin/lists');
      const items = await S.lists.items(def.name, { all: true });
      const metaKeys = [...new Set(def.items.flatMap((i) => Object.keys(i.meta ?? {})))];
      render(ctx, {
        title: def.label, wide: true,
        body: html`<h1>${def.label}</h1>${def.help ? html`<p class="muted">${def.help}</p>` : ''}${form(ctx, `/admin/lists/${def.name}`, html`<div class="scroll"><table class="grid"><thead><tr><th>Code</th><th>Label</th><th>Order</th>${metaKeys.map((k) => html`<th>${k}</th>`)}<th>In use</th></tr></thead><tbody>
${items.map((i) => html`<tr><td class="mono">${i.code}</td><td>${input(`label_${i.id}`, i.label, { required: true })}</td><td>${input(`sort_${i.id}`, i.sort, { type: 'number' })}</td>
${metaKeys.map((k) => html`<td>${input(`meta_${i.id}_${k}`, i.meta[k] ?? '', { max: 60 })}</td>`)}<td><input type="checkbox" name="active_${i.id}" aria-label="In use"${raw(Number(i.active) ? ' checked' : '')}></td></tr>`)}
<tr><td>${input('new_code', '', { placeholder: 'new code', max: 60 })}</td><td>${input('new_label', '', { placeholder: 'Label of a new item' })}</td><td>${input('new_sort', '1000', { type: 'number' })}</td>${metaKeys.map((k) => html`<td>${input(`new_meta_${k}`, '', { max: 60 })}</td>`)}<td></td></tr>
</tbody></table></div><p>${button('Save')}</p>`)}`,
      });
    });
    r.post('/admin/lists/:name', need('admin.lists'), async (req, res) => {
      const ctx = req.ctx;
      const def = LIST_DEFS.get(req.params.name);
      if (!def) return res.redirect(303, '/admin/lists');
      const metaKeys = [...new Set(def.items.flatMap((i) => Object.keys(i.meta ?? {})))];
      const metaVal = (v) => (/^-?\d+$/.test(v) ? Number(v) : v);
      for (const i of await S.lists.items(def.name, { all: true })) {
        const meta = { ...i.meta };
        for (const k of metaKeys) { const v = str(req.body[`meta_${i.id}_${k}`], 60); if (v) meta[k] = metaVal(v); }
        await db.update('list_items', i.id, { label: str(req.body[`label_${i.id}`]) || i.label, sort: int(req.body[`sort_${i.id}`]) ?? i.sort, active: checked(req.body[`active_${i.id}`]) ? 1 : 0, meta });
      }
      const code = str(req.body.new_code, 60).toLowerCase();
      if (code) {
        if (!/^[a-z0-9_-]+$/.test(code) || (await db.get('SELECT id FROM list_items WHERE list = ? AND code = ?', [def.name, code]))) return ctx.redirect(req.originalUrl, 'The new code must be new and use letters, digits, - or _.', 'error');
        const meta = {};
        for (const k of metaKeys) { const v = str(req.body[`new_meta_${k}`], 60); if (v) meta[k] = metaVal(v); }
        await db.insert('list_items', { list: def.name, code, label: str(req.body.new_label) || code, sort: int(req.body.new_sort) ?? 1000, active: 1, meta });
      }
      await ctx.audit('list.update', 'list', def.name, { added: code || null });
      await ctx.redirect(`/admin/lists/${def.name}`, 'Saved.');
    });

    // ---- roles ----
    r.get('/admin/roles', need('admin.roles'), async (req, res) => {
      const ctx = req.ctx;
      const roles = await db.all('SELECT r.*, (SELECT COUNT(*) FROM user_roles ur WHERE ur.role_id = r.id) AS n FROM roles r ORDER BY r.audience, r.name');
      render(ctx, {
        title: 'Roles', wide: true,
        body: html`<h1>Roles</h1><p class="muted">A role is a set of permissions, each with a reach (how far it goes: own records, own organisation, everything, ...). People may hold several roles.</p>
${table(roles, [
  { label: 'Role', cell: (x) => html`<a href="/admin/roles/${x.id}">${x.name}</a>${Number(x.built_in) ? badge('Built in') : ''}` },
  { label: 'For', cell: (x) => audienceLabel(S, x.audience) }, { label: 'People', cell: (x) => x.n, num: true },
  { label: 'About', cell: (x) => html`<span class="muted">${x.description ?? ''}</span>` },
])}
<section class="card"><h2>New role</h2>${form(ctx, '/admin/roles/new', html`<div class="cols">${field('Code', input('code', '', { required: true, max: 60 }))}${field('Name', input('name', '', { required: true }))}
${field('For', select('audience', audiences(S).map(([value, label]) => ({ value, label })), 'staff'))}
${field('Start from', select('copy', roles.map((x) => ({ value: x.id, label: x.name })), null, { empty: 'No permissions' }))}</div><p>${button('Add')}</p>`)}</section>`,
      });
    });
    r.post('/admin/roles/new', need('admin.roles'), async (req, res) => {
      const ctx = req.ctx;
      const code = str(req.body.code, 60).toLowerCase();
      if (!/^[a-z0-9_]+$/.test(code) || !str(req.body.name) || (await db.get('SELECT id FROM roles WHERE code = ?', [code]))) return ctx.redirect('/admin/roles', 'A new code (letters, digits, _) and a name are needed.', 'error');
      const audience = audiences(S).some(([v]) => v === req.body.audience) ? req.body.audience : 'staff';
      const id = await db.insert('roles', { code, name: str(req.body.name, 120), description: '', audience, built_in: 0 });
      if (int(req.body.copy)) for (const g of await db.all('SELECT permission, scope FROM role_permissions WHERE role_id = ?', [int(req.body.copy)])) await db.insert('role_permissions', { role_id: id, ...g });
      await ctx.audit('role.create', 'role', id, { code });
      await ctx.redirect(`/admin/roles/${id}`, 'Role added. Choose its permissions.');
    });
    r.get('/admin/roles/:id', need('admin.roles'), async (req, res) => {
      const ctx = req.ctx;
      const role = await db.get('SELECT * FROM roles WHERE id = ?', [int(req.params.id)]);
      if (!role) return res.redirect(303, '/admin/roles');
      const have = new Map((await db.all('SELECT permission, scope FROM role_permissions WHERE role_id = ?', [role.id])).map((g) => [g.permission, g.scope]));
      const groups = new Map();
      for (const p of PERMISSIONS.values()) (groups.get(p.group) ?? groups.set(p.group, []).get(p.group)).push(p);
      render(ctx, {
        title: role.name, wide: true,
        body: html`<h1>${role.name}</h1><p class="muted">For ${audienceLabel(S, role.audience)}. Code <span class="mono">${role.code}</span>.</p>${form(ctx, `/admin/roles/${role.id}`, html`
<div class="cols">${field('Name', input('name', role.name, { required: true }))}${field('About', input('description', role.description ?? '', { max: 300 }))}</div>
${[...groups].map(([g, perms]) => html`<section class="card"><h2>${g}</h2>${table(perms, [
  { label: 'Permission', cell: (p) => html`${p.label} <span class="mono muted">${p.key}</span>` },
  { label: 'Reach', cell: (p) => select(`p_${p.key}`, p.scopes.map((s) => ({ value: s, label: SCOPE_LABELS[s] })), have.get(p.key), { empty: 'Not allowed' }) },
])}</section>`)}
<p>${button('Save the role')}</p>`)}
${!Number(role.built_in) ? form(ctx, `/admin/roles/${role.id}/delete`, button('Delete the role', { kind: 'secondary' })) : ''}`,
      });
    });
    r.post('/admin/roles/:id', need('admin.roles'), async (req, res) => {
      const ctx = req.ctx;
      const role = await db.get('SELECT * FROM roles WHERE id = ?', [int(req.params.id)]);
      if (!role) return res.redirect(303, '/admin/roles');
      const grants = {};
      for (const p of PERMISSIONS.values()) {
        const s = req.body[`p_${p.key}`];
        if (s && p.scopes.includes(s) && SCOPES.includes(s)) grants[p.key] = s;
      }
      // the last role that may change roles cannot lose that permission
      if (!grants['admin.roles'] && (await db.get("SELECT scope FROM role_permissions WHERE role_id = ? AND permission = 'admin.roles'", [role.id]))) {
        const others = await db.get("SELECT COUNT(*) AS n FROM role_permissions rp JOIN user_roles ur ON ur.role_id = rp.role_id JOIN users u ON u.id = ur.user_id WHERE rp.permission = 'admin.roles' AND rp.role_id <> ? AND u.status = 'active'", [role.id]);
        if (!Number(others.n)) return ctx.redirect(`/admin/roles/${role.id}`, 'No other active person could change roles then. Keep "Change roles and permissions".', 'error');
      }
      await db.tx(async (t) => {
        await t.update('roles', role.id, { name: str(req.body.name, 120) || role.name, description: str(req.body.description, 300) });
        await t.run('DELETE FROM role_permissions WHERE role_id = ?', [role.id]);
        for (const [perm, scope] of Object.entries(grants)) await t.insert('role_permissions', { role_id: role.id, permission: perm, scope });
      });
      await ctx.audit('role.update', 'role', role.id, { grants });
      await ctx.redirect(`/admin/roles/${role.id}`, 'Role saved. It applies at the next page each person opens.');
    });
    r.post('/admin/roles/:id/delete', need('admin.roles'), async (req, res) => {
      const ctx = req.ctx;
      const role = await db.get('SELECT * FROM roles WHERE id = ? AND built_in = 0', [int(req.params.id)]);
      if (!role) return ctx.redirect('/admin/roles', 'Built-in roles stay.', 'error');
      await db.run('DELETE FROM user_roles WHERE role_id = ?', [role.id]);
      await db.run('DELETE FROM role_permissions WHERE role_id = ?', [role.id]);
      await db.run('DELETE FROM roles WHERE id = ?', [role.id]);
      await ctx.audit('role.delete', 'role', role.id, { code: role.code });
      await ctx.redirect('/admin/roles', 'Role deleted.');
    });

    // ---- audit log ----
    r.get('/admin/audit', need('audit.view'), async (req, res) => {
      const ctx = req.ctx;
      const q = ctx.query;
      const where = ['1 = 1'];
      const p = [];
      if (q.action) { where.push('a.action LIKE ?'); p.push(`${str(q.action, 60)}%`); }
      if (q.object) { where.push('a.object_id = ?'); p.push(str(q.object, 60)); }
      if (q.who) { where.push('u.email LIKE ?'); p.push(`%${str(q.who, 100)}%`); }
      const page = pageOf(ctx);
      const rows = await db.all(`SELECT a.*, u.name, u.email FROM audit_log a LEFT JOIN users u ON u.id = a.user_id WHERE ${where.join(' AND ')} ORDER BY a.id DESC LIMIT 101 OFFSET ?`, [...p, (page - 1) * 100]);
      render(ctx, {
        title: 'Audit log', wide: true,
        body: html`<h1>Audit log</h1><form class="filters" method="get" action="/admin/audit">${input('action', q.action, { placeholder: 'Action starts with, e.g. user.' })} ${input('object', q.object, { placeholder: 'Object id' })} ${input('who', q.who, { placeholder: 'E-mail' })} <button class="btn secondary">Show</button></form>
${table(rows.slice(0, 100), [
  { label: 'When', cell: (a) => when(ctx, a.at) }, { label: 'Who', cell: (a) => a.name ?? 'System' }, { label: 'Action', cell: (a) => html`<span class="mono">${a.action}</span>` },
  { label: 'Object', cell: (a) => `${a.object_type ?? ''} ${a.object_id ?? ''}` }, { label: 'Detail', cell: (a) => html`<span class="mono small">${(a.detail ?? '').slice(0, 300)}</span>` }, { label: 'From', cell: (a) => a.ip ?? '' },
])}${pager(ctx, { page, more: rows.length > 100 })}`,
      });
    });

    // ---- mail ----
    r.get('/admin/mail', need('mail.manage'), async (req, res) => {
      const ctx = req.ctx;
      const overrides = await db.all('SELECT * FROM mail_templates');
      const outbox = await db.all('SELECT * FROM mail_outbox ORDER BY id DESC LIMIT 40');
      render(ctx, {
        title: 'Mail', wide: true,
        body: html`<h1>Mail</h1><p class="muted">${S.config.smtpUrl ? 'Mail goes out through the configured SMTP server.' : 'No SMTP server is set: messages are written to the log only.'}</p>
<section class="card"><h2>Texts</h2>${table([...MAIL_TEMPLATES.values()], [
  { label: 'Message', cell: (t) => html`<a href="/admin/mail/${t.key}">${t.label}</a>` }, { label: 'Changed', cell: (t) => (overrides.some((o) => o.tkey === t.key) ? overrides.filter((o) => o.tkey === t.key).map((o) => o.locale).join(', ') : '') },
])}</section>
<section class="card"><h2>Latest messages</h2>${table(outbox, [
  { label: 'When', cell: (m) => when(ctx, m.created_at) }, { label: 'To', cell: (m) => m.to_addr }, { label: 'Subject', cell: (m) => m.subject },
  { label: 'State', cell: (m) => html`${m.status}${m.last_error ? html` <span class="warn">${m.last_error.slice(0, 120)}</span>` : ''}` },
])}</section>`,
      });
    });
    r.get('/admin/mail/:key', need('mail.manage'), async (req, res) => {
      const ctx = req.ctx;
      const def = MAIL_TEMPLATES.get(req.params.key);
      if (!def) return res.redirect(303, '/admin/mail');
      const locale = /^[a-z]{2}(-[A-Z]{2})?$/.test(String(req.query.locale ?? '')) ? req.query.locale : 'en';
      const o = await db.get('SELECT * FROM mail_templates WHERE tkey = ? AND locale = ?', [def.key, locale]);
      render(ctx, {
        title: def.label,
        body: html`<h1>${def.label}</h1><p class="muted">Placeholders in double braces, as in the starting text. Language: ${locale} (add ?locale=de for another).</p>
${form(ctx, `/admin/mail/${def.key}`, html`<input type="hidden" name="locale" value="${locale}">${field('Subject', input('subject', o?.subject ?? def.subject, { max: 300, required: true }))}
${field('Text', textarea('body', o?.body ?? def.body, { rows: 14, required: true }))}<p class="row">${button('Save')} ${o ? button('Back to the starting text', { kind: 'secondary', name: 'reset', value: '1' }) : ''}</p>`)}`,
      });
    });
    r.post('/admin/mail/:key', need('mail.manage'), async (req, res) => {
      const ctx = req.ctx;
      const def = MAIL_TEMPLATES.get(req.params.key);
      const locale = /^[a-z]{2}(-[A-Z]{2})?$/.test(String(req.body.locale ?? '')) ? req.body.locale : 'en';
      if (!def) return res.redirect(303, '/admin/mail');
      if (req.body.reset === '1') await db.run('DELETE FROM mail_templates WHERE tkey = ? AND locale = ?', [def.key, locale]);
      else await db.upsert('mail_templates', { tkey: def.key, locale }, { subject: str(req.body.subject, 300) || def.subject, body: str(req.body.body, 20000) || def.body });
      await ctx.audit('mail_template.update', 'mail_template', `${def.key}/${locale}`);
      await ctx.redirect('/admin/mail', 'Saved.');
    });
  },
};
