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

Add `docs`, `support` and `store` the same way when each is built. If the domain's DNS is on Cloudflare, add the records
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
