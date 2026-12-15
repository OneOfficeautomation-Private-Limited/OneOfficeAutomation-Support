// Google and GitHub sign-in through to the end (accounts.test.mjs stops at the state check), with the providers'
// addresses answered by a stand-in fetch: no request leaves the machine. Who gets in (new, known, linked people) and
// who is turned away (unconfirmed address, sign-up closed, switched-off account, a provider that refuses).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { now } from '../src/db.mjs';
import { createAccountsModule } from '../src/modules/accounts.mjs';
import { startPortal, uniq } from './helpers.mjs';

const D = '@providers.test';
const realFetch = globalThis.fetch;
const provider = {
  token: { status: 200, body: { access_token: 'at-1' } },
  google: { status: 200, body: {} },
  githubUser: { status: 200, body: {} },
  githubEmails: { status: 200, body: [] },
};
const answer = (a) => new Response(typeof a.body === 'string' ? a.body : JSON.stringify(a.body), { status: a.status, headers: { 'content-type': 'application/json' } });
const fakeFetch = async (url, opts) => {
  const u = String(url);
  if (u === 'https://oauth2.googleapis.com/token' || u === 'https://github.com/login/oauth/access_token') return answer(provider.token);
  if (u === 'https://openidconnect.googleapis.com/v1/userinfo') return answer(provider.google);
  if (u === 'https://api.github.com/user') return answer(provider.githubUser);
  if (u === 'https://api.github.com/user/emails') return answer(provider.githubEmails);
  if (/^https?:\/\/(?!127\.0\.0\.1)/.test(u)) throw new Error(`no outside calls in tests: ${u}`);
  return realFetch(url, opts);
};

let open; let gated;
const oauth = { google: { clientId: 'g-id', clientSecret: 'g-secret' }, github: { clientId: 'h-id', clientSecret: 'h-secret' } };
before(async () => {
  globalThis.fetch = fakeFetch;
  open = await startPortal({ modules: [createAccountsModule({ approval: false, audience: 'member', roles: ['member'], askCompany: false, extraRoles: [{ code: 'member', name: 'Member', audience: 'member', grants: {} }] })], config: { oauth } });
  gated = await startPortal({ modules: [createAccountsModule({})], config: { oauth } });
});
after(async () => { globalThis.fetch = realFetch; await open?.close(); await gated?.close(); });

/** Starts the provider sign-in and comes back with a code; returns the browser and the callback answer. */
async function viaProvider(P, name, next = '/me', b = P.browser()) {
  const r = await b.go(`/oauth/${name}?next=${encodeURIComponent(next)}`);
  assert.equal(r.status, 303);
  const state = new URL(r.location).searchParams.get('state');
  const done = await b.go(`/oauth/${name}/callback?state=${state}&code=c-1`);
  const msg = done.location === '/signin' ? (await b.go('/signin')).text : '';
  return { b, done, msg };
}
const google = (sub, email, extra = {}) => { provider.google = { status: 200, body: { sub, email, email_verified: true, name: 'G Person', ...extra } }; };
const userBy = (P, email) => P.db.get('SELECT * FROM users WHERE email = ?', [email]);

test('Google: a new confirmed address makes an active member and signs in; next time the same person by subject', async () => {
  const email = `${uniq('g')}${D}`;
  google('g-sub-1', email.toUpperCase());
  const { b, done } = await viaProvider(open, 'google', '/me');
  assert.equal(done.location, '/me');
  assert.equal((await b.go('/me')).status, 200);
  const u = await userBy(open, email);
  assert.deepEqual([u.status, Number(u.email_verified), u.name], ['active', 1, 'G Person']);
  assert.ok(await open.db.get("SELECT ur.id FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = ? AND r.code = 'member'", [u.id]));
  google('g-sub-1', `changed${D}`, { email_verified: false });
  const again = await viaProvider(open, 'google', '/');
  assert.equal(again.done.location, '/', 'found by subject: the address on Google no longer matters');
  assert.equal(await userBy(open, `changed${D}`), undefined);
});

test('Google: an unconfirmed address is turned away; an existing unconfirmed local account is confirmed and linked', async () => {
  google('g-sub-2', `${uniq('g')}${D}`, { email_verified: false });
  assert.match((await viaProvider(open, 'google')).msg, /did not share a confirmed e-mail address/);
  const email = `${uniq('local')}${D}`;
  const id = await open.db.insert('users', { email, name: 'Local', status: 'active', audience: 'member', email_verified: 0, created_at: now() });
  google('g-sub-3', email, { name: '' });
  assert.equal((await viaProvider(open, 'google')).done.location, '/me');
  assert.equal(Number((await userBy(open, email)).email_verified), 1);
  assert.ok(await open.db.get("SELECT id FROM identities WHERE provider = 'google' AND subject = 'g-sub-3' AND user_id = ?", [id]));
});

test('Google: with sign-up closed a new address is refused, a known one still gets in', async () => {
  await open.S.settings.set('accounts.signup_open', false);
  try {
    google('g-sub-4', `${uniq('closed')}${D}`);
    assert.match((await viaProvider(open, 'google')).msg, /given by invitation/);
    const email = `${uniq('known')}${D}`;
    await open.db.insert('users', { email, name: 'Known', status: 'active', audience: 'member', email_verified: 1, created_at: now() });
    google('g-sub-5', email);
    assert.equal((await viaProvider(open, 'google')).done.location, '/me');
  } finally { await open.S.settings.set('accounts.signup_open', true); }
});

test('a switched-off account is turned away even with a good provider answer', async () => {
  const email = `${uniq('off')}${D}`;
  await open.db.insert('users', { email, name: 'Off', status: 'disabled', audience: 'member', email_verified: 1, created_at: now() });
  google('g-sub-6', email);
  const { b, msg } = await viaProvider(open, 'google');
  assert.match(msg, /switched off/);
  assert.match((await b.go('/me')).location, /^\/signin/);
});

test('the provider refuses the code or its profile call fails: a clear message, nobody signed in', async () => {
  provider.token = { status: 400, body: { error: 'bad_verification_code' } };
  try { assert.match((await viaProvider(open, 'google')).msg, /Google did not confirm the sign-in/); } finally { provider.token = { status: 200, body: { access_token: 'at-1' } }; }
  provider.token = { status: 200, body: 'not json' };
  try { assert.match((await viaProvider(open, 'github')).msg, /GitHub did not confirm the sign-in/, 'an answer that is not JSON'); } finally { provider.token = { status: 200, body: { access_token: 'at-1' } }; }
  provider.google = { status: 401, body: {} };
  assert.match((await viaProvider(open, 'google')).msg, /Google did not confirm/);
  provider.githubUser = { status: 500, body: {} };
  assert.match((await viaProvider(open, 'github')).msg, /GitHub did not confirm/);
});

test('GitHub: the primary confirmed address is used; without a confirmed address nobody is made', async () => {
  const email = `${uniq('h')}${D}`;
  provider.githubUser = { status: 200, body: { id: 4242, login: 'octo', name: null } };
  provider.githubEmails = { status: 200, body: [{ email: `other${D}`, primary: false, verified: true }, { email, primary: true, verified: true }] };
  assert.equal((await viaProvider(open, 'github')).done.location, '/me');
  const u = await userBy(open, email);
  assert.equal(u.name, 'octo', 'no name: the login');
  assert.ok(await open.db.get("SELECT id FROM identities WHERE provider = 'github' AND subject = '4242'"));

  provider.githubUser = { status: 200, body: { id: 4343, login: 'second' } };
  provider.githubEmails = { status: 200, body: [{ email: `${uniq('v')}${D}`, primary: false, verified: true }] };
  assert.equal((await viaProvider(open, 'github')).done.location, '/me', 'a confirmed address that is not primary is used');

  provider.githubUser = { status: 200, body: { id: 4444, login: 'nomail' } };
  provider.githubEmails = { status: 403, body: {} };
  assert.match((await viaProvider(open, 'github')).msg, /GitHub did not share a confirmed e-mail address/);
  provider.githubEmails = { status: 200, body: [{ email: `x${D}`, primary: true, verified: false }] };
  assert.match((await viaProvider(open, 'github')).msg, /did not share a confirmed/);
});

test('approval portal: a new provider account waits for an administrator and gets no roles yet', async () => {
  const email = `${uniq('wait')}${D}`;
  google('g-sub-7', email);
  const { b, done } = await viaProvider(gated, 'google', '/me');
  assert.equal(done.location, '/waiting');
  const u = await userBy(gated, email);
  assert.equal(u.status, 'pending');
  assert.equal((await gated.db.get('SELECT COUNT(*) AS n FROM user_roles WHERE user_id = ?', [u.id])).n, 0);
  assert.equal((await b.go('/waiting')).status, 200);
});
