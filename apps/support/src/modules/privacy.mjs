// Privacy: a person's data as a JSON download (by themselves or by an administrator), removing a person
// (anonymising: name, e-mail and sign-ins gone; optionally their messages blanked), and keeping data only as long as set.
import { unlink } from 'node:fs/promises';
import path from 'node:path';
import { html, field } from '@ooa-portals/portal-core/html.mjs';
import { render, need, str, checked } from '@ooa-portals/portal-core/app.mjs';
import { now } from '@ooa-portals/portal-core/db.mjs';
import { form, input, button, checkbox, when } from '@ooa-portals/portal-core/ui.mjs';

/** Everything stored about a person, without secrets. */
export async function exportPerson(S, id) {
  const db = S.db;
  const u = await db.get('SELECT * FROM users WHERE id = ?', [id]);
  if (!u) return null;
  delete u.password_hash;
  const safe = async (sql, p) => db.all(sql, p).catch(() => []);
  return {
    exported_at: new Date().toISOString(),
    person: u,
    sign_in_methods: await safe('SELECT provider, created_at FROM identities WHERE user_id = ?', [id]),
    roles: await safe('SELECT r.code, r.name FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = ?', [id]),
    tickets_raised: await safe('SELECT number, subject, status, created_at, closed_at FROM tickets WHERE requester_id = ?', [id]),
    messages: await safe("SELECT t.number, e.at, e.kind, e.body FROM ticket_events e JOIN tickets t ON t.id = e.ticket_id WHERE e.user_id = ? AND e.internal = 0 AND e.kind IN ('created', 'reply')", [id]),
    satisfaction_answers: await safe('SELECT t.number, c.rating, c.comment, c.answered_at FROM csat c JOIN tickets t ON t.id = c.ticket_id WHERE c.user_id = ? AND c.answered_at IS NOT NULL', [id]),
    sessions: await safe('SELECT created_at, last_seen_at, ip, user_agent FROM sessions WHERE user_id = ?', [id]),
    activity: await safe('SELECT at, action, object_type, object_id, ip FROM audit_log WHERE user_id = ? ORDER BY at DESC LIMIT 5000', [id]),
  };
}

/** Removes a person: keeps the tickets (they belong to the organisation), drops what identifies the person. */
export async function anonymise(S, id, { blankMessages = false } = {}) {
  await S.db.tx(async (t) => {
    await t.update('users', id, {
      name: `Removed person ${id}`, email: `removed-${id}@invalid`, password_hash: null, phone: null, status: 'disabled', anonymised: 1, requested_company: null, email_verified: 0,
    });
    for (const sql of ['DELETE FROM identities WHERE user_id = ?', 'DELETE FROM sessions WHERE user_id = ?', 'DELETE FROM email_tokens WHERE user_id = ?', 'DELETE FROM user_roles WHERE user_id = ?', 'DELETE FROM ticket_watchers WHERE user_id = ?']) await t.run(sql, [id]);
    for (const sql of ['DELETE FROM team_members WHERE user_id = ?', 'DELETE FROM user_regions WHERE user_id = ?', 'UPDATE api_keys SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL', 'UPDATE csat SET comment = NULL WHERE user_id = ?']) {
      await t.run(sql, sql.includes('revoked_at = ?') ? [now(), id] : [id]).catch(() => {});
    }
    await t.run('UPDATE audit_log SET ip = NULL WHERE user_id = ?', [id]);
    if (blankMessages) await t.run("UPDATE ticket_events SET body = '[removed at the person''s request]' WHERE user_id = ? AND kind IN ('created', 'reply')", [id]);
  });
}

async function removeFile(S, fileId) {
  const db = S.db;
  const f = await db.get('SELECT * FROM files WHERE id = ?', [fileId]);
  if (!f) return;
  await db.run('DELETE FROM ticket_files WHERE file_id = ?', [fileId]);
  await db.run('DELETE FROM files WHERE id = ?', [fileId]);
  if (!(await db.get('SELECT id FROM files WHERE sha256 = ?', [f.sha256]))) await unlink(path.join(S.config.dataDir, 'files', f.path)).catch(() => {});
}

export const privacyModule = {
  id: 'privacy',
  setupLinks: () => [{ group: 'People and access', href: '/admin/privacy', label: 'Privacy', perm: 'privacy.manage' }],
  profileLinks: () => html`<a href="/me/data">Download my data</a>`,
  name: 'Privacy and keeping data',
  optional: true,
  depends: ['tickets'],
  permissions: [{ key: 'privacy.manage', label: 'Export and remove a person\'s data; data keeping', group: 'Setup' }],
  roles: [{ code: 'admin', grants: { 'privacy.manage': 'all' } }],
  settings: [
    { key: 'privacy.files_days', value: 0, label: 'Delete attachments of tickets closed this many days ago (0 = keep)', group: 'Privacy', type: 'int' },
    { key: 'privacy.tickets_days', value: 0, label: 'Delete tickets closed this many days ago (0 = keep)', group: 'Privacy', type: 'int' },
    { key: 'privacy.audit_days', value: 730, label: 'Keep the audit log this many days (0 = keep)', group: 'Privacy', type: 'int' },
    { key: 'privacy.self_export', value: true, label: 'People may download their own data', group: 'Privacy', type: 'bool' },
  ],
  jobs: [{
    name: 'retention', every: 6 * 3600000,
    async run(S) {
      const db = S.db;
      const before = (d) => now(new Date(Date.now() - d * 86400000));
      const fd = Number(await S.settings.get('privacy.files_days'));
      if (fd > 0) {
        for (const f of await db.all("SELECT DISTINCT tf.file_id FROM ticket_files tf JOIN tickets t ON t.id = tf.ticket_id WHERE t.status_cat = 'closed' AND t.closed_at < ? LIMIT 1000", [before(fd)])) await removeFile(S, f.file_id);
      }
      const td = Number(await S.settings.get('privacy.tickets_days'));
      if (td > 0) {
        for (const t of await db.all("SELECT id, number FROM tickets WHERE status_cat = 'closed' AND closed_at < ? LIMIT 500", [before(td)])) {
          for (const f of await db.all('SELECT file_id FROM ticket_files WHERE ticket_id = ?', [t.id])) await removeFile(S, f.file_id);
          for (const tb of ['ticket_events', 'ticket_watchers', 'ticket_sla', 'csat', 'mail_outbox']) await db.run(`DELETE FROM ${tb} WHERE ticket_id = ?`, [t.id]).catch(() => {});
          await db.run('DELETE FROM ticket_links WHERE ticket_id = ? OR other_id = ?', [t.id, t.id]);
          await db.run('DELETE FROM tickets WHERE id = ?', [t.id]);
          await S.audit(null, 'ticket.delete_by_retention', 'ticket', t.number);
        }
      }
      const ad = Number(await S.settings.get('privacy.audit_days'));
      if (ad > 0) await db.run('DELETE FROM audit_log WHERE at < ?', [before(ad)]);
      await db.run('DELETE FROM mail_outbox WHERE status IN (?, ?) AND created_at < ?', ['sent', 'logged', before(90)]);
      await db.run('DELETE FROM email_tokens WHERE expires_at < ?', [before(7)]);
    },
  }],
  routes(r, S) {
    const db = S.db;
    const send = (res, data, id) => res.set({ 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="person-${id}.json"` }).send(JSON.stringify(data, null, 2));
    r.get('/me/data', need(), async (req, res) => {
      const ctx = req.ctx;
      if (!(await S.settings.get('privacy.self_export'))) return ctx.redirect('/me', 'Ask an administrator for your data.', 'warn');
      await ctx.audit('privacy.self_export', 'user', ctx.user.id);
      send(res, await exportPerson(S, ctx.user.id), ctx.user.id);
    });
    r.get('/admin/privacy', need('privacy.manage'), async (req, res) => {
      const ctx = req.ctx;
      const q = str(req.query.q, 254).toLowerCase();
      const found = q ? await db.all('SELECT * FROM users WHERE (email LIKE ? OR name LIKE ?) AND anonymised = 0 ORDER BY name LIMIT 20', [`%${q}%`, `%${q}%`]) : [];
      render(ctx, {
        title: 'Privacy', wide: true,
        body: html`<h1>Privacy</h1><p class="muted">Find a person to export or remove their data. How long data is kept is under <a href="/admin/settings#Privacy">Settings</a>.</p>
<form class="filters" method="get" action="/admin/privacy">${input('q', q, { placeholder: 'E-mail address or name' })} <button class="btn secondary">Find</button></form>
${found.map((u) => html`<section class="card"><h2>${u.name} <span class="muted">${u.email}</span></h2><p class="muted">Since ${when(ctx, u.created_at)} · ${u.status}</p>
<p class="row"><a class="btn secondary" href="/admin/privacy/${u.id}/export">Download the data</a></p>
${u.id !== ctx.user.id ? form(ctx, `/admin/privacy/${u.id}/remove`, html`${checkbox('blank', false, 'Also replace their messages on tickets with a note')}
${field('Type REMOVE to confirm', input('confirm', '', { required: true, max: 10 }))}<p>${button('Remove this person', { kind: 'danger' })}</p>`) : ''}</section>`)}
${q && !found.length ? html`<p class="muted">Nobody found.</p>` : ''}`,
      });
    });
    r.get('/admin/privacy/:id/export', need('privacy.manage'), async (req, res) => {
      const ctx = req.ctx;
      const data = await exportPerson(S, Number(req.params.id));
      if (!data) return ctx.redirect('/admin/privacy', 'Not found.', 'error');
      await ctx.audit('privacy.export', 'user', req.params.id);
      send(res, data, req.params.id);
    });
    r.post('/admin/privacy/:id/remove', need('privacy.manage'), async (req, res) => {
      const ctx = req.ctx;
      const id = Number(req.params.id);
      if (req.body.confirm !== 'REMOVE' || id === ctx.user.id) return ctx.redirect('/admin/privacy', 'Type REMOVE to confirm.', 'error');
      await anonymise(S, id, { blankMessages: checked(req.body.blank) });
      await ctx.audit('privacy.remove', 'user', id, { blank: checked(req.body.blank) });
      await ctx.redirect('/admin/privacy', 'The person was removed. Their tickets stay with the organisation.');
    });
  },
};
