// Passwords (scrypt), sessions (random token in a cookie, only its hash stored), one-time e-mail tokens,
// sign-in limits, and sign-in with Google or GitHub (authorization code flow).
import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { now, toDate } from './db.mjs';

const scrypt = promisify(scryptCb);
const N = 16384; const R = 8; const P = 1; const KEYLEN = 64;

export const sha256 = (s) => createHash('sha256').update(s).digest('hex');
export const token = (bytes = 32) => randomBytes(bytes).toString('base64url');

export async function hashPassword(pw) {
  const salt = randomBytes(16);
  const key = await scrypt(pw.normalize('NFKC'), salt, KEYLEN, { N, r: R, p: P, maxmem: 64 * 1024 * 1024 });
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${key.toString('base64')}`;
}
export async function checkPassword(pw, stored) {
  if (!stored?.startsWith('scrypt$')) return false;
  const [, n, r, p, salt, key] = stored.split('$');
  const want = Buffer.from(key, 'base64');
  const got = await scrypt(pw.normalize('NFKC'), Buffer.from(salt, 'base64'), want.length, { N: Number(n), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024 });
  return timingSafeEqual(want, got);
}

/** Password rule: at least 12 characters, not only letters or only digits, not the e-mail. */
export function passwordProblem(pw, email = '') {
  if (typeof pw !== 'string' || pw.length < 12) return 'Use at least 12 characters.';
  if (pw.length > 200) return 'Use at most 200 characters.';
  if (/^[a-z]+$/i.test(pw) || /^\d+$/.test(pw)) return 'Mix letters with digits or other characters.';
  if (email && pw.toLowerCase().includes(email.split('@')[0].toLowerCase())) return 'Do not use your e-mail name in the password.';
  return null;
}

// ---------- sessions ----------
/** Default session cookie name; each portal sets its own (config.site.cookie), so two portals never share one. */
export const SESSION_COOKIE = 'ooa_portal';
export const SESSION_DAYS = 14;
const IDLE_HOURS = 12;

export async function createSession(db, { userId = null, ip, userAgent }) {
  const t = token();
  const id = await db.insert('sessions', {
    token_hash: sha256(t), user_id: userId, csrf: token(24), created_at: now(), last_seen_at: now(),
    expires_at: now(new Date(Date.now() + (userId ? SESSION_DAYS : 1) * 86400000)), ip: ip ?? null, user_agent: (userAgent ?? '').slice(0, 300),
  });
  return { id, token: t };
}
export async function findSession(db, t) {
  if (!t || t.length > 100) return null;
  const s = await db.get('SELECT * FROM sessions WHERE token_hash = ?', [sha256(t)]);
  if (!s) return null;
  const nowMs = Date.now();
  if (toDate(s.expires_at).getTime() < nowMs || (s.user_id && toDate(s.last_seen_at).getTime() < nowMs - IDLE_HOURS * 3600000)) {
    await db.run('DELETE FROM sessions WHERE id = ?', [s.id]);
    return null;
  }
  if (nowMs - toDate(s.last_seen_at).getTime() > 60000) await db.run('UPDATE sessions SET last_seen_at = ? WHERE id = ?', [now(), s.id]);
  return s;
}
/** After signing in: a new token (no session fixation) bound to the person. */
export async function signInSession(db, oldSessionId, userId, meta) {
  if (oldSessionId) await db.run('DELETE FROM sessions WHERE id = ?', [oldSessionId]);
  await db.run('UPDATE users SET last_login_at = ?, failed_logins = 0, locked_until = NULL WHERE id = ?', [now(), userId]);
  return createSession(db, { userId, ...meta });
}
export async function signOutEverywhere(db, userId) { await db.run('DELETE FROM sessions WHERE user_id = ?', [userId]); }

// ---------- one-time e-mail tokens: verify, reset, invite ----------
export async function makeEmailToken(db, userId, purpose, hours) {
  const t = token();
  await db.run('UPDATE email_tokens SET used_at = ? WHERE user_id = ? AND purpose = ? AND used_at IS NULL', [now(), userId, purpose]);
  await db.insert('email_tokens', { token_hash: sha256(t), user_id: userId, purpose, expires_at: now(new Date(Date.now() + hours * 3600000)) });
  return t;
}
export async function useEmailToken(db, t, purpose) {
  if (!t || t.length > 100) return null;
  const r = await db.get('SELECT * FROM email_tokens WHERE token_hash = ? AND purpose = ?', [sha256(t), purpose]);
  if (!r || r.used_at || toDate(r.expires_at).getTime() < Date.now()) return null;
  await db.run('UPDATE email_tokens SET used_at = ? WHERE id = ?', [now(), r.id]);
  return r.user_id;
}

// ---------- sign-in limits ----------
/** Per address and per IP: at most `max` tries in `windowMs`. In memory: one process (PM2 runs one). */
export function rateLimiter({ max = 10, windowMs = 15 * 60000 } = {}) {
  const hits = new Map();
  return (key) => {
    const t = Date.now();
    const list = (hits.get(key) ?? []).filter((x) => t - x < windowMs);
    list.push(t);
    hits.set(key, list);
    if (hits.size > 50000) hits.clear();
    return list.length <= max;
  };
}
/** After 5 wrong passwords in a row the account waits 15 minutes. */
export async function recordFailedLogin(db, user) {
  const n = Number(user.failed_logins ?? 0) + 1;
  await db.run('UPDATE users SET failed_logins = ?, locked_until = ? WHERE id = ?', [n, n >= 5 ? now(new Date(Date.now() + 15 * 60000)) : null, user.id]);
}
export const isLocked = (user) => user.locked_until && toDate(user.locked_until).getTime() > Date.now();

// ---------- Google and GitHub ----------
export const PROVIDERS = {
  google: {
    label: 'Google',
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    scope: 'openid email profile',
    async profile(accessToken) {
      const r = await fetch('https://openidconnect.googleapis.com/v1/userinfo', { headers: { Authorization: `Bearer ${accessToken}` } });
      if (!r.ok) throw new Error(`Google answered ${r.status}`);
      const p = await r.json();
      return { subject: String(p.sub), email: p.email, verified: p.email_verified === true, name: p.name || p.email };
    },
  },
  github: {
    label: 'GitHub',
    authorize: 'https://github.com/login/oauth/authorize',
    token: 'https://github.com/login/oauth/access_token',
    scope: 'read:user user:email',
    async profile(accessToken) {
      const h = { Authorization: `Bearer ${accessToken}`, Accept: 'application/vnd.github+json', 'User-Agent': 'ooa-portal' };
      const u = await fetch('https://api.github.com/user', { headers: h });
      if (!u.ok) throw new Error(`GitHub answered ${u.status}`);
      const p = await u.json();
      const e = await fetch('https://api.github.com/user/emails', { headers: h });
      const emails = e.ok ? await e.json() : [];
      const primary = emails.find((x) => x.primary && x.verified) ?? emails.find((x) => x.verified);
      return { subject: String(p.id), email: primary?.email ?? null, verified: Boolean(primary), name: p.name || p.login };
    },
  },
};

export function authorizeUrl(provider, { clientId, redirectUri, state }) {
  const p = PROVIDERS[provider];
  const q = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: p.scope, state });
  if (provider === 'google') q.set('prompt', 'select_account');
  return `${p.authorize}?${q}`;
}
export async function exchangeCode(provider, { clientId, clientSecret, redirectUri, code }) {
  const p = PROVIDERS[provider];
  const r = await fetch(p.token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, code, redirect_uri: redirectUri, grant_type: 'authorization_code' }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`${p.label} refused the sign-in code (${j.error ?? r.status})`);
  return p.profile(j.access_token);
}
