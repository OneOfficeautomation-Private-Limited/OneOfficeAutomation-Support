// Single sign-on: people sign in with their oneofficeautomation.com account (OpenID Connect, identity contract v1 in the
// Platform repo, docs/integration/identity-contract.md, section 9 "What every portal must do").
//
// Its own module: own switch (SSO=on in the portal's env file), own tables (sso_*), own tests. It uses only the core
// (app, db, auth, html, ui, mail) and never imports another module. Put it FIRST in the portal's module list: its routes
// must answer /signin, /signup, /signout and the other password pages before the accounts module does.
//
// When on:
// - /signin sends people to .com (authorization code + PKCE); the answer comes back to /sso/callback.
// - First sign-in links to the portal person with the same verified e-mail; after that only by `sub`.
// - The portal key must be in `ooa_portals`, else a no-access page with a "Request access" link to .com.
// - Role `admin` gives the portal's admin role, `member` the portal's member roles.
// - Every 15 minutes (at the first page after that) the refresh token is used; an `invalid_grant` ends the session.
//   If .com cannot be reached, the session lasts at most 60 more minutes (logged as sso.idp_unreachable).
// - .com signs people out through POST /api/sso/backchannel-logout (by `sid`, or every session of a `sub`).
// - Local sign-up, passwords, reset links, invitations, Google/GitHub and /setup are closed. Only the one break-glass
//   admin (SSO_BREAKGLASS_EMAIL) may sign in with a password, at /local-signin; each use is logged and e-mailed.
// - Portal sessions made before the switch went on (without a single sign-on record) are ended.
// - SSO_PRIVATE=on: the whole portal is for signed-in people with access. Everyone else gets the sign-in page (the
//   front page too); only the sign-in addresses, /robots.txt (list nothing), /static and /healthz stay open.
// - Employee sign-in (/signin?as=staff, 12 Dec 2026): .com is asked for two-step sign-in (acr_values=mfa) and must say
//   the account is staff (claim ooa_staff). With SSO_STAFF_ONLY_ADMIN=on, the staff screens (/admin…) open only in such
//   a session (or the break-glass one); a customer or partner sign-in is refused there.
// - No access yet: an "Ask for access" page with a reason box; it goes on to .com, which records the request, tells the
//   portal's admins and e-mails the person when they decide.
import { createCipheriv, createDecipheriv, createHash, createPublicKey, randomBytes, verify as verifySig } from 'node:crypto';
import { html, field } from '../html.mjs';
import { render, str } from '../app.mjs';
import { now, toDate, table } from '../db.mjs';
import { checkPassword, rateLimiter, recordFailedLogin, isLocked, sha256, token } from '../auth.mjs';
import { form, input, button, shot, signInButtonsFor } from '../ui.mjs';

const CHECK_MS = 14 * 60000; // use the refresh token at least every 15 minutes (contract section 4)
const RETRY_MS = 60000; // while .com cannot be reached, try again after a minute
const UNREACHABLE_MS = 60 * 60000; // and end the session after 60 minutes of that
const SKEW_S = 120; // allowed clock difference
const TIMEOUT_MS = 8000;
const SCOPE = 'openid email profile ooa.portals offline_access';
const LOGOUT_EVENT = 'http://schemas.openid.net/event/backchannel-logout';
const KEY_RE = /^[a-z][a-z0-9]{1,19}$/;

/** The sign-on settings from the portal's environment. Throws when SSO=on but a value is missing, so a wrong file stops the start. */
export function ssoConfigFromEnv(env, portal) {
  const enabled = String(env.SSO ?? 'off').toLowerCase() === 'on';
  const c = {
    enabled,
    portal: env.SSO_PORTAL || portal,
    issuer: (env.SSO_ISSUER || 'https://oneofficeautomation.com').replace(/\/+$/, ''),
    clientId: env.SSO_CLIENT_ID || '',
    clientSecret: env.SSO_CLIENT_SECRET || '',
    key: null,
    privateSite: String(env.SSO_PRIVATE ?? 'off').toLowerCase() === 'on',
    breakglassEmail: (env.SSO_BREAKGLASS_EMAIL || '').trim().toLowerCase(),
    staffOnlyAdmin: String(env.SSO_STAFF_ONLY_ADMIN ?? 'off').toLowerCase() === 'on',
    portalOpen: String(env.SSO_OPEN ?? 'off').toLowerCase() === 'on', // anyone with a .com account may open it (no approval)
    notifyEmail: (env.SSO_NOTIFY_EMAIL || env.SSO_BREAKGLASS_EMAIL || '').trim().toLowerCase(),
  };
  if (!enabled) return c;
  const raw = String(env.SSO_KEY ?? '').trim();
  const key = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  const missing = [];
  if (!KEY_RE.test(c.portal)) missing.push('SSO_PORTAL (a portal key such as store)');
  if (!c.clientId) missing.push('SSO_CLIENT_ID');
  if (!c.clientSecret) missing.push('SSO_CLIENT_SECRET');
  if (key.length !== 32) missing.push('SSO_KEY (32 bytes, hex or base64: openssl rand -hex 32)');
  if (!/^https?:\/\/[^/]+$/.test(c.issuer)) missing.push('SSO_ISSUER');
  if (missing.length) throw new Error(`SSO=on but these settings are missing or wrong: ${missing.join(', ')}`);
  c.key = key;
  return c;
}

// ---------- sealing the refresh token (AES-256-GCM with SSO_KEY) ----------
export function seal(key, text) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return `v1.${iv.toString('base64url')}.${c.getAuthTag().toString('base64url')}.${ct.toString('base64url')}`;
}
export function unseal(key, sealed) {
  const [v, iv, tag, ct] = String(sealed ?? '').split('.');
  if (v !== 'v1' || !ct) return null;
  try {
    const d = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
    d.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([d.update(Buffer.from(ct, 'base64url')), d.final()]).toString('utf8');
  } catch { return null; }
}

const b64urlSha = (s) => createHash('sha256').update(s).digest('base64url');
const sec = (ms = Date.now()) => Math.floor(ms / 1000);

/** Talks to .com: discovery, keys, token, revoke. Network trouble throws an error with .unreachable = true. */
export function idpClient(cfg, { fetchImpl = globalThis.fetch } = {}) {
  let disc = null; let discAt = 0;
  let keys = null; let keysAt = 0;
  const call = async (url, opts = {}) => {
    let res;
    try { res = await fetchImpl(url, { ...opts, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) }); } catch (e) {
      const err = new Error(`cannot reach ${new URL(url).host}: ${e.message}`); err.unreachable = true; throw err;
    }
    if (res.status >= 500) { const err = new Error(`${new URL(url).pathname} answered ${res.status}`); err.unreachable = true; throw err; }
    let body = null;
    try { body = await res.json(); } catch { body = null; }
    return { status: res.status, body };
  };
  const discovery = async () => {
    if (disc && Date.now() - discAt < 3600000) return disc;
    const { status, body } = await call(`${cfg.issuer}/.well-known/openid-configuration`);
    if (status !== 200 || !body || body.issuer !== cfg.issuer) { const e = new Error('discovery: wrong answer'); e.unreachable = status === 200; throw e; }
    disc = body; discAt = Date.now();
    return disc;
  };
  const jwks = async (force) => {
    if (keys && !force && Date.now() - keysAt < 3600000) return keys;
    if (keys && force && Date.now() - keysAt < 30000) return keys; // an unknown kid refetches at most every 30 seconds
    const { status, body } = await call((await discovery()).jwks_uri);
    if (status !== 200 || !Array.isArray(body?.keys)) { const e = new Error('jwks: wrong answer'); e.unreachable = true; throw e; }
    keys = body.keys; keysAt = Date.now();
    return keys;
  };
  const basic = `Basic ${Buffer.from(`${encodeURIComponent(cfg.clientId)}:${encodeURIComponent(cfg.clientSecret)}`).toString('base64')}`;
  const post = async (url, params) => call(url, {
    method: 'POST', headers: { authorization: basic, 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: new URLSearchParams(params).toString(),
  });
  return {
    discovery,
    /** Checks an ES256 token against .com's published keys. Returns { header, payload } or null. Expiry and audience: the caller. */
    async verifyJwt(jwt) {
      if (typeof jwt !== 'string' || jwt.length > 8000) return null;
      const parts = jwt.split('.');
      if (parts.length !== 3) return null;
      let header; let payload;
      try {
        header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
        payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
      } catch { return null; }
      if (header?.alg !== 'ES256' || typeof header.kid !== 'string' || !payload || typeof payload !== 'object') return null;
      let k = (await jwks(false)).find((x) => x.kid === header.kid);
      if (!k) k = (await jwks(true)).find((x) => x.kid === header.kid);
      if (!k || k.kty !== 'EC' || k.crv !== 'P-256') return null;
      try {
        const pub = createPublicKey({ key: { kty: k.kty, crv: k.crv, x: k.x, y: k.y }, format: 'jwk' });
        const ok = verifySig('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), { key: pub, dsaEncoding: 'ieee-p1363' }, Buffer.from(parts[2], 'base64url'));
        return ok ? { header, payload } : null;
      } catch { return null; }
    },
    async authorizeUrl(params) {
      const u = new URL((await discovery()).authorization_endpoint);
      for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
      return u.toString();
    },
    async token(params) { return post((await discovery()).token_endpoint, params); },
    async revoke(refreshToken) { try { await post((await discovery()).revocation_endpoint, { token: refreshToken, token_type_hint: 'refresh_token' }); } catch { /* best effort */ } },
    async logoutUrl(params) {
      const u = new URL((await discovery()).end_session_endpoint);
      for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(k, v);
      return u.toString();
    },
  };
}

/** Checks an ID token (signature, issuer, audience, time, nonce when given) and returns its claims, or a reason. */
export async function checkIdToken(idp, cfg, jwt, { nonce, sub } = {}) {
  const v = await idp.verifyJwt(jwt);
  if (!v) return { problem: 'signature' };
  const p = v.payload;
  const t = sec();
  if (p.iss !== cfg.issuer) return { problem: 'issuer' };
  if (!(p.aud === cfg.clientId || (Array.isArray(p.aud) && p.aud.includes(cfg.clientId)))) return { problem: 'audience' };
  if (typeof p.exp !== 'number' || p.exp + SKEW_S < t || typeof p.iat !== 'number' || p.iat - SKEW_S > t) return { problem: 'time' };
  if (nonce !== undefined && p.nonce !== nonce) return { problem: 'nonce' };
  if (typeof p.sub !== 'string' || !p.sub || p.sub.length > 100) return { problem: 'sub' };
  if (sub !== undefined && p.sub !== sub) return { problem: 'sub_changed' };
  if (p.email_verified !== true || typeof p.email !== 'string' || !p.email.includes('@')) return { problem: 'email' };
  return { claims: p };
}

/** A staff session: .com says the account is staff (ooa_staff) and the sign-in used two steps (acr mfa). */
export const isStaffClaims = (c) => c?.ooa_staff === true && c?.acr === 'mfa';

/** The role this person has on this portal (from ooa_portals), or null when they have no access. */
export function portalRole(claims, portal) {
  const list = Array.isArray(claims?.ooa_portals) ? claims.ooa_portals : [];
  const g = list.find((x) => x && x.portal === portal);
  return g ? (g.role === 'admin' ? 'admin' : 'member') : null;
}

/**
 * The sign-on module of a portal.
 * @param {object} o
 * @param {string}   [o.status='active']  status of a person made by their first sign-in ('pending': the portal places them first)
 * @param {string}   [o.audience='member']  audience of a new person
 * @param {string[]} [o.roles=[]]  roles a member gets (given when missing)
 * @param {string}   [o.adminRole='admin']  the portal's built-in admin role
 * @param {(S, user) => Promise<void>} [o.onNewPerson]  after a person was made by their first sign-in
 * @param {(cfg) => object} [o.client]  for tests: makes the .com client
 */
export function createSsoModule(o = {}) {
  const opt = { status: 'active', audience: 'member', roles: [], adminRole: 'admin', onNewPerson: async () => {}, client: (cfg) => idpClient(cfg), ...o };
  const byIp = rateLimiter({ max: 60, windowMs: 15 * 60000 });
  let idp = null;
  let cfgSeen = null;
  const client = (cfg) => {
    if (cfgSeen !== cfg) { idp = opt.client(cfg); cfgSeen = cfg; }
    return idp;
  };

  return {
    id: 'sso',
    name: 'Single sign-on (oneofficeautomation.com)',
    migrations: [{
      id: '001',
      tables: [
        // one row per portal session that single sign-on made (kind 'sso') or the break-glass sign-in (kind 'local')
        table('sso_sessions', {
          id: 'id', session_id: 'ref!', kind: "str:10!='sso'", sub: 'str:100', sid: 'str:100', refresh_sealed: 'text', id_token: 'text',
          next_check_at: 'time', unreachable_since: 'time', refreshing_until: 'time', created_at: 'time!',
        }, { unique: [['session_id']], indexes: [['sid'], ['sub']] }),
        // sign-ins on their way to .com and back (state, nonce, PKCE verifier); removed when used or after an hour
        table('sso_logins', { id: 'id', session_id: 'ref!', state_hash: 'str:64!', nonce: 'str:64!', verifier: 'str:100!', next: 'str:300', created_at: 'time!' }, { unique: [['state_hash']] }),
        // back-channel sign-out tokens already seen (no replay)
        table('sso_seen', { id: 'id', jti: 'str:100!', at: 'time!' }, { unique: [['jti']] }),
      ],
    }, {
      // employee sign-in: asked for on the way out, and what .com answered (staff account, two-step sign-in)
      id: '002',
      sql: () => [
        'ALTER TABLE sso_logins ADD COLUMN as_staff INTEGER NOT NULL DEFAULT 0',
        'ALTER TABLE sso_sessions ADD COLUMN staff INTEGER NOT NULL DEFAULT 0',
        'ALTER TABLE sso_sessions ADD COLUMN acr VARCHAR(10) NULL',
      ],
    }],
    templates: [
      { key: 'sso.breakglass', label: 'Break-glass sign-in used', subject: 'Break-glass sign-in used on {{portal}}', body: 'The local administrator {{email}} signed in on {{portal}} with a password at {{time}} UTC, from {{ip}}.\n\nIf this was not planned, change that password now and check the audit log: {{site}}/admin\n' },
    ],
    jobs: [{
      name: 'cleanup', every: 3600000,
      async run(S) {
        const hourAgo = now(new Date(Date.now() - 3600000));
        await S.db.run('DELETE FROM sso_logins WHERE created_at < ?', [hourAgo]);
        await S.db.run('DELETE FROM sso_seen WHERE at < ?', [now(new Date(Date.now() - 86400000))]);
        await S.db.run('DELETE FROM sso_sessions WHERE session_id NOT IN (SELECT id FROM sessions)');
      },
    }],
    profilePanels(ctx) {
      const cfg = ctx.S.config.sso;
      if (!cfg?.enabled) return null;
      return html`<section class="card"><h2>Your sign-in</h2><p>You sign in with your oneofficeautomation.com account. Change your password, two-step sign-in and linked accounts there.</p>
<p><a class="btn secondary" href="${cfg.issuer}/account">Open my oneofficeautomation.com account</a></p></section>`;
    },
    routes(r, S) {
      const cfg = S.config.sso;
      if (!cfg?.enabled) return;
      const db = S.db;
      const base = S.config.baseUrl;
      const redirectUri = `${base}/sso/callback`;
      const page = (ctx, title, body, status = 200) => render(ctx, { status, title, body: html`<section class="card narrow"><h1>${title}</h1>${body}</section>` });
      // where to go after signing in: a page of this portal, never a sign-in or sign-out address
      const safeNext = (n) => (typeof n === 'string' && /^\/(?!\/)[\w\-/?=&%.#]*$/.test(n) && !/^\/(sso\/|signin|signout|signed-out|local-signin)/.test(n) ? n : '/');
      const label = S.config.site?.label ?? S.config.site?.name ?? 'this portal';
      /** The sign-in page of a private portal: a button to .com, and the portal's few words beside it. */
      const wall = (ctx, { status = 200, next = '/', note = '' } = {}) => {
        const p = S.config.site?.pitch ?? {};
        const back = `/sso/start?next=${encodeURIComponent(next)}`;
        const choices = [
          { kind: 'customer', href: back },
          { kind: 'employee', href: `${back}&as=staff` },
          { kind: 'register', href: `${cfg.issuer}/signup?continue=${encodeURIComponent(`${base}/signin?next=${encodeURIComponent(next)}`)}&portal=${cfg.portal}` },
        ];
        ctx.signInOnPage = true; // the buttons are in the card; the rail only welcomes
        return render(ctx, {
          status, title: `Sign in to ${label}`,
          body: html`<div class="auth"><section class="card auth-card"><h1>Sign in to ${label}</h1>
${note ? html`<p class="notice">${note}</p>` : ''}<p>Use your oneofficeautomation.com account. One account works on every OneOfficeAutomation site.</p>
<div class="auth-choices">${signInButtonsFor(ctx, choices)}</div>
<p class="muted">Employee sign-in needs a staff account and two-step sign-in.${cfg.portalOpen ? '' : ` After registering, ask for access to ${label}.`}</p></section>
${p.title || p.text ? html`<section class="auth-about"><span class="eyebrow">About ${label}</span>${p.title ? html`<h2>${p.title}</h2>` : ''}${p.text ? html`<p class="lead">${p.text}</p>` : ''}${p.points?.length ? html`<ul class="auth-points">${p.points.map((x) => html`<li>${x}</li>`)}</ul>` : ''}
${p.shot ? shot(ctx, p.shot, p.alt ?? '') : ''}</section>` : ''}</div>`,
        });
      };

      /** Ends the portal session (and its single sign-on record). */
      const endSession = async (sessionId) => {
        await db.run('DELETE FROM sso_sessions WHERE session_id = ?', [sessionId]);
        await db.run('DELETE FROM sessions WHERE id = ?', [sessionId]);
      };

      /** Gives or takes the admin role and gives the member roles, from the .com role. Logged when it changes. */
      const syncRoles = async (user, role, ip) => {
        const admin = await db.get('SELECT id FROM roles WHERE code = ?', [opt.adminRole]);
        const has = admin ? await db.get('SELECT id FROM user_roles WHERE user_id = ? AND role_id = ?', [user.id, admin.id]) : null;
        if (role === 'admin' && admin && !has) {
          await db.insert('user_roles', { user_id: user.id, role_id: admin.id });
          await S.audit({ user, ip }, 'sso.role_given', 'user', user.id, { role: opt.adminRole });
        }
        if (role !== 'admin' && has && user.email !== cfg.breakglassEmail) {
          await db.run('DELETE FROM user_roles WHERE id = ?', [has.id]);
          await S.audit({ user, ip }, 'sso.role_removed', 'user', user.id, { role: opt.adminRole });
        }
        for (const code of opt.roles) {
          const r2 = await db.get('SELECT id FROM roles WHERE code = ?', [code]);
          if (r2 && !(await db.get('SELECT id FROM user_roles WHERE user_id = ? AND role_id = ?', [user.id, r2.id]))) await db.insert('user_roles', { user_id: user.id, role_id: r2.id });
        }
      };

      const noAccess = (ctx, name = '') => {
        const t = ctx.words ?? null;
        const w = (k, v, en) => (t ? t(k, v) : en);
        return page(ctx, w('access.title', { portal: label }, `You don't have access to ${label} yet`), html`<p>${w('access.body', { portal: label, name: name || 'you' }, '')}</p>
<form method="get" action="${cfg.issuer}/account/portals" class="stack"><input type="hidden" name="request" value="${cfg.portal}">
${field(w('access.reason', null, 'Reason'), html`<textarea name="note" rows="3" maxlength="500" required></textarea>`)}
<p><button class="btn" type="submit">${w('access.ask', null, 'Ask for access')}</button></p></form>`, 403);
      };

      // ---- every page: a session made by single sign-on is checked with .com every 15 minutes ----
      r.use(async (req, res, next) => {
        const ctx = req.ctx;
        if (!ctx?.session?.user_id || req.path.startsWith('/api/') || req.path.startsWith('/sso/')) return next();
        const row = await db.get('SELECT * FROM sso_sessions WHERE session_id = ?', [ctx.session.id]);
        const out = async (text) => {
          await endSession(ctx.session.id);
          ctx.session = null; ctx.user = null;
          res.clearCookie(S.config.site?.cookie ?? 'ooa_portal', { path: '/' });
          if (req.method === 'GET') return res.redirect(303, `/signin?next=${encodeURIComponent(safeNext(req.originalUrl))}&ended=${encodeURIComponent(text)}`);
          return page(ctx, 'Signed out', html`<p>${text}</p><p><a class="btn" href="/signin">Sign in</a></p>`, 401);
        };
        if (!row) return out('session');
        if (row.kind === 'local') return next();
        if (row.next_check_at && toDate(row.next_check_at).getTime() > Date.now()) return next();
        // one request refreshes; the others carry on with the session they have
        const until = now(new Date(Date.now() + 30000));
        const took = await db.run('UPDATE sso_sessions SET refreshing_until = ? WHERE id = ? AND (refreshing_until IS NULL OR refreshing_until < ?)', [until, row.id, now()]);
        if (!took.changes) return next();
        const idpNow = client(cfg);
        const refresh = unseal(cfg.key, row.refresh_sealed);
        if (!refresh) return out('session');
        try {
          const { status, body } = await idpNow.token({ grant_type: 'refresh_token', refresh_token: refresh });
          if (status !== 200 || !body?.refresh_token || !body?.id_token) {
            await S.audit(ctx, 'sso.session_ended', 'user', ctx.user?.id, { why: body?.error ?? `status ${status}` });
            return out('ended');
          }
          const chk = await checkIdToken(idpNow, cfg, body.id_token, { sub: row.sub });
          if (chk.problem) { await S.audit(ctx, 'sso.session_ended', 'user', ctx.user?.id, { why: chk.problem }); return out('ended'); }
          const role = portalRole(chk.claims, cfg.portal);
          if (!role) { await S.audit(ctx, 'sso.session_ended', 'user', ctx.user?.id, { why: 'no_access' }); return out('access'); }
          await syncRoles(ctx.user, role, ctx.ip);
          await db.run('UPDATE sso_sessions SET refresh_sealed = ?, id_token = ?, next_check_at = ?, unreachable_since = NULL, refreshing_until = NULL WHERE id = ?',
            [seal(cfg.key, body.refresh_token), body.id_token, now(new Date(Date.now() + CHECK_MS)), row.id]);
          return next();
        } catch (e) {
          if (!e.unreachable) throw e;
          const since = row.unreachable_since ? toDate(row.unreachable_since).getTime() : Date.now();
          if (!row.unreachable_since) await S.audit(ctx, 'sso.idp_unreachable', 'user', ctx.user?.id, { error: String(e.message).slice(0, 200) });
          if (Date.now() - since > UNREACHABLE_MS) return out('unreachable');
          await db.run('UPDATE sso_sessions SET unreachable_since = ?, next_check_at = ?, refreshing_until = NULL WHERE id = ?', [now(new Date(since)), now(new Date(Date.now() + RETRY_MS)), row.id]);
          return next();
        }
      });

      // ---- a private portal (SSO_PRIVATE=on): nothing without signing in ----
      const OPEN = /^\/(signin|signed-out|local-signin|robots\.txt)$|^\/sso\//;
      r.get('/robots.txt', (req, res, next) => (cfg.privateSite ? res.type('text').send('User-agent: *\nDisallow: /\n') : next()));
      r.use((req, res, next) => {
        if (!cfg.privateSite) return next();
        res.set('X-Robots-Tag', 'noindex, nofollow');
        const ctx = req.ctx;
        if (req.path.startsWith('/api/') || OPEN.test(req.path) || ctx?.user) return next();
        if (req.method !== 'GET' && req.method !== 'HEAD') return page(ctx, 'Sign in first', html`<p><a class="btn" href="/signin">Sign in</a></p>`, 401);
        return wall(ctx, { status: req.path === '/' ? 200 : 401, next: safeNext(req.originalUrl) });
      });

      // ---- staff screens: only an employee sign-in (SSO_STAFF_ONLY_ADMIN=on) ----
      r.use('/admin', async (req, res, next) => {
        const ctx = req.ctx;
        if (!cfg.staffOnlyAdmin || !ctx?.user) return next();
        const row = ctx.session ? await db.get('SELECT kind, staff FROM sso_sessions WHERE session_id = ?', [ctx.session.id]) : null;
        if (row && (row.kind === 'local' || Number(row.staff))) return next();
        await S.audit(ctx, 'sso.staff_screen_refused', 'user', ctx.user.id, { path: req.path.slice(0, 100) });
        return page(ctx, 'Employee sign-in needed', html`<p>Staff screens open only after an employee sign-in with two-step sign-in.</p>
<p><a class="btn" href="/signin?next=${encodeURIComponent(safeNext(req.originalUrl))}&as=staff">Employee sign in</a></p>`, 403);
      });

      // ---- sign-in through .com ----
      const ended = {
        session: 'Sign in again with your oneofficeautomation.com account.',
        ended: 'Your sign-in ended (you signed out on oneofficeautomation.com, or it was switched off).',
        access: 'Your access to this portal was removed.',
        unreachable: 'oneofficeautomation.com could not be reached for an hour, so you were signed out. Try again.',
      };
      r.get('/signin', async (req, res) => {
        const ctx = req.ctx;
        if (ctx.user) return res.redirect(303, safeNext(req.query.next));
        const next = safeNext(req.query.next);
        const why = ended[String(req.query.ended ?? '')];
        if (why) {
          await ctx.ensureSession();
          if (cfg.privateSite) return wall(ctx, { next, note: why });
          return page(ctx, 'Sign in', html`<p>${why}</p><p><a class="btn" href="/sso/start?next=${encodeURIComponent(next)}">Sign in with OneOfficeAutomation</a></p>`);
        }
        res.redirect(303, `/sso/start?next=${encodeURIComponent(next)}${req.query.as === 'staff' ? '&as=staff' : ''}`);
      });
      r.post('/signin', (req, res) => res.redirect(303, '/signin'));

      r.get('/sso/start', async (req, res) => {
        const ctx = req.ctx;
        if (!byIp(`sso:${ctx.ip}`)) return page(ctx, 'Please wait', html`<p>Too many sign-in attempts from this network. Try again in 15 minutes.</p>`, 429);
        await ctx.ensureSession();
        const state = token(24); const nonce = token(24); const verifier = token(48);
        const asStaff = req.query.as === 'staff';
        await db.insert('sso_logins', { session_id: ctx.session.id, state_hash: sha256(state), nonce, verifier, next: safeNext(req.query.next).slice(0, 300), as_staff: asStaff ? 1 : 0, created_at: now() });
        let url;
        try {
          url = await client(cfg).authorizeUrl({
            client_id: cfg.clientId, redirect_uri: redirectUri, response_type: 'code', scope: SCOPE, state, nonce,
            code_challenge: b64urlSha(verifier), code_challenge_method: 'S256', ...(asStaff ? { acr_values: 'mfa' } : {}),
          });
        } catch (e) {
          S.log.warn?.(`sso start: ${e.message}`);
          return page(ctx, 'Sign-in is not available', html`<p>oneofficeautomation.com cannot be reached right now. Try again in a few minutes.</p>`, 503);
        }
        res.redirect(303, url);
      });

      r.get('/sso/callback', async (req, res) => {
        const ctx = req.ctx;
        const state = str(req.query.state, 500);
        const pending = ctx.session && state ? await db.get('SELECT * FROM sso_logins WHERE state_hash = ? AND session_id = ?', [sha256(state), ctx.session.id]) : null;
        if (pending) await db.run('DELETE FROM sso_logins WHERE id = ?', [pending.id]);
        const again = (text, status = 400) => page(ctx, 'Sign-in did not finish', html`<p>${text}</p><p><a class="btn" href="/sso/start?next=${encodeURIComponent(pending?.next ?? '/')}">Try again</a></p>`, status);
        if (!pending || Date.now() - toDate(pending.created_at).getTime() > 15 * 60000) return again('The sign-in took too long or was started in another window.');
        if (req.query.iss && req.query.iss !== cfg.issuer) return again('The answer came from the wrong place.');
        if (req.query.error) {
          await S.audit(ctx, 'sso.signin_failed', null, null, { error: str(req.query.error, 60) });
          return again(req.query.error === 'access_denied' ? 'The sign-in was cancelled.' : 'oneofficeautomation.com did not finish the sign-in.');
        }
        const code = str(req.query.code, 500);
        if (!code) return again('The answer had no sign-in code.');
        const idpNow = client(cfg);
        let tok;
        try {
          tok = await idpNow.token({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: pending.verifier });
        } catch (e) {
          S.log.warn?.(`sso token: ${e.message}`);
          return again('oneofficeautomation.com cannot be reached right now.', 503);
        }
        if (tok.status !== 200 || !tok.body?.id_token) {
          await S.audit(ctx, 'sso.signin_failed', null, null, { error: tok.body?.error ?? `status ${tok.status}` });
          return again('oneofficeautomation.com did not accept the sign-in.');
        }
        const chk = await checkIdToken(idpNow, cfg, tok.body.id_token, { nonce: pending.nonce });
        if (chk.problem) {
          await S.audit(ctx, 'sso.signin_failed', null, null, { error: `id_token_${chk.problem}` });
          return again('The sign-in answer could not be checked.');
        }
        const c = chk.claims;
        const role = portalRole(c, cfg.portal);
        if (!role) {
          if (tok.body.refresh_token) await idpNow.revoke(tok.body.refresh_token);
          await S.audit(ctx, 'sso.no_access', null, null, { sub: c.sub });
          return noAccess(ctx, str(c.name));
        }
        if (!tok.body.refresh_token) return again('oneofficeautomation.com did not allow a lasting sign-in.');
        const staff = isStaffClaims(c);
        if (Number(pending.as_staff) && !staff) {
          await idpNow.revoke(tok.body.refresh_token);
          await S.audit(ctx, 'sso.staff_refused', null, null, { sub: c.sub, acr: c.acr ?? null, staff: c.ooa_staff === true });
          return page(ctx, 'Employee sign-in refused', html`<p>${c.ooa_staff === true ? 'Employee sign-in needs two-step sign-in. Set it up on your oneofficeautomation.com account, then try again.' : 'This oneofficeautomation.com account is not an employee account.'}</p>
<p><a class="btn" href="/signin?next=${encodeURIComponent(pending.next ?? '/')}">Customer or partner sign in</a></p>`, 403);
        }

        // the person: by sub; on the first sign-in only, by the verified e-mail address
        const email = c.email.toLowerCase();
        let user = null;
        const ident = await db.get("SELECT * FROM identities WHERE provider = 'ooa' AND subject = ?", [c.sub]);
        if (ident) user = await db.get('SELECT * FROM users WHERE id = ?', [ident.user_id]);
        else {
          user = await db.get('SELECT * FROM users WHERE email = ?', [email]);
          if (user && (await db.get("SELECT id FROM identities WHERE provider = 'ooa' AND user_id = ?", [user.id]))) {
            await S.audit(ctx, 'sso.signin_failed', 'user', user.id, { error: 'email_linked_to_other_account' });
            return again('This e-mail address is already linked to another oneofficeautomation.com account. Ask an administrator.', 409);
          }
          let made = false;
          if (!user) {
            const id = await db.insert('users', {
              email, name: str(c.name) || email, status: opt.status, audience: opt.audience, email_verified: 1, created_at: now(),
              time_zone: (await S.settings.get('site.default_tz')) || 'UTC', locale: /^[a-z]{2}(-[A-Za-z]{2})?$/.test(c.locale ?? '') ? c.locale.slice(0, 2) : 'en',
              requested_company: str(c.ooa_partner_org?.name ?? c.ooa_company ?? '') || null,
            });
            user = await db.get('SELECT * FROM users WHERE id = ?', [id]);
            made = true;
          } else if (!Number(user.email_verified)) await db.update('users', user.id, { email_verified: 1 });
          await db.insert('identities', { user_id: user.id, provider: 'ooa', subject: c.sub, created_at: now() });
          await S.audit({ user, ip: ctx.ip }, made ? 'sso.person_made' : 'sso.person_linked', 'user', user.id, { sub: c.sub });
          if (made) await opt.onNewPerson(S, user);
          user = await db.get('SELECT * FROM users WHERE id = ?', [user.id]);
        }
        if (!user || !['active', 'pending'].includes(user.status)) return page(ctx, 'Account switched off', html`<p>Your account on this portal is switched off. Ask an administrator.</p>`, 403);
        if (str(c.name) && c.name !== user.name) await db.update('users', user.id, { name: str(c.name) });
        await syncRoles(user, role, ctx.ip);
        await ctx.signIn(user.id);
        await db.insert('sso_sessions', {
          session_id: ctx.session.id, kind: 'sso', sub: c.sub, sid: typeof c.sid === 'string' ? c.sid.slice(0, 100) : null, staff: staff ? 1 : 0, acr: typeof c.acr === 'string' ? c.acr.slice(0, 10) : null,
          refresh_sealed: seal(cfg.key, tok.body.refresh_token), id_token: tok.body.id_token, next_check_at: now(new Date(Date.now() + CHECK_MS)), created_at: now(),
        });
        await db.update('users', user.id, { last_login_at: now() });
        await S.audit({ user, ip: ctx.ip }, 'user.signin', 'user', user.id, { method: 'ooa', acr: c.acr ?? null, staff });
        res.redirect(303, user.status === 'pending' ? '/waiting' : safeNext(pending.next));
      });

      // ---- signing out: here and on .com ----
      r.post('/signout', async (req, res) => {
        const ctx = req.ctx;
        const row = ctx.session ? await db.get('SELECT * FROM sso_sessions WHERE session_id = ?', [ctx.session.id]) : null;
        if (ctx.session) await endSession(ctx.session.id);
        res.clearCookie(S.config.site?.cookie ?? 'ooa_portal', { path: '/' });
        if (!row || row.kind !== 'sso') return res.redirect(303, '/signed-out');
        const refresh = unseal(cfg.key, row.refresh_sealed);
        if (refresh) await client(cfg).revoke(refresh);
        try {
          return res.redirect(303, await client(cfg).logoutUrl({ id_token_hint: row.id_token, client_id: cfg.clientId, post_logout_redirect_uri: `${base}/signed-out` }));
        } catch { return res.redirect(303, '/signed-out'); }
      });
      r.get('/signed-out', (req, res) => page(req.ctx, 'Signed out', html`<p>You are signed out.</p><p><a class="btn" href="/signin">Sign in again</a></p>`));

      // ---- .com signs a person out (back-channel logout, contract section 8) ----
      r.post('/api/sso/backchannel-logout', async (req, res) => {
        const bad = (why) => { S.log.warn?.(`sso backchannel: ${why}`); return res.status(400).json({ error: 'invalid_request' }); };
        const jwt = typeof req.body?.logout_token === 'string' ? req.body.logout_token : '';
        let v;
        try { v = await client(cfg).verifyJwt(jwt); } catch (e) { return res.status(503).json({ error: 'temporarily_unavailable', detail: String(e.message).slice(0, 100) }); }
        if (!v) return bad('signature');
        const p = v.payload;
        const t = sec();
        if (p.iss !== cfg.issuer) return bad('issuer');
        if (!(p.aud === cfg.clientId || (Array.isArray(p.aud) && p.aud.includes(cfg.clientId)))) return bad('audience');
        if (typeof p.iat !== 'number' || p.iat - SKEW_S > t || p.iat + 600 + SKEW_S < t || (typeof p.exp === 'number' && p.exp + SKEW_S < t)) return bad('time');
        if (!p.events || typeof p.events !== 'object' || !(LOGOUT_EVENT in p.events) || 'nonce' in p) return bad('event');
        if (typeof p.jti !== 'string' || !p.jti || p.jti.length > 100) return bad('jti');
        const sid = typeof p.sid === 'string' ? p.sid : null;
        const sub = typeof p.sub === 'string' ? p.sub : null;
        if (!sid && !sub) return bad('sid/sub');
        try { await db.insert('sso_seen', { jti: p.jti, at: now() }); } catch { return res.status(200).json({ ok: true, repeat: true }); }
        const rows = sid
          ? await db.all("SELECT * FROM sso_sessions WHERE kind = 'sso' AND sid = ?", [sid])
          : await db.all("SELECT * FROM sso_sessions WHERE kind = 'sso' AND sub = ?", [sub]);
        for (const row of rows) {
          if (sub && row.sub !== sub) continue;
          await endSession(row.session_id);
        }
        await S.audit({ ip: req.ip }, 'sso.backchannel_logout', null, null, { sid: Boolean(sid), sub, ended: rows.length, reason: typeof p.ooa_reason === 'string' ? p.ooa_reason.slice(0, 30) : null });
        res.status(200).json({ ok: true, ended: rows.length });
      });

      // ---- local accounts are closed, except the break-glass admin ----
      const closed = (req, res) => page(req.ctx, 'Sign in with OneOfficeAutomation', html`<p>Accounts, passwords and invitations for this portal are managed on oneofficeautomation.com.</p>
<p><a class="btn" href="/signin">Sign in with OneOfficeAutomation</a> <a class="btn secondary" href="${cfg.issuer}/signup">Make an account</a></p>`, 403);
      for (const p of ['/signup', '/forgot', '/reset', '/accept', '/verify', '/setup', '/oauth/:provider', '/oauth/:provider/callback']) { r.get(p, closed); r.post(p, closed); }
      r.post('/me/password', async (req, res) => req.ctx.redirect('/me', 'Your password is managed on oneofficeautomation.com.', 'warn'));

      r.get('/local-signin', async (req, res) => {
        const ctx = req.ctx;
        if (!cfg.breakglassEmail) return res.status(404).type('text').send('Not found');
        await ctx.ensureSession();
        page(ctx, 'Local administrator sign-in', html`<p class="muted">For emergencies only, when oneofficeautomation.com cannot be used. Every use is logged and e-mailed.</p>
${form(ctx, '/local-signin', html`${field('E-mail address', input('email', '', { type: 'email', required: true, max: 254, autocomplete: 'username' }))}
${field('Password', input('password', '', { type: 'password', required: true, autocomplete: 'current-password' }))}
<p>${button('Sign in')}</p>`)}`);
      });
      r.post('/local-signin', async (req, res) => {
        const ctx = req.ctx;
        if (!cfg.breakglassEmail) return res.status(404).type('text').send('Not found');
        const email = str(req.body.email, 254).toLowerCase();
        if (!byIp(`local:${ctx.ip}`)) return ctx.redirect('/local-signin', 'Too many tries. Wait 15 minutes.', 'error');
        const u = email === cfg.breakglassEmail ? await db.get("SELECT * FROM users WHERE email = ? AND status = 'active'", [email]) : null;
        const isAdmin = u ? await db.get('SELECT ur.id FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = ? AND r.code = ?', [u.id, opt.adminRole]) : null;
        const fail = async () => { await S.audit(ctx, 'breakglass.failed', null, null, { email: email.slice(0, 100) }); return ctx.redirect('/local-signin', 'The e-mail address or the password is wrong.', 'error'); };
        if (!u || !isAdmin || !u.password_hash) return fail();
        if (isLocked(u)) return ctx.redirect('/local-signin', 'Too many wrong passwords. Wait 15 minutes.', 'error');
        if (!(await checkPassword(String(req.body.password ?? ''), u.password_hash))) { await recordFailedLogin(db, u); return fail(); }
        await ctx.signIn(u.id);
        await db.insert('sso_sessions', { session_id: ctx.session.id, kind: 'local', created_at: now() });
        await db.update('users', u.id, { last_login_at: now(), failed_logins: 0, locked_until: null });
        await S.audit({ user: u, ip: ctx.ip }, 'breakglass.used', 'user', u.id);
        if (cfg.notifyEmail) await S.mail.queue({ to: cfg.notifyEmail, template: 'sso.breakglass', vars: { email: u.email, time: now(), ip: ctx.ip ?? '' } });
        res.redirect(303, '/admin');
      });
    },
  };
}
