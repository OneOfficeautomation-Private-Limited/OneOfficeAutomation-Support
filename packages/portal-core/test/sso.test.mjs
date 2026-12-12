// The single sign-on module against a fake oneofficeautomation.com (discovery, keys, authorize, token, revoke, logout),
// signing ES256 tokens the way the website does (identity contract v1).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { createDb, now } from '../src/db.mjs';
import { createApp } from '../src/app.mjs';
import { hashPassword } from '../src/auth.mjs';
import { createAccountsModule } from '../src/modules/accounts.mjs';
import { createSsoModule, ssoConfigFromEnv, seal, unseal, portalRole } from '../src/modules/sso.mjs';

const quiet = { info() {}, warn() {}, error(m) { if (!/job /.test(m)) console.error(m); } };
const b64u = (b) => Buffer.from(b).toString('base64url');
const sha = (s) => createHash('sha256').update(s).digest('base64url');
const PW = 'break-glass-pass-42';
const D = '@sso.test';

// ---------- the fake .com ----------
const idpKey = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const otherKey = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const KID = 'k1';
const jwt = (payload, { key = idpKey.privateKey, kid = KID, typ = 'JWT' } = {}) => {
  const h = b64u(JSON.stringify({ alg: 'ES256', typ, kid }));
  const b = b64u(JSON.stringify(payload));
  return `${h}.${b}.${b64u(sign('sha256', Buffer.from(`${h}.${b}`), { key, dsaEncoding: 'ieee-p1363' }))}`;
};
const sec = () => Math.floor(Date.now() / 1000);
const CLIENT = 'store-client';
const SECRET = 'store-secret-for-tests';
const idp = {
  people: new Map(), // sub -> claims (email, name, ooa_portals, ...)
  codes: new Map(), // code -> { sub, challenge, nonce, redirect }
  refresh: new Map(), // token -> sub
  down: false, // answer 503
  refreshAnswer: null, // force an answer for refresh_token: 'invalid_grant'
  tamper: null, // change the next ID token: 'aud' | 'nonce' | 'key'
  revoked: [],
  issuer: '',
};
function idToken(sub, extra = {}) {
  const t = sec();
  const p = { iss: idp.issuer, aud: CLIENT, iat: t, exp: t + 300, auth_time: t, sid: `sid-${sub}`, acr: '1', email_verified: true, ...idp.people.get(sub), sub, ...extra };
  const how = idp.tamper; idp.tamper = null;
  if (how === 'aud') p.aud = 'someone-else';
  if (how === 'nonce') p.nonce = 'wrong';
  if (how === 'iss') p.iss = 'https://evil.test';
  return jwt(p, how === 'key' ? { key: otherKey.privateKey } : {});
}
function issue(sub, nonce) {
  const r = b64u(randomBytes(24));
  idp.refresh.set(r, sub);
  return { access_token: 'at', token_type: 'Bearer', expires_in: 900, id_token: idToken(sub, nonce ? { nonce } : {}), refresh_token: r, scope: 'openid' };
}
const idpServer = http.createServer(async (req, res) => {
  const url = new URL(req.url, idp.issuer);
  const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (idp.down) return send(503, { error: 'down' });
  let body = '';
  for await (const c of req) body += c;
  const form = new URLSearchParams(body);
  const auth = String(req.headers.authorization ?? '');
  const clientOk = auth === `Basic ${Buffer.from(`${CLIENT}:${SECRET}`).toString('base64')}`;
  switch (url.pathname) {
    case '/.well-known/openid-configuration':
      return send(200, {
        issuer: idp.issuer, authorization_endpoint: `${idp.issuer}/oauth2/authorize`, token_endpoint: `${idp.issuer}/oauth2/token`, jwks_uri: `${idp.issuer}/oauth2/jwks.json`,
        end_session_endpoint: `${idp.issuer}/oauth2/logout`, revocation_endpoint: `${idp.issuer}/oauth2/revoke`,
      });
    case '/oauth2/jwks.json': {
      const j = idpKey.publicKey.export({ format: 'jwk' });
      return send(200, { keys: [{ kty: j.kty, crv: j.crv, x: j.x, y: j.y, kid: KID, use: 'sig', alg: 'ES256' }] });
    }
    case '/oauth2/token': {
      if (!clientOk) return send(401, { error: 'invalid_client' });
      if (form.get('grant_type') === 'authorization_code') {
        const c = idp.codes.get(form.get('code'));
        idp.codes.delete(form.get('code'));
        if (!c || c.redirect !== form.get('redirect_uri') || sha(form.get('code_verifier') ?? '') !== c.challenge) return send(400, { error: 'invalid_grant' });
        return send(200, issue(c.sub, c.nonce));
      }
      if (form.get('grant_type') === 'refresh_token') {
        const sub = idp.refresh.get(form.get('refresh_token'));
        idp.refresh.delete(form.get('refresh_token'));
        if (!sub || idp.refreshAnswer === 'invalid_grant') return send(400, { error: 'invalid_grant' });
        return send(200, issue(sub));
      }
      return send(400, { error: 'unsupported_grant_type' });
    }
    case '/oauth2/revoke':
      if (clientOk) { idp.revoked.push(form.get('token')); idp.refresh.delete(form.get('token')); }
      return send(200, {});
    default:
      return send(404, { error: 'not_found' });
  }
});

// ---------- the portal ----------
let db; let S; let server; let base;
const cfgFor = (issuer) => ssoConfigFromEnv({
  SSO: 'on', SSO_ISSUER: issuer, SSO_CLIENT_ID: CLIENT, SSO_CLIENT_SECRET: SECRET, SSO_KEY: randomBytes(32).toString('hex'),
  SSO_BREAKGLASS_EMAIL: `glass${D}`, SSO_NOTIFY_EMAIL: `owner${D}`,
}, 'store');

before(async () => {
  await new Promise((r) => idpServer.listen(0, '127.0.0.1', r));
  idp.issuer = `http://127.0.0.1:${idpServer.address().port}`;
  db = await createDb(process.env.TEST_DB === 'mysql'
    ? { dialect: 'mysql', host: process.env.DB_HOST ?? '127.0.0.1', port: Number(process.env.DB_PORT ?? 3306), user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME }
    : { dialect: 'sqlite' });
  const accounts = createAccountsModule({ approval: false, audience: 'member', roles: ['member'], askCompany: false, extraRoles: [{ code: 'member', name: 'Member', audience: 'member', grants: {} }] });
  const sso = createSsoModule({ status: 'active', audience: 'member', roles: ['member'] });
  // the port is known only once listening: start on a free port, then point baseUrl at it
  const probe = http.createServer(); await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const port = probe.address().port; await new Promise((r) => probe.close(r));
  base = `http://127.0.0.1:${port}`;
  const config = { site: { id: 'store', name: 'Test store', cookie: 'ooa_t' }, baseUrl: base, dataDir: '.', sso: cfgFor(idp.issuer) };
  const made = await createApp({ db, config, modules: [sso, accounts], log: quiet });
  S = made.S;
  server = made.app.listen(port, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  // the break-glass admin and an existing local member
  const glass = await db.insert('users', { email: `glass${D}`, name: 'Glass', password_hash: await hashPassword(PW), status: 'active', audience: 'staff', email_verified: 1, created_at: now() });
  const admin = await db.get("SELECT id FROM roles WHERE code = 'admin'");
  await db.insert('user_roles', { user_id: glass, role_id: admin.id });
  await db.insert('users', { email: `old${D}`, name: 'Old Member', password_hash: await hashPassword(PW), status: 'active', audience: 'member', email_verified: 1, created_at: now() });
});
after(async () => { server?.close(); idpServer.close(); await db?.close(); });

/** A browser: keeps the portal cookie, never follows redirects. */
function browser() {
  let cookie = '';
  const go = async (path, { method = 'GET', form } = {}) => {
    const res = await fetch(path.startsWith('http') ? path : `${base}${path}`, {
      method, redirect: 'manual', headers: { cookie, ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) }, body: form ? new URLSearchParams(form).toString() : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) { const m = set.match(/ooa_t=([^;]*)/); if (m) cookie = m[1] ? `ooa_t=${m[1]}` : ''; }
    return { status: res.status, location: res.headers.get('location') ?? '', text: await res.text() };
  };
  const csrf = (text) => text.match(/name="_csrf" value="([^"]+)"/)?.[1];
  return { go, csrf, get cookie() { return cookie; } };
}

/** The whole sign-in for a person on the fake .com. Returns the browser and the callback answer. */
async function signIn(sub, claims, { next = '/me', b = browser(), editCallback, asStaff = false } = {}) {
  if (claims) idp.people.set(sub, claims);
  const start = await b.go(`/signin?next=${encodeURIComponent(next)}${asStaff ? '&as=staff' : ''}`);
  assert.equal(start.status, 303);
  const s2 = await b.go(start.location);
  assert.equal(s2.status, 303);
  const az = new URL(s2.location);
  assert.equal(az.origin + az.pathname, `${idp.issuer}/oauth2/authorize`);
  const q = az.searchParams;
  assert.equal(q.get('client_id'), CLIENT);
  assert.equal(q.get('code_challenge_method'), 'S256');
  assert.match(q.get('scope'), /ooa\.portals/);
  assert.equal(q.get('acr_values'), asStaff ? 'mfa' : null);
  const code = b64u(randomBytes(16));
  idp.codes.set(code, { sub, challenge: q.get('code_challenge'), nonce: q.get('nonce'), redirect: q.get('redirect_uri') });
  const cb = new URL(q.get('redirect_uri'));
  cb.searchParams.set('code', code); cb.searchParams.set('state', q.get('state')); cb.searchParams.set('iss', idp.issuer);
  if (editCallback) editCallback(cb.searchParams);
  const done = await b.go(cb.pathname + cb.search);
  return { b, done };
}
const member = (email, extra = {}) => ({ email, name: email.split('@')[0], ooa_portals: [{ portal: 'store', role: 'member' }], ...extra });
const userBy = (email) => db.get('SELECT * FROM users WHERE email = ?', [email]);
const rolesOf = async (id) => (await db.all('SELECT r.code FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = ?', [id])).map((r) => r.code).sort();
const makeDue = (sub) => db.run('UPDATE sso_sessions SET next_check_at = ? WHERE sub = ?', [now(new Date(Date.now() - 1000)), sub]);

// ---------- tests ----------
test('settings: off unless SSO=on; missing values stop the start; sealing works and detects changes', () => {
  assert.equal(ssoConfigFromEnv({}, 'store').enabled, false);
  assert.throws(() => ssoConfigFromEnv({ SSO: 'on' }, 'store'), /SSO_CLIENT_ID.*SSO_CLIENT_SECRET.*SSO_KEY/);
  assert.throws(() => ssoConfigFromEnv({ SSO: 'on', SSO_CLIENT_ID: 'a', SSO_CLIENT_SECRET: 'b', SSO_KEY: 'short' }, 'store'), /SSO_KEY/);
  const key = randomBytes(32);
  const s = seal(key, 'refresh-123');
  assert.equal(unseal(key, s), 'refresh-123');
  assert.equal(unseal(randomBytes(32), s), null);
  assert.equal(unseal(key, s.slice(0, -2) + (s.endsWith('A') ? 'B' : 'A')), null);
  assert.equal(portalRole({ ooa_portals: [{ portal: 'store', role: 'admin' }] }, 'store'), 'admin');
  assert.equal(portalRole({ ooa_portals: [{ portal: 'support', role: 'admin' }] }, 'store'), null);
});

test('first sign-in links the existing person by e-mail; later only by sub', async () => {
  const { b, done } = await signIn('sub-old', member(`old${D}`));
  assert.equal(done.status, 303);
  assert.equal(done.location, '/me');
  const me = await b.go('/me');
  assert.equal(me.status, 200);
  assert.match(me.text, /oneofficeautomation\.com account/);
  const u = await userBy(`old${D}`);
  assert.ok(await db.get("SELECT id FROM identities WHERE provider = 'ooa' AND subject = 'sub-old' AND user_id = ?", [u.id]));
  assert.deepEqual(await rolesOf(u.id), ['member']);
  const row = await db.get("SELECT * FROM sso_sessions WHERE sub = 'sub-old'");
  assert.equal(row.kind, 'sso');
  assert.ok(!row.refresh_sealed.includes(idp.refresh.keys().next().value ?? 'x'), 'the refresh token is sealed');
  // the e-mail changes on .com: still the same person, found by sub
  const again = await signIn('sub-old', member(`renamed${D}`, { name: 'Renamed' }));
  assert.equal(again.done.status, 303);
  assert.equal(await userBy(`renamed${D}`), undefined, 'no second person');
  assert.equal((await db.get('SELECT name FROM users WHERE id = ?', [u.id])).name, 'Renamed');
});

test('a new person is made with the member role; an e-mail linked to another sub is refused', async () => {
  const { done } = await signIn('sub-new', member(`new${D}`));
  assert.equal(done.status, 303);
  const u = await userBy(`new${D}`);
  assert.equal(u.status, 'active');
  assert.deepEqual(await rolesOf(u.id), ['member']);
  const clash = await signIn('sub-impostor', member(`new${D}`));
  assert.equal(clash.done.status, 409);
});

test('no access: no-access page with the request link, no session, refresh token revoked', async () => {
  const before = idp.revoked.length;
  const { b, done } = await signIn('sub-none', { email: `none${D}`, name: 'None', ooa_portals: [{ portal: 'support', role: 'admin' }] });
  assert.equal(done.status, 403);
  assert.match(done.text, /<form method="get" action="http:\/\/127\.0\.0\.1:\d+\/account\/portals"/);
  assert.match(done.text, /name="request" value="store"/);
  assert.match(done.text, /<textarea name="note"[^>]*required/);
  assert.match(done.text, /Ask for access/);
  assert.equal(idp.revoked.length, before + 1);
  assert.equal(await userBy(`none${D}`), undefined);
  assert.equal((await b.go('/me')).status, 303);
});

test('wrong answers are refused: state, issuer, audience, nonce, signature, token issuer', async () => {
  assert.equal((await signIn('sub-x', member(`x${D}`), { editCallback: (p) => p.set('state', 'forged') })).done.status, 400);
  assert.equal((await signIn('sub-x', member(`x${D}`), { editCallback: (p) => p.set('iss', 'https://evil.test') })).done.status, 400);
  for (const how of ['aud', 'nonce', 'key', 'iss']) {
    idp.tamper = how;
    const { done } = await signIn('sub-x', member(`x${D}`));
    assert.equal(done.status, 400, how);
  }
  assert.equal(await userBy(`x${D}`), undefined);
  assert.ok(await db.get("SELECT id FROM audit_log WHERE action = 'sso.signin_failed'"));
});

test('admin on .com gives the admin role; losing it on .com takes it away at the next check', async () => {
  const { b } = await signIn('sub-adm', member(`adm${D}`, { ooa_portals: [{ portal: 'store', role: 'admin' }] }));
  const u = await userBy(`adm${D}`);
  assert.deepEqual(await rolesOf(u.id), ['admin', 'member']);
  idp.people.set('sub-adm', member(`adm${D}`));
  await makeDue('sub-adm');
  assert.equal((await b.go('/me')).status, 200);
  assert.deepEqual(await rolesOf(u.id), ['member']);
  assert.ok(await db.get("SELECT id FROM audit_log WHERE action = 'sso.role_removed' AND object_id = ?", [String(u.id)]));
});

test('the 15-minute check: signed out on .com (invalid_grant) or access removed ends the session', async () => {
  const one = await signIn('sub-chk', member(`chk${D}`));
  assert.equal((await one.b.go('/me')).status, 200);
  await makeDue('sub-chk');
  idp.refreshAnswer = 'invalid_grant';
  const r = await one.b.go('/me');
  idp.refreshAnswer = null;
  assert.equal(r.status, 303);
  assert.match(r.location, /\/signin\?next=.*ended=ended/);
  assert.equal(await db.get("SELECT id FROM sso_sessions WHERE sub = 'sub-chk'"), undefined);

  const two = await signIn('sub-chk', member(`chk${D}`));
  idp.people.set('sub-chk', member(`chk${D}`, { ooa_portals: [] }));
  await makeDue('sub-chk');
  const r2 = await two.b.go('/me');
  assert.match(r2.location, /ended=access/);
});

test('.com unreachable: the session goes on, is logged, and ends after 60 minutes', async () => {
  const { b } = await signIn('sub-down', member(`down${D}`));
  await makeDue('sub-down');
  idp.down = true;
  try {
    assert.equal((await b.go('/me')).status, 200);
    const row = await db.get("SELECT * FROM sso_sessions WHERE sub = 'sub-down'");
    assert.ok(row.unreachable_since);
    assert.ok(await db.get("SELECT id FROM audit_log WHERE action = 'sso.idp_unreachable'"));
    await db.run('UPDATE sso_sessions SET unreachable_since = ?, next_check_at = ? WHERE id = ?', [now(new Date(Date.now() - 61 * 60000)), now(new Date(Date.now() - 1000)), row.id]);
    const r = await b.go('/me');
    assert.match(r.location, /ended=unreachable/);
  } finally { idp.down = false; }
});

test('back-channel sign-out: by sid, by sub, no replay, bad tokens refused', async () => {
  const post = (token) => fetch(`${base}/api/sso/backchannel-logout`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ logout_token: token }).toString() });
  const lt = (extra, opts) => jwt({ iss: idp.issuer, aud: CLIENT, iat: sec(), exp: sec() + 600, jti: b64u(randomBytes(9)), events: { 'http://schemas.openid.net/event/backchannel-logout': {} }, ...extra }, { typ: 'logout+jwt', ...opts });

  const a = await signIn('sub-bc', member(`bc${D}`));
  const tok = lt({ sid: 'sid-sub-bc', sub: 'sub-bc' });
  assert.equal((await post(tok)).status, 200);
  assert.equal((await a.b.go('/me')).status, 303, 'signed out');
  const again = await post(tok);
  assert.equal(again.status, 200);
  assert.equal((await again.json()).repeat, true);

  const x1 = await signIn('sub-bc', member(`bc${D}`));
  const x2 = await signIn('sub-bc', member(`bc${D}`));
  assert.equal((await post(lt({ sub: 'sub-bc' }))).status, 200);
  assert.equal((await x1.b.go('/me')).status, 303);
  assert.equal((await x2.b.go('/me')).status, 303);

  assert.equal((await post(lt({ sid: 'x' }, { key: otherKey.privateKey }))).status, 400, 'other key');
  assert.equal((await post(lt({ sid: 'x', aud: 'other' }))).status, 400, 'audience');
  assert.equal((await post(lt({ sid: 'x', nonce: 'n' }))).status, 400, 'nonce');
  assert.equal((await post(lt({ sid: 'x', events: {} }))).status, 400, 'event');
  assert.equal((await post(lt({}))).status, 400, 'no sid or sub');
});

test('local accounts are closed and old local sessions end; break-glass works, is logged and e-mailed', async () => {
  const b = browser();
  assert.equal((await b.go('/signup')).status, 403);
  assert.equal((await b.go('/forgot')).status, 403);
  assert.equal((await b.go('/setup')).status, 403);
  // a session made before the switch went on (no sso record) is ended
  const u = await userBy(`old${D}`);
  const old = browser();
  const page = await old.go('/local-signin');
  const glassFail = await old.go('/local-signin', { method: 'POST', form: { _csrf: old.csrf(page.text), email: `old${D}`, password: PW } });
  assert.equal(glassFail.location, '/local-signin', 'only the break-glass address');
  const sess = await db.get('SELECT id FROM sessions ORDER BY id DESC LIMIT 1');
  await db.run('UPDATE sessions SET user_id = ? WHERE id = ?', [u.id, sess.id]);
  const ended = await old.go('/me');
  assert.equal(ended.status, 303);
  assert.match(ended.location, /ended=session/);

  const g = browser();
  const p = await g.go('/local-signin');
  const ok = await g.go('/local-signin', { method: 'POST', form: { _csrf: g.csrf(p.text), email: `glass${D}`, password: PW } });
  assert.equal(ok.status, 303);
  assert.equal(ok.location, '/admin');
  assert.equal((await g.go('/me')).status, 200, 'the break-glass session is not ended by the check');
  assert.ok(await db.get("SELECT id FROM audit_log WHERE action = 'breakglass.used'"));
  assert.ok(await db.get("SELECT id FROM mail_outbox WHERE template = 'sso.breakglass' AND to_addr = ?", [`owner${D}`]));
});

test('sign-out ends the portal session, revokes the token and sends the browser to .com', async () => {
  const { b } = await signIn('sub-out', member(`out${D}`));
  const me = await b.go('/me');
  const before = idp.revoked.length;
  const out = await b.go('/signout', { method: 'POST', form: { _csrf: b.csrf(me.text) } });
  assert.equal(out.status, 303);
  const u = new URL(out.location);
  assert.equal(u.origin + u.pathname, `${idp.issuer}/oauth2/logout`);
  assert.equal(u.searchParams.get('post_logout_redirect_uri'), `${base}/signed-out`);
  assert.ok(u.searchParams.get('id_token_hint'));
  assert.equal(idp.revoked.length, before + 1);
  assert.equal((await b.go('/me')).status, 303);
});

test('sign-out is allowed to go on to .com (form-action), and signing in again never lands on a sign-out address', async () => {
  const res = await fetch(`${base}/signed-out`);
  assert.match(res.headers.get('content-security-policy'), new RegExp(`form-action 'self' ${idp.issuer.replace(/[.]/g, '\\.')}(;|$)`));
  const { done } = await signIn('sub-again', member(`again${D}`), { next: '/signout' });
  assert.equal(done.status, 303);
  assert.equal(done.location, '/');
});

test('private portal (SSO_PRIVATE=on): signed out gets the sign-in page; with access, the portal', async () => {
  S.config.sso.privateSite = true;
  try {
    const b = browser();
    const home = await b.go('/');
    assert.equal(home.status, 200);
    assert.match(home.text, /Sign in to /);
    assert.match(home.text, /href="\/sso\/start\?next=%2F"/);
    assert.match(home.text, /\/signup/);
    const deep = await b.go('/me');
    assert.equal(deep.status, 401);
    assert.match(deep.text, /next=%2Fme/);
    assert.equal((await b.go('/no-such-page')).status, 401);
    assert.ok([401, 403].includes((await b.go('/x', { method: 'POST', form: { a: '1' } })).status)); // the form check or the wall
    const robots = await fetch(`${base}/robots.txt`);
    assert.match(await robots.text(), /Disallow: \//);
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
    assert.equal((await b.go('/signed-out')).status, 200);
    // the sign-in addresses stay open
    assert.equal((await b.go('/signin')).status, 303);
    // a person without access gets the no-access page and stays out
    const none = await signIn('sub-wall-none', { email: `wallnone${D}`, name: 'No', ooa_portals: [] });
    assert.equal(none.done.status, 403);
    assert.match((await none.b.go('/')).text, /Sign in to /);
    // with access: in, and the front page is the portal's own
    const { b: in1 } = await signIn('sub-wall', member(`wall${D}`), { next: '/me' });
    assert.equal((await in1.go('/me')).status, 200);
    assert.doesNotMatch((await in1.go('/')).text, /Sign in to /);
    // access removed on .com: out at the next check, back to the sign-in page with the reason
    idp.people.set('sub-wall', { ...member(`wall${D}`), ooa_portals: [] });
    await makeDue('sub-wall');
    const after = await in1.go('/me');
    assert.equal(after.status, 303);
    const back = await in1.go(after.location);
    assert.equal(back.status, 200);
    assert.match(back.text, /Sign in to /);
    assert.match(back.text, /access to this portal was removed/);
  } finally { S.config.sso.privateSite = false; }
});

test('the module uses only the core: no import of another module', () => {
  const src = readFileSync(new URL('../src/modules/sso.mjs', import.meta.url), 'utf8');
  const imports = [...src.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
  for (const i of imports) assert.ok(i.startsWith('node:') || /^\.\.\/(app|db|auth|html|ui)\.mjs$/.test(i), `sso.mjs imports ${i}`);
});

test('employee sign-in: asks .com for two steps; a customer account or one without two steps is refused', async () => {
  const no = await signIn('sub-cust', member(`cust${D}`), { asStaff: true });
  assert.equal(no.done.status, 403);
  assert.match(no.done.text, /not an employee account/);
  const noMfa = await signIn('sub-st1', member(`st1${D}`, { ooa_staff: true }), { asStaff: true });
  assert.equal(noMfa.done.status, 403);
  assert.match(noMfa.done.text, /needs two-step sign-in/);
  const ok = await signIn('sub-st2', member(`st2${D}`, { ooa_staff: true, acr: 'mfa' }), { asStaff: true });
  assert.equal(ok.done.status, 303);
  assert.equal(Number((await db.get("SELECT staff FROM sso_sessions WHERE sub = 'sub-st2'")).staff), 1);
});

test('staff screens (SSO_STAFF_ONLY_ADMIN=on): a customer sign-in is refused, an employee sign-in opens them', async () => {
  S.config.sso.staffOnlyAdmin = true;
  try {
    const cust = await signIn('sub-adm1', member(`adm1${D}`, { ooa_portals: [{ portal: 'store', role: 'admin' }] }));
    const a = await cust.b.go('/admin');
    assert.equal(a.status, 403);
    assert.match(a.text, /Employee sign-in needed/);
    assert.match(a.text, /as=staff/);
    const emp = await signIn('sub-adm2', member(`adm2${D}`, { ooa_portals: [{ portal: 'store', role: 'admin' }], ooa_staff: true, acr: 'mfa' }), { asStaff: true });
    const b = await emp.b.go('/admin');
    assert.doesNotMatch(b.text, /Employee sign-in needed/);
  } finally { S.config.sso.staffOnlyAdmin = false; }
});
