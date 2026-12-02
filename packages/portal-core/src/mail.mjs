// Mail: an outbox table, templates with database overrides per locale, and a sender job.
// Without SMTP settings the sender writes each message to the log and marks it "logged" (local runs and tests).
import { now } from './db.mjs';

/** Templates the modules declare: key -> { key, label, subject, body, vars: [...] }. Plain text with {{var}} placeholders. */
export const MAIL_TEMPLATES = new Map();
export function defineTemplates(list) { for (const t of list) MAIL_TEMPLATES.set(t.key, t); }

export const fill = (s, vars) => String(s).replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => (vars[k] == null ? '' : String(vars[k])));
const oneLine = (s) => String(s).replace(/[\r\n]+/g, ' ').slice(0, 300);
export const validEmail = (e) => typeof e === 'string' && e.length <= 254 && /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/.test(e);

export function mailService({ db, config, log = console }) {
  let transport = null;
  async function transporter() {
    if (!config.smtpUrl) return null;
    if (!transport) {
      const nodemailer = (await import('nodemailer')).default;
      transport = nodemailer.createTransport(config.smtpUrl);
    }
    return transport;
  }
  async function template(key, locale) {
    const row = await db.get('SELECT subject, body FROM mail_templates WHERE tkey = ? AND locale = ?', [key, locale])
      ?? (locale !== 'en' ? await db.get('SELECT subject, body FROM mail_templates WHERE tkey = ? AND locale = ?', [key, 'en']) : undefined);
    const def = MAIL_TEMPLATES.get(key);
    if (!row && !def) throw new Error(`No mail template ${key}`);
    return row ?? def;
  }
  return {
    /** Queues one message. vars fill the template; replyTo and headers are optional (reply by e-mail). */
    async queue({ to, template: key, vars = {}, locale = 'en', ticketId = null, replyTo = null, headers = null }) {
      if (!validEmail(to)) { log.warn?.(`mail to an invalid address skipped: ${to}`); return null; }
      const t = await template(key, locale);
      const v = { site: config.baseUrl, portal: config.site?.name ?? 'ONEOFFICEAUTOMATION', ...vars };
      return db.insert('mail_outbox', {
        to_addr: to, subject: oneLine(fill(t.subject, v)), body: fill(t.body, v), template: key, ticket_id: ticketId, status: 'queued',
        attempts: 0, created_at: now(), next_try_at: now(), reply_to: replyTo, headers,
      });
    },
    /** Sends what is due; failures wait longer each time (1, 4, 9, ... minutes) and stop after 8 tries. */
    async sendDue(limit = 50) {
      const due = await db.all("SELECT * FROM mail_outbox WHERE status = 'queued' AND next_try_at <= ? ORDER BY id LIMIT ?", [now(), limit]);
      const tr = await transporter();
      for (const m of due) {
        if (!tr) {
          log.info?.(`[mail not sent: no SMTP] to=${m.to_addr} subject=${m.subject}`);
          await db.update('mail_outbox', m.id, { status: 'logged', sent_at: now() });
          continue;
        }
        try {
          const info = await tr.sendMail({
            from: config.mailFrom, to: m.to_addr, subject: m.subject, text: m.body, replyTo: m.reply_to ?? undefined,
            headers: { 'Auto-Submitted': 'auto-generated', ...(m.headers ? JSON.parse(m.headers) : {}) },
          });
          await db.update('mail_outbox', m.id, { status: 'sent', sent_at: now(), message_id: info.messageId ?? null, attempts: m.attempts + 1 });
        } catch (e) {
          const n = m.attempts + 1;
          await db.update('mail_outbox', m.id, {
            attempts: n, last_error: String(e.message).slice(0, 1000), status: n >= 8 ? 'failed' : 'queued',
            next_try_at: now(new Date(Date.now() + n * n * 60000)),
          });
        }
      }
      return due.length;
    },
  };
}
