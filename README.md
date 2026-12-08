# support.oneofficeautomation.com

Support tickets for partners and their customers: levels L1-L3, regions and centres, response targets per plan, roles and permissions, e-mail in and out, API.

One of four ONEOFFICEAUTOMATION portals, each in its own repository: `OneOfficeAutomation-Docs`, `-Support`,
`-Downloads` and `-Store`. They run on the same Hostinger VPS as the main website, each with its own folder, nginx site and
HTTPS certificate, and change nothing of the main website (`OneOfficeAutomation-Website`).

`packages/portal-core` is the base it shares with the store portal (database layer, parts and permissions, accounts and sign-in, settings, lists, mail, files, page layout). Each of the two repositories carries its own copy: a fix there is made in both, until sign-in moves to the main website.

## Layout

| Folder | What's in it |
|---|---|
| `apps/support` | Node app (Express 5, MySQL on the server, SQLite for tests) made of parts that can be switched on and off; see `apps/support/README.md`. |
| `packages/portal-core` | The portal base (see below) |
| `packages/brand` | The portals' look (`brand.css`, light and dark), the same in all four portal repositories |
| `deploy/vps` | `setup-portals.sh` (one-time, root), the deploy and rollback scripts run by GitHub Actions and cron (database backups), the nginx site, the PM2 file |
| `deploy/pack-node.sh` | Packs the app with its packages for the server |
| `.github/workflows` | `ci.yml` (tests on every pull request; also on MySQL 8 and Node 20), `deploy-support.yml` |
| `docs/SETUP.md` | Hostinger DNS, VPS and GitHub steps |

## Work on it

Node 22.13 or later (the tests use `node:sqlite`). Run `npm install` once at the root.

```
npm test
npm start               # http://localhost:3101 (SQLite in apps/support/data)
npm run seed:sample     # sample organisations, tickets and sign-ins
```

## Sign-in gate

While the portals are not open yet, support.oneofficeautomation.com can sit behind an owner-only sign-in: strangers see a "Coming soon" page
at `/` and the browser's sign-in box everywhere else. It is off until the owner runs `gate.sh on` as root on the VPS.
The files are in `deploy/vps/gate/`, the deploy workflow copies the page and the sign-in file to the server, and CI
tests it with a real nginx. How it works, how to switch it on or off and how to change the password:
[docs/SIGN-IN-GATE.md](docs/SIGN-IN-GATE.md).

Setting it up on the server: [docs/SETUP.md](docs/SETUP.md).
