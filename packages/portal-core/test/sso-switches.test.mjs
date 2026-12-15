// Single sign-on, the parts sso.test.mjs leaves out: every switch in both positions (SSO, SSO_OPEN, SSO_PRIVATE,
// SSO_STAFF_ONLY_ADMIN, PERMISSIONS_FROM_COM, the break-glass and notify addresses), the .com client and the ID-token
// check on their own, every way a sign-in answer can be wrong, staff sign-in, sign-out, back-channel sign-out, the
// break-glass sign-in and the clean-up job. Each test checks who gets in and who is turned away.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { now } from '../src/db.mjs';
import { hashPassword } from '../src/auth.mjs';
import { createAccountsModule, grantRoles } from '../src/modules/accounts.mjs';
import { adminModule } from '../src/modules/admin.mjs';
import { accessModule } from '../src/modules/access.mjs';
import {
  createSsoModule, ssoConfigFromEnv, seal, unseal, portalRole, isStaffClaims, idpClient, checkIdToken,
} from '../src/modules/sso.mjs';
import { startPortal, uniq } from './helpers.mjs';

const b64u = (b) => Buffer.from(b).toString('base64url');
const sha = (s) => createHash('sha256').update(s).digest('base64url');
const sec = () => Math.floor(Date.now() / 1000);
const PW = 'break-glass-pass-42';
const D = '@ssosw.test';
const CLIENT = 'licenses-client';
const SECRET = 'licenses-secret-for-tests';
const KEY = randomBytes(32);

// ---------- the fake .com ----------
const idpKey = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const otherKey = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const jwkOf = (k, kid) => { const j = k.publicKey.export({ format: 'jwk' }); return { kty: j.kty, crv: j.crv, x: j.x, y: j.y, kid }; };
const jwt = (payload, { key = idpKey.privateKey, kid = 'k1', alg = 'ES256' } = {}) => {
  const h = b64u(JSON.stringify({ alg, typ: 'JWT', kid }));
  const b = b64u(JSON.stringify(payload));
  return `${h}.${b}.${b64u(sign('sha256', Buffer.from(`${h}.${b}`), { key, dsaEncoding: 'ieee-p1363' }))}`;
};
const idp = {
  issuer: '',
  people: new Map(), // sub -> claims
  codes: new Map(), // code -> { sub, challenge, nonce }
  refresh: new Map(), // refresh token -> sub
  revoked: [],
  next: null, // claims to change in the next ID token
  answer: null, // the next token answer: { status, body } (body may leave out id_token or refresh_token)
  calls: { token: 0 },
};
function idToken(sub, extra = {}) {
  const t = sec();
  const p = { iss: idp.issuer, aud: CLIENT, iat: t, exp: t + 300, sid: `sid-${sub}`, acr: '1', email_verified: true, ...idp.people.get(sub), sub, ...extra, ...(idp.next ?? {}) };
  idp.next = null;
  for (const k of Object.keys(p)) if (p[k] === undefined) delete p[k];
  return jwt(p);
}
function issue(sub, nonce) {
  const r = b64u(randomBytes(24));
  idp.refresh.set(r, sub);
  return { access_token: 'at', token_type: 'Bearer', id_token: idToken(sub, nonce ? { nonce } : {}), refresh_token: r };
}
const idpServer = http.createServer(async (req, res) => {
  const url = new URL(req.url, idp.issuer);
  const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  let body = '';
  for await (const c of req) body += c;
  const form = new URLSearchParams(body);
  switch (url.pathname) {
    case '/.well-known/openid-configuration':
      return send(200, {
        issuer: idp.issuer, authorization_endpoint: `${idp.issuer}/oauth2/authorize`, token_endpoint: `${idp.issuer}/oauth2/token`, jwks_uri: `${idp.issuer}/oauth2/jwks.json`,
        end_session_endpoint: `${idp.issuer}/oauth2/logout`, revocation_endpoint: `${idp.issuer}/oauth2/revoke`,
      });
    case '/oauth2/jwks.json': return send(200, { keys: [jwkOf(idpKey, 'k1')] });
    case '/oauth2/token': {
      idp.calls.token++;
      if (idp.answer) { const a = idp.answer; idp.answer = null; return send(a.status, a.body); }
      if (form.get('grant_type') === 'authorization_code') {
        const c = idp.codes.get(form.get('code'));
        idp.codes.delete(form.get('code'));
        if (!c || sha(form.get('code_verifier') ?? '') !== c.challenge) return send(400, { error: 'invalid_grant' });
        return send(200, issue(c.sub, c.nonce));
      }
      const sub = idp.refresh.get(form.get('refresh_token'));
      idp.refresh.delete(form.get('refresh_token'));
      return sub ? send(200, issue(sub)) : send(400, { error: 'invalid_grant' });
    }
    case '/oauth2/revoke': idp.revoked.push(form.get('token')); return send(200, {});
    default: return send(404, {});
  }
});

// ---------- the portal: sso + accounts + admin + access, with a client whose calls a test can replace ----------
let P; let S; let base;
const hooks = {}; // e.g. hooks.token = async () => { throw ... }
const newPeople = [];
const sso = createSsoModule({
  status: 'active', audience: 'member', roles: ['member'],
  onNewPerson: async (_S, u) => { newPeople.push(u.email); },
  client: (cfg) => { const real = idpClient(cfg); return new Proxy(real, { get: (t, k) => hooks[k] ?? t[k] }); },
});
const env = (extra = {}) => ({
  SSO: 'on', SSO_ISSUER: idp.issuer, SSO_PORTAL: 'licenses', SSO_CLIENT_ID: CLIENT, SSO_CLIENT_SECRET: SECRET, SSO_KEY: KEY.toString('hex'),
  SSO_BREAKGLASS_EMAIL: `Glass${D}`, SSO_NOTIFY_EMAIL: `owner${D}`, ...extra,
});

before(async () => {
  await new Promise((r) => idpServer.listen(0, '127.0.0.1', r));
  idp.issuer = `http://127.0.0.1:${idpServer.address().port}`;
  P = await startPortal({
    modules: [sso, createAccountsModule({ approval: false, audience: 'member', roles: ['member'], askCompany: false, extraRoles: [{ code: 'member', name: 'Member', audience: 'member', grants: {} }] }), adminModule, accessModule],
    config: { sso: ssoConfigFromEnv(env(), 'ignored'), site: { id: 'licenses', name: 'Licenses test', label: 'Licenses', cookie: 'ooa_sw' } },
    cookie: 'ooa_sw',
  });
  S = P.S; base = P.base;
  const glass = await P.db.insert('users', { email: `glass${D}`, name: 'Glass', password_hash: await hashPassword(PW), status: 'active', audience: 'staff', email_verified: 1, created_at: now() });
  await grantRoles(P.db, glass, ['admin']);
});
after(async () => { await P?.close(); idpServer.close(); });

/** The whole sign-in on the fake .com. `edit` changes the callback address; returns the browser and the callback answer. */
async function signIn(sub, claims, { b = P.browser(), next = '/me', asStaff = false, edit } = {}) {
  if (claims) idp.people.set(sub, claims);
  const start = await b.go(`/sso/start?next=${encodeURIComponent(next)}${asStaff ? '&as=staff' : ''}`);
  assert.equal(start.status, 303, `start: ${start.text.slice(0, 200)}`);
  const q = new URL(start.location).searchParams;
  const code = b64u(randomBytes(12));
  idp.codes.set(code, { sub, challenge: q.get('code_challenge'), nonce: q.get('nonce') });
  const cb = new URL(q.get('redirect_uri'));
  cb.searchParams.set('code', code); cb.searchParams.set('state', q.get('state')); cb.searchParams.set('iss', idp.issuer);
  if (edit) await edit(cb.searchParams);
  return { b, q, done: await b.go(cb.pathname + cb.search) };
}
const person = (email, extra = {}) => ({ email, name: email.split('@')[0], ooa_portals: [{ portal: 'licenses', role: 'member' }], ...extra });
const adminOnCom = (email, extra = {}) => person(email, { ooa_portals: [{ portal: 'licenses', role: 'admin' }], ...extra });
const userBy = (email) => P.db.get('SELECT * FROM users WHERE email = ?', [email]);
const audits = async (action) => (await P.db.get('SELECT COUNT(*) AS n FROM audit_log WHERE action = ?', [action])).n;
const makeDue = (sub) => P.db.run('UPDATE sso_sessions SET next_check_at = ? WHERE sub = ?', [now(new Date(Date.now() - 1000)), sub]);
const csrfOf = (text) => text.match(/name="_csrf" value="([^"]+)"/)?.[1];
async function withCfg(change, fn) {
  const was = { ...S.config.sso };
  Object.assign(S.config.sso, change);
  try { return await fn(); } finally { Object.assign(S.config.sso, was); }
}
async function withHook(name, fn, body) {
  hooks[name] = fn;
  try { return await body(); } finally { delete hooks[name]; }
}
const unreachable = () => { const e = new Error('cannot reach'); e.unreachable = true; throw e; };

// ================= the settings =================

test('settings: every switch is off unless it says on, in any case', () => {
  const off = ssoConfigFromEnv({}, 'store');
  assert.deepEqual([off.enabled, off.privateSite, off.staffOnlyAdmin, off.portalOpen], [false, false, false, false]);
  assert.equal(off.key, null, 'nothing is checked while SSO is off');
  const on = ssoConfigFromEnv(env({ SSO: 'ON', SSO_PRIVATE: 'On', SSO_STAFF_ONLY_ADMIN: 'on', SSO_OPEN: 'on' }), 'store');
  assert.deepEqual([on.enabled, on.privateSite, on.staffOnlyAdmin, on.portalOpen], [true, true, true, true]);
  const yes = ssoConfigFromEnv(env({ SSO_PRIVATE: 'yes', SSO_STAFF_ONLY_ADMIN: '1', SSO_OPEN: 'true' }), 'store');
  assert.deepEqual([yes.privateSite, yes.staffOnlyAdmin, yes.portalOpen], [false, false, false], 'only the word on switches on');
  assert.equal(ssoConfigFromEnv({ SSO: 'yes' }, 'store').enabled, false);
});

test('settings: portal key, issuer, key format, break-glass and notify addresses', () => {
  const c = ssoConfigFromEnv(env({ SSO_ISSUER: `${idp.issuer}//`, SSO_PORTAL: '' }), 'store');
  assert.equal(c.portal, 'store', 'the portal key comes from the app when SSO_PORTAL is empty');
  assert.equal(c.issuer, idp.issuer, 'trailing slashes go');
  assert.equal(c.breakglassEmail, `glass${D}`, 'lower case');
  assert.equal(c.notifyEmail, `owner${D}`);
  assert.equal(ssoConfigFromEnv(env({ SSO_NOTIFY_EMAIL: '' }), 'store').notifyEmail, `glass${D}`, 'notify falls back to the break-glass address');
  assert.equal(ssoConfigFromEnv(env({ SSO_KEY: KEY.toString('base64') }), 'store').key.equals(KEY), true, 'base64 key');
  assert.equal(ssoConfigFromEnv(env(), 'store').key.equals(KEY), true, 'hex key');
  assert.throws(() => ssoConfigFromEnv(env({ SSO_PORTAL: 'Bad-Key' }), 'x'), /SSO_PORTAL/);
  assert.throws(() => ssoConfigFromEnv(env({ SSO_ISSUER: 'https://idp.test/path' }), 'store'), /SSO_ISSUER/);
  assert.throws(() => ssoConfigFromEnv(env({ SSO_ISSUER: 'ftp://idp.test' }), 'store'), /SSO_ISSUER/);
  assert.throws(() => ssoConfigFromEnv(env({ SSO_KEY: '' }), 'store'), /SSO_KEY/);
});

test('sealing: anything that is not a whole v1 seal opens to nothing', () => {
  for (const bad of [null, undefined, '', 'v1', 'v2.a.b.c', 'v1.a.b', 'v1.!!.??.**']) assert.equal(unseal(KEY, bad), null, String(bad));
  const s = seal(KEY, 'x');
  assert.notEqual(seal(KEY, 'x'), s, 'a new IV each time');
  assert.equal(unseal(KEY, s), 'x');
});

test('staff claims need both ooa_staff true and acr mfa; the portal role is admin, member or none', () => {
  assert.equal(isStaffClaims({ ooa_staff: true, acr: 'mfa' }), true);
  for (const c of [{ ooa_staff: true, acr: '1' }, { ooa_staff: 'true', acr: 'mfa' }, { acr: 'mfa' }, null, undefined]) assert.equal(isStaffClaims(c), false, JSON.stringify(c));
  assert.equal(portalRole({ ooa_portals: [{ portal: 'licenses', role: 'viewer' }] }, 'licenses'), 'member', 'any other role is member');
  assert.equal(portalRole({ ooa_portals: 'licenses' }, 'licenses'), null);
  assert.equal(portalRole({ ooa_portals: [null, { portal: 'licenses', role: 'admin' }] }, 'licenses'), 'admin');
  assert.equal(portalRole(undefined, 'licenses'), null);
});

// ================= the .com client =================

/** A fake fetch: answers by path; counts calls. */
function fakeFetch(routes) {
  const calls = [];
  const f = async (url, opts) => {
    const u = new URL(url);
    calls.push(`${opts?.method ?? 'GET'} ${u.pathname}`);
    const r = routes[u.pathname];
    if (!r) throw new Error('connection refused');
    const v = typeof r === 'function' ? await r(opts) : r;
    return { status: v.status ?? 200, json: async () => { if (v.raw) throw new SyntaxError('not json'); return v.body; } };
  };
  f.calls = calls;
  return f;
}
const ISS = 'https://idp.example';
const disc = { status: 200, body: { issuer: ISS, jwks_uri: `${ISS}/jwks`, authorization_endpoint: `${ISS}/authorize`, token_endpoint: `${ISS}/token`, revocation_endpoint: `${ISS}/revoke`, end_session_endpoint: `${ISS}/logout` } };
const cfgC = { issuer: ISS, clientId: 'c id', clientSecret: 's:x' };

test('.com client: network trouble and 5xx answers are "unreachable"; a wrong discovery is refused', async () => {
  const down = idpClient(cfgC, { fetchImpl: fakeFetch({}) });
  await assert.rejects(down.discovery(), (e) => e.unreachable === true && /cannot reach idp\.example/.test(e.message));
  const five = idpClient(cfgC, { fetchImpl: fakeFetch({ '/.well-known/openid-configuration': { status: 502 } }) });
  await assert.rejects(five.discovery(), (e) => e.unreachable === true && /answered 502/.test(e.message));
  const wrongIss = idpClient(cfgC, { fetchImpl: fakeFetch({ '/.well-known/openid-configuration': { body: { ...disc.body, issuer: 'https://evil' } } }) });
  await assert.rejects(wrongIss.discovery(), /discovery: wrong answer/);
  const missing = idpClient(cfgC, { fetchImpl: fakeFetch({ '/.well-known/openid-configuration': { status: 404, raw: true } }) });
  await assert.rejects(missing.discovery(), (e) => e.unreachable === false);
});

test('.com client: discovery is kept for an hour; URLs carry their values; revoke never throws', async () => {
  const f = fakeFetch({ '/.well-known/openid-configuration': disc, '/token': (o) => ({ body: { got: o.headers.authorization, body: o.body } }) });
  const c = idpClient(cfgC, { fetchImpl: f });
  await c.discovery(); await c.discovery();
  assert.equal(f.calls.filter((x) => x.endsWith('openid-configuration')).length, 1);
  const az = new URL(await c.authorizeUrl({ client_id: 'c id', state: 's 1' }));
  assert.equal(az.searchParams.get('state'), 's 1');
  const lo = new URL(await c.logoutUrl({ id_token_hint: 'h', client_id: '', post_logout_redirect_uri: 'https://p/x' }));
  assert.equal(lo.searchParams.has('client_id'), false, 'empty values are left out');
  const t = await c.token({ grant_type: 'refresh_token' });
  assert.equal(t.body.got, `Basic ${Buffer.from('c%20id:s%3Ax').toString('base64')}`, 'client id and secret are URL-encoded');
  await c.revoke('rt'); // no /revoke route: the fetch fails, revoke stays quiet
});

test('.com client: a token answer that is not JSON gives an empty body', async () => {
  const c = idpClient(cfgC, { fetchImpl: fakeFetch({ '/.well-known/openid-configuration': disc, '/token': { status: 400, raw: true } }) });
  assert.deepEqual(await c.token({}), { status: 400, body: null });
});

test('.com client: only ES256 tokens signed by a published P-256 key pass; unknown keys are fetched again at most every 30 seconds', async () => {
  let keys = [jwkOf(idpKey, 'k1')];
  const f = fakeFetch({ '/.well-known/openid-configuration': disc, '/jwks': () => ({ body: { keys } }) });
  const c = idpClient(cfgC, { fetchImpl: f });
  const p = { sub: 's' };
  assert.deepEqual((await c.verifyJwt(jwt(p))).payload, p);
  for (const bad of [null, 42, 'x'.repeat(8001), 'a.b', 'a.b.c.d', '!!.!!.!!', `${b64u('{}')}.${b64u('{}')}.x`]) assert.equal(await c.verifyJwt(bad), null, String(bad).slice(0, 20));
  assert.equal(await c.verifyJwt(jwt(p, { alg: 'HS256' })), null, 'other algorithms');
  assert.equal(await c.verifyJwt(jwt(p, { kid: 7 })), null, 'kid must be text');
  assert.equal(await c.verifyJwt(jwt(p, { key: otherKey.privateKey })), null, 'wrong signature');
  const tampered = jwt(p).split('.'); tampered[1] = b64u(JSON.stringify({ sub: 'admin' }));
  assert.equal(await c.verifyJwt(tampered.join('.')), null, 'changed payload');
  const before = f.calls.filter((x) => x.endsWith('/jwks')).length;
  assert.equal(await c.verifyJwt(jwt(p, { kid: 'k2', key: otherKey.privateKey })), null, 'unknown kid');
  assert.equal(f.calls.filter((x) => x.endsWith('/jwks')).length, before, 'keys fetched less than 30 seconds ago are not fetched again');
  // a key of another type with the right kid
  keys = [{ kty: 'RSA', kid: 'k3' }];
  const c2 = idpClient(cfgC, { fetchImpl: f });
  assert.equal(await c2.verifyJwt(jwt(p, { kid: 'k3' })), null);
  // a broken key set
  const c3 = idpClient(cfgC, { fetchImpl: fakeFetch({ '/.well-known/openid-configuration': disc, '/jwks': { body: { keys: 'none' } } }) });
  await assert.rejects(c3.verifyJwt(jwt(p)), (e) => e.unreachable === true);
  // a key whose numbers are wrong
  const c4 = idpClient(cfgC, { fetchImpl: fakeFetch({ '/.well-known/openid-configuration': disc, '/jwks': { body: { keys: [{ kty: 'EC', crv: 'P-256', kid: 'k1', x: 'AA', y: 'AA' }] } } }) });
  assert.equal(await c4.verifyJwt(jwt(p)), null);
});

test('.com client: a new key published since the last fetch is found by fetching the keys again', async () => {
  let keys = [jwkOf(idpKey, 'k1')];
  const f = fakeFetch({ '/.well-known/openid-configuration': disc, '/jwks': () => ({ body: { keys } }) });
  const c = idpClient(cfgC, { fetchImpl: f });
  assert.ok(await c.verifyJwt(jwt({ a: 1 })));
  keys = [jwkOf(idpKey, 'k1'), jwkOf(otherKey, 'k2')];
  const realNow = Date.now;
  Date.now = () => realNow() + 31000; // the 30-second pause has passed
  try { assert.ok(await c.verifyJwt(jwt({ a: 2 }, { kid: 'k2', key: otherKey.privateKey }))); } finally { Date.now = realNow; }
});

// ================= the ID-token check =================

test('ID token check: each wrong claim is named; a good one gives the claims', async () => {
  const cfg = { issuer: ISS, clientId: 'cid' };
  const t = sec();
  const good = { iss: ISS, aud: 'cid', exp: t + 60, iat: t, sub: 's1', nonce: 'n', email: `a${D}`, email_verified: true };
  const check = (p, o) => checkIdToken({ verifyJwt: async () => (p ? { payload: p } : null) }, cfg, 'jwt', o);
  assert.deepEqual((await check(good, { nonce: 'n', sub: 's1' })).claims, good);
  assert.ok((await check({ ...good, aud: ['x', 'cid'] })).claims, 'audience in a list');
  assert.ok((await check({ ...good, exp: t - 60 })).claims, 'two minutes of clock difference are allowed');
  const cases = [
    [null, {}, 'signature'],
    [{ ...good, iss: 'https://evil' }, {}, 'issuer'],
    [{ ...good, aud: 'other' }, {}, 'audience'],
    [{ ...good, aud: ['other'] }, {}, 'audience'],
    [{ ...good, exp: t - 600 }, {}, 'time'],
    [{ ...good, exp: String(t + 60) }, {}, 'time'],
    [{ ...good, iat: t + 600 }, {}, 'time'],
    [{ ...good, iat: undefined }, {}, 'time'],
    [good, { nonce: 'other' }, 'nonce'],
    [{ ...good, sub: '' }, {}, 'sub'],
    [{ ...good, sub: 'x'.repeat(101) }, {}, 'sub'],
    [good, { sub: 's2' }, 'sub_changed'],
    [{ ...good, email_verified: 'true' }, {}, 'email'],
    [{ ...good, email: 'no-at-sign' }, {}, 'email'],
  ];
  for (const [p, o, problem] of cases) assert.equal((await check(p, o)).problem, problem, `${problem}: ${JSON.stringify(p)?.slice(0, 80)}`);
});

// ================= SSO off =================

test('SSO off: the portal keeps its own password sign-in; no single sign-on pages or panel', async () => {
  const off = await startPortal({ modules: [createSsoModule(), createAccountsModule({ approval: false, askCompany: false })], config: { sso: ssoConfigFromEnv({}, 'store') } });
  try {
    const b = off.browser();
    const signin = await b.go('/signin');
    assert.equal(signin.status, 200);
    assert.match(signin.text, /name="password"/, 'the password form');
    assert.equal((await b.go('/sso/start')).status, 404);
    assert.equal((await b.go('/local-signin')).status, 404);
    assert.equal(createSsoModule().profilePanels({ S: off.S }), null);
  } finally { await off.close(); }
});

// ================= signing in =================

test('the sign-in page: signed in goes straight on; an ended session explains why; POST goes back to GET', async () => {
  const { b } = await signIn('sub-p1', person(`p1${D}`));
  assert.equal((await b.go('/signin?next=/admin/x')).location, '/admin/x');
  assert.equal((await b.go('/signin?next=//evil.test')).location, '/', 'never another site');
  const out = P.browser();
  const ended = await out.go('/signin?ended=access&next=/me');
  assert.equal(ended.status, 200);
  assert.match(ended.text, /access to this portal was removed/);
  assert.match(ended.text, /\/sso\/start\?next=%2Fme/);
  assert.equal((await out.go('/signin?ended=made-up')).status, 303, 'an unknown reason just starts the sign-in');
  const form = await out.go('/local-signin'); // a page of the same session with a form value
  const post = await out.go('/signin', { method: 'POST', form: { _csrf: csrfOf(form.text) } });
  assert.equal(post.location, '/signin');
  const staff = await out.go('/signin?as=staff&next=/admin');
  assert.equal(staff.location, '/sso/start?next=%2Fadmin&as=staff', 'employee sign-in is passed on');
});

test('the sign-in start: .com down gives a clear 503; too many starts from one address are slowed down', async () => {
  await withHook('authorizeUrl', async () => unreachable(), async () => {
    const r = await P.browser().go('/sso/start');
    assert.equal(r.status, 503);
    assert.match(r.text, /cannot be reached/);
  });
  const b = P.browser('10.77.0.1');
  let last;
  for (let i = 0; i < 61; i++) last = await b.go('/sso/start');
  assert.equal(last.status, 429);
  assert.match(last.text, /Too many sign-in attempts/);
  assert.equal((await P.browser('10.77.0.2').go('/sso/start')).status, 303, 'another address is not slowed down');
});

test('the answer from .com: cancelled, failed, no code, wrong window, too late, wrong issuer: nobody is signed in', async () => {
  const failedBefore = await audits('sso.signin_failed');
  const cancelled = await signIn('sub-c1', person(`c1${D}`), { edit: (p) => { p.delete('code'); p.set('error', 'access_denied'); } });
  assert.equal(cancelled.done.status, 400);
  assert.match(cancelled.done.text, /was cancelled/);
  const failed = await signIn('sub-c1', null, { edit: (p) => { p.delete('code'); p.set('error', 'server_error'); } });
  assert.match(failed.done.text, /did not finish the sign-in/);
  assert.equal(await audits('sso.signin_failed'), failedBefore + 2, 'both are logged');
  const noCode = await signIn('sub-c1', null, { edit: (p) => p.delete('code') });
  assert.match(noCode.done.text, /had no sign-in code/);
  const otherWindow = await signIn('sub-c1', null, { edit: () => {} , b: P.browser() });
  assert.equal(otherWindow.done.status, 303, 'the same window works');
  // started in one browser, finished in another
  const s1 = P.browser();
  const start = await s1.go('/sso/start');
  const q = new URL(start.location).searchParams;
  const elsewhere = await P.browser().go(`/sso/callback?state=${q.get('state')}&code=x`);
  assert.equal(elsewhere.status, 400);
  assert.match(elsewhere.text, /took too long or was started in another window/);
  // too late: more than 15 minutes
  const late = await signIn('sub-c1', null, { edit: () => P.db.run('UPDATE sso_logins SET created_at = ?', [now(new Date(Date.now() - 16 * 60000))]) });
  assert.equal(late.done.status, 400);
  assert.match(late.done.text, /took too long/);
  assert.equal(await userBy(`c1${D}`).then((u) => u?.email), `c1${D}`, 'only the one good sign-in made the person');
});

test('token exchange: .com unreachable (503), refused, or without a lasting token: nobody is signed in', async () => {
  await withHook('token', async () => unreachable(), async () => {
    const r = await signIn('sub-t1', person(`t1${D}`));
    assert.equal(r.done.status, 503);
  });
  idp.answer = { status: 400, body: { error: 'invalid_grant' } };
  assert.match((await signIn('sub-t1', null)).done.text, /did not accept the sign-in/);
  idp.answer = { status: 200, body: { access_token: 'x' } };
  assert.match((await signIn('sub-t1', null)).done.text, /did not accept the sign-in/, 'no ID token');
  // a good ID token but no refresh token
  const s = P.browser();
  const start = await s.go('/sso/start');
  const q = new URL(start.location).searchParams;
  idp.answer = { status: 200, body: { id_token: idToken('sub-t1', { nonce: q.get('nonce') }) } };
  const r = await s.go(`/sso/callback?state=${q.get('state')}&code=any`);
  assert.equal(r.status, 400);
  assert.match(r.text, /did not allow a lasting sign-in/);
  assert.equal(await userBy(`t1${D}`), undefined);
});

test('ID tokens that are expired, for another sub or with an unconfirmed e-mail are refused', async () => {
  for (const [next, email] of [[{ exp: sec() - 3600, iat: sec() - 4000 }, `e1${D}`], [{ email_verified: false }, `e2${D}`], [{ sub: '' }, `e3${D}`]]) {
    idp.next = next;
    const { done } = await signIn(`sub-${email}`, person(email));
    assert.equal(done.status, 400, JSON.stringify(next));
    assert.match(done.text, /could not be checked/);
    assert.equal(await userBy(email), undefined);
  }
});

test('first sign-in: a new person gets language, company and the hook; an unconfirmed local account is confirmed', async () => {
  const { done } = await signIn('sub-n1', person(`n1${D}`, { locale: 'de-DE', ooa_partner_org: { name: 'Partner Co' } }));
  assert.equal(done.status, 303);
  const u = await userBy(`n1${D}`);
  assert.deepEqual([u.locale, u.requested_company, u.email_verified], ['de', 'Partner Co', 1]);
  assert.ok(newPeople.includes(`n1${D}`), 'onNewPerson ran');
  await signIn('sub-n2', person(`n2${D}`, { locale: 'not a locale', ooa_company: 'Own Co' }));
  const u2 = await userBy(`n2${D}`);
  assert.deepEqual([u2.locale, u2.requested_company], ['en', 'Own Co']);
  await signIn('sub-n3', person(`n3${D}`, { name: '' }));
  assert.equal((await userBy(`n3${D}`)).name, `n3${D}`, 'no name: the e-mail address');
  // an unconfirmed local person is linked and confirmed, without a new hook call
  await P.db.insert('users', { email: `n4${D}`, name: 'N4', status: 'active', audience: 'member', email_verified: 0, created_at: now() });
  const count = newPeople.length;
  await signIn('sub-n4', person(`N4${D}`));
  assert.equal(Number((await userBy(`n4${D}`)).email_verified), 1);
  assert.equal(newPeople.length, count);
  const row = await P.db.get("SELECT sid, acr, staff FROM sso_sessions WHERE sub = 'sub-n4'");
  assert.deepEqual([row.sid, row.acr, Number(row.staff)], ['sid-sub-n4', '1', 0]);
});

test('a waiting person goes to the waiting page; a switched-off person is turned away', async () => {
  await P.db.insert('users', { email: `wait${D}`, name: 'Wait', status: 'pending', audience: 'member', email_verified: 1, created_at: now() });
  assert.equal((await signIn('sub-wait', person(`wait${D}`))).done.location, '/waiting');
  await P.db.insert('users', { email: `off${D}`, name: 'Off', status: 'disabled', audience: 'member', email_verified: 1, created_at: now() });
  const off = await signIn('sub-off', person(`off${D}`));
  assert.equal(off.done.status, 403);
  assert.match(off.done.text, /switched off/);
  assert.equal((await off.b.go('/me')).status, 303, 'not signed in');
});

test('no access: the "Ask for access" page sends the request with a reason to .com, for this portal', async () => {
  const before = idp.revoked.length;
  const { b, done } = await signIn('sub-na', { email: `na${D}`, name: 'Nadia', ooa_portals: [{ portal: 'store', role: 'admin' }] });
  assert.equal(done.status, 403);
  assert.match(done.text, /You don(&#39;|')t have access to Licenses yet/);
  assert.match(done.text, new RegExp(`action="${idp.issuer}/account/portals"`));
  assert.match(done.text, /name="request" value="licenses"/);
  assert.match(done.text, /<textarea name="note" rows="3" maxlength="500" required>/);
  assert.equal(idp.revoked.length, before + 1, 'the refresh token is given back');
  assert.equal((await b.go('/me')).status, 303);
});

// ================= the open, private and staff switches =================

test('SSO_PRIVATE with SSO_OPEN off asks people to request access after registering; with SSO_OPEN on it does not', async () => {
  await withCfg({ privateSite: true, portalOpen: false }, async () => {
    const r = await P.browser().go('/');
    assert.match(r.text, /After registering, ask for access to Licenses/);
    assert.match(r.text, /\/signup\?continue=.*&amp;portal=licenses|\/signup\?continue=.*&portal=licenses/);
    assert.match(r.text, /as=staff/, 'an employee sign-in button');
  });
  await withCfg({ privateSite: true, portalOpen: true }, async () => {
    const r = await P.browser().go('/');
    assert.doesNotMatch(r.text, /ask for access/);
  });
  await withCfg({ privateSite: false }, async () => {
    const r = await P.browser().go('/robots.txt');
    assert.doesNotMatch(r.text, /Disallow: \/\n/, 'a public portal does not hide itself');
  });
});

test('SSO_PRIVATE on: a sign-in that ended shows the wall with the reason; staff and API addresses stay reachable', async () => {
  await withCfg({ privateSite: true }, async () => {
    const r = await P.browser().go('/signin?ended=unreachable');
    assert.equal(r.status, 200);
    assert.match(r.text, /Sign in to Licenses/);
    assert.match(r.text, /could not be reached for an hour/);
    const api = await fetch(`${base}/api/nothing`);
    assert.equal(api.status, 404, 'the API answers for itself, not the wall');
    assert.equal(api.headers.get('x-robots-tag'), 'noindex, nofollow');
  });
});

test('SSO_STAFF_ONLY_ADMIN off: a customer admin opens the staff screens; a member does not', async () => {
  const adm = await signIn('sub-ca1', adminOnCom(`ca1${D}`));
  for (const path of ['/admin', '/admin/access', '/admin/permissions']) assert.equal((await adm.b.go(path)).status, 200, path);
  const mem = await signIn('sub-cm1', person(`cm1${D}`));
  assert.equal((await mem.b.go('/admin/access')).status, 403);
  assert.match((await P.browser().go('/admin/access')).location, /^\/signin/, 'signed out: to sign-in');
});

test('SSO_STAFF_ONLY_ADMIN on: customer admins are refused and logged; employee admins and break-glass get in', async () => {
  const cust = await signIn('sub-ca2', adminOnCom(`ca2${D}`));
  const emp = await signIn('sub-ea2', adminOnCom(`ea2${D}`, { ooa_staff: true, acr: 'mfa' }), { asStaff: true });
  const empMember = await signIn('sub-em2', person(`em2${D}`, { ooa_staff: true, acr: 'mfa' }), { asStaff: true });
  const g = P.browser();
  const page = await g.go('/local-signin');
  assert.equal((await g.go('/local-signin', { method: 'POST', form: { _csrf: csrfOf(page.text), email: `glass${D}`, password: PW } })).location, '/admin');
  await withCfg({ staffOnlyAdmin: true }, async () => {
    const before = await audits('sso.staff_screen_refused');
    for (const path of ['/admin', '/admin/access', '/admin/permissions']) {
      const r = await cust.b.go(path);
      assert.equal(r.status, 403, path);
      assert.match(r.text, /Employee sign-in needed/);
      assert.match(r.text, new RegExp(`next=${encodeURIComponent(path).replace(/%/g, '%')}&amp;as=staff|next=${encodeURIComponent(path)}&as=staff`));
      assert.equal((await emp.b.go(path)).status, 200, `employee: ${path}`);
      assert.equal((await g.go(path)).status, 200, `break-glass: ${path}`);
    }
    assert.equal(await audits('sso.staff_screen_refused'), before + 3);
    const em = await empMember.b.go('/admin/access');
    assert.equal(em.status, 403, 'an employee without the permission is still refused');
    assert.doesNotMatch(em.text, /Employee sign-in needed/);
    assert.match((await P.browser().go('/admin')).location, /^\/signin/, 'signed out: to sign-in, not the employee page');
    assert.equal((await cust.b.go('/me')).status, 200, 'other pages stay open to the customer');
  });
});

test('staff sign-in: two steps without the staff flag is refused; a staff two-step sign-in as a customer still counts as staff', async () => {
  const before = await audits('sso.staff_refused');
  const r = await signIn('sub-s1', person(`s1${D}`, { acr: 'mfa' }), { asStaff: true });
  assert.equal(r.done.status, 403);
  assert.match(r.done.text, /not an employee account/);
  assert.match(r.done.text, /Customer or partner sign in/);
  assert.equal(await audits('sso.staff_refused'), before + 1);
  assert.equal(await userBy(`s1${D}`), undefined);
  await signIn('sub-s2', person(`s2${D}`, { ooa_staff: true, acr: 'mfa' }));
  assert.equal(Number((await P.db.get("SELECT staff FROM sso_sessions WHERE sub = 'sub-s2'")).staff), 1);
});

// ================= PERMISSIONS_FROM_COM =================

test('PERMISSIONS_FROM_COM: the permission table says where changes are made, in both positions', async () => {
  const { b } = await signIn('sub-pa', adminOnCom(`pa${D}`));
  const was = S.config.env;
  try {
    S.config.env = { PERMISSIONS_FROM_COM: 'on' };
    assert.match((await b.go('/admin/permissions')).text, /Kept on oneofficeautomation\.com/);
    S.config.env = { PERMISSIONS_FROM_COM: 'off' };
    assert.match((await b.go('/admin/permissions')).text, /Change a role under Setup/);
    S.config.env = {};
    const envWas = process.env.PERMISSIONS_FROM_COM;
    process.env.PERMISSIONS_FROM_COM = 'on';
    try { assert.match((await b.go('/admin/permissions')).text, /Kept on oneofficeautomation\.com/, 'the process environment counts too'); } finally {
      if (envWas === undefined) delete process.env.PERMISSIONS_FROM_COM; else process.env.PERMISSIONS_FROM_COM = envWas;
    }
  } finally { S.config.env = was; }
});

test('PERMISSIONS_FROM_COM on: a refused table download stops the job and changes nothing', async () => {
  const com = http.createServer((req, res) => { res.writeHead(req.method === 'PUT' ? 200 : 502); res.end('{}'); });
  await new Promise((r) => com.listen(0, '127.0.0.1', r));
  const job = accessModule.jobs[0];
  const S2 = { ...S, config: { ...S.config, env: { PERMISSIONS_FROM_COM: 'on' }, sso: { enabled: true, issuer: `http://127.0.0.1:${com.address().port}`, portal: 'licenses', clientId: 'a', clientSecret: 'b' } } };
  try { await assert.rejects(job.run(S2), /did not give the table \(502\)/); } finally { com.close(); }
});

// ================= the 15-minute check =================

test('the check: not due means no call; another request already refreshing is not repeated', async () => {
  const { b } = await signIn('sub-k1', person(`k1${D}`));
  const calls = idp.calls.token;
  assert.equal((await b.go('/me')).status, 200);
  assert.equal(idp.calls.token, calls, 'not due: .com is not asked');
  await makeDue('sub-k1');
  await P.db.run("UPDATE sso_sessions SET refreshing_until = ? WHERE sub = 'sub-k1'", [now(new Date(Date.now() + 20000))]);
  assert.equal((await b.go('/me')).status, 200);
  assert.equal(idp.calls.token, calls, 'someone else is refreshing');
  await P.db.run("UPDATE sso_sessions SET refreshing_until = NULL WHERE sub = 'sub-k1'");
  assert.equal((await b.go('/me')).status, 200);
  assert.equal(idp.calls.token, calls + 1, 'due: one refresh');
  const row = await P.db.get("SELECT next_check_at, refreshing_until FROM sso_sessions WHERE sub = 'sub-k1'");
  assert.equal(row.refreshing_until, null);
});

test('the check: a broken sealed token, a token for another sub, or a 5xx-free odd answer ends the session', async () => {
  const one = await signIn('sub-k2', person(`k2${D}`));
  await P.db.run("UPDATE sso_sessions SET refresh_sealed = 'v1.broken' WHERE sub = 'sub-k2'");
  await makeDue('sub-k2');
  assert.match((await one.b.go('/me')).location, /ended=session/);

  const two = await signIn('sub-k3', person(`k3${D}`));
  await makeDue('sub-k3');
  idp.next = { sub: 'someone-else' };
  assert.match((await two.b.go('/me')).location, /ended=ended/, 'sub changed');

  const three = await signIn('sub-k4', person(`k4${D}`));
  await makeDue('sub-k4');
  idp.answer = { status: 200, body: { id_token: 'x' } };
  assert.match((await three.b.go('/me')).location, /ended=ended/, 'no refresh token in the answer');
});

test('the check: a form sent after the session ended gets a 401 page, not a redirect', async () => {
  const { b } = await signIn('sub-k5', person(`k5${D}`));
  const me = await b.go('/me');
  await makeDue('sub-k5');
  idp.answer = { status: 400, body: { error: 'invalid_grant' } };
  const r = await b.go('/me', { method: 'POST', form: { _csrf: csrfOf(me.text), name: 'x' } });
  assert.equal(r.status, 401);
  assert.match(r.text, /Sign in/);
});

test('the check: an unexpected error is not hidden as "unreachable"', async () => {
  const { b } = await signIn('sub-k6', person(`k6${D}`));
  await makeDue('sub-k6');
  await withHook('token', async () => { throw new Error('bug'); }, async () => {
    assert.equal((await b.go('/me')).status, 500);
  });
});

test('the check: while .com is unreachable the first failure is logged once and the session goes on', async () => {
  const { b } = await signIn('sub-k7', person(`k7${D}`));
  await makeDue('sub-k7');
  const before = await audits('sso.idp_unreachable');
  await withHook('token', async () => unreachable(), async () => {
    assert.equal((await b.go('/me')).status, 200);
    await makeDue('sub-k7');
    assert.equal((await b.go('/me')).status, 200);
  });
  assert.equal(await audits('sso.idp_unreachable'), before + 1, 'logged once');
  await makeDue('sub-k7');
  assert.equal((await b.go('/me')).status, 200);
  assert.equal((await P.db.get("SELECT unreachable_since FROM sso_sessions WHERE sub = 'sub-k7'")).unreachable_since, null, 'cleared once .com answers');
});

// ================= signing out =================

test('sign-out: break-glass and plain sessions end here only; a broken .com sign-out still ends the session', async () => {
  const g = P.browser();
  const page = await g.go('/local-signin');
  await g.go('/local-signin', { method: 'POST', form: { _csrf: csrfOf(page.text), email: `glass${D}`, password: PW } });
  const me = await g.go('/me');
  assert.equal((await g.go('/signout', { method: 'POST', form: { _csrf: csrfOf(me.text) } })).location, '/signed-out');
  assert.match((await g.go('/me')).location, /^\/signin/);

  const anon = P.browser();
  const s = await anon.go('/local-signin');
  assert.equal((await anon.go('/signout', { method: 'POST', form: { _csrf: csrfOf(s.text) } })).location, '/signed-out', 'a session without a sign-in');

  const { b } = await signIn('sub-o1', person(`o1${D}`));
  const m = await b.go('/me');
  await withHook('logoutUrl', async () => unreachable(), async () => {
    assert.equal((await b.go('/signout', { method: 'POST', form: { _csrf: csrfOf(m.text) } })).location, '/signed-out');
  });
  assert.match((await b.go('/me')).location, /^\/signin/);
  assert.equal((await P.browser().go('/signed-out')).status, 200);
});

test('sign-out: a token that cannot be unsealed is not sent to .com, but the person still signs out there', async () => {
  const { b } = await signIn('sub-o2', person(`o2${D}`));
  const m = await b.go('/me');
  await P.db.run("UPDATE sso_sessions SET refresh_sealed = 'junk' WHERE sub = 'sub-o2'");
  const before = idp.revoked.length;
  const r = await b.go('/signout', { method: 'POST', form: { _csrf: csrfOf(m.text) } });
  assert.match(r.location, /\/oauth2\/logout/);
  assert.equal(idp.revoked.length, before);
});

// ================= back-channel sign-out =================

test('back-channel sign-out: bad issuer, times, jti or token type are refused; .com down is 503', async () => {
  const post = (body) => fetch(`${base}/api/sso/backchannel-logout`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString() });
  const lt = (extra) => jwt({ iss: idp.issuer, aud: CLIENT, iat: sec(), jti: b64u(randomBytes(9)), sid: 'x', events: { 'http://schemas.openid.net/event/backchannel-logout': {} }, ...extra });
  assert.equal((await fetch(`${base}/api/sso/backchannel-logout`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"logout_token":42}' })).status, 400, 'not text');
  assert.equal((await post({})).status, 400, 'missing');
  assert.equal((await post({ logout_token: lt({ iss: 'https://evil' }) })).status, 400);
  assert.equal((await post({ logout_token: lt({ aud: [CLIENT, 'x'] }) })).status, 200, 'audience in a list');
  assert.equal((await post({ logout_token: lt({ iat: sec() - 1000 }) })).status, 400, 'too old');
  assert.equal((await post({ logout_token: lt({ iat: sec() + 1000 }) })).status, 400, 'from the future');
  assert.equal((await post({ logout_token: lt({ iat: 'now' }) })).status, 400);
  assert.equal((await post({ logout_token: lt({ exp: sec() - 600 }) })).status, 400, 'expired');
  assert.equal((await post({ logout_token: lt({ jti: '' }) })).status, 400);
  assert.equal((await post({ logout_token: lt({ jti: 'x'.repeat(101) }) })).status, 400);
  assert.equal((await post({ logout_token: lt({ events: 'logout' }) })).status, 400);
  await withHook('verifyJwt', async () => unreachable(), async () => {
    const r = await post({ logout_token: lt({}) });
    assert.equal(r.status, 503);
    assert.equal((await r.json()).error, 'temporarily_unavailable');
  });
});

test('back-channel sign-out: a sid with a different sub ends nothing; the right pair ends the session', async () => {
  const post = (extra) => fetch(`${base}/api/sso/backchannel-logout`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ logout_token: jwt({ iss: idp.issuer, aud: CLIENT, iat: sec(), jti: b64u(randomBytes(9)), events: { 'http://schemas.openid.net/event/backchannel-logout': {} }, ...extra }) }).toString() });
  const { b } = await signIn('sub-bc2', person(`bc2${D}`));
  assert.equal((await post({ sid: 'sid-sub-bc2', sub: 'someone-else' })).status, 200);
  assert.equal((await b.go('/me')).status, 200, 'still signed in');
  assert.equal((await post({ sid: 'sid-sub-bc2', sub: 'sub-bc2', ooa_reason: 'admin_removed' })).status, 200);
  assert.match((await b.go('/me')).location, /^\/signin/);
  assert.match((await P.db.get("SELECT detail FROM audit_log WHERE action = 'sso.backchannel_logout' ORDER BY id DESC LIMIT 1")).detail, /admin_removed/);
});

// ================= break-glass and closed local pages =================

test('break-glass: not set up means no page; a non-admin, a wrong password or a lock keeps people out', async () => {
  await withCfg({ breakglassEmail: '' }, async () => {
    const b = P.browser();
    assert.equal((await b.go('/local-signin')).status, 404);
    const s = await b.go('/signed-out');
    assert.equal((await b.go('/local-signin', { method: 'POST', form: { _csrf: csrfOf(s.text) ?? 'x', email: `glass${D}`, password: PW } })).status, 403, 'the form check or 404');
  });
  const glass = await userBy(`glass${D}`);
  const tryIt = async (password, email = `glass${D}`) => {
    const b = P.browser();
    const p = await b.go('/local-signin');
    const r = await b.go('/local-signin', { method: 'POST', form: { _csrf: csrfOf(p.text), email, password } });
    return { r, next: r.location === '/local-signin' ? (await b.go('/local-signin')).text : '' };
  };
  const wrong = await tryIt('wrong-password-1');
  assert.match(wrong.next, /e-mail address or the password is wrong/);
  assert.equal(Number((await userBy(`glass${D}`)).failed_logins), 1);
  await P.db.update('users', glass.id, { locked_until: now(new Date(Date.now() + 600000)) });
  assert.match((await tryIt(PW)).next, /Too many wrong passwords/, 'locked: even the right password waits');
  await P.db.update('users', glass.id, { locked_until: null, failed_logins: 0 });
  // the break-glass address without the admin role
  const adminRole = await P.db.get("SELECT id FROM roles WHERE code = 'admin'");
  await P.db.run('DELETE FROM user_roles WHERE user_id = ? AND role_id = ?', [glass.id, adminRole.id]);
  try { assert.match((await tryIt(PW)).next, /password is wrong/); } finally { await grantRoles(P.db, glass.id, ['admin']); }
  // no notify address: signs in, no mail
  await withCfg({ notifyEmail: '' }, async () => {
    const mails = (await P.db.get("SELECT COUNT(*) AS n FROM mail_outbox WHERE template = 'sso.breakglass'")).n;
    assert.equal((await tryIt(PW)).r.location, '/admin');
    assert.equal((await P.db.get("SELECT COUNT(*) AS n FROM mail_outbox WHERE template = 'sso.breakglass'")).n, mails);
  });
});

test('break-glass: tries from one address are limited', async () => {
  const b = P.browser('10.78.0.1');
  const p = await b.go('/local-signin');
  let r;
  for (let i = 0; i < 61; i++) r = await b.go('/local-signin', { method: 'POST', form: { _csrf: csrfOf(p.text), email: `nobody${D}`, password: 'x' } });
  assert.match((await b.go('/local-signin')).text, /Too many tries/);
  assert.equal(r.location, '/local-signin');
});

test('local password pages are closed for posts too, and the password change points to .com', async () => {
  const { b } = await signIn('sub-l1', person(`l1${D}`));
  const me = await b.go('/me');
  assert.match(me.text, /Your sign-in/);
  assert.match(me.text, new RegExp(`${idp.issuer}/account`));
  for (const path of ['/reset', '/accept', '/verify', '/oauth/google', '/oauth/github/callback']) {
    assert.equal((await b.go(path)).status, 403, `GET ${path}`);
    assert.equal((await b.go(path, { method: 'POST', form: { _csrf: csrfOf(me.text) } })).status, 403, `POST ${path}`);
  }
  const pw = await b.go('/me/password', { method: 'POST', form: { _csrf: csrfOf(me.text), current: 'x', password: 'y' } });
  assert.equal(pw.location, '/me');
  assert.match((await b.go('/me')).text, /managed on oneofficeautomation\.com/);
});

// ================= the clean-up job =================

test('clean-up: old sign-in starts, old back-channel ids and sessions without a portal session go; fresh ones stay', async () => {
  const job = sso.jobs.find((j) => j.name === 'cleanup');
  const sess = await P.db.insert('sessions', { token_hash: uniq('h').padEnd(64, '0').slice(0, 64), csrf: 'c'.repeat(64), created_at: now(), last_seen_at: now(), expires_at: now(new Date(Date.now() + 86400000)) });
  const old = now(new Date(Date.now() - 2 * 86400000));
  await P.db.insert('sso_logins', { session_id: sess, state_hash: 'a'.repeat(64), nonce: 'n', verifier: 'v', created_at: old });
  await P.db.insert('sso_logins', { session_id: sess, state_hash: 'b'.repeat(64), nonce: 'n', verifier: 'v', created_at: now() });
  await P.db.insert('sso_seen', { jti: 'old-jti', at: old });
  await P.db.insert('sso_seen', { jti: 'new-jti', at: now() });
  await P.db.insert('sso_sessions', { session_id: 999999, kind: 'sso', created_at: now() });
  await P.db.insert('sso_sessions', { session_id: sess, kind: 'local', created_at: now() });
  await job.run(S);
  assert.equal(await P.db.get("SELECT id FROM sso_logins WHERE state_hash = ?", ['a'.repeat(64)]), undefined);
  assert.ok(await P.db.get("SELECT id FROM sso_logins WHERE state_hash = ?", ['b'.repeat(64)]));
  assert.equal(await P.db.get("SELECT id FROM sso_seen WHERE jti = 'old-jti'"), undefined);
  assert.ok(await P.db.get("SELECT id FROM sso_seen WHERE jti = 'new-jti'"));
  assert.equal(await P.db.get('SELECT id FROM sso_sessions WHERE session_id = 999999'), undefined);
  assert.ok(await P.db.get('SELECT id FROM sso_sessions WHERE session_id = ?', [sess]));
});

