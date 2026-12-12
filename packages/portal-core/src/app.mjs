// The web app frame shared by the portals: modules (declare, migrate, seed, switch on/off), the request context (session,
// person, access, CSRF, flash, menu), security headers, static files, error pages and background jobs.
// A portal passes config.site = { id, name, cookie, css? } and config.publicDir (its own static files, served first).
import express from 'express';
import { timingSafeEqual } from 'node:crypto';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate, now } from './db.mjs';
import { coreModule, settingsService, listsService, auditService, eventBus, defineSettings, defineList } from './kernel.mjs';
import { definePermissions, defineRole, loadAccess, has, seedRoles } from './rbac.mjs';
import { mailService, defineTemplates } from './mail.mjs';
import { SESSION_COOKIE as DEFAULT_COOKIE, SESSION_DAYS, findSession, createSession, signInSession } from './auth.mjs';
import { page, html } from './html.mjs';
import { frameOn, frameDetail } from './frame.mjs';
import { translator, defineTexts } from './i18n.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export { express };
const NO_ACCESS = { grants: new Map(), teams: [], regions: [], partnerOrgs: [] };

/** Puts modules in an order where each comes after the modules it depends on. */
export function orderModules(mods) {
  const byId = new Map(mods.map((m) => [m.id, m]));
  const out = [];
  const state = new Map();
  const visit = (m, trail) => {
    if (state.get(m.id) === 2) return;
    if (state.get(m.id) === 1) throw new Error(`Modules depend on each other in a circle: ${[...trail, m.id].join(' -> ')}`);
    state.set(m.id, 1);
    for (const d of m.depends ?? []) {
      const dep = byId.get(d);
      if (!dep) throw new Error(`Module ${m.id} needs module ${d}, which is not installed`);
      visit(dep, [...trail, m.id]);
    }
    state.set(m.id, 2);
    out.push(m);
  };
  for (const m of mods) visit(m, []);
  return out;
}

// ---------- small helpers for route handlers ----------
export const str = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
export const int = (v) => { const n = Number.parseInt(v, 10); return Number.isFinite(n) ? n : null; };
export const ids = (v) => (Array.isArray(v) ? v : v == null || v === '' ? [] : [v]).map(int).filter((n) => n != null);
export const checked = (v) => v === 'on' || v === '1' || v === 'true';

function sameText(a, b) {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

/** Sends a page. hero: an optional band above the content (ui.mjs heroFull / heroSlim). */
export function render(ctx, { title, body, status = 200, wide = false, hero = '' }) {
  ctx.menu = buildMenu(ctx);
  ctx.res.status(status).type('html').send(String(page(ctx, { title, body, wide, hero })));
}
/** The menu: items marked public for everyone, the others for active people with the permission. */
function buildMenu(ctx) {
  if (!ctx.S?.modules) return [];
  const active = ctx.user?.status === 'active';
  const items = [];
  for (const m of ctx.S.modules) {
    if (!ctx.S.enabled.has(m.id) || !m.menu) continue;
    for (const it of m.menu(ctx) ?? []) {
      if (it.public && !it.perm) { if (!active || !it.anonymousOnly) items.push(it); continue; }
      if (active && (!it.perm || [].concat(it.perm).some((p) => has(ctx.user, p)))) items.push(it);
    }
  }
  return items.sort((a, b) => (a.order ?? 50) - (b.order ?? 50));
}
/** What the enabled modules return from a hook (profileLinks, profilePanels, setupLinks, ...), flattened, in module order. */
export async function collect(ctx, hook, ...args) {
  const out = [];
  for (const m of ctx.S.modules) {
    if (!ctx.S.enabled.has(m.id) || typeof m[hook] !== 'function') continue;
    const got = await m[hook](ctx, ...args);
    if (Array.isArray(got)) out.push(...got.filter(Boolean)); else if (got) out.push(got);
  }
  return out;
}

export function notFound(ctx) {
  render(ctx, { status: 404, title: ctx.t('error.notfound'), body: html`<h1>${ctx.t('error.notfound')}</h1><p><a href="/">Home</a></p>` });
}
export function forbidden(ctx) {
  render(ctx, { status: 403, title: ctx.t('error.forbidden'), body: html`<h1>${ctx.t('error.forbidden')}</h1><p class="muted">Ask your administrator if you need it.</p>` });
}

/** Route guard: signed in, approved, and (when given) holding one of the permissions in some scope. */
export const need = (perm) => (req, res, next) => {
  const c = req.ctx;
  if (!c.user) return res.redirect(303, `/signin?next=${encodeURIComponent(req.originalUrl)}`);
  if (c.user.status !== 'active') return res.redirect(303, '/waiting');
  if (perm && ![].concat(perm).some((p) => has(c.user, p))) return forbidden(c);
  next();
};

export async function createApp({ db, config, modules, log = console }) {
  const all = orderModules([coreModule, ...modules]);
  for (const m of all) {
    definePermissions(m.permissions ?? []);
    for (const r of m.roles ?? []) defineRole(r);
    defineSettings(m.settings ?? []);
    for (const l of m.lists ?? []) defineList(l);
    defineTemplates(m.templates ?? []);
    for (const [loc, t] of Object.entries(m.texts ?? {})) defineTexts(loc, t);
  }
  await migrate(db, all);
  const S = { db, config, log, modules: all, settings: settingsService(db), lists: listsService(db), audit: auditService(db), events: eventBus(log), enabled: new Set() };
  S.mail = mailService({ db, config, log });
  S.module = (id) => all.find((m) => m.id === id);
  S.reloadModules = async () => {
    const state = new Map((await db.all('SELECT module, enabled FROM module_state')).map((r) => [r.module, Number(r.enabled) === 1]));
    S.enabled = new Set(all.filter((m) => !m.optional || (state.has(m.id) ? state.get(m.id) : m.enabledByDefault !== false)).map((m) => m.id));
  };
  /** Switches an optional module; refuses when an enabled module needs it, or when it needs a disabled one. */
  S.setModule = async (id, on) => {
    const m = S.module(id);
    if (!m?.optional) throw new Error('This part cannot be switched off.');
    if (on) {
      const missing = (m.depends ?? []).filter((d) => !S.enabled.has(d));
      if (missing.length) throw new Error(`Switch on ${missing.map((d) => S.module(d).name).join(', ')} first.`);
    } else {
      const users = all.filter((x) => S.enabled.has(x.id) && (x.depends ?? []).includes(id));
      if (users.length) throw new Error(`${users.map((x) => x.name).join(', ')} need this part.`);
    }
    await db.upsert('module_state', { module: id }, { enabled: on ? 1 : 0 });
    await S.reloadModules();
  };
  await S.reloadModules();
  await seedRoles(db);
  await S.lists.seed();
  for (const m of all) await m.seed?.(S);
  for (const m of all) m.listen?.(S, (name, fn) => S.events.on(name, (p, n) => (S.enabled.has(m.id) ? fn(p, n) : undefined)));

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');
  app.set('query parser', 'simple');
  const baseOrigin = new URL(config.baseUrl).origin;
  // forms may also lead to the sign-in service (sign-out goes on to oneofficeautomation.com)
  const formAction = ["'self'", ...(config.sso?.enabled && config.sso.issuer ? [new URL(config.sso.issuer).origin] : [])].join(' ');
  const SESSION_COOKIE = config.site?.cookie ?? DEFAULT_COOKIE;

  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': `default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action ${formAction}`,
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()', 'Cache-Control': 'no-store',
    });
    next();
  });
  // brand.css: the portal's copy (put there by the deploy) or the shared one in the repository
  const brandCss = [config.publicDir && path.join(config.publicDir, 'brand.css'), path.join(here, '../../brand/brand.css')].filter(Boolean).find(existsSync);
  const brand = brandCss ? readFileSync(brandCss, 'utf8') : '';
  app.get('/static/brand.css', (req, res) => res.set('Cache-Control', 'public, max-age=3600').type('css').send(brand));
  // brand/ (logo, icons, fonts, screenshots) next to brand.css, which loads its fonts from brand/fonts/: the portal's copy
  // (put there by the deploy) or the shared one in the repository. No directory pages, no index files.
  const brandDir = [config.publicDir && path.join(config.publicDir, 'brand'), path.join(here, '../../brand/brand')].filter(Boolean).find(existsSync);
  S.shots = new Set();
  if (brandDir) {
    const shots = path.join(brandDir, 'shots');
    if (existsSync(shots)) for (const f of readdirSync(shots)) if (/^[a-z0-9-]+\.(png|jpg)$/.test(f)) S.shots.add(f);
    app.use('/static/brand', express.static(brandDir, { index: false, redirect: false, dotfiles: 'ignore', setHeaders: (res) => res.set('Cache-Control', 'public, max-age=86400') }));
  }
  app.get('/favicon.ico', (req, res) => res.redirect(301, '/static/brand/favicon.svg'));
  const staticOpts = { index: false, setHeaders: (res) => res.set('Cache-Control', 'public, max-age=3600') };
  if (config.publicDir) app.use('/static', express.static(config.publicDir, staticOpts));
  app.use('/static', express.static(path.join(here, '../public'), staticOpts));
  // the shared frame (packages/portal-frame): frame.css and frame.js
  const frameDir = path.dirname(fileURLToPath(import.meta.resolve('@ooa-portals/portal-frame/frame.css')));
  app.use('/static/frame', express.static(frameDir, { ...staticOpts, dotfiles: 'ignore', redirect: false }));
  app.get('/healthz', async (req, res) => { await db.get('SELECT 1 AS ok'); res.type('text').send('ok'); });

  app.use(express.urlencoded({ extended: false, limit: '2mb', parameterLimit: 2000 }));

  // the request context
  app.use(async (req, res, next) => {
    const cookies = Object.fromEntries((req.headers.cookie ?? '').split(';').map((c) => c.trim().split('=')).filter((p) => p.length === 2)
      .map(([k, v]) => { try { return [k, decodeURIComponent(v)]; } catch { return [k, '']; } }));
    const ctx = { S, req, res, path: req.path, ip: req.ip, query: req.query, t: translator('en'), tz: 'UTC' };
    req.ctx = ctx;
    if (!req.path.startsWith('/api/')) {
      const sess = await findSession(db, cookies[SESSION_COOKIE]);
      if (sess) {
        ctx.session = sess;
        ctx.csrf = sess.csrf;
        if (sess.flash) { ctx.flash = JSON.parse(sess.flash); await db.run('UPDATE sessions SET flash = NULL WHERE id = ?', [sess.id]); }
        if (sess.user_id) {
          const u = await db.get('SELECT * FROM users WHERE id = ?', [sess.user_id]);
          if (u && (u.status === 'active' || u.status === 'pending')) {
            u.access = u.status === 'active' ? await loadAccess(db, u) : NO_ACCESS;
            ctx.user = u;
            if (frameOn(config)) u.frameDetail = await frameDetail(db, u);
            ctx.tz = u.time_zone || 'UTC';
            ctx.t = translator(u.locale || 'en');
          }
        }
      }
    }
    const setCookie = (token) => res.cookie(SESSION_COOKIE, token, { httpOnly: true, sameSite: 'lax', secure: Boolean(config.secureCookies), path: '/', maxAge: SESSION_DAYS * 86400000 });
    ctx.ensureSession = async () => {
      if (ctx.session) return;
      const s = await createSession(db, { ip: req.ip, userAgent: req.get('user-agent') });
      setCookie(s.token);
      ctx.session = await db.get('SELECT * FROM sessions WHERE id = ?', [s.id]);
      ctx.csrf = ctx.session.csrf;
    };
    ctx.signIn = async (userId) => {
      const s = await signInSession(db, ctx.session?.id, userId, { ip: req.ip, userAgent: req.get('user-agent') });
      setCookie(s.token);
      ctx.session = await db.get('SELECT * FROM sessions WHERE id = ?', [s.id]);
      ctx.csrf = ctx.session.csrf;
    };
    ctx.signOut = async () => {
      if (ctx.session) await db.run('DELETE FROM sessions WHERE id = ?', [ctx.session.id]);
      res.clearCookie(SESSION_COOKIE, { path: '/' });
      ctx.session = null;
    };
    ctx.setFlash = async (text, kind = 'ok') => { await ctx.ensureSession(); await db.run('UPDATE sessions SET flash = ? WHERE id = ?', [JSON.stringify({ text, kind }), ctx.session.id]); };
    ctx.redirect = async (url, text, kind) => { if (text) await ctx.setFlash(text, kind); res.redirect(303, url); };
    ctx.checkCsrf = (value) => Boolean(ctx.session) && sameText(value, ctx.session.csrf);
    ctx.audit = (action, type, id, detail) => S.audit(ctx, action, type, id, detail);
    next();
  });

  // forms: same origin and a matching CSRF token (multipart forms are checked by their handler after parsing)
  app.use((req, res, next) => {
    if (req.method !== 'POST' || req.path.startsWith('/api/')) return next();
    const origin = req.get('origin');
    if (origin && origin !== baseOrigin) return forbidden(req.ctx);
    if (req.is('multipart/form-data')) return next();
    if (!req.ctx.checkCsrf(req.body?._csrf)) return render(req.ctx, { status: 403, title: 'Form expired', body: html`<h1>Form expired</h1><p>${req.ctx.t('error.csrf')}</p>` });
    next();
  });

  for (const m of all) {
    if (!m.routes) continue;
    const r = express.Router();
    m.routes(r, S);
    app.use((req, res, next) => (S.enabled.has(m.id) ? r(req, res, next) : next()));
  }

  app.use((req, res) => (req.path.startsWith('/api/') ? res.status(404).json({ error: 'not_found' }) : notFound(req.ctx)));
  app.use((err, req, res, _next) => {
    if (err.type === 'entity.too.large') return res.status(413).type('text').send('Too large');
    log.error?.(`${req.method} ${req.originalUrl}: ${err.stack ?? err.message}`);
    if (res.headersSent) return res.destroy();
    if (req.path.startsWith('/api/')) return res.status(500).json({ error: 'server_error' });
    const ctx = req.ctx ?? { S, req, res, path: req.path, t: translator('en') };
    render(ctx, { status: 500, title: ctx.t('error.server'), body: html`<h1>${ctx.t('error.server')}</h1><p class="muted">The error was logged. Try again; if it repeats, tell us the time: ${now()} UTC.</p>` });
  });

  // background jobs: one runner at a time per job (database lock), skipped while the module is off
  const timers = [];
  const running = new Set();
  const coreJobs = [
    { name: 'mail', every: 15000, run: () => S.mail.sendDue() },
    { name: 'sessions', every: 3600000, run: () => db.run('DELETE FROM sessions WHERE expires_at < ?', [now()]) },
  ];
  const runJob = async (owner, j) => {
    if (owner && !S.enabled.has(owner.id)) return;
    const key = `${owner?.id ?? 'core'}.${j.name}`;
    if (running.has(key)) return;
    running.add(key);
    try { await db.lock(key, () => j.run(S)); } catch (e) { log.error?.(`job ${key}: ${e.stack ?? e.message}`); } finally { running.delete(key); }
  };
  S.runJobsOnce = async () => { for (const j of coreJobs) await runJob(null, j); for (const m of all) for (const j of m.jobs ?? []) await runJob(m, j); };

  return {
    app, S,
    startJobs() {
      for (const j of coreJobs) timers.push(setInterval(() => runJob(null, j), j.every));
      for (const m of all) for (const j of m.jobs ?? []) timers.push(setInterval(() => runJob(m, j), j.every));
    },
    stopJobs() { for (const t of timers) clearInterval(t); timers.length = 0; },
  };
}
