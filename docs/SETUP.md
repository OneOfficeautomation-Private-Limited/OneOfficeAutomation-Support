# Setting up support.oneofficeautomation.com on the Hostinger VPS

These steps need you (accounts, DNS and the server's root login). They change nothing of the main website.

## 1. DNS in Hostinger hPanel

Domains > `oneofficeautomation.com` > DNS / Nameservers > Manage DNS records: an **A** record `support` pointing at the VPS IP
address (the same as the main site's `@` record). Check from your PC: `nslookup support.oneofficeautomation.com`.

## 2. On the VPS (root, once)

```
git clone https://github.com/OneOfficeautomation-Private-Limited/OneOfficeAutomation-Support
cd OneOfficeAutomation-Support/deploy/vps
sudo bash setup-portals.sh support
sudo certbot --nginx -d support.oneofficeautomation.com
```

Later changes to the setup: `git pull` in that folder and run `setup-portals.sh support` again (it only adds what is missing).

## 3. GitHub secrets (OneOfficeAutomation-Support > Settings > Secrets and variables > Actions)

The same values as the main website's deploy secrets (the same server and `deploy` user):

| Secret | Value |
|---|---|
| `VPS_HOST` | the server's IP address or host name |
| `VPS_USER` | `deploy` |
| `VPS_SSH_KEY` | the private deploy key (the main site's, or a new one added to `/home/deploy/.ssh/authorized_keys`) |
| `VPS_KNOWN_HOSTS` | output of `ssh-keyscan -p 22 <VPS_HOST>` |
| `VPS_PORT` | only if SSH is not on port 22 |

## 4. First deployment and the first administrator

The support portal is a Node app (PM2 process `ooa-portal-support` on `127.0.0.1:3101`, behind nginx) with its own MySQL
database `ooa_support` and database user. It uses the Node, PM2 and MySQL that the main website's setup installed, and
does not touch the main website's process or database.

1. Actions > **Deploy support** > Run workflow (`deploy`). It runs the tests, packs the app with its packages, backs up
   the database, switches to the new release and checks `/healthz`; if the check fails, the previous release comes back.
   After that it runs on every change to `apps/support`.
2. Create the first administrator: open https://support.oneofficeautomation.com/setup and enter the token from
   `SUPPORT_SETUP_TOKEN` in `/srv/portals/support/shared/support.env` (`sudo cat` it). Then delete that line and reload:
   ```
   sudo -u deploy pm2 reload ooa-portal-support --update-env
   ```
3. Sign in, then under **Setup** check regions, centres (hours and holidays), teams, plans and response targets, and
   invite the staff (**Setup > Staff**) and the partners (**Organisations**).

### Mail

Edit `/srv/portals/support/shared/support.env` as root and reload as in step 2.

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
