// The mail outbox: templates with database overrides, queueing, sending with retries (src/mail.mjs).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { now } from '../src/db.mjs';
import { fill, validEmail, defineTemplates, mailService, MAIL_TEMPLATES } from '../src/mail.mjs';
import { coreApp, uniq, quiet } from './helpers.mjs';

let db;
const KEY = 'unit_hello';
before(async () => {
  ({ db } = await coreApp());
  defineTemplates([{ key: KEY, label: 'Hello', subject: 'Hello {{name}} from {{portal}}', body: 'Hi {{ name }},\nsee {{site}}/x {{missing}}.', vars: ['name'] }]);
});
after(async () => { await db?.close(); });

const outbox = (id) => db.get('SELECT * FROM mail_outbox WHERE id = ?', [id]);
const svc = (config = {}, log = quiet) => mailService({ db, config: { baseUrl: 'https://p.test', site: { name: 'Unit Portal' }, mailFrom: 'from@p.test', ...config }, log });

test('fill puts the values in and leaves unknown placeholders empty', () => {
  assert.equal(fill('A {{x}} B {{ y }} C {{z}}', { x: 1, y: 'two', z: null }), 'A 1 B two C ');
  assert.equal(fill('{{nope}}', {}), '');
  assert.equal(fill(42, {}), '42');
});

test('validEmail', () => {
  for (const ok of ['a@b.co', 'first.last+tag@sub.example.com']) assert.equal(validEmail(ok), true, ok);
  for (const bad of ['', 'a', 'a@b', 'a b@c.d', 'a@b.c,d@e.f', '<a@b.c>', `${'a'.repeat(250)}@b.co`, null, 7]) assert.equal(validEmail(bad), false, String(bad));
});

test('queue fills the template, keeps the subject on one line and records the message', async () => {
  const to = `${uniq()}@mail.test`;
  const id = await svc().queue({ to, template: KEY, vars: { name: 'Ann\r\nBcc: x@evil.test' }, replyTo: 'r@p.test', headers: { 'X-T': '1' }, ticketId: null });
  const m = await outbox(id);
  assert.equal(m.to_addr, to);
  assert.equal(m.subject, 'Hello Ann Bcc: x@evil.test from Unit Portal', 'no header injection through the subject');
  assert.equal(m.body, 'Hi Ann\r\nBcc: x@evil.test,\nsee https://p.test/x .');
  assert.equal(m.status, 'queued');
  assert.equal(m.reply_to, 'r@p.test');
  assert.deepEqual(JSON.parse(m.headers), { 'X-T': '1' });
});

test('queue uses the portal default name when the site has none', async () => {
  const id = await mailService({ db, config: { baseUrl: 'https://p.test' }, log: quiet }).queue({ to: `${uniq()}@mail.test`, template: KEY, vars: { name: 'Bo' } });
  assert.match((await outbox(id)).subject, /from ONEOFFICEAUTOMATION$/);
});

test('queue skips an invalid address and warns', async () => {
  const warned = [];
  assert.equal(await svc({}, { ...quiet, warn: (m) => warned.push(m) }).queue({ to: 'not-an-address', template: KEY }), null);
  assert.match(warned[0], /invalid address/);
});

test('queue refuses an unknown template', async () => {
  await assert.rejects(svc().queue({ to: 'a@b.co', template: 'no_such_template' }), /No mail template no_such_template/);
});

test('a database template overrides the built-in one; other locales fall back to English', async () => {
  const key = `unit_${uniq()}`.slice(0, 50);
  defineTemplates([{ key, subject: 'Built-in', body: 'b' }]);
  const s = svc();
  assert.equal((await outbox(await s.queue({ to: 'a@b.co', template: key }))).subject, 'Built-in');
  await db.insert('mail_templates', { tkey: key, locale: 'en', subject: 'Edited {{portal}}', body: 'e' });
  assert.equal((await outbox(await s.queue({ to: 'a@b.co', template: key }))).subject, 'Edited Unit Portal');
  assert.equal((await outbox(await s.queue({ to: 'a@b.co', template: key, locale: 'de' }))).subject, 'Edited Unit Portal', 'de falls back to en');
  await db.insert('mail_templates', { tkey: key, locale: 'de', subject: 'Hallo', body: 'd' });
  assert.equal((await outbox(await s.queue({ to: 'a@b.co', template: key, locale: 'de' }))).subject, 'Hallo');
  // a template only in the database still works
  const dbOnly = `unit_${uniq()}`.slice(0, 50);
  await db.insert('mail_templates', { tkey: dbOnly, locale: 'en', subject: 'Only here', body: 'o' });
  assert.equal(MAIL_TEMPLATES.has(dbOnly), false);
  assert.equal((await outbox(await s.queue({ to: 'a@b.co', template: dbOnly }))).subject, 'Only here');
});

// The tests below drive sendDue; each starts from an outbox with nothing due, so earlier messages do not interfere.
async function clearDue() { await db.run("UPDATE mail_outbox SET status = 'logged' WHERE status = 'queued'"); }

test('without SMTP, sendDue logs each message and marks it logged', async () => {
  await clearDue();
  const lines = [];
  const s = svc({}, { ...quiet, info: (m) => lines.push(m) });
  const id = await s.queue({ to: 'log@b.co', template: KEY, vars: { name: 'L' } });
  assert.equal(await s.sendDue(), 1);
  const m = await outbox(id);
  assert.equal(m.status, 'logged');
  assert.ok(m.sent_at);
  assert.match(lines[0], /no SMTP.*to=log@b\.co/);
  assert.equal(await s.sendDue(), 0, 'nothing left');
});

test('sendDue sends through the transport with the headers, and retries failures with growing waits', async () => {
  await clearDue();
  const s = svc({ smtpUrl: 'smtp://127.0.0.1:1' });
  // swap in a fake transport: nodemailer.createTransport is used once and cached, so give it a JSON transport first
  const nodemailer = (await import('nodemailer')).default;
  const sent = [];
  let fail = false;
  const real = nodemailer.createTransport;
  nodemailer.createTransport = () => ({ async sendMail(m) { if (fail) throw new Error('451 try later'); sent.push(m); return { messageId: '<id@x>' }; } });
  try {
    const ok = await s.queue({ to: 'ok@b.co', template: KEY, vars: { name: 'S' }, replyTo: 'r@p.test', headers: { 'X-Ticket': 'T-1' } });
    assert.equal(await s.sendDue(), 1);
    const m = await outbox(ok);
    assert.equal(m.status, 'sent');
    assert.equal(m.message_id, '<id@x>');
    assert.equal(Number(m.attempts), 1);
    assert.equal(sent[0].from, 'from@p.test');
    assert.equal(sent[0].replyTo, 'r@p.test');
    assert.deepEqual(sent[0].headers, { 'Auto-Submitted': 'auto-generated', 'X-Ticket': 'T-1' });

    fail = true;
    const bad = await s.queue({ to: 'bad@b.co', template: KEY, vars: { name: 'F' } });
    await s.sendDue();
    let b = await outbox(bad);
    assert.equal(b.status, 'queued');
    assert.equal(Number(b.attempts), 1);
    assert.equal(b.last_error, '451 try later');
    const waitMin = (Date.parse(`${b.next_try_at.replace(' ', 'T')}Z`) - Date.now()) / 60000;
    assert.ok(waitMin > 0.9 && waitMin <= 1, `first retry after a minute, got ${waitMin}`);
    assert.equal(await s.sendDue(), 0, 'not due yet');
    // the eighth failure gives up
    await db.run('UPDATE mail_outbox SET attempts = 7, next_try_at = ? WHERE id = ?', [now(new Date(Date.now() - 1000)), bad]);
    await s.sendDue();
    b = await outbox(bad);
    assert.equal(b.status, 'failed');
    assert.equal(Number(b.attempts), 8);
  } finally {
    nodemailer.createTransport = real;
  }
});

test('sendDue sends at most the limit, oldest first', async () => {
  await clearDue();
  const s = svc();
  const a = await s.queue({ to: 'a1@b.co', template: KEY });
  const b = await s.queue({ to: 'a2@b.co', template: KEY });
  assert.equal(await s.sendDue(1), 1);
  assert.equal((await outbox(a)).status, 'logged');
  assert.equal((await outbox(b)).status, 'queued');
});
