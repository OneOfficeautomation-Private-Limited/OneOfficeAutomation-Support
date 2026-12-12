// How portal-core plugs in the shared frame (packages/portal-frame): the switch, who the person is (company, roles)
// and the tree built from the modules' menus. Switch: PORTAL_FRAME=off brings back the old header and footer.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderFrame, treeFromMenu, railFromCookie } from '@ooa-portals/portal-frame/frame.mjs';
import { makeT, pickLang } from '@ooa-portals/portal-frame/text.mjs';

export const frameOn = (config) => String(config?.env?.PORTAL_FRAME ?? process.env.PORTAL_FRAME ?? 'on').toLowerCase() !== 'off';

/** "Company · Role" for the person (one query each; empty parts left out). */
export async function frameDetail(db, u) {
  if (!u) return '';
  if (u.status !== 'active') return 'Waiting for approval';
  const org = u.org_id ? await db.get('SELECT name FROM organisations WHERE id = ?', [u.org_id]).catch(() => null) : null;
  const roles = (await db.all('SELECT r.name FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = ? ORDER BY r.id', [u.id]).catch(() => []))
    .map((r) => r.name);
  const role = roles.length > 1 ? `${roles[0]} +${roles.length - 1}` : (roles[0] ?? '');
  return [org?.name, role].filter(Boolean).join(' · ');
}

/** The words for this request (frame and kit text, in the person's language: ?lang=, the ooa_lang cookie every
 *  subdomain shares, their profile, then the browser). Kept on ctx so a page and the frame use the same. */
export function frameWords(ctx) {
  if (ctx.words) return ctx.words;
  const req = ctx.req ?? {};
  const q = String([].concat(ctx.query?.lang ?? req.query?.lang ?? '')[0] ?? '');
  const lang = pickLang({ query: q || ctx.user?.locale, cookie: req.headers?.cookie, accept: req.headers?.['accept-language'] });
  const t = makeT(lang, ...(ctx.S?.config?.site?.words ? [ctx.S.config.site.words(lang)] : []));
  ctx.words = t;
  return t;
}

/**
 * The sign-in choices when nobody is signed in (list item 25): the portal's settings (site.signIn) choose which of
 * register / customer / employee show, in that order. With single sign-on on, Register goes to .com's sign-up and
 * comes back here; Employee sign-in asks .com for two-step sign-in and is the only way into staff screens.
 */
export function signInChoices(S, next = '') {
  const sso = S?.config?.sso;
  const want = S?.config?.site?.signIn ?? (sso?.enabled ? ['register', 'customer', 'employee'] : ['customer']);
  const back = `${S?.config?.baseUrl ?? ''}/signin${next}`;
  const href = {
    register: sso?.enabled ? `${sso.issuer}/signup?continue=${encodeURIComponent(back)}&portal=${encodeURIComponent(sso.portal)}` : '/signup',
    customer: `/signin${next}`,
    employee: `/signin${next ? `${next}&` : '?'}as=staff`,
  };
  return want.filter((k) => href[k]).map((kind) => ({ kind, href: href[kind] }));
}

/** The page body in the frame. content: the trusted HTML of the page (hero, flash and main). A portal may set
 *  ctx.frameDetail to say better who the person is (partners: the partner company and partner role). */
export function framePage(ctx, { title, content, next = '', actions = '' }) {
  const S = ctx.S;
  const site = S?.config?.site ?? {};
  const portal = site.label ?? 'Portal';
  const u = ctx.user;
  const t = frameWords(ctx);
  const sso = S?.config?.sso;
  return renderFrame({
    t,
    lang: t.lang,
    portal,
    site: sso?.portal ?? site.key ?? '',
    home: '/',
    path: ctx.req?.originalUrl ?? ctx.path ?? '/',
    title,
    tree: treeFromMenu(ctx.menu ?? []),
    user: u ? { name: u.name, detail: ctx.frameDetail ?? u.frameDetail ?? '' } : null,
    accountHref: sso?.enabled ? `${sso.issuer}/account` : '/me',
    signOut: { action: '/signout', csrf: ctx.csrf ?? '' },
    signIn: signInChoices(S, next),
    signInOnPage: Boolean(ctx.signInOnPage),
    helpHref: site.helpHref ?? '',
    search: site.search ? { ...site.search, value: String([].concat(ctx.query?.[site.search.name ?? 'q'] ?? '')[0] ?? '') } : null,
    actions,
    logoSrc: '/static/brand/logo.svg',
    rail: railFromCookie(ctx.req?.headers?.cookie),
    langHref: (code) => { const q = new URLSearchParams(String(ctx.req?.originalUrl ?? '').split('?')[1] ?? ''); q.set('lang', code); return `?${q}`; },
    content,
  });
}

/** A short hash of the frame's and the core's stylesheets and script, added to their addresses (?v=) so a new release is
 *  picked up at once although browsers keep the files for an hour. */
let version = null;
export function assetVersion() {
  if (version) return version;
  const h = createHash('sha256');
  for (const u of ['@ooa-portals/portal-frame/frame.css', '@ooa-portals/portal-frame/frame.js', '@ooa-portals/portal-frame/kit.css']) h.update(readFileSync(fileURLToPath(import.meta.resolve(u))));
  h.update(readFileSync(new URL('../public/app.css', import.meta.url)));
  version = h.digest('hex').slice(0, 10);
  return version;
}
