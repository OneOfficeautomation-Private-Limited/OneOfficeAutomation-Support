# Setting up the portals on the Hostinger VPS

These steps need you (accounts, DNS and the server's root login). They change nothing of the main website.

## 1. GitHub repository (once)

1. In the organisation `OneOfficeautomation-Private-Limited`, create an **empty** repository `OneOfficeAutomation-Portals`
   (no README, no licence, no .gitignore). Public or private: either works; the deploy workflow uses no paid features.
2. Push the local copy from the Terminal panel:
   ```
   cd C:\OOA\OneOfficeAutomation-Portals
   git remote add origin https://github.com/OneOfficeautomation-Private-Limited/OneOfficeAutomation-Portals.git
   git push -u origin main
   ```
3. Settings > Branches: protect `main` (pull request and the **CI** check required).

## 2. DNS in Hostinger hPanel

Domains > `oneofficeautomation.com` > DNS / Nameservers > Manage DNS records. Add an **A** record:

| Type | Name | Points to | TTL |
|---|---|---|---|
| A | `downloads` | the VPS IP address (the same as the main site's `@` record) | 14400 |

Add `docs`, `support` and `store` the same way (each section below says when). If the domain's DNS is on Cloudflare, add the records
there instead (proxy off until the certificate is issued).

Check from your PC: `nslookup downloads.oneofficeautomation.com` should give the VPS IP address.

## 3. On the VPS (root, once per new portal)

```
git clone https://github.com/OneOfficeautomation-Private-Limited/OneOfficeAutomation-Portals
cd OneOfficeAutomation-Portals/deploy/vps
sudo bash setup-portals.sh downloads
sudo certbot --nginx -d downloads.oneofficeautomation.com
```

`setup-portals.sh` creates `/srv/portals/downloads` (owned by the `deploy` user that the main site already uses), installs
the deploy scripts in `/srv/portals/bin` and adds the nginx site `ooa-portal-downloads`. It shows a holding page until the
first deployment. It does not touch `/srv/ooa`, the `ooa` nginx site, the database or the firewall.

## 4. GitHub secrets (Portals repository > Settings > Secrets and variables > Actions)

The same values as the main website's deploy secrets (the same server and `deploy` user):

| Secret | Value |
|---|---|
| `VPS_HOST` | the server's IP address or host name |
| `VPS_USER` | `deploy` |
| `VPS_SSH_KEY` | the private deploy key (the same `ooa-deploy` key file, or a new one added to `/home/deploy/.ssh/authorized_keys`) |
| `VPS_KNOWN_HOSTS` | output of `ssh-keyscan -p 22 <VPS_HOST>` |
| `VPS_PORT` | only if SSH is not on port 22 |

## 5. First deployment

Actions > **Deploy downloads** > Run workflow > `deploy`. Then open https://downloads.oneofficeautomation.com.
After that it refreshes itself every hour when a new release appears.

## Going back

Actions > Deploy downloads > Run workflow > `rollback` (empty: the release before; or a release id from the log).
On the server: `/srv/portals/bin/rollback-static.sh downloads`.

## Adding the docs portal (docs.oneofficeautomation.com)

1. DNS: an **A** record `docs` pointing at the VPS IP address (as for `downloads`).
2. On the VPS (root): `git pull` in the Portals folder, then
   ```
   sudo bash setup-portals.sh docs
   sudo certbot --nginx -d docs.oneofficeautomation.com
   ```
3. Actions > **Deploy docs** > Run workflow (`deploy`, Platform ref `master`, or a release tag such as `v0.2.0`).
   It takes about 10 minutes: it generates the pages from the Platform repository, builds the site and fails if any
   Docs link the product shows has no page. After that it runs every night.

The product already links to `https://docs.oneofficeautomation.com/<version>/...`, so the links start working as soon as
this is live. `/` and `/latest/` go to the newest version.

**Servers without internet access:** a company can host the built site (`apps/docs/dist`, or the release archive from the
Deploy docs run) on its own web server at the root of a host name, for example `https://ooa-docs.example.local/`, and
point **Settings > General > Help links** at it.

## Adding the support portal (support.oneofficeautomation.com)

The support portal is a Node app (PM2 process `ooa-portal-support` on `127.0.0.1:3101`, behind nginx) with its own MySQL
database `ooa_support` and database user. It uses the Node, PM2 and MySQL that the main website's setup installed, and
does not touch the main website's process or database.

1. DNS: an **A** record `support` pointing at the VPS IP address (as for `downloads`).
2. On the VPS (root): `git pull` in the Portals folder, then
   ```
   sudo bash setup-portals.sh support
   sudo certbot --nginx -d support.oneofficeautomation.com
   ```
   This creates `/srv/portals/support` (releases, `shared/support.env`, `shared/data` for attachments, `backups`), the
   database and its user with a random password, a setup token, a nightly database backup at 02:20 (`/etc/cron.d`), and
   the nginx site. Until the first deployment the site shows a short holding page.
3. Actions > **Deploy support** > Run workflow (`deploy`). It runs the tests, packs the app with its packages, backs up
   the database, switches to the new release and checks `/healthz`; if the check fails, the previous release comes back.
   After that it runs on every change to `apps/support`.
4. Create the first administrator: open https://support.oneofficeautomation.com/setup and enter the token from
   `SUPPORT_SETUP_TOKEN` in `/srv/portals/support/shared/support.env` (`sudo cat` it). Then delete that line and reload:
   ```
   sudo -u deploy pm2 reload ooa-portal-support --update-env
   ```
5. Sign in, then under **Setup** check regions, centres (hours and holidays), teams, plans and response targets, and
   invite the staff (**Setup > Staff**) and the partners (**Organisations**).

### Mail

Edit `/srv/portals/support/shared/support.env` as root and reload as in step 4.

- **Out:** `SMTP_URL=smtps://<user>:<password>@<smtp host>:465` (an `@` in the user name is written `%40`) and
  `MAIL_FROM`. Use the mailbox of the domain (for example `support@oneofficeautomation.com`) from the hosting panel's
  e-mail settings. Without `SMTP_URL` nothing is sent: messages are written to the log (`pm2 logs ooa-portal-support`).
- **Replies by e-mail:** `IMAP_HOST`, `IMAP_PORT` (993), `IMAP_USER`, `IMAP_PASSWORD` and `INBOUND_ADDRESS` for the
  mailbox that receives replies, then switch on **Reply by e-mail** under **Setup > Parts on and off**. Every notice's
  subject carries `[#NUMBER]`, so a reply lands on its ticket; each message is handled once.

### Sign in with Google or GitHub (optional)

- **Google:** Google Cloud console > APIs & Services > Credentials > Create OAuth client ID (Web application).
  Authorised redirect URI: `https://support.oneofficeautomation.com/oauth/google/callback`. Put the ID and secret in
  `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.
- **GitHub:** organisation Settings > Developer settings > OAuth Apps > New. Homepage
  `https://support.oneofficeautomation.com`, callback `https://support.oneofficeautomation.com/oauth/github/callback`.
  Put the values in `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`.

Only e-mail addresses the provider has confirmed are accepted; a new person still waits for approval.

### Backups and going back

- Database: `/srv/portals/support/backups` (before every deployment and nightly, the 14 newest kept). By hand:
  `sudo -u deploy /srv/portals/bin/backup-db.sh support manual`.
- Attachments: `/srv/portals/support/shared/data/files`. Copy both folders off the server regularly.
- Earlier release: Actions > Deploy support > Run workflow > `rollback`, or on the server
  `sudo -u deploy /srv/portals/bin/rollback-node.sh support [release]`. The database stays as it is (new tables and
  columns do not stop an older release). To go back to a backup as well:
  ```
  sudo -u deploy pm2 stop ooa-portal-support
  gunzip -c /srv/portals/support/backups/<file>.sql.gz | sudo mysql ooa_support
  sudo -u deploy pm2 start ooa-portal-support
  ```

## Adding the store (store.oneofficeautomation.com)

The store is a Node app like support (PM2 process `ooa-portal-store` on `127.0.0.1:3102`, behind nginx) with its own
MySQL database `ooa_store` and database user. What it holds and how the catalogue is signed: `apps/store/README.md`.

1. DNS: an **A** record `store` pointing at the VPS IP address.
2. On the VPS (root): `git pull` in the Portals folder, then
   ```
   sudo bash setup-portals.sh store
   sudo certbot --nginx -d store.oneofficeautomation.com
   ```
   This creates `/srv/portals/store` (releases, `shared/store.env`, `shared/data` for uploaded files and the signed
   catalogue, `backups`), the database and its user, a setup token, a nightly database backup at 02:20 and the nginx site
   (uploads up to 60 MB).
3. Actions > **Deploy store** > Run workflow (`deploy`). After that it runs on every change to `apps/store` or the
   shared core.
4. Create the first administrator at https://store.oneofficeautomation.com/setup with `STORE_SETUP_TOKEN` from
   `/srv/portals/store/shared/store.env`, then delete that line and reload:
   ```
   sudo -u deploy pm2 reload ooa-portal-store --update-env
   ```
5. Sign in. Invite the reviewers with the **Store reviewer** role (**Setup > People and their roles**), add the staff
   who publish as members of the **ONEOFFICEAUTOMATION** publisher (its page > Manage; administrators publish for it
   anyway), check the categories and licences under **Setup > Lists**, and add the publisher's toolkit key there if
   ONEOFFICEAUTOMATION publishes toolkits.
6. Mail and Google / GitHub sign-in as for support, in `store.env`, with `store` in the addresses (for example
   `https://store.oneofficeautomation.com/oauth/google/callback`).
7. When templates are approved: **Review > Signed template catalogue**, download the folder, sign it on the vendor PC
   (`ooa release templates ...`), upload `templates.json`. The product reads it from
   `https://store.oneofficeautomation.com/catalogue/templates.json` (Settings > General > Template catalogue).

Backups and going back work as for support, with `store` in place of `support`: database in
`/srv/portals/store/backups`, uploaded files and the catalogue in `/srv/portals/store/shared/data`, rollback with
Actions > Deploy store > `rollback` or `sudo -u deploy /srv/portals/bin/rollback-node.sh store [release]`.
