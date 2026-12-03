// Accounts: sign-up with e-mail check (and, where the portal wants it, an administrator's approval), sign-in (password,
// Google, GitHub), password reset, invitations, the first administrator (setup token), and each person's own profile.
// Each portal makes its own with createAccountsModule(options); other modules add to the profile page through the
// profileLinks(ctx) and profilePanels(ctx) hooks.
import { html, field, select } from '../html.mjs';
import { render, need, str, forbidden, collect } from '../app.mjs';
import { now } from '../db.mjs';
import {
  hashPassword, checkPassword, passwordProblem, makeEmailToken, useEmailToken, rateLimiter, recordFailedLogin, isLocked,
  authorizeUrl, exchangeCode, PROVIDERS, token, signOutEverywhere, sha256,
} from '../auth.mjs';
import { validEmail } from '../mail.mjs';
import { form, input, button, countrySelect, zoneSelect, table, when, shot, heroSlim } from '../ui.mjs';
import { validTz } from '../time.mjs';
import { locales } from '../i18n.mjs';

const byIp = rateLimiter({ max: 30, windowMs: 15 * 60000 });
const byEmail = rateLimiter({ max: 8, windowMs: 15 * 60000 });
const mailLimit = rateLimiter({ max: 5, windowMs: 60 * 60000 });

const normEmail = (e) => str(e, 254).toLowerCase();
export const safeNext = (n) => (typeof n === 'string' && /^\/(?!\/)[\w\-/?=&%.#]*$/.test(n) ? n : '/');

/** People who may approve sign-ups (permission users.approve). */
export async function approvers(db) {
  return db.all(`SELECT DISTINCT u.* FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN role_permissions rp ON rp.role_id = ur.role_id
    WHERE rp.permission = 'users.approve' AND u.status = 'active'`);
}

/** Gives a person roles by code (missing codes are ignored). */
export async function grantRoles(db, userId, codes) {
  for (const code of codes) {
    const r = await db.get('SELECT id FROM roles WHERE code = ?', [code]);
    if (r && !(await db.get('SELECT id FROM user_roles WHERE user_id = ? AND role_id = ?', [userId, r.id]))) await db.insert('user_roles', { user_id: userId, role_id: r.id });
  }
}

/** Invites a person: an active account without a password and a link (7 days) to set one. Returns the user id. */
export async function invite(S, by, { email, name, orgId = null, audience, roles = [], locale = 'en' }) {
  const db = S.db;
  const e = email.toLowerCase();
  let u = await db.get('SELECT * FROM users WHERE email = ?', [e]);
  if (u && u.password_hash) throw new Error('This e-mail address already has an account.');
  const id = u?.id ?? await db.insert('users', {
    email: e, name, status: 'active', audience, email_verified: 0, org_id: orgId, created_at: now(), time_zone: (await S.settings.get('site.default_tz')) || 'UTC', locale,
  });
  if (u) await db.update('users', id, { status: 'active', org_id: orgId ?? u.org_id, audience, name: name || u.name });
  await grantRoles(db, id, roles);
  const t = await makeEmailToken(db, id, 'invite', 24 * 7);
  await S.mail.queue({ to: e, template: 'account.invite', locale, vars: { name, by: by?.name ?? S.config.site?.name ?? 'ONEOFFICEAUTOMATION', link: `${S.config.baseUrl}/accept?token=${t}` } });
  await S.audit(by, 'user.invite', 'user', id, { email: e, roles });
  return id;
}

/** Sign-in and account pages: the form in a card at the left, the portal's few words (config.site.pitch) and a picture at the right. */
function authPage(ctx, title, body) {
  const p = ctx.S.config.site?.pitch ?? {};
  return render(ctx, {
    title,
    body: html`<div class="auth"><section class="card auth-card"><h1>${title}</h1>${body}</section>
<aside class="auth-aside">${p.title ? html`<h2>${p.title}</h2>` : ''}${p.text ? html`<p class="lead">${p.text}</p>` : ''}${p.points?.length ? html`<ul>${p.points.map((x) => html`<li>${x}</li>`)}</ul>` : ''}
${p.shot ? shot(ctx, p.shot, p.alt ?? '') : ''}</aside></div>`,
  });
}

async function providerButtons(S, next) {
  const out = [];
  for (const [p, def] of Object.entries(PROVIDERS)) if (S.config.oauth?.[p]?.clientId) out.push(html`<a class="btn secondary" href="/oauth/${p}?next=${encodeURIComponent(next)}">Continue with ${def.label}</a> `);
  return out.length ? html`<div class="auth-providers">${out}</div><p class="or">or with your e-mail address</p>` : '';
}

/** People who may approve sign-ups get a message about a new one. */
export async function notifyApprovers(S, u) {
  if (!u.requested_company) return;
  for (const a of await approvers(S.db)) {
    await S.mail.queue({ to: a.email, template: 'account.approval_needed', locale: a.locale, vars: { name: u.name, email: u.email, company: u.requested_company, country: u.country ?? '' } });
  }
}

/**
 * The accounts module of a portal.
 * @param {object} o
 * @param {boolean} [o.approval=true]  new accounts wait for an administrator (support); false: active once the e-mail
 *                                      address is confirmed (store), with o.audience and o.roles
 * @param {string}  [o.audience='partner']  audience of a new account
 * @param {string[]} [o.roles=[]]       roles of a new account that needs no approval
 * @param {boolean} [o.askCompany=true] ask company and country at sign-up
 * @param {(S) => any} [o.signupIntro]  text above the sign-up form
 * @param {(S) => Promise<any>} [o.signupExtra]  more fields on the sign-up form
 * @param {(S, body) => Promise<string>} [o.signupAudience]  the audience chosen on the form
 * @param {(S, user) => Promise<void>} [o.onVerified]  after the e-mail check of an account that waits (default: tell the approvers)
 * @param {Array} [o.settings]  more settings; [o.extraRoles] more built-in roles
 * @param {string} [o.setupNext]  the hint after the first administrator is made
 */
export function createAccountsModule(o = {}) {
  const opt = {
    approval: true, audience: 'partner', roles: [], askCompany: true, settings: [], extraRoles: [], setupNext: 'Next: the settings under Setup.',
    signupIntro: () => 'An administrator checks each request.', signupExtra: async () => '', signupAudience: async () => o.audience ?? 'partner',
    onVerified: notifyApprovers, ...o,
  };
  const newStatus = opt.approval ? 'pending' : 'active';
  /** After the e-mail check: activate (no approval needed), or the portal's own step (approval). */
  const afterVerified = async (S, u) => {
    if (u.status !== 'pending' || !Number(u.email_verified ?? 1)) return;
    if (!opt.approval) {
      await S.db.update('users', u.id, { status: 'active' });
      await grantRoles(S.db, u.id, opt.roles);
      return;
    }
    await opt.onVerified(S, u);
  };
  return {
  id: 'accounts',
  name: 'Accounts and sign-in',
  permissions: [
    { key: 'users.approve', label: 'Approve sign-ups and place people in organisations', group: 'People' },
    { key: 'users.manage', label: 'Add, change and switch off people, give roles', group: 'People', scopes: ['company', 'partner', 'all'] },
  ],
  roles: [
    { code: 'admin', name: 'Administrator', audience: 'staff', description: 'Everything, including settings, roles and parts on/off.', grants: { 'users.approve': 'all', 'users.manage': 'all' } },
    ...opt.extraRoles,
  ],
  settings: [
    { key: 'site.default_tz', value: 'UTC', label: 'Time zone for new accounts', group: 'Site', type: 'tz' },
    { key: 'accounts.signup_open', value: true, label: opt.approval ? 'Anyone may ask for an account (an administrator approves it)' : 'Anyone may make an account', group: 'Accounts', type: 'bool' },
    ...opt.settings,
  ],
  templates: [
    { key: 'account.verify', label: 'Check your e-mail address', subject: 'Confirm your e-mail address for {{portal}}', body: 'Hello {{name}},\n\nOpen this link to confirm your e-mail address (valid for 24 hours):\n{{link}}\n\nIf you did not ask for an account, ignore this message.\n' },
    { key: 'account.exists', label: 'Sign-up with a known address', subject: 'You already have an account at {{portal}}', body: 'Hello,\n\nSomeone asked for an account at {{portal}} with this e-mail address, which already has one.\nIf it was you, sign in or reset your password: {{site}}/forgot\n' },
    { key: 'account.reset', label: 'Password reset', subject: 'Reset your password for {{portal}}', body: 'Hello {{name}},\n\nOpen this link to choose a new password (valid for 1 hour):\n{{link}}\n\nIf you did not ask for it, ignore this message; your password stays as it is.\n' },
    { key: 'account.invite', label: 'Invitation', subject: 'You are invited to {{portal}}', body: 'Hello {{name}},\n\n{{by}} invited you to {{portal}}.\nOpen this link to choose your password (valid for 7 days):\n{{link}}\n' },
    { key: 'account.approved', label: 'Account approved', subject: 'Your account at {{portal}} is ready', body: 'Hello {{name}},\n\nYour account was approved for {{org}}. Sign in: {{site}}/signin\n' },
    { key: 'account.rejected', label: 'Account not approved', subject: 'Your account request at {{portal}}', body: 'Hello {{name}},\n\nWe could not approve your account request.{{reason}}\nIf you think this is a mistake, contact the person who asked you to sign up.\n' },
    { key: 'account.approval_needed', label: 'Sign-up waiting (to approvers)', subject: 'Sign-up waiting: {{name}} ({{company}})', body: '{{name}} <{{email}}> asked for an account for {{company}} ({{country}}).\nApprove or refuse: {{site}}/approvals\n' },
  ],
  menu: () => [],
  routes(r, S) {
    const db = S.db;

    r.get('/signin', async (req, res) => {
      const ctx = req.ctx;
      if (ctx.user) return res.redirect(303, '/');
      await ctx.ensureSession();
      const next = safeNext(req.query.next);
      const signup = await S.settings.get('accounts.signup_open');
      authPage(ctx, 'Sign in', html`${await providerButtons(S, next)}
${form(ctx, '/signin', html`<input type="hidden" name="next" value="${next}">
${field('E-mail address', input('email', '', { type: 'email', required: true, max: 254, autocomplete: 'username' }))}
${field('Password', input('password', '', { type: 'password', required: true, autocomplete: 'current-password' }))}
<p class="row">${button('Sign in')} <a href="/forgot">Forgot the password?</a></p>`)}
${signup ? html`<p>No account yet? <a href="/signup">Ask for one</a>.</p>` : ''}`);
    });

    r.post('/signin', async (req, res) => {
      const ctx = req.ctx;
      const email = normEmail(req.body.email);
      const next = safeNext(req.body.next);
      if (!byIp(ctx.ip) || !byEmail(email)) return ctx.redirect('/signin', 'Too many tries. Wait 15 minutes.', 'error');
      const u = await db.get('SELECT * FROM users WHERE email = ?', [email]);
      const fail = () => ctx.redirect(`/signin?next=${encodeURIComponent(next)}`, 'The e-mail address or the password is wrong.', 'error');
      if (!u || !u.password_hash) { await hashPassword('x'.repeat(12)); return fail(); }
      if (isLocked(u)) return ctx.redirect('/signin', 'Too many wrong passwords. Wait 15 minutes or reset the password.', 'error');
      if (!(await checkPassword(String(req.body.password ?? ''), u.password_hash))) { await recordFailedLogin(db, u); return fail(); }
      if (!['active', 'pending'].includes(u.status)) return ctx.redirect('/signin', 'This account is switched off.', 'error');
      if (!Number(u.email_verified)) {
        const t = await makeEmailToken(db, u.id, 'verify', 24);
        await S.mail.queue({ to: u.email, template: 'account.verify', locale: u.locale, vars: { name: u.name, link: `${S.config.baseUrl}/verify?token=${t}` } });
        return ctx.redirect('/signin', 'Confirm your e-mail address first: we sent you a new link.', 'warn');
      }
      await ctx.signIn(u.id);
      await S.audit({ user: u, ip: ctx.ip }, 'user.signin', 'user', u.id, { method: 'password' });
      res.redirect(303, u.status === 'pending' ? '/waiting' : next);
    });

    r.post('/signout', async (req, res) => { await req.ctx.signOut(); res.redirect(303, '/signin'); });

    // ---- sign-up ----
    r.get('/signup', async (req, res) => {
      const ctx = req.ctx;
      if (!(await S.settings.get('accounts.signup_open'))) return authPage(ctx, 'Accounts', html`<p>Accounts are given by invitation. Ask your partner or your ONEOFFICEAUTOMATION contact.</p>`);
      await ctx.ensureSession();
      authPage(ctx, opt.approval ? 'Ask for an account' : 'Make an account', html`<p class="muted">${await opt.signupIntro(S)}</p>
${await providerButtons(S, opt.approval ? '/waiting' : '/')}
${form(ctx, '/signup', html`
${field('Your name', input('name', '', { required: true, autocomplete: 'name' }))}
${field(opt.askCompany ? 'Work e-mail address' : 'E-mail address', input('email', '', { type: 'email', required: true, max: 254, autocomplete: 'email' }))}
${opt.askCompany ? html`${field('Company', input('company', '', { required: true }))}
${field('Country', countrySelect('country', '', { required: true }))}` : ''}
${await opt.signupExtra(S)}
${field('Password', input('password', '', { type: 'password', required: true, autocomplete: 'new-password' }), 'At least 12 characters, not only letters.')}
<p>${button(opt.approval ? 'Ask for the account' : 'Make the account')}</p>`)}`);
    });

    r.post('/signup', async (req, res) => {
      const ctx = req.ctx;
      if (!(await S.settings.get('accounts.signup_open'))) return forbidden(ctx);
      if (!byIp(`signup:${ctx.ip}`)) return ctx.redirect('/signup', 'Too many tries. Wait 15 minutes.', 'error');
      const email = normEmail(req.body.email);
      const name = str(req.body.name);
      const company = str(req.body.company);
      const country = str(req.body.country, 2).toUpperCase();
      const audience = await opt.signupAudience(S, req.body);
      const pw = String(req.body.password ?? '');
      if (!validEmail(email) || !name || (opt.askCompany && (!company || !/^[A-Z]{2}$/.test(country)))) return ctx.redirect('/signup', 'Fill in every field with a valid value.', 'error');
      const problem = passwordProblem(pw, email);
      if (problem) return ctx.redirect('/signup', problem, 'error');
      const done = () => ctx.redirect('/signin', 'Check your e-mail: we sent a link to confirm the address.');
      const have = await db.get('SELECT * FROM users WHERE email = ?', [email]);
      if (have) {
        if (mailLimit(email)) await S.mail.queue({ to: email, template: 'account.exists' });
        return done();
      }
      const id = await db.insert('users', {
        email, name, password_hash: await hashPassword(pw), status: 'pending', audience, email_verified: 0, requested_company: company || null, country: country || null,
        created_at: now(), time_zone: (await S.settings.get('site.default_tz')) || 'UTC', locale: 'en',
      });
      const t = await makeEmailToken(db, id, 'verify', 24);
      await S.mail.queue({ to: email, template: 'account.verify', vars: { name, link: `${S.config.baseUrl}/verify?token=${t}` } });
      await S.audit({ user: { id }, ip: ctx.ip }, 'user.signup', 'user', id, { company, country, audience });
      return done();
    });

    r.get('/verify', async (req, res) => {
      const ctx = req.ctx;
      const id = await useEmailToken(db, String(req.query.token ?? ''), 'verify');
      if (!id) return authPage(ctx, 'Link not valid', html`<p>The link is old or was used already. <a href="/signin">Sign in</a> to get a new one.</p>`);
      await db.update('users', id, { email_verified: 1 });
      const u = await db.get('SELECT * FROM users WHERE id = ?', [id]);
      await afterVerified(S, u);
      await ctx.redirect('/signin', 'Your e-mail address is confirmed. Sign in.');
    });

    r.get('/waiting', async (req, res) => {
      const ctx = req.ctx;
      if (!ctx.user) return res.redirect(303, '/signin');
      if (ctx.user.status === 'active' || !opt.approval) return res.redirect(303, '/');
      const u = ctx.user;
      authPage(ctx, 'Waiting for approval', html`<p>Thank you, ${u.name}. An administrator checks your request and places you in your organisation. You get an e-mail when it is done.</p>
${!u.requested_company || !u.country ? form(ctx, '/waiting', html`<p>Tell us where you work, so we can place you:</p>
${field('Company', input('company', u.requested_company, { required: true }))}
${field('Country', countrySelect('country', u.country, { required: true }))}
<p>${button('Save')}</p>`) : html`<p class="muted">Company: ${u.requested_company}</p>`}`);
    });
    r.post('/waiting', async (req, res) => {
      const ctx = req.ctx;
      if (!ctx.user || ctx.user.status !== 'pending') return res.redirect(303, '/');
      const company = str(req.body.company);
      const country = str(req.body.country, 2).toUpperCase();
      if (!company || !/^[A-Z]{2}$/.test(country)) return ctx.redirect('/waiting', 'Fill in both fields.', 'error');
      await db.update('users', ctx.user.id, { requested_company: company, country });
      await afterVerified(S, { ...ctx.user, requested_company: company, country });
      await ctx.redirect('/waiting', 'Saved.');
    });

    // ---- password reset ----
    r.get('/forgot', async (req, res) => {
      const ctx = req.ctx;
      await ctx.ensureSession();
      authPage(ctx, 'Reset the password', form(ctx, '/forgot', html`${field('E-mail address', input('email', '', { type: 'email', required: true, max: 254 }))}<p>${button('Send the link')}</p>`));
    });
    r.post('/forgot', async (req, res) => {
      const ctx = req.ctx;
      const email = normEmail(req.body.email);
      if (byIp(`forgot:${ctx.ip}`) && mailLimit(email)) {
        const u = await db.get("SELECT * FROM users WHERE email = ? AND status IN ('active', 'pending')", [email]);
        if (u) {
          const t = await makeEmailToken(db, u.id, 'reset', 1);
          await S.mail.queue({ to: u.email, template: 'account.reset', locale: u.locale, vars: { name: u.name, link: `${S.config.baseUrl}/reset?token=${t}` } });
        }
      }
      await ctx.redirect('/signin', 'If the address has an account, a link is on its way.');
    });
    const setPasswordPage = (ctx, action, t, title, withName) => authPage(ctx, title, form(ctx, action, html`<input type="hidden" name="token" value="${t}">
${withName ? field('Your name', input('name', withName === true ? '' : withName, { required: true })) : ''}
${field('New password', input('password', '', { type: 'password', required: true, autocomplete: 'new-password' }), 'At least 12 characters, not only letters.')}
<p>${button('Save the password')}</p>`));
    r.get('/reset', async (req, res) => { await req.ctx.ensureSession(); setPasswordPage(req.ctx, '/reset', str(req.query.token, 100), 'Choose a new password'); });
    r.post('/reset', async (req, res) => {
      const ctx = req.ctx;
      const t = str(req.body.token, 100);
      const pw = String(req.body.password ?? '');
      const row = await db.get('SELECT u.email FROM email_tokens et JOIN users u ON u.id = et.user_id WHERE et.token_hash = ?', [sha256(t)]);
      const problem = passwordProblem(pw, row?.email);
      if (problem) return ctx.redirect(`/reset?token=${encodeURIComponent(t)}`, problem, 'error');
      const id = await useEmailToken(db, t, 'reset');
      if (!id) return ctx.redirect('/forgot', 'The link is old or was used already. Ask for a new one.', 'error');
      await db.update('users', id, { password_hash: await hashPassword(pw), failed_logins: 0, locked_until: null, email_verified: 1 });
      await signOutEverywhere(db, id);
      await S.audit({ user: { id }, ip: ctx.ip }, 'user.password_reset', 'user', id);
      await ctx.redirect('/signin', 'Password saved. Sign in.');
    });

    // ---- invitation ----
    r.get('/accept', async (req, res) => { await req.ctx.ensureSession(); setPasswordPage(req.ctx, '/accept', str(req.query.token, 100), 'Welcome: choose your password', true); });
    r.post('/accept', async (req, res) => {
      const ctx = req.ctx;
      const t = str(req.body.token, 100);
      const pw = String(req.body.password ?? '');
      const problem = passwordProblem(pw);
      if (problem) return ctx.redirect(`/accept?token=${encodeURIComponent(t)}`, problem, 'error');
      const id = await useEmailToken(db, t, 'invite');
      if (!id) return ctx.redirect('/signin', 'The invitation is old or was used. Ask for a new one.', 'error');
      const name = str(req.body.name);
      await db.update('users', id, { password_hash: await hashPassword(pw), email_verified: 1, ...(name ? { name } : {}) });
      await ctx.signIn(id);
      await S.audit({ user: { id }, ip: ctx.ip }, 'user.accept_invite', 'user', id);
      await ctx.redirect('/', 'Welcome.');
    });

    // ---- Google and GitHub ----
    r.get('/oauth/:provider', async (req, res) => {
      const ctx = req.ctx;
      const p = req.params.provider;
      const cfg = S.config.oauth?.[p];
      if (!PROVIDERS[p] || !cfg?.clientId) return forbidden(ctx);
      await ctx.ensureSession();
      const state = token(24);
      await db.update('sessions', ctx.session.id, { oauth_state: `${state}|${safeNext(req.query.next)}`.slice(0, 64) });
      res.redirect(303, authorizeUrl(p, { clientId: cfg.clientId, redirectUri: `${S.config.baseUrl}/oauth/${p}/callback`, state }));
    });
    r.get('/oauth/:provider/callback', async (req, res) => {
      const ctx = req.ctx;
      const p = req.params.provider;
      const cfg = S.config.oauth?.[p];
      if (!PROVIDERS[p] || !cfg?.clientId || !ctx.session?.oauth_state) return forbidden(ctx);
      const [state, next] = ctx.session.oauth_state.split('|');
      await db.update('sessions', ctx.session.id, { oauth_state: null });
      if (!req.query.state || req.query.state !== state || !req.query.code) return ctx.redirect('/signin', 'The sign-in was interrupted. Try again.', 'error');
      let prof;
      try {
        prof = await exchangeCode(p, { clientId: cfg.clientId, clientSecret: cfg.clientSecret, redirectUri: `${S.config.baseUrl}/oauth/${p}/callback`, code: String(req.query.code) });
      } catch (e) { S.log.warn?.(`oauth ${p}: ${e.message}`); return ctx.redirect('/signin', `${PROVIDERS[p].label} did not confirm the sign-in. Try again.`, 'error'); }
      let u = null;
      const ident = await db.get('SELECT * FROM identities WHERE provider = ? AND subject = ?', [p, prof.subject]);
      if (ident) u = await db.get('SELECT * FROM users WHERE id = ?', [ident.user_id]);
      else {
        if (!prof.email || !prof.verified) return ctx.redirect('/signin', `${PROVIDERS[p].label} did not share a confirmed e-mail address.`, 'error');
        const email = prof.email.toLowerCase();
        u = await db.get('SELECT * FROM users WHERE email = ?', [email]);
        if (!u) {
          if (!(await S.settings.get('accounts.signup_open'))) return ctx.redirect('/signin', 'Accounts are given by invitation.', 'error');
          const id = await db.insert('users', {
            email, name: str(prof.name) || email, status: newStatus, audience: opt.audience, email_verified: 1, created_at: now(),
            time_zone: (await S.settings.get('site.default_tz')) || 'UTC', locale: 'en',
          });
          if (!opt.approval) await grantRoles(db, id, opt.roles);
          u = await db.get('SELECT * FROM users WHERE id = ?', [id]);
          await S.audit({ user: u, ip: ctx.ip }, 'user.signup', 'user', id, { provider: p });
        } else if (!Number(u.email_verified)) await db.update('users', u.id, { email_verified: 1 });
        await db.insert('identities', { user_id: u.id, provider: p, subject: prof.subject, created_at: now() });
      }
      if (!u || !['active', 'pending'].includes(u.status)) return ctx.redirect('/signin', 'This account is switched off.', 'error');
      await ctx.signIn(u.id);
      await S.audit({ user: u, ip: ctx.ip }, 'user.signin', 'user', u.id, { method: p });
      res.redirect(303, u.status === 'pending' ? '/waiting' : safeNext(next));
    });

    // ---- the first administrator ----
    r.get('/setup', async (req, res) => {
      const ctx = req.ctx;
      if (!S.config.setupToken || (await hasAdmin(db))) return forbidden(ctx);
      await ctx.ensureSession();
      authPage(ctx, 'First administrator', html`<p class="muted">Enter the setup token from the server's settings file. It works only while no administrator exists.</p>
${form(ctx, '/setup', html`${field('Setup token', input('setup_token', '', { type: 'password', required: true }))}
${field('Your name', input('name', '', { required: true }))}
${field('E-mail address', input('email', '', { type: 'email', required: true, max: 254 }))}
${field('Time zone', zoneSelect('time_zone', 'UTC'))}
${field('Password', input('password', '', { type: 'password', required: true, autocomplete: 'new-password' }))}
<p>${button('Create the administrator')}</p>`)}`);
    });
    r.post('/setup', async (req, res) => {
      const ctx = req.ctx;
      if (!S.config.setupToken || (await hasAdmin(db))) return forbidden(ctx);
      if (!byIp(`setup:${ctx.ip}`)) return ctx.redirect('/setup', 'Too many tries. Wait 15 minutes.', 'error');
      const { timingSafeEqual } = await import('node:crypto');
      const a = Buffer.from(String(req.body.setup_token ?? ''));
      const b = Buffer.from(S.config.setupToken);
      if (a.length !== b.length || !timingSafeEqual(a, b)) return ctx.redirect('/setup', 'The setup token is wrong.', 'error');
      const email = normEmail(req.body.email);
      const pw = String(req.body.password ?? '');
      const problem = passwordProblem(pw, email) ?? (validEmail(email) ? null : 'The e-mail address is not valid.');
      if (problem) return ctx.redirect('/setup', problem, 'error');
      const existing = await db.get('SELECT id FROM users WHERE email = ?', [email]);
      const vals = { name: str(req.body.name) || email, password_hash: await hashPassword(pw), status: 'active', audience: 'staff', email_verified: 1, time_zone: str(req.body.time_zone, 60) || 'UTC' };
      const id = existing ? (await db.update('users', existing.id, vals), existing.id) : await db.insert('users', { email, created_at: now(), locale: 'en', ...vals });
      await grantRoles(db, id, ['admin']);
      await ctx.signIn(id);
      await S.audit({ user: { id }, ip: ctx.ip }, 'setup.first_admin', 'user', id);
      await ctx.redirect('/admin', `You are the administrator. ${opt.setupNext}`);
    });

    // ---- own profile ----
    r.get('/me', need(), async (req, res) => {
      const ctx = req.ctx;
      const u = ctx.user;
      const idents = await db.all('SELECT * FROM identities WHERE user_id = ?', [u.id]);
      const sessions = await db.all('SELECT * FROM sessions WHERE user_id = ? ORDER BY last_seen_at DESC', [u.id]);
      const roles = await db.all('SELECT r.name FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = ?', [u.id]);
      const org = u.org_id ? await db.get('SELECT name FROM organisations WHERE id = ?', [u.org_id]) : null;
      const links = await collect(ctx, 'profileLinks');
      const panels = await collect(ctx, 'profilePanels');
      render(ctx, {
        title: 'My account',
        hero: heroSlim({ crumbs: [['/', 'Home'], 'My account'], title: 'My account', lead: html`${u.email}${org ? html` · ${org.name}` : ''} · ${roles.map((r) => r.name).join(', ') || 'No role yet'}` }),
        body: html`${links.length ? html`<p class="row">${links}</p>` : ''}
${panels}
<div class="cols">
<section class="card"><h2>Profile</h2>${form(ctx, '/me', html`
${field('Name', input('name', u.name, { required: true }))}
${field('Phone', input('phone', u.phone, { max: 50 }))}
${field('Time zone', zoneSelect('time_zone', u.time_zone), 'Times on every page are shown in this zone.')}
${field('Language', select('locale', locales().map((l) => ({ value: l, label: l })), u.locale))}
<p>${button('Save')}</p>`)}</section>
<section class="card"><h2>Password</h2>${form(ctx, '/me/password', html`
${u.password_hash ? field('Current password', input('current', '', { type: 'password', required: true, autocomplete: 'current-password' })) : html`<p class="muted">You sign in with ${idents.map((i) => PROVIDERS[i.provider]?.label ?? i.provider).join(', ') || 'an invitation link'}. You may add a password.</p>`}
${field('New password', input('password', '', { type: 'password', required: true, autocomplete: 'new-password' }))}
<p>${button('Change the password')}</p>`)}</section>
</div>
<section class="card"><h2>Signed in on</h2>${table(sessions, [
  { label: 'Since', cell: (s) => when(ctx, s.created_at) }, { label: 'Last seen', cell: (s) => when(ctx, s.last_seen_at) },
  { label: 'Browser', cell: (s) => html`<span class="muted">${(s.user_agent ?? '').slice(0, 90)}</span>${s.id === ctx.session.id ? html` <strong>(this one)</strong>` : ''}` },
])}${form(ctx, '/me/signout-all', button('Sign out everywhere else', { kind: 'secondary' }))}</section>`,
      });
    });
    r.post('/me', need(), async (req, res) => {
      const ctx = req.ctx;
      const tz = str(req.body.time_zone, 60);
      const loc = str(req.body.locale, 10);
      await db.update('users', ctx.user.id, {
        name: str(req.body.name) || ctx.user.name, phone: str(req.body.phone, 50) || null,
        time_zone: validTz(tz) ? tz : ctx.user.time_zone, locale: locales().includes(loc) ? loc : 'en',
      });
      await ctx.redirect('/me', 'Saved.');
    });
    r.post('/me/password', need(), async (req, res) => {
      const ctx = req.ctx;
      const u = ctx.user;
      if (u.password_hash && !(await checkPassword(String(req.body.current ?? ''), u.password_hash))) return ctx.redirect('/me', 'The current password is wrong.', 'error');
      const problem = passwordProblem(String(req.body.password ?? ''), u.email);
      if (problem) return ctx.redirect('/me', problem, 'error');
      await db.update('users', u.id, { password_hash: await hashPassword(String(req.body.password)) });
      await db.run('DELETE FROM sessions WHERE user_id = ? AND id <> ?', [u.id, ctx.session.id]);
      await ctx.audit('user.password_change', 'user', u.id);
      await ctx.redirect('/me', 'Password changed. Other sign-ins were ended.');
    });
    r.post('/me/signout-all', need(), async (req, res) => {
      const ctx = req.ctx;
      await db.run('DELETE FROM sessions WHERE user_id = ? AND id <> ?', [ctx.user.id, ctx.session.id]);
      await ctx.redirect('/me', 'Signed out everywhere else.');
    });
  },
  };
}

async function hasAdmin(db) {
  return Boolean(await db.get("SELECT u.id FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id WHERE r.code = 'admin' AND u.status = 'active' LIMIT 1"));
}
