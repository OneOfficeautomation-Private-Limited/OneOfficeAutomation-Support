# Owner-only sign-in for the portals: plan and handover (8 Dec 2026)

**Status (8 Dec, evening): built and tested, nothing deployed.** Branch `gate/owner-sign-in` in each of the four repos
(OneOfficeAutomation-Docs, -Downloads, -Support and -Store) holds the same `deploy/vps/gate/`, the deploy step, the CI
job and this file. The CI test with a real nginx 1.24 passes in all four. Nothing has been merged into `main`, and
nothing on the VPS has changed: the four portals are still open to everyone. Next: section 4, step 2.

## 1. What the owner asked for, and the answers

Request (6 Dec): the docs, downloads and support portals are open to everyone. Put a login screen in front of them,
with one standard credential only the owner uses, and make the homepage say "Coming soon".

Answers the owner gave (6 Dec):
- **"install"** means the downloads site. `install.oneofficeautomation.com` has a DNS record but no site; leave it.
- **The store is gated too**, so all four portals are: docs, downloads, support and store.
- **"Coming soon" goes on each portal's front page.** The main website (OneOfficeAutomation-Website) is not touched.
- **The sign-in is the browser's own sign-in box** (nginx basic auth), not a branded page.
- **Coming soon page: option A**, "brand band": a white bar with the logo, a navy band saying "Coming soon" and "This
  site is not open yet.", and a navy footer with a small "Sign in" link. Canvas:
  https://claude.ai/artifact/MFhTcRuhSNvNdsEqePMhGW
- The owner approved the change list on 8 Dec (section 3).

## 2. How it works

- nginx checks the user name and password before it sends anything.
- Strangers see the Coming soon page at `/` (status 200, no sign-in box).
- Any other address answers 401: the browser shows its sign-in box, and the Coming soon page is the body behind it.
- The owner clicks "Sign in". That goes to `/gate-signin`, which asks for the sign-in and then goes on to `/`. Because
  the owner signed in at a top-level address, the browser sends the sign-in for the whole site, so `/` shows the real
  front page. (`/signin` is the portal's own sign-in through oneofficeautomation.com, so the gate leaves it alone.)
- These stay open without signing in:
  - `/robots.txt`, which answers `Disallow: /`;
  - `/_soon/*`, the Coming soon page and its files;
  - `/.well-known/acme-challenge/*`, for certificate renewal;
  - `/api/sso/backchannel-logout`, the sign-out call from oneofficeautomation.com. The portal accepts it only with a
    token signed by oneofficeautomation.com; a portal without single sign-on answers "not found".
- Every answer carries `X-Robots-Tag: noindex, nofollow`.
- One sign-in file, `/srv/portals/gate/htpasswd`, holds `user:hash` lines only. nginx reads it on every request, so
  a new password works without a reload. A missing or empty file lets nobody in.

Files, all in `deploy/vps/gate/`:

| File | What it is |
|---|---|
| `gate.sh` | The root script: `sudo bash gate.sh on|off <app>` and `gate.sh status`. "on" does four things: <ol><li>adds one marked include line to the HTTPS server block of `/etc/nginx/sites-available/ooa-portal-<app>`, and turns docs' one-line `location = /` into a comment;</li><li>backs up the file to `/etc/nginx/ooa-portal-backups/` first;</li><li>runs `nginx -t` and reloads;</li><li>asks the site four questions, and puts the old file back if any answer is wrong.</li></ol>"off" takes the marked lines out again, so the file is back byte for byte. |
| `nginx/gate-map.conf` | Goes to `/etc/nginx/conf.d/ooa-portal-gate.conf`: a `map $uri` that turns the sign-in off for the open addresses. |
| `nginx/gate.conf` | Goes to `/etc/nginx/snippets/ooa-portal-gate.conf`. It holds: <ul><li>`auth_basic`;</li><li>the 401 body;</li><li>the locations for `/_soon/`, `/robots.txt` and `/gate-signin`.</li></ul> |
| `nginx/front-static.conf`, `front-node.conf` | The front page `location = /`: the real home page for the owner, Coming soon (200) for everyone else. `gate.sh` writes `snippets/ooa-portal-gate-<app>.conf` from these. |
| `soon/` | The Coming soon page, the `/gate-signin` page, the CSS, the logo and the fonts. It has no scripts. |
| `sync-gate.sh` | Runs in the deploy workflows. Over SSH, as the deploy user, it copies `soon/` and the sign-in file (from the org secret `PORTAL_GATE_HTPASSWD`) to `/srv/portals/gate`. It checks the secret holds only `user:hash` lines and takes a lock. |
| `test-gate.sh` | The CI test with a real nginx, using a certbot-style copy of the repo's site. It checks: <ul><li>signed out, signed in, wrong password;</li><li>robots, noindex and cache headers;</li><li>path tricks;</li><li>port 80;</li><li>"on" twice;</li><li>"off" puts the file back byte for byte;</li><li>a site file that is not as expected is left alone.</li></ul> |

Also changed: `deploy/vps/deploy-static.sh`. Its check after a deployment now accepts 401 as an answer. It also
checks that `${CHECK}index.html` is in the release before switching. The docs check is `/latest/`, which would
otherwise fail with the sign-in on.

Why a root step is needed: the deploy user has no sudo, and nginx sites are root's (setup-portals.sh). SSH from
Claude's tools to the VPS was refused, so the live nginx files were never read. `gate.sh` checks them before
changing anything.

## 3. Change list the owner approved (8 Dec), with progress

| # | Item | State |
|---|---|---|
| 1 | Coming soon page (option A) | **Done** in `deploy/vps/gate/soon/` (this branch). |
| 2 | Sign-in at nginx: `gate.sh`, `nginx/*.conf` | **Done** (this branch). The CI test (item 6) passes against each repo's own site file. |
| 3 | Open addresses: robots.txt, Coming soon, certificate renewal; noindex header | **Done**, part of item 2, and tested. |
| 4 | Credential | **Done.** User name `ooa-owner` and a random 24-character password are in `C:\Users\virup\OOA Portal Keys\portal-sign-in.txt` on the owner's PC. The hash line (the value for the GitHub secret) is in `PORTAL_GATE_HTPASSWD.txt` in the same folder. Never put the password in a repo or a chat. |
| 5 | Deploy changes | **Done** (8 Dec). <ul><li>Each deploy workflow has the step "Sign-in gate files" after "Upload and activate", running `bash deploy/vps/gate/sync-gate.sh` with `GATE_HTPASSWD: ${{ secrets.PORTAL_GATE_HTPASSWD }}`.</li><li>`deploy/vps/gate/**` is in each workflow's push `paths`.</li><li>`deploy-downloads.yml` sets up SSH before "Compare with the live site" and reads the live id over SSH, so the hourly run does not redeploy once the sign-in answers 401.</li><li>In downloads the step runs only when the site is deployed; "Run workflow" always deploys.</li></ul> |
| 6 | CI test | **Done** (8 Dec). Job `sign-in-gate` in each repo's `ci.yml` (ubuntu-24.04, nginx 1.24) runs `test-gate.sh`: green in all four. `ci.yml` can also be started by hand ("Run workflow") on a branch. |
| 7 | Written down | **Done** (8 Dec). This file is in each repo, and each README has a "Sign-in gate" section pointing here. |
| 8 | Copy to the other three repos | **Done** (8 Dec). `deploy/vps/gate/` and `deploy-static.sh` are identical in all four repos; each repo's test uses its own `deploy/vps/nginx/<app>.conf`. Support and Store check their deployment on the app port (`/healthz`), so the sign-in does not affect it. |

## 4. Steps to finish (in this order)

1. ~~**Finish items 5-8** above.~~ Done 8 Dec.
2. **Get the CI test green** on a branch first. Then merge into `main`, one commit per item, in each of the four
   repos. Pushing to main deploys as usual; with the sign-in still off, sites look the same.
3. **The owner adds the org secret.** In GitHub, go to OneOfficeautomation-Private-Limited > Settings > Secrets and
   variables > Actions > New organisation secret:
   - name `PORTAL_GATE_HTPASSWD`;
   - value: the line from `PORTAL_GATE_HTPASSWD.txt`;
   - repository access the same as `VPS_SSH_KEY`.

   The owner pastes the value themselves. Then run each portal's deploy workflow once ("Run workflow"), so
   `/srv/portals/gate` gets the page and the sign-in file.
4. **The owner runs the root step on the VPS**, for example in the Hostinger browser terminal:
   ```
   cd /root
   for r in Docs Downloads Support Store; do rm -rf OneOfficeAutomation-$r; git clone -q --depth 1 https://github.com/OneOfficeautomation-Private-Limited/OneOfficeAutomation-$r; done
   bash OneOfficeAutomation-Docs/deploy/vps/gate/gate.sh on docs
   bash OneOfficeAutomation-Downloads/deploy/vps/gate/gate.sh on downloads
   bash OneOfficeAutomation-Support/deploy/vps/gate/gate.sh on support
   bash OneOfficeAutomation-Store/deploy/vps/gate/gate.sh on store
   bash OneOfficeAutomation-Docs/deploy/vps/gate/gate.sh status
   ```
5. **Check each site in a browser.**
   - Signed out: Coming soon at `/`; a sign-in box on any other address; `/robots.txt` says `Disallow: /`.
   - Then the owner signs in through "Sign in": the real site shows.
   - Add `?fresh=1` to get past nginx caching.

## 5. Change the password, or undo it

- **New password:**
  1. Make a hash with `openssl passwd -6` (it asks for the password).
  2. Set the org secret to `ooa-owner:<hash>`.
  3. Run any portal's deploy workflow. The new password works at once.
- **Undo, per site:** `sudo bash gate.sh off <app>`. The site file goes back exactly as it was, and the site is public
  again (or, on a portal with its own single sign-on, shows its own sign-in page: the check after `off` accepts
  that and only fails while the owner sign-in still answers). When the last site is off, the nginx rules are removed too.
- **Optional, afterwards:**
  - remove the workflow step;
  - delete the org secret;
  - delete `/srv/portals/gate`.

  Copies of the site files from before each change are in `/etc/nginx/ooa-portal-backups/`.

## 6. Known effects while the sign-in is on

- The product's Help links (docs) ask for the sign-in.
- The support API keys (Bearer) can't get through: the browser sign-in uses the same header.
- "Get from Store" in the product (branch `store/get-from-store`, not merged) can't read the store catalogue.
- After the sign-in box, support and store still ask for the owner's own account, as before.
