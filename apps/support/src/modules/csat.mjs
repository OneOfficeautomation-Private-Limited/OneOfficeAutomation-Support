// Satisfaction: when a ticket is resolved, the person who raised it gets a link (valid 30 days, no sign-in needed)
// to rate the help from 1 to 5 with a comment. The answer shows on the ticket for staff and in the reports.
import { html, field } from '@ooa-portals/portal-core/html.mjs';
import { render, int, str } from '@ooa-portals/portal-core/app.mjs';
import { now, toDate, table as tbl } from '@ooa-portals/portal-core/db.mjs';
import { sha256, token } from '@ooa-portals/portal-core/auth.mjs';
import { form, button, textarea } from '@ooa-portals/portal-core/ui.mjs';
import { addEvent, isStaff } from './tickets.mjs';

const LABELS = { 1: 'Very poor', 2: 'Poor', 3: 'Fair', 4: 'Good', 5: 'Very good' };

export const csatModule = {
  id: 'csat',
  name: 'Satisfaction survey',
  optional: true,
  depends: ['tickets'],
  migrations: [{
    id: '001',
    tables: [tbl('csat', {
      id: 'id', ticket_id: 'ref!', user_id: 'ref!', token_hash: 'str:64!', sent_at: 'time!', rating: 'int', comment: 'text', answered_at: 'time', assignee_id: 'ref', team_id: 'ref',
    }, { unique: [['token_hash']], indexes: [['ticket_id'], ['answered_at']] })],
  }],
  templates: [{
    key: 'csat.ask', label: 'Satisfaction survey', subject: 'How did we do? [#{{number}}] {{subject}}',
    body: 'Hello {{name}},\n\nTicket {{number}} is resolved. How satisfied are you with the help? One click, no sign-in:\n{{link}}\n\nThank you.\n',
  }],
  listen(S, on) {
    on('ticket.status', async ({ ticketId, toCat, fromCat }) => {
      if (toCat !== 'resolved' || fromCat === 'closed') return;
      const t = await S.db.get('SELECT * FROM tickets WHERE id = ?', [ticketId]);
      if (await S.db.get('SELECT id FROM csat WHERE ticket_id = ? AND sent_at > ?', [t.id, now(new Date(Date.now() - 7 * 86400000))])) return;
      const u = await S.db.get("SELECT * FROM users WHERE id = ? AND status = 'active'", [t.requester_id]);
      if (!u || u.audience === 'staff') return;
      const tk = token();
      await S.db.insert('csat', { ticket_id: t.id, user_id: u.id, token_hash: sha256(tk), sent_at: now(), assignee_id: t.assignee_id, team_id: t.team_id });
      await S.mail.queue({ to: u.email, template: 'csat.ask', locale: u.locale, ticketId: t.id, vars: { name: u.name, number: t.number, subject: t.subject, link: `${S.config.baseUrl}/csat/${tk}` } });
    });
  },
  async ticketPanel(ctx, t) {
    if (!isStaff(ctx.user)) return '';
    const rows = await ctx.S.db.all('SELECT * FROM csat WHERE ticket_id = ? AND answered_at IS NOT NULL ORDER BY answered_at', [t.id]);
    return rows.length ? html`<section class="card"><h2>Satisfaction</h2>${rows.map((x) => html`<p><strong>${x.rating} / 5</strong> ${LABELS[x.rating]}${x.comment ? html`<br><span class="pre">${x.comment}</span>` : ''}</p>`)}</section>` : '';
  },
  routes(r, S) {
    const find = async (tk) => {
      if (!/^[\w-]{20,100}$/.test(tk)) return null;
      const c = await S.db.get('SELECT * FROM csat WHERE token_hash = ?', [sha256(tk)]);
      if (!c || toDate(c.sent_at).getTime() < Date.now() - 30 * 86400000) return null;
      return c;
    };
    r.get('/csat/:token', async (req, res) => {
      const ctx = req.ctx;
      const c = await find(req.params.token);
      if (!c) return render(ctx, { title: 'Survey', body: html`<h1>Survey</h1><p>This link is old or not valid.</p>` });
      await ctx.ensureSession();
      const t = await S.db.get('SELECT number, subject FROM tickets WHERE id = ?', [c.ticket_id]);
      const pre = int(req.query.r);
      render(ctx, {
        title: 'How did we do?',
        body: html`<div class="narrow"><h1>How did we do?</h1><p class="muted">Ticket ${t.number}: ${t.subject}</p>
${form(ctx, `/csat/${req.params.token}`, html`<fieldset class="stars"><legend>Your rating</legend>${[5, 4, 3, 2, 1].map((n) => html`<label class="check"><input type="radio" name="rating" value="${n}"${(c.rating ?? pre) === n ? html` checked` : ''} required> ${n} – ${LABELS[n]}</label>`)}</fieldset>
${field('Anything to add? (optional)', textarea('comment', c.comment ?? '', { rows: 4, max: 5000 }))}<p>${button('Send')}</p>`)}</div>`,
      });
    });
    r.post('/csat/:token', async (req, res) => {
      const ctx = req.ctx;
      const c = await find(req.params.token);
      const rating = int(req.body.rating);
      if (!c || !(rating >= 1 && rating <= 5)) return ctx.redirect(`/csat/${encodeURIComponent(req.params.token)}`, 'Choose a rating.', 'error');
      const first = !c.answered_at;
      await S.db.update('csat', c.id, { rating, comment: str(req.body.comment, 5000) || null, answered_at: now() });
      if (first) {
        const t = await S.db.get('SELECT * FROM tickets WHERE id = ?', [c.ticket_id]);
        await addEvent(S, t, null, { kind: 'csat', internal: true, data: { text: `Satisfaction: ${rating} / 5` } });
      }
      render(ctx, { title: 'Thank you', body: html`<div class="narrow"><h1>Thank you</h1><p>Your answer helps us improve.</p></div>` });
    });
  },
};
