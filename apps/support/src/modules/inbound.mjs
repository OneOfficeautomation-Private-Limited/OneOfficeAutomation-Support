// Reply by e-mail and e-mail to ticket: a job reads the support mailbox (IMAP), finds [#NUMBER] in the subject and adds the
// message to that ticket when the sender may reply on it; without a number, a known sender may raise a new ticket.
// Automatic mail (out-of-office, bounces) and our own mail are ignored; each message is handled once.
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { now, table as tbl } from '@ooa-portals/portal-core/db.mjs';
import { loadAccess, can } from '@ooa-portals/portal-core/rbac.mjs';
import { ALLOWED, cleanName, extOf, storeFiles } from '@ooa-portals/portal-core/files.mjs';
import { createTicket, loadTicket, replyTicket } from './tickets.mjs';

/** Keeps the new text of a reply: drops quoted lines and everything after the usual "wrote:" or original-message lines. */
export function stripQuoted(text) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  for (const l of lines) {
    if (/^\s*(On .{4,200} wrote:|Am .{4,200} schrieb .{0,100}:|-{2,} ?Original Message ?-{2,}|_{10,}|From: .+@.+)$/i.test(l)) break;
    if (/^\s*>/.test(l)) continue;
    out.push(l);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Handles one parsed message. Returns what happened, for the log and the tests. */
export async function processMessage(S, m) {
  const db = S.db;
  const mid = String(m.messageId ?? '').slice(0, 250) || createHash('sha256').update(`${m.from}|${m.subject}|${m.date}`).digest('hex');
  if (await db.get('SELECT id FROM inbound_seen WHERE message_id = ?', [mid])) return 'seen';
  await db.insert('inbound_seen', { message_id: mid, at: now() });
  const from = String(m.from ?? '').toLowerCase().trim();
  const auto = String(m.autoSubmitted ?? 'no').toLowerCase();
  if (auto !== 'no' || /^(mailer-daemon|postmaster|no-?reply)@/.test(from) || m.precedence === 'bulk' || m.precedence === 'auto_reply') return 'automatic';
  if (S.config.mailFrom && from && String(S.config.mailFrom).toLowerCase().includes(from)) return 'own';
  const user = await db.get("SELECT * FROM users WHERE email = ? AND status = 'active'", [from]);
  if (!user) return 'unknown sender';
  user.access = await loadAccess(db, user);
  const text = stripQuoted(m.text).slice(0, 100000);
  const files = await keepAttachments(S, m.attachments ?? [], user.id);
  const tag = String(m.subject ?? '').match(/\[#([A-Z0-9]{1,6}-\d{6,})\]/);
  if (tag) {
    const t = await loadTicket(S, tag[1]);
    if (!t || !can(user, 'tickets.reply', t)) return 'no access';
    if (t.status_cat === 'closed') return 'closed';
    await replyTicket(S, t, user, { body: text || '(no text)', files, via: 'e-mail' });
    return `reply ${t.number}`;
  }
  if (!(await S.settings.get('inbound.create_tickets')) || !user.org_id) return 'no ticket number';
  const subject = String(m.subject ?? '').replace(/^\s*((re|fw|fwd|aw|wg)\s*:\s*)+/i, '').trim() || 'E-mail without subject';
  try {
    const t = await createTicket(S, user, { subject, body: text || '(no text)', org_id: user.org_id, files }, { source: 'email' });
    return `created ${t.number}`;
  } catch (e) { return `refused: ${e.message}`; }
}

async function keepAttachments(S, atts, userId) {
  const maxMb = Number(await S.settings.get('files.max_mb')) || 25;
  const tmpDir = path.join(S.config.dataDir, 'tmp');
  await mkdir(tmpDir, { recursive: true });
  const ready = [];
  for (const a of atts.slice(0, 10)) {
    const name = cleanName(a.filename);
    if (!a.filename || !ALLOWED.has(extOf(name)) || !a.content?.length || a.content.length > maxMb * 1048576) continue;
    const tmp = path.join(tmpDir, `${Date.now()}-${randomBytes(8).toString('hex')}`);
    await writeFile(tmp, a.content);
    ready.push({ name, mime: String(a.contentType ?? 'application/octet-stream').slice(0, 120), size: a.content.length, sha256: createHash('sha256').update(a.content).digest('hex'), tmp });
  }
  return (await storeFiles(S, ready, userId)).kept;
}

export const inboundModule = {
  id: 'inbound',
  name: 'Reply by e-mail',
  optional: true,
  enabledByDefault: false,
  depends: ['tickets', 'notify'],
  migrations: [{ id: '001', tables: [tbl('inbound_seen', { id: 'id', message_id: 'str:255!', at: 'time!' }, { unique: [['message_id']] })] }],
  settings: [
    { key: 'inbound.create_tickets', value: false, label: 'A mail without a ticket number from a known person raises a new ticket', group: 'E-mail', type: 'bool' },
  ],
  jobs: [{
    name: 'imap', every: 60000,
    async run(S) {
      const cfg = S.config.inbound;
      if (!cfg?.host || !cfg.user) return;
      const { ImapFlow } = await import('imapflow');
      const { simpleParser } = await import('mailparser');
      const client = new ImapFlow({ host: cfg.host, port: cfg.port ?? 993, secure: cfg.secure !== false, auth: { user: cfg.user, pass: cfg.password }, logger: false });
      await client.connect();
      const lock = await client.getMailboxLock(cfg.mailbox ?? 'INBOX');
      try {
        const uids = await client.search({ seen: false }, { uid: true });
        for (const uid of (uids || []).slice(0, 50)) {
          const msg = await client.fetchOne(String(uid), { source: true }, { uid: true });
          const p = await simpleParser(msg.source, { skipHtmlToText: false });
          const result = await processMessage(S, {
            messageId: p.messageId, from: p.from?.value?.[0]?.address, subject: p.subject, text: p.text ?? '', date: p.date?.toISOString(),
            autoSubmitted: p.headers.get('auto-submitted'), precedence: String(p.headers.get('precedence') ?? '').toLowerCase(),
            attachments: (p.attachments ?? []).map((a) => ({ filename: a.filename, contentType: a.contentType, content: a.content })),
          });
          S.log.info?.(`inbound uid ${uid}: ${result}`);
          await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
        }
      } finally { lock.release(); await client.logout().catch(() => {}); }
    },
  }],
};
