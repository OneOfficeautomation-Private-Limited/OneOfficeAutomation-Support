// Passwords, sessions, one-time e-mail tokens, sign-in limits and the Google/GitHub helpers (src/auth.mjs).
import { test, before, after, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { now } from '../src/db.mjs';
import {
  sha256, token, hashPassword, checkPassword, passwordProblem, createSession, findSession, signInSession, signOutEverywhere,
  makeEmailToken, useEmailToken, rateLimiter, recordFailedLogin, isLocked, authorizeUrl, exchangeCode, PROVIDERS,
} from '../src/auth.mjs';
import { coreApp, uniq } from './helpers.mjs';

let db;
const ago = (ms) => now(new Date(Date.now() - ms));
const ahead = (ms) => now(new Date(Date.now() + ms));
async function user(extra = {}) {
  return db.insert('users', { email: `${uniq()}@auth.test`, name: 'A Person', status: 'active', audience: 'staff', email_verified: 1, created_at: now(), ...extra });
}

before(async () => { ({ db } = await coreApp()); });
after(async () => { await db?.close(); });
afterEach(() => mock.restoreAll());

test('sha256 and token', () => {
  assert.equal(sha256('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  const t = token();
  assert.match(t, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(token(), t);
  assert.equal(token(12).length, 16);
});

test('hashPassword and checkPassword', async () => {
  const h = await hashPassword('correct horse 42');
  assert.match(h, /^scrypt\$16384\$8\$1\$/);
  assert.notEqual(await hashPassword('correct horse 42'), h, 'a new salt each time');
  assert.equal(await checkPassword('correct horse 42', h), true);
  assert.equal(await checkPassword('correct horse 43', h), false);
  // NFKC: the full-width digits are the same password
  assert.equal(await checkPassword('correct horse ４２', h), true);
  assert.equal(await checkPassword('x', null), false);
  assert.equal(await checkPassword('x', 'md5$abc'), false);
});

test('passwordProblem', () => {
  assert.match(passwordProblem('short1'), /12 characters/);
  assert.match(passwordProblem(undefined), /12 characters/);
  assert.match(passwordProblem('a1'.repeat(101)), /200 characters/);
  assert.match(passwordProblem('onlylettersHere'), /Mix letters/);
  assert.match(passwordProblem('123456789012'), /Mix letters/);
  assert.match(passwordProblem('vijay-secret-99', 'Vijay@example.com'), /e-mail name/);
  assert.equal(passwordProblem('good-pass-1234', 'someone@example.com'), null);
  assert.equal(passwordProblem('good-pass-1234'), null);
});

test('a session is found by its token; only the hash is stored', async () => {
  const uid = await user();
  const s = await createSession(db, { userId: uid, ip: '10.0.0.1', userAgent: 'x'.repeat(400) });
  const row = await db.get('SELECT * FROM sessions WHERE id = ?', [s.id]);
  assert.equal(row.token_hash, sha256(s.token));
  assert.notEqual(row.token_hash, s.token);
  assert.equal(row.user_agent.length, 300);
  const found = await findSession(db, s.token);
  assert.equal(found.id, s.id);
  assert.equal(found.user_id, uid);
});

test('findSession refuses empty, too long and unknown tokens', async () => {
  assert.equal(await findSession(db, ''), null);
  assert.equal(await findSession(db, undefined), null);
  assert.equal(await findSession(db, 'x'.repeat(101)), null);
  assert.equal(await findSession(db, token()), null);
});

test('a session without a person lasts one day, a signed-in one 14 days', async () => {
  const anon = await createSession(db, {});
  const signed = await createSession(db, { userId: await user() });
  const days = async (id) => (Date.parse(`${(await db.get('SELECT expires_at FROM sessions WHERE id = ?', [id])).expires_at.replace(' ', 'T')}Z`) - Date.now()) / 86400000;
  assert.ok(Math.abs(await days(anon.id) - 1) < 0.01);
  assert.ok(Math.abs(await days(signed.id) - 14) < 0.01);
});

test('an expired session is deleted when used', async () => {
  const s = await createSession(db, { userId: await user() });
  await db.run('UPDATE sessions SET expires_at = ? WHERE id = ?', [ago(1000), s.id]);
  assert.equal(await findSession(db, s.token), null);
  assert.equal(await db.get('SELECT id FROM sessions WHERE id = ?', [s.id]), undefined);
});

test('a signed-in session idle for more than 12 hours ends; an anonymous one does not', async () => {
  const s = await createSession(db, { userId: await user() });
  await db.run('UPDATE sessions SET last_seen_at = ? WHERE id = ?', [ago(13 * 3600000), s.id]);
  assert.equal(await findSession(db, s.token), null);
  const a = await createSession(db, {});
  await db.run('UPDATE sessions SET last_seen_at = ? WHERE id = ?', [ago(13 * 3600000), a.id]);
  assert.ok(await findSession(db, a.token));
});

test('findSession moves last_seen_at on after a minute, not on every request', async () => {
  const s = await createSession(db, { userId: await user() });
  const old = ago(5 * 60000);
  await db.run('UPDATE sessions SET last_seen_at = ? WHERE id = ?', [old, s.id]);
  await findSession(db, s.token);
  const moved = (await db.get('SELECT last_seen_at FROM sessions WHERE id = ?', [s.id])).last_seen_at;
  assert.notEqual(moved, old);
  const recent = ago(10000);
  await db.run('UPDATE sessions SET last_seen_at = ? WHERE id = ?', [recent, s.id]);
  await findSession(db, s.token);
  assert.equal((await db.get('SELECT last_seen_at FROM sessions WHERE id = ?', [s.id])).last_seen_at, recent);
});

test('signInSession replaces the old session and clears failed sign-ins', async () => {
  const uid = await user({ failed_logins: 3, locked_until: ahead(60000) });
  const old = await createSession(db, {});
  const s = await signInSession(db, old.id, uid, { ip: '1.2.3.4', userAgent: 'test' });
  assert.equal(await findSession(db, old.token), null, 'no session fixation');
  assert.equal((await findSession(db, s.token)).user_id, uid);
  const u = await db.get('SELECT * FROM users WHERE id = ?', [uid]);
  assert.equal(Number(u.failed_logins), 0);
  assert.equal(u.locked_until, null);
  assert.ok(u.last_login_at);
  // without an old session it still works
  assert.ok((await signInSession(db, null, uid, {})).token);
});

test('signOutEverywhere ends every session of the person only', async () => {
  const a = await user(); const b = await user();
  const a1 = await createSession(db, { userId: a }); const a2 = await createSession(db, { userId: a });
  const b1 = await createSession(db, { userId: b });
  await signOutEverywhere(db, a);
  assert.equal(await findSession(db, a1.token), null);
  assert.equal(await findSession(db, a2.token), null);
  assert.ok(await findSession(db, b1.token));
});

test('e-mail tokens work once, for their purpose, until they expire', async () => {
  const uid = await user();
  const t = await makeEmailToken(db, uid, 'reset', 2);
  assert.equal(await useEmailToken(db, t, 'verify'), null, 'other purpose');
  assert.equal(await useEmailToken(db, t, 'reset'), uid);
  assert.equal(await useEmailToken(db, t, 'reset'), null, 'used');
  assert.equal(await useEmailToken(db, '', 'reset'), null);
  assert.equal(await useEmailToken(db, 'x'.repeat(101), 'reset'), null);
  const late = await makeEmailToken(db, uid, 'verify', 1);
  await db.run('UPDATE email_tokens SET expires_at = ? WHERE token_hash = ?', [ago(1000), sha256(late)]);
  assert.equal(await useEmailToken(db, late, 'verify'), null, 'expired');
});

test('a new e-mail token cancels the earlier unused one of the same purpose', async () => {
  const uid = await user();
  const first = await makeEmailToken(db, uid, 'invite', 24);
  const other = await makeEmailToken(db, uid, 'verify', 24);
  const second = await makeEmailToken(db, uid, 'invite', 24);
  assert.equal(await useEmailToken(db, first, 'invite'), null);
  assert.equal(await useEmailToken(db, second, 'invite'), uid);
  assert.equal(await useEmailToken(db, other, 'verify'), uid, 'other purposes are kept');
});

test('rateLimiter allows max tries per key in the window', () => {
  mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const ok = rateLimiter({ max: 3, windowMs: 60000 });
  assert.deepEqual([ok('a'), ok('a'), ok('a'), ok('a')], [true, true, true, false]);
  assert.equal(ok('b'), true, 'keys are separate');
  mock.timers.tick(60001);
  assert.equal(ok('a'), true, 'the window moved on');
  const d = rateLimiter();
  for (let i = 0; i < 10; i++) assert.equal(d('x'), true);
  assert.equal(d('x'), false, 'default 10');
});

test('five wrong passwords lock the account for 15 minutes', async () => {
  const uid = await user();
  for (let i = 0; i < 4; i++) {
    await recordFailedLogin(db, await db.get('SELECT * FROM users WHERE id = ?', [uid]));
    assert.equal(Boolean(isLocked(await db.get('SELECT * FROM users WHERE id = ?', [uid]))), false);
  }
  await recordFailedLogin(db, await db.get('SELECT * FROM users WHERE id = ?', [uid]));
  const u = await db.get('SELECT * FROM users WHERE id = ?', [uid]);
  assert.equal(Number(u.failed_logins), 5);
  assert.equal(isLocked(u), true);
  const mins = (Date.parse(`${u.locked_until.replace(' ', 'T')}Z`) - Date.now()) / 60000;
  assert.ok(mins > 14.9 && mins <= 15);
  assert.equal(isLocked({ locked_until: ago(1000) }), false);
  assert.ok(!isLocked({ locked_until: null }));
});

test('authorizeUrl for Google and GitHub', () => {
  const g = new URL(authorizeUrl('google', { clientId: 'cid', redirectUri: 'https://p.test/cb', state: 'st' }));
  assert.equal(g.origin + g.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(g.searchParams.get('client_id'), 'cid');
  assert.equal(g.searchParams.get('redirect_uri'), 'https://p.test/cb');
  assert.equal(g.searchParams.get('response_type'), 'code');
  assert.equal(g.searchParams.get('scope'), 'openid email profile');
  assert.equal(g.searchParams.get('state'), 'st');
  assert.equal(g.searchParams.get('prompt'), 'select_account');
  const h = new URL(authorizeUrl('github', { clientId: 'cid', redirectUri: 'https://p.test/cb', state: 'st' }));
  assert.equal(h.origin, 'https://github.com');
  assert.equal(h.searchParams.get('scope'), 'read:user user:email');
  assert.equal(h.searchParams.has('prompt'), false);
});

/** A fetch that answers by URL and records the calls. */
function fakeFetch(routes) {
  const calls = [];
  mock.method(globalThis, 'fetch', async (url, opts = {}) => {
    calls.push({ url: String(url), opts });
    const r = routes[String(url)];
    if (!r) throw new Error(`unexpected fetch ${url}`);
    const [status, body] = typeof r === 'function' ? r(opts) : r;
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  });
  return calls;
}
const args = { clientId: 'cid', clientSecret: 'sec', redirectUri: 'https://p.test/cb', code: 'the-code' };

test('exchangeCode with Google returns the profile', async () => {
  const calls = fakeFetch({
    'https://oauth2.googleapis.com/token': [200, { access_token: 'g-at' }],
    'https://openidconnect.googleapis.com/v1/userinfo': [200, { sub: 123, email: 'p@g.test', email_verified: true, name: 'Pat' }],
  });
  assert.deepEqual(await exchangeCode('google', args), { subject: '123', email: 'p@g.test', verified: true, name: 'Pat' });
  const body = new URLSearchParams(calls[0].opts.body);
  assert.equal(calls[0].opts.method, 'POST');
  assert.equal(body.get('grant_type'), 'authorization_code');
  assert.equal(body.get('code'), 'the-code');
  assert.equal(body.get('client_secret'), 'sec');
  assert.equal(calls[1].opts.headers.Authorization, 'Bearer g-at');
});

test('Google profile: unverified e-mail, missing name, and an error answer', async () => {
  fakeFetch({ 'https://openidconnect.googleapis.com/v1/userinfo': [200, { sub: 'x', email: 'p@g.test', email_verified: 'true' }] });
  assert.deepEqual(await PROVIDERS.google.profile('t'), { subject: 'x', email: 'p@g.test', verified: false, name: 'p@g.test' });
  mock.restoreAll();
  fakeFetch({ 'https://openidconnect.googleapis.com/v1/userinfo': [401, {}] });
  await assert.rejects(PROVIDERS.google.profile('t'), /Google answered 401/);
});

test('exchangeCode refuses when the provider gives no access token', async () => {
  fakeFetch({ 'https://oauth2.googleapis.com/token': [400, { error: 'invalid_grant' }] });
  await assert.rejects(exchangeCode('google', args), /Google refused the sign-in code \(invalid_grant\)/);
  mock.restoreAll();
  fakeFetch({ 'https://github.com/login/oauth/access_token': [200, 'not json'] });
  await assert.rejects(exchangeCode('github', args), /GitHub refused the sign-in code \(200\)/);
});

test('GitHub profile takes the primary verified e-mail, else any verified one', async () => {
  fakeFetch({
    'https://github.com/login/oauth/access_token': [200, { access_token: 'h-at' }],
    'https://api.github.com/user': [200, { id: 7, login: 'octo', name: null }],
    'https://api.github.com/user/emails': [200, [{ email: 'a@h.test', primary: true, verified: false }, { email: 'b@h.test', verified: true }, { email: 'c@h.test', primary: true, verified: true }]],
  });
  assert.deepEqual(await exchangeCode('github', args), { subject: '7', email: 'c@h.test', verified: true, name: 'octo' });
  mock.restoreAll();
  fakeFetch({
    'https://api.github.com/user': [200, { id: 8, login: 'o', name: 'Octo' }],
    'https://api.github.com/user/emails': [200, [{ email: 'a@h.test', primary: true, verified: false }, { email: 'b@h.test', verified: true }]],
  });
  assert.deepEqual(await PROVIDERS.github.profile('t'), { subject: '8', email: 'b@h.test', verified: true, name: 'Octo' });
});

test('GitHub profile without a verified e-mail, when the e-mail list fails, and when the user call fails', async () => {
  fakeFetch({ 'https://api.github.com/user': [200, { id: 9, login: 'o' }], 'https://api.github.com/user/emails': [403, {}] });
  assert.deepEqual(await PROVIDERS.github.profile('t'), { subject: '9', email: null, verified: false, name: 'o' });
  mock.restoreAll();
  fakeFetch({ 'https://api.github.com/user': [500, {}] });
  await assert.rejects(PROVIDERS.github.profile('t'), /GitHub answered 500/);
});
