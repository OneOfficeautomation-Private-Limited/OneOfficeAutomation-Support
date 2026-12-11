# Single sign-on with oneofficeautomation.com (module `sso`)

Phase P6 of the sign-on plan (Platform repo, `docs/integration/single-sign-on-plan.md`). The rules it follows are the
identity contract v1, section 9 "What every portal must do" (`docs/integration/identity-contract.md`).

Code: `src/modules/sso.mjs`. Tests: `test/sso.test.mjs` (a fake oneofficeautomation.com; run `npm test --workspace packages/portal-core`).
The module uses only the core (app, db, auth, html, ui) and never another module; a test checks that.

## Switch and settings

Off unless the portal's env file (`/srv/portals/<portal>/shared/<portal>.env`) says `SSO=on`. With it on, the portal
refuses to start when a value is missing.

| Setting | What | Secret |
|---|---|---|
| `SSO` | `on` or `off` (default) | no |
| `SSO_PORTAL` | The portal key on .com (default: `store` or `support`) | no |
| `SSO_ISSUER` | Default `https://oneofficeautomation.com` | no |
| `SSO_CLIENT_ID` | From the portal's row in .com admin > Portals | no |
| `SSO_CLIENT_SECRET` | Made in .com admin > Portals, shown once. The owner types it into the env file | **yes** |
| `SSO_KEY` | Seals the stored refresh tokens. `openssl rand -hex 32`, made on the server, never copied anywhere | **yes** |
| `SSO_BREAKGLASS_EMAIL` | The one local admin who may sign in with a password at `/local-signin` | no |
| `SSO_NOTIFY_EMAIL` | Who gets the e-mail when break-glass is used (default: the break-glass address) | no |
| `SSO_PRIVATE` | `on`: the whole portal is for signed-in people with access; everyone else gets the sign-in page (default `off`) | no |

## Registry entry on .com (admin > Portals)

| Field | Value |
|---|---|
| Redirect URIs | `https://<portal>.oneofficeautomation.com/sso/callback` |
| Post-logout URIs | `https://<portal>.oneofficeautomation.com/signed-out` |
| Back-channel URI | `https://<portal>.oneofficeautomation.com/api/sso/backchannel-logout` |
| Roles | `member` (Member), `admin` (Admin) |

## What happens when it is on

- `/signin` goes to .com (authorization code with PKCE, `state`, `nonce`); the answer comes to `/sso/callback`.
- First sign-in links the portal person with the same verified e-mail; afterwards only the .com `sub` counts. An
  e-mail already linked to another .com account is refused.
- No `ooa_portals` entry for this portal: the "No access yet" page with a link to request access on .com.
- Role `admin` gives the portal's admin role; `member` takes it away again (except for the break-glass account) and
  gives the member roles. Support's own roles (L1-L3, regions, organisations) are never touched.
- Every 15 minutes, at the next page, the refresh token is used. `invalid_grant` (signed out, switched off, access
  removed, password changed) ends the session at once. If .com cannot be reached the session goes on for at most
  60 minutes (`sso.idp_unreachable` in the audit log).
- .com posts `logout_token` to `/api/sso/backchannel-logout`: with `sid` that session ends, with only `sub` every
  session of that person. Each token is accepted once.
- Sign-out ends the portal session, revokes the refresh token and sends the browser to .com's sign-out. The page's
  `form-action` allows the .com address for this.
- With `SSO_PRIVATE=on`: a signed-out visitor gets the "Sign in to <portal>" page at every address (200 at `/`,
  401 elsewhere), with the button to .com and a link to create an account there. Open: the sign-in addresses
  (`/signin`, `/sso/*`, `/signed-out`, `/local-signin`), `/api/*`, `/static/*`, `/healthz` and `/robots.txt`
  (`Disallow: /`). Every answer carries `X-Robots-Tag: noindex, nofollow`.
- After signing in, the browser never lands on a sign-in or sign-out address (it goes to `/` instead).
- Sign-up, password sign-in, reset links, invitations, Google/GitHub and `/setup` are closed. Sessions made before
  the switch went on end at the next page.

## Break-glass

One local admin account (the address in `SSO_BREAKGLASS_EMAIL`, with the admin role and a password) may sign in at
`/local-signin`. The page is linked from nowhere. Every use writes `breakglass.used` to the audit log and e-mails
`SSO_NOTIFY_EMAIL`; wrong tries write `breakglass.failed` and lock after 5. Keep its password offline.

## Undo

Set `SSO=off` (or remove the line) and reload the portal: local sign-in works again as before. The `sso_*` tables stay.

## Audit events

`user.signin` (method `ooa`), `sso.person_made`, `sso.person_linked`, `sso.role_given`, `sso.role_removed`,
`sso.no_access`, `sso.signin_failed`, `sso.session_ended`, `sso.idp_unreachable`, `sso.backchannel_logout`,
`breakglass.used`, `breakglass.failed`.
