// Standard answers: texts staff add to a reply with one choice; they may set the state and may be internal notes.
// Placeholders: {{name}} (person who raised the ticket), {{number}}, {{agent}}, {{org}}.
import { html, field, select } from '@ooa-portals/portal-core/html.mjs';
import { render, need, str, int, checked } from '@ooa-portals/portal-core/app.mjs';
import { table as tbl } from '@ooa-portals/portal-core/db.mjs';
import { fill } from '@ooa-portals/portal-core/mail.mjs';
import { form, input, button, textarea, checkbox, table, badge } from '@ooa-portals/portal-core/ui.mjs';

export const macrosModule = {
  id: 'macros',
  setupLinks: () => [{ group: 'Support', href: '/admin/macros', label: 'Standard answers', perm: 'macros.manage' }],
  name: 'Standard answers',
  optional: true,
  depends: ['tickets', 'teams'],
  migrations: [{ id: '001', tables: [tbl('macros', { id: 'id', title: 'str:120!', body: 'text!', set_status: 'str:60', internal: 'bool!', team_id: 'ref', active: 'bool!=1', sort: 'int!=0' })] }],
  permissions: [{ key: 'macros.manage', label: 'Change standard answers', group: 'Setup' }],
  roles: [{ code: 'admin', grants: { 'macros.manage': 'all' } }, { code: 'support_manager', grants: { 'macros.manage': 'all' } }, { code: 'team_lead', grants: { 'macros.manage': 'all' } }],
  async seed(S) {
    if (await S.db.get('SELECT id FROM macros LIMIT 1')) return;
    const w = await S.lists.items('statuses');
    const waiting = w.find((s) => s.meta.category === 'waiting')?.code ?? null;
    await S.db.insert('macros', { title: 'Ask for logs', body: 'Hello {{name}},\n\nTo look into this we need the log files of the run and, if you can, the exported agent. Please attach them to this ticket as a zip file.\n\nThank you,\n{{agent}}', set_status: waiting, internal: 0, active: 1, sort: 10 });
    await S.db.insert('macros', { title: 'Ask for the product version', body: 'Hello {{name}},\n\nWhich product version do you use, and on which operating system?\n\nThank you,\n{{agent}}', set_status: waiting, internal: 0, active: 1, sort: 20 });
  },
  /** The standard answers a person may use on a ticket: for everyone, or for the ticket's team. */
  async forTicket(S, ctx, t) {
    return S.db.all('SELECT * FROM macros WHERE active = 1 AND (team_id IS NULL OR team_id = ?) ORDER BY sort, title', [t.team_id ?? 0]);
  },
  async apply(S, ctx, t, id) {
    const m = await S.db.get('SELECT * FROM macros WHERE id = ? AND active = 1', [id]);
    if (!m) return null;
    const req = await S.db.get('SELECT name FROM users WHERE id = ?', [t.requester_id]);
    const org = await S.db.get('SELECT name FROM organisations WHERE id = ?', [t.org_id]);
    return { ...m, body: fill(m.body, { name: req?.name ?? '', number: t.number, agent: ctx.user.name, org: org?.name ?? '' }) };
  },
  routes(r, S) {
    const db = S.db;
    const g = need('macros.manage');
    r.get('/admin/macros', g, async (req, res) => {
      const ctx = req.ctx;
      const ms = await db.all('SELECT m.*, t.name AS team FROM macros m LEFT JOIN teams t ON t.id = m.team_id ORDER BY m.sort, m.title');
      render(ctx, {
        title: 'Standard answers', wide: true,
        body: html`<h1>Standard answers</h1>${table(ms, [
  { label: 'Title', cell: (m) => html`<a href="/admin/macros/${m.id}">${m.title}</a>${Number(m.active) ? '' : badge('Off', 'warn')}` },
  { label: 'For', cell: (m) => m.team ?? 'Everyone' }, { label: 'Then', cell: (m) => m.set_status ?? '' }, { label: 'Internal', cell: (m) => (Number(m.internal) ? 'Yes' : '') },
])}<p><a class="btn" href="/admin/macros/new">Add a standard answer</a></p>`,
      });
    });
    r.get('/admin/macros/:id', g, async (req, res) => {
      const ctx = req.ctx;
      const isNew = req.params.id === 'new';
      const m = isNew ? { title: '', body: '', set_status: null, internal: 0, team_id: null, active: 1, sort: 100 } : await db.get('SELECT * FROM macros WHERE id = ?', [int(req.params.id)]);
      if (!m) return res.redirect(303, '/admin/macros');
      const teams = await db.all('SELECT id, name FROM teams ORDER BY sort');
      render(ctx, {
        title: isNew ? 'New standard answer' : m.title,
        body: html`<h1>${isNew ? 'New standard answer' : m.title}</h1>${form(ctx, `/admin/macros/${isNew ? 'new' : m.id}`, html`
${field('Title', input('title', m.title, { required: true, max: 120 }))}
${field('Text', textarea('body', m.body, { rows: 10, required: true }), 'Placeholders: {{name}}, {{number}}, {{agent}}, {{org}}.')}
<div class="cols">${field('Then set the state', select('set_status', (await S.lists.items('statuses')).map((s) => ({ value: s.code, label: s.label })), m.set_status, { empty: 'Keep' }))}
${field('Only for the team', select('team_id', teams.map((t) => ({ value: t.id, label: t.name })), m.team_id, { empty: 'Everyone' }))}
${field('Order', input('sort', m.sort, { type: 'number' }))}</div>
${checkbox('internal', Number(m.internal), 'Internal note')} ${checkbox('active', Number(m.active), 'In use')}<p>${button('Save')}</p>`)}`,
      });
    });
    r.post('/admin/macros/:id', g, async (req, res) => {
      const ctx = req.ctx;
      const isNew = req.params.id === 'new';
      const vals = {
        title: str(req.body.title, 120), body: str(req.body.body, 20000), set_status: str(req.body.set_status, 60) || null, team_id: int(req.body.team_id),
        internal: checked(req.body.internal) ? 1 : 0, active: checked(req.body.active) ? 1 : 0, sort: int(req.body.sort) ?? 100,
      };
      if (!vals.title || !vals.body) return ctx.redirect(req.originalUrl, 'Title and text are needed.', 'error');
      const id = isNew ? await db.insert('macros', vals) : (await db.update('macros', int(req.params.id), vals), int(req.params.id));
      await ctx.audit(isNew ? 'macro.create' : 'macro.update', 'macro', id, { title: vals.title });
      await ctx.redirect('/admin/macros', 'Saved.');
    });
  },
};
