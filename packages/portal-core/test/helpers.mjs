// Shared by the portal-core unit tests: a database (SQLite in memory, or the CI MySQL with TEST_DB=mysql) with the core
// tables made by createApp, and a quiet log.
import { createDb } from '../src/db.mjs';
import { createApp } from '../src/app.mjs';

export const quiet = { info() {}, warn() {}, error() {} };

export function testDb() {
  return createDb(process.env.TEST_DB === 'mysql'
    ? { dialect: 'mysql', host: process.env.DB_HOST ?? '127.0.0.1', port: Number(process.env.DB_PORT ?? 3306), user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME }
    : { dialect: 'sqlite' });
}

/** A database with the core tables and an app with the given modules; baseUrl is not served. */
export async function coreApp({ modules = [], config = {}, log = quiet } = {}) {
  const db = await testDb();
  const made = await createApp({ db, config: { site: { id: 'test', name: 'Test portal', cookie: 'ooa_unit' }, baseUrl: 'http://127.0.0.1:9', dataDir: '.', ...config }, modules, log });
  return { db, ...made };
}

/** A different text each call, so tests that share the MySQL database never collide. */
let n = 0;
export const uniq = (p = 'u') => `${p}${process.pid}${Date.now().toString(36)}${n++}`;

/**
 * A portal with the given modules on a free port, and a browser for it. The browser keeps the portal cookie, never
 * follows redirects, and has its own address (the portal trusts X-Forwarded-For from loopback), so rate limits do not mix.
 */
export async function startPortal({ modules, config = {}, cookie = 'ooa_unit' }) {
  const http = await import('node:http');
  const probe = http.createServer(); await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const port = probe.address().port; await new Promise((r) => probe.close(r));
  const base = `http://127.0.0.1:${port}`;
  const db = await testDb();
  const made = await createApp({ db, config: { site: { id: 'unit', name: 'Unit portal', cookie }, baseUrl: base, dataDir: '.', ...config }, modules, log: quiet });
  const server = made.app.listen(port, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  let ipN = 0;
  const browser = (ip = `10.8.${Math.floor(++ipN / 250)}.${ipN % 250}`) => {
    let jar = '';
    const go = async (path, { method = 'GET', form } = {}) => {
      const res = await fetch(`${base}${path}`, {
        method, redirect: 'manual', body: form ? new URLSearchParams(form).toString() : undefined,
        headers: { cookie: jar, 'x-forwarded-for': ip, ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
      });
      const set = res.headers.get('set-cookie');
      if (set) { const m = set.match(new RegExp(`${cookie}=([^;]*)`)); if (m) jar = m[1] ? `${cookie}=${m[1]}` : ''; }
      return { status: res.status, location: res.headers.get('location') ?? '', text: await res.text() };
    };
    /** GET the page with the form, POST the fields with its CSRF value, then GET where it leads (shows the message). */
    const submit = async (page, action, fields) => {
      const p = await go(page);
      const _csrf = p.text.match(/name="_csrf" value="([^"]+)"/)?.[1];
      if (!_csrf) throw new Error(`no form on ${page} (status ${p.status})`);
      const r = await go(action, { method: 'POST', form: { _csrf, ...fields } });
      const next = r.status === 303 && r.location.startsWith('/') ? await go(r.location) : null;
      return { ...r, next: next?.text ?? '' };
    };
    return { go, submit };
  };
  const close = async () => { server.close(); await db.close(); };
  return { ...made, db, base, browser, close };
}
