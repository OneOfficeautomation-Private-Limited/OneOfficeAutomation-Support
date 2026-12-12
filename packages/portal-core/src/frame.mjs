// How portal-core plugs in the shared frame (packages/portal-frame): the switch, who the person is (company, roles)
// and the tree built from the modules' menus. Switch: PORTAL_FRAME=off brings back the old header and footer.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderFrame, treeFromMenu } from '@ooa-portals/portal-frame/frame.mjs';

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

/** The page body in the frame. content: the trusted HTML of the page (hero, flash and main). A portal may set
 *  ctx.frameDetail to say better who the person is (partners: the partner company and partner role). */
export function framePage(ctx, { title, content, next = '', actions = '' }) {
  const site = ctx.S?.config?.site ?? {};
  const portal = site.label ?? 'Portal';
  const u = ctx.user;
  return renderFrame({
    portal,
    home: '/',
    path: ctx.req?.originalUrl ?? ctx.path ?? '/',
    title,
    tree: treeFromMenu(ctx.menu ?? []),
    user: u ? { name: u.name, detail: ctx.frameDetail ?? u.frameDetail ?? '' } : null,
    accountHref: '/me',
    signOut: { action: '/signout', csrf: ctx.csrf ?? '' },
    signInHref: `/signin${next}`,
    helpHref: site.helpHref ?? '',
    search: site.search ? { ...site.search, value: String([].concat(ctx.query?.[site.search.name ?? 'q'] ?? '')[0] ?? '') } : null,
    actions,
    logoSrc: '/static/brand/logo.svg',
    content,
  });
}

/** A short hash of the frame's and the core's stylesheets and script, added to their addresses (?v=) so a new release is
 *  picked up at once although browsers keep the files for an hour. */
let version = null;
export function assetVersion() {
  if (version) return version;
  const h = createHash('sha256');
  for (const u of ['@ooa-portals/portal-frame/frame.css', '@ooa-portals/portal-frame/frame.js']) h.update(readFileSync(fileURLToPath(import.meta.resolve(u))));
  h.update(readFileSync(new URL('../public/app.css', import.meta.url)));
  version = h.digest('hex').slice(0, 10);
  return version;
}
