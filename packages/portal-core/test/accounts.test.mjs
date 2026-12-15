// The accounts module through its pages, like a browser would use them: sign-up with the e-mail check, sign-in, password
// reset, invitations, the first administrator and the own profile. Two test portals: one where new accounts are active
// once the address is confirmed (like Store), one where an administrator approves them (like Support).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { now, toDate } from '../src/db.mjs';
import { createApp } from '../src/app.mjs';
import { hashPassword, checkPassword } from '../src/auth.mjs';
import { createAccountsModule, safeNext, grantRoles, approvers, invite } from '../src/modules/accounts.mjs';
import { testDb, quiet, uniq } from './helpers.mjs';

const PW = 'long-enough-pass-42';
const PW2 = 'another-good-pass-77';
const D = '@accounts.test';
const SETUP = 'setup-token-for-the-unit-tests';
let ipN = 0;

/** Starts a portal on a free port. */
async function portal(opts, extra = {}) {
  const probe = http.createServer(); await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const port = probe.address().port; await new Promise((r) => probe.close(r));
  const base = `http://127.0.0.1:${port}`;
  const db = await testDb();
  const made = await createApp({ db, config: { site: { id: 'acc', name: 'Accounts test', cookie: 'ooa_acc' }, baseUrl: base, dataDir: '.', ...extra }, modules: [createAccountsModule(opts)], log: quiet });
  const server = made.app.listen(port, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  /** A browser with its own address (the portal trusts X-Forwarded-For from loopback), so rate limits do not mix. */
  const browser = (ip = `10.9.${Math.floor(++ipN / 250)}.${ipN % 250}`) => {
    let cookie = '';
    const go = async (path, { method = 'GET', form } = {}) => {
      const res = await fetch(`${base}${path}`, {
        method, redirect: 'manual', body: form ? new URLSearchParams(form).toString() : undefined,
        headers: { cookie, 'x-forwarded-for': ip, ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
      });
      const set = res.headers.get('set-cookie');
      if (set) { const m = set.match(/ooa_acc=([^;]*)/); if (m) cookie = m[1] ? `ooa_acc=${m[1]}` : ''; }
      return { status: res.status, location: res.headers.get('location') ?? '', text: await res.text() };
    };
    /** GET the page with the form, then POST it with the form's CSRF value; then GET where it leads (shows the message). */
    const submit = async (page, action, fields) => {
      const p = await go(page);
      const _csrf = p.text.match(/name="_csrf" value="([^"]+)"/)?.[1];
      assert.ok(_csrf, `no form on ${page} (status ${p.status})`);
      const r = await go(action, { method: 'POST', form: { _csrf, ...fields } });
      const next = r.status === 303 && r.location.startsWith('/') ? await go(r.location) : null;
      return { ...r, next: next?.text ?? '' };
    };
    return { go, submit };
  };
  /** The link token in the newest mail of a template to an address. */
  const mailToken = async (to, template) => {
    const m = await db.get('SELECT body FROM mail_outbox WHERE to_addr = ? AND template = ? ORDER BY id DESC LIMIT 1', [to, template]);
    return m?.body.match(/token=([\w-]+)/)?.[1] ?? null;
  };
  const mails = async (to, template) => (await db.get('SELECT COUNT(*) AS n FROM mail_outbox WHERE to_addr = ? AND template = ?', [to, template])).n;
  const user = (email) => db.get('SELECT * FROM users WHERE email = ?', [email]);
  return { ...made, db, base, server, browser, mailToken, mails, user };
}

let open; // active once the address is confirmed
let gated; // an administrator approves
before(async () => {
  open = await portal({ approval: false, audience: 'member', roles: ['member'], askCompany: false, extraRoles: [{ code: 'member', name: 'Member', audience: 'member', grants: {} }] });
  gated = await portal({}, { setupToken: SETUP, oauth: { google: { clientId: 'g-client', clientSecret: 'g-secret' } } });
});
after(async () => { for (const p of [open, gated]) { p?.server.close(); await p?.db.close(); } });

/** A confirmed, active member of the open portal. */
async function member(name = 'Mia') {
  const email = `${uniq('m')}${D}`;
  const id = await open.db.insert('users', { email, name, password_hash: await hashPassword(PW), status: 'active', audience: 'member', email_verified: 1, created_at: now(), time_zone: 'UTC', locale: 'en' });
  return { id, email };
}
async function signedIn(p, email, pw = PW) {
  const b = p.browser();
  const r = await b.submit('/signin', '/signin', { email, password: pw, next: '/me' });
  assert.equal(r.location, '/me');
  return b;
}

// ---------- helpers ----------

test('safeNext keeps only paths on this site', () => {
  assert.equal(safeNext('/me'), '/me');
  assert.equal(safeNext('/tickets?id=4&x=y#top'), '/tickets?id=4&x=y#top');
  for (const bad of ['//evil.test', 'https://evil.test', 'javascript:alert(1)', '/a b', '/\\evil', '', null, undefined, 42]) assert.equal(safeNext(bad), '/', String(bad));
});

test('grantRoles gives each known role once and ignores unknown codes; approvers are active people with users.approve', async () => {
  const { id } = await member();
  await grantRoles(open.db, id, ['member', 'member', 'no-such-role']);
  const rows = await open.db.all('SELECT r.code FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = ?', [id]);
  assert.deepEqual(rows.map((r) => r.code), ['member']);
  assert.ok(!(await approvers(open.db)).some((a) => a.id === id), 'a member cannot approve');
  await grantRoles(open.db, id, ['admin']);
  assert.ok((await approvers(open.db)).some((a) => a.id === id), 'an administrator can');
  await open.db.update('users', id, { status: 'disabled' });
  assert.ok(!(await approvers(open.db)).some((a) => a.id === id), 'not when switched off');
});

// ---------- sign-up and the e-mail check ----------

test('sign-up makes a waiting account and sends the e-mail check; the link activates it with the portal roles, once', async () => {
  const email = `${uniq('new')}${D}`;
  const b = open.browser();
  const page = await b.go('/signup');
  assert.match(page.text, /Make an account/);
  assert.doesNotMatch(page.text, /name="company"/, 'this portal does not ask for a company');
  const r = await b.submit('/signup', '/signup', { name: 'Nora New', email: email.toUpperCase(), password: PW });
  assert.equal(r.location, '/signin');
  assert.match(r.next, /Check your e-mail/);
  const u = await open.user(email);
  assert.equal(u.status, 'pending');
  assert.equal(Number(u.email_verified), 0);
  assert.ok(await checkPassword(PW, u.password_hash));
  const t = await open.mailToken(email, 'account.verify');
  assert.ok(t);

  const v = await b.go(`/verify?token=${t}`);
  assert.equal(v.location, '/signin');
  const after1 = await open.user(email);
  assert.equal(after1.status, 'active');
  assert.equal(Number(after1.email_verified), 1);
  const roles = await open.db.all('SELECT r.code FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = ?', [u.id]);
  assert.deepEqual(roles.map((x) => x.code), ['member']);
  assert.match((await b.go(`/verify?token=${t}`)).text, /Link not valid/, 'a link works once');
  assert.match((await b.go('/verify?token=nonsense')).text, /Link not valid/);
});

test('sign-up refuses bad values, says nothing about known addresses, and closes when switched off', async () => {
  const b = open.browser();
  assert.match((await b.submit('/signup', '/signup', { name: 'X', email: 'not-an-address', password: PW })).next, /Fill in every field/);
  assert.match((await b.submit('/signup', '/signup', { name: '', email: `${uniq()}${D}`, password: PW })).next, /Fill in every field/);
  assert.match((await b.submit('/signup', '/signup', { name: 'X', email: `${uniq()}${D}`, password: 'short1' })).next, /at least 12 characters/);

  const { email } = await member();
  const before1 = await open.db.get('SELECT COUNT(*) AS n FROM users WHERE email = ?', [email]);
  const r = await b.submit('/signup', '/signup', { name: 'Again', email, password: PW });
  assert.match(r.next, /Check your e-mail/, 'the same answer as for a new address');
  assert.equal((await open.db.get('SELECT COUNT(*) AS n FROM users WHERE email = ?', [email])).n, before1.n);
  assert.equal(await open.mails(email, 'account.exists'), 1, 'the owner of the address is told instead');

  await open.S.settings.set('accounts.signup_open', false);
  try {
    assert.match((await b.go('/signup')).text, /by invitation/);
    assert.doesNotMatch((await b.go('/signin')).text, /href="\/signup"/);
    const csrf = (await b.go('/signin')).text.match(/name="_csrf" value="([^"]+)"/)[1];
    assert.equal((await b.go('/signup', { method: 'POST', form: { _csrf: csrf, name: 'X', email: `${uniq()}${D}`, password: PW } })).status, 403);
  } finally { await open.S.settings.set('accounts.signup_open', true); }
});

test('a form without its CSRF value is refused', async () => {
  const b = open.browser();
  await b.go('/signup');
  const r = await b.go('/signup', { method: 'POST', form: { name: 'X', email: `${uniq()}${D}`, password: PW } });
  assert.equal(r.status, 403);
  assert.match(r.text, /Form expired/);
});

// ---------- sign-in ----------

test('sign-in: right password goes to next (on this site only), wrong ones are refused alike, five lock the account', async () => {
  const { email, id } = await member();
  const b = open.browser();
  const ok = await b.submit('/signin', '/signin', { email: email.toUpperCase(), password: PW, next: '/me' });
  assert.equal(ok.location, '/me');
  assert.match((await b.go('/me')).text, /My account/);
  assert.equal((await b.go('/signin')).location, '/', 'signed in: the sign-in page sends you home');

  const c = open.browser();
  assert.equal((await c.submit('/signin', '/signin', { email, password: PW, next: '//evil.test' })).location, '/');

  const w = open.browser();
  const wrong = await w.submit('/signin', '/signin', { email, password: 'wrong-password-1' });
  assert.match(wrong.next, /e-mail address or the password is wrong/);
  const nobody = await w.submit('/signin', '/signin', { email: `${uniq('nobody')}${D}`, password: PW });
  assert.match(nobody.next, /e-mail address or the password is wrong/, 'an unknown address gets the same answer');
  for (let i = 0; i < 4; i++) await w.submit('/signin', '/signin', { email, password: 'wrong-password-1' });
  assert.ok((await open.user(email)).locked_until, 'five wrong passwords lock the account');
  assert.match((await open.browser().submit('/signin', '/signin', { email, password: PW })).next, /Too many wrong passwords/, 'even the right password waits');
  await open.db.update('users', id, { failed_logins: 0, locked_until: null });
});

test('sign-in: an unconfirmed address gets a new link, a switched-off account is refused, sign-out ends the session', async () => {
  const email = `${uniq('unconf')}${D}`;
  await open.db.insert('users', { email, name: 'Una', password_hash: await hashPassword(PW), status: 'pending', audience: 'member', email_verified: 0, created_at: now() });
  const r = await open.browser().submit('/signin', '/signin', { email, password: PW });
  assert.match(r.next, /Confirm your e-mail address first/);
  assert.equal(await open.mails(email, 'account.verify'), 1);

  const off = await member();
  await open.db.update('users', off.id, { status: 'disabled' });
  assert.match((await open.browser().submit('/signin', '/signin', { email: off.email, password: PW })).next, /switched off/);

  const m = await member();
  const b = await signedIn(open, m.email);
  const page = await b.go('/me');
  const csrf = page.text.match(/name="_csrf" value="([^"]+)"/)[1];
  assert.equal((await b.go('/signout', { method: 'POST', form: { _csrf: csrf } })).location, '/signin');
  assert.match((await b.go('/me')).location, /^\/signin/);
});

test('sign-in is rate limited per address', async () => {
  const { email } = await member();
  let refused = false;
  for (let i = 0; i < 10 && !refused; i++) {
    const r = await open.browser().submit('/signin', '/signin', { email, password: 'wrong-password-1' });
    refused = /Too many tries/.test(r.next);
  }
  assert.ok(refused, 'at most 8 tries per e-mail address in 15 minutes');
});

// ---------- password reset ----------

test('password reset: same answer for every address, a 1-hour link, a good password, every session ended, link used once', async () => {
  const { email, id } = await member();
  const elsewhere = await signedIn(open, email);
  const b = open.browser();
  assert.match((await b.submit('/forgot', '/forgot', { email: `${uniq('nobody')}${D}` })).next, /If the address has an account/);
  assert.match((await b.submit('/forgot', '/forgot', { email })).next, /If the address has an account/);
  const t = await open.mailToken(email, 'account.reset');
  assert.ok(t);
  const tok = await open.db.get('SELECT expires_at FROM email_tokens WHERE user_id = ? AND purpose = ? ORDER BY id DESC LIMIT 1', [id, 'reset']);
  const hours = (toDate(tok.expires_at) - Date.now()) / 3600000;
  assert.ok(hours > 0.9 && hours <= 1.01, `valid for an hour (${hours})`);

  const local = email.split('@')[0];
  assert.match((await b.submit(`/reset?token=${t}`, '/reset', { token: t, password: `${local}-12345` })).next, /e-mail name/, 'not the e-mail name');
  await open.db.update('users', id, { failed_logins: 3 });
  const r = await b.submit(`/reset?token=${t}`, '/reset', { token: t, password: PW2 });
  assert.match(r.next, /Password saved/);
  const u = await open.user(email);
  assert.ok(await checkPassword(PW2, u.password_hash));
  assert.equal(Number(u.failed_logins), 0);
  assert.match((await elsewhere.go('/me')).location, /^\/signin/, 'signed out everywhere');
  assert.match((await b.submit(`/reset?token=${t}`, '/reset', { token: t, password: 'yet-another-pass-9' })).next, /old or was used/);
  await signedIn(open, email, PW2);
});

// ---------- invitations ----------

test('an invitation makes an active account without a password; the link sets name and password and signs in', async () => {
  const email = `${uniq('inv')}${D}`;
  const id = await invite(open.S, { name: 'The Owner' }, { email, name: 'Ivo', audience: 'member', roles: ['member'] });
  const u = await open.user(email);
  assert.equal(u.status, 'active');
  assert.equal(u.password_hash, null);
  const t = await open.mailToken(email, 'account.invite');
  assert.match((await open.db.get('SELECT body FROM mail_outbox WHERE to_addr = ? ORDER BY id DESC LIMIT 1', [email])).body, /The Owner invited you/);

  const b = open.browser();
  assert.match((await b.go(`/accept?token=${t}`)).text, /choose your password/);
  assert.match((await b.submit(`/accept?token=${t}`, '/accept', { token: t, name: 'Ivo I', password: 'lettersonlyhere' })).next, /Mix letters with digits/);
  const r = await b.submit(`/accept?token=${t}`, '/accept', { token: t, name: 'Ivo Invited', password: PW });
  assert.equal(r.location, '/');
  const after1 = await open.user(email);
  assert.equal(after1.name, 'Ivo Invited');
  assert.equal(Number(after1.email_verified), 1);
  assert.match((await b.go('/me')).text, /Ivo Invited/, 'signed in');
  assert.equal(after1.id, id);

  await assert.rejects(invite(open.S, null, { email, name: 'Again', audience: 'member' }), /already has an account/);
  assert.match((await open.browser().submit(`/accept?token=${t}`, '/accept', { token: t, password: PW2 })).next, /old or was used/);
});

// ---------- own profile ----------

test('profile: needs sign-in; saves name, phone, a valid time zone and a known language only', async () => {
  assert.match((await open.browser().go('/me')).location, /^\/signin\?next=%2Fme/);
  const { email } = await member('Pia');
  const b = await signedIn(open, email);
  const page = await b.go('/me');
  assert.match(page.text, /Member|No role yet/);
  await b.submit('/me', '/me', { name: 'Pia Profile', phone: '+91 80 1234', time_zone: 'Asia/Kolkata', locale: 'en' });
  let u = await open.user(email);
  assert.equal(u.name, 'Pia Profile');
  assert.equal(u.phone, '+91 80 1234');
  assert.equal(u.time_zone, 'Asia/Kolkata');
  await b.submit('/me', '/me', { name: '', phone: '', time_zone: 'Mars/Olympus', locale: 'xx' });
  u = await open.user(email);
  assert.equal(u.name, 'Pia Profile', 'an empty name keeps the old one');
  assert.equal(u.phone, null);
  assert.equal(u.time_zone, 'Asia/Kolkata', 'an unknown zone keeps the old one');
  assert.equal(u.locale, 'en');
});

test('profile: changing the password needs the current one and ends the other sessions; sign out everywhere else', async () => {
  const { email } = await member();
  const other = await signedIn(open, email);
  const b = await signedIn(open, email);
  assert.match((await b.submit('/me', '/me/password', { current: 'not-the-password-1', password: PW2 })).next, /current password is wrong/);
  assert.match((await b.submit('/me', '/me/password', { current: PW, password: 'tooshort1' })).next, /at least 12 characters/);
  assert.match((await b.submit('/me', '/me/password', { current: PW, password: PW2 })).next, /Other sign-ins were ended/);
  assert.ok(await checkPassword(PW2, (await open.user(email)).password_hash));
  assert.match((await other.go('/me')).location, /^\/signin/);
  assert.equal((await b.go('/me')).status, 200, 'this session stays');

  const third = await signedIn(open, email, PW2);
  assert.match((await b.submit('/me', '/me/signout-all', {})).next, /Signed out everywhere else/);
  assert.match((await third.go('/me')).location, /^\/signin/);
  assert.equal((await b.go('/me')).status, 200);
});

// ---------- the first administrator ----------

test('/setup is closed without a setup token', async () => {
  assert.equal((await open.browser().go('/setup')).status, 403);
});

test('/setup makes the first administrator with the right token, then closes', async () => {
  // In CI the MySQL database is shared by every test file: switch off administrators made there, and put them back after.
  const others = await gated.db.all("SELECT DISTINCT u.id FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id WHERE r.code = 'admin' AND u.status = 'active'");
  for (const o of others) await gated.db.update('users', o.id, { status: 'paused-by-test' });
  try { await firstAdmin(); } finally { for (const o of others) await gated.db.update('users', o.id, { status: 'active' }); }
});
async function firstAdmin() {
  const email = `${uniq('admin')}${D}`;
  const b = gated.browser();
  assert.match((await b.go('/setup')).text, /First administrator/);
  assert.match((await b.submit('/setup', '/setup', { setup_token: 'wrong-token', name: 'A', email, password: PW, time_zone: 'UTC' })).next, /setup token is wrong/);
  assert.match((await b.submit('/setup', '/setup', { setup_token: SETUP, name: 'A', email: 'bad', password: PW, time_zone: 'UTC' })).next, /not valid/);
  const r = await b.submit('/setup', '/setup', { setup_token: SETUP, name: 'Ada Admin', email, password: PW, time_zone: 'Asia/Kolkata' });
  assert.equal(r.location, '/admin');
  const u = await gated.user(email);
  assert.equal(u.status, 'active');
  assert.equal(u.audience, 'staff');
  assert.ok((await approvers(gated.db)).some((a) => a.id === u.id));
  assert.equal((await gated.browser().go('/setup')).status, 403, 'closed once an administrator exists');
}

// ---------- a portal where an administrator approves ----------

test('approval portal: company and country are needed; after the e-mail check the account waits and approvers are told', async () => {
  const b = gated.browser();
  assert.match((await b.go('/signup')).text, /Ask for an account/);
  assert.match((await b.submit('/signup', '/signup', { name: 'Wes', email: `${uniq()}${D}`, company: '', country: 'IN', password: PW })).next, /Fill in every field/);
  assert.match((await b.submit('/signup', '/signup', { name: 'Wes', email: `${uniq()}${D}`, company: 'Acme', country: '12', password: PW })).next, /Fill in every field/, 'a country is two letters');

  const email = `${uniq('wait')}${D}`;
  await b.submit('/signup', '/signup', { name: 'Wes Waiting', email, company: 'Acme Ltd', country: 'in', password: PW });
  const u = await gated.user(email);
  assert.equal(u.requested_company, 'Acme Ltd');
  assert.equal(u.country, 'IN');
  const admins = (await approvers(gated.db)).filter((a) => a.email.endsWith(D));
  assert.ok(admins.length, 'the /setup test made an approver');
  const before1 = await gated.mails(admins[0].email, 'account.approval_needed');
  await b.go(`/verify?token=${await gated.mailToken(email, 'account.verify')}`);
  assert.equal((await gated.user(email)).status, 'pending', 'still waiting for an administrator');
  assert.equal(await gated.mails(admins[0].email, 'account.approval_needed'), before1 + 1);

  const s = await b.submit('/signin', '/signin', { email, password: PW, next: '/me' });
  assert.equal(s.location, '/waiting', 'a waiting account lands on the waiting page');
  assert.match(s.next, /Waiting for approval/);
  assert.match(s.next, /Company: Acme Ltd/);
});

test('approval portal: a waiting account without a company is asked for it on the waiting page', async () => {
  const email = `${uniq('nocomp')}${D}`;
  await gated.db.insert('users', { email, name: 'Nic', password_hash: await hashPassword(PW), status: 'pending', audience: 'partner', email_verified: 1, created_at: now() });
  const b = gated.browser();
  const s = await b.submit('/signin', '/signin', { email, password: PW });
  assert.equal(s.location, '/waiting');
  assert.match(s.next, /Tell us where you work/);
  assert.match((await b.submit('/waiting', '/waiting', { company: '', country: 'DE' })).next, /Fill in both fields/);
  assert.match((await b.submit('/waiting', '/waiting', { company: 'Nic GmbH', country: 'de' })).next, /Saved/);
  const u = await gated.user(email);
  assert.equal(u.requested_company, 'Nic GmbH');
  assert.equal(u.country, 'DE');
  assert.equal((await open.browser().go('/waiting')).location, '/signin', 'signed out: to the sign-in page');
});

// ---------- Google and GitHub (only the parts that need no outside service) ----------

test('provider sign-in: only configured providers, a state in the session, and a callback that checks it', async () => {
  assert.equal((await open.browser().go('/oauth/google')).status, 403, 'not configured on this portal');
  assert.equal((await gated.browser().go('/oauth/github')).status, 403, 'only Google is configured here');
  assert.equal((await gated.browser().go('/oauth/nope')).status, 403);
  assert.match((await gated.browser().go('/signin')).text, /Continue with Google/);

  const b = gated.browser();
  const r = await b.go('/oauth/google?next=/me');
  assert.equal(r.status, 303);
  const to = new URL(r.location);
  assert.equal(to.searchParams.get('client_id'), 'g-client');
  assert.equal(to.searchParams.get('redirect_uri'), `${gated.base}/oauth/google/callback`);
  const state = to.searchParams.get('state');
  assert.ok(state && state.length >= 24);

  const bad = await b.go('/oauth/google/callback?state=wrong&code=x');
  assert.equal(bad.location, '/signin');
  assert.equal((await b.go(`/oauth/google/callback?state=${state}&code=x`)).status, 403, 'the state is used up by the first callback');
  assert.equal((await gated.browser().go('/oauth/google/callback?state=x&code=y')).status, 403, 'no sign-in started in this session');
});
