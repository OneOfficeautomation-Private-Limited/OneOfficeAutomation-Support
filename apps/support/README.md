# Support portal (support.oneofficeautomation.com)

Tickets for partners and their customers, worked by support staff on levels L1, L2 and L3 in support centres per
region, with response targets per plan. Node (Express 5) on MySQL 8 on the server; SQLite (Node's built-in `node:sqlite`)
for tests and local runs. Pages are plain HTML from the server, with no scripts, so the security policy allows none.

## Parts

Every feature is a part (`src/modules`). Parts marked optional can be switched off under **Setup > Parts on and off**.
Each part brings its own tables, permissions, roles, settings, editable lists, mail texts, background jobs, menu entries
and pages, and talks to the others through events (`ticket.created`, `ticket.replied`, `sla.breached`, ...).

| Part | What it does | Optional |
|---|---|---|
| Accounts and sign-in | E-mail and password, Google, GitHub; sign-up waits for approval; invitations; sessions; lockout after 5 failed tries; first administrator at `/setup` | no |
| Regions and support centres | Regions with their countries (starting with India, US and EU), centres with time zone, working hours and holidays; people per region | no |
| Organisations and plans | Partners, their customers, plans (Standard, Premium, Enterprise) with an end date; approvals | no |
| Teams and levels | Teams per centre and level (L1-L3), leads, skills, open-ticket limits, away/available | no |
| Tickets | Raise, reply, internal notes, files (25 MB each, checked types, optional virus scan), statuses, priority from impact and urgency, extra fields, watchers, links, merge | no |
| Response targets | First and next response (starting values per plan and priority), resolution (none until set); business hours of the centre, paused while waiting on the customer; warnings and breaches | yes |
| Routing and assignment | Rules by region, type, area and priority; least busy or in turn; follow the sun | yes |
| Escalation | Up a level with the steps tried, down again, management escalation, automatic on a breach (setting) | yes |
| E-mail notices | Every notice carries `[#NUMBER]` so a reply lands on the ticket | yes |
| Reply by e-mail | Reads a mailbox (IMAP), adds replies to tickets, can raise new ones | yes (off) |
| Standard answers | Saved replies with placeholders | yes |
| Documentation suggestions | Pages from the docs site while a ticket is raised, and a docs search | yes |
| Satisfaction survey | One question when a ticket is resolved | yes |
| Reports | Open, breached, by level and region, raised and resolved per week; CSV export | yes |
| API and webhooks | Personal API keys, `/api/v1` (OpenAPI at `/api/v1/openapi.json`), signed webhooks | yes |
| Privacy and keeping data | A person's data as a download, anonymise, how long tickets, files and the audit log are kept | yes |
| Administration | Settings, lists, roles and permissions (each with a scope: own, company, partner, team, region, all), audit log, mail texts, outbox | no |

Who sees what is set by roles, not by code: the starting roles are administrator, support manager, team lead, L1 agent,
L2 engineer, L3 engineer, auditor, partner administrator, partner user and customer user, and each can be changed or
copied under **Setup > Roles and permissions**.

## Run it locally

Node 22.13 or later (for `node:sqlite`; the server itself runs on Node 20.6 or later with MySQL).

```
npm install                                   # once, at the repository root
npm test --workspace apps/support             # 26 tests on SQLite in memory
npm run seed:sample --workspace apps/support  # sample people and tickets in apps/support/data (sign-ins in data/sample-logins.txt)
npm start --workspace apps/support            # http://localhost:3101
```

Without `SMTP_URL`, mail is written to the log instead of being sent. To start empty instead of with the sample, set
`SUPPORT_SETUP_TOKEN` (24 characters or more) and open `/setup` to create the first administrator.

The same tests on MySQL (CI does this with MySQL 8 and Node 20):

```
TEST_DB=mysql DB_HOST=127.0.0.1 DB_USER=... DB_PASSWORD=... DB_NAME=an_empty_database npm test --workspace apps/support
```

## Settings

From the environment (on the server: `/srv/portals/support/shared/support.env`, made by `setup-portals.sh`).

| Variable | Meaning |
|---|---|
| `SUPPORT_BASE_URL` | Public address, for links in mail and sign-in callbacks (`https://...` also makes cookies secure) |
| `SUPPORT_HOST`, `SUPPORT_PORT` | Where the app listens (default `127.0.0.1:3101`; nginx is in front) |
| `SUPPORT_DATA_DIR` | Attachments (`files/`), and the SQLite file when no MySQL is set |
| `SUPPORT_SETUP_TOKEN` | Allows `/setup` to create the first administrator while there is none; remove it afterwards |
| `DB_DIALECT=mysql`, `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME` | The database; without `DB_DIALECT=mysql`, SQLite (`SQLITE_FILE`) |
| `SMTP_URL`, `MAIL_FROM` | Mail out |
| `IMAP_HOST`, `IMAP_PORT`, `IMAP_USER`, `IMAP_PASSWORD`, `IMAP_MAILBOX`, `INBOUND_ADDRESS` | Mailbox for replies by e-mail |
| `GOOGLE_CLIENT_ID` / `_SECRET`, `GITHUB_CLIENT_ID` / `_SECRET` | Sign-in with Google or GitHub (callback: `<base>/oauth/google/callback`, `<base>/oauth/github/callback`) |
| `DOCS_URL` | The docs site, for suggestions (default `https://docs.oneofficeautomation.com`) |
| `ALLOW_HTTP_WEBHOOKS=1` | Lets webhooks use `http://` (tests only) |
| `SSO=on` and the `SSO_*` values | Single sign-on with oneofficeautomation.com (see `packages/portal-core/docs/SSO.md`). Signed out, the portal offers Register, Customer or partner sign in, and Employee sign in |
| `SSO_OPEN=on` | Anyone with a oneofficeautomation.com account may open this portal without approval (Support is open: set it on) |
| `SSO_STAFF_ONLY_ADMIN` | `on`: the staff screens (`/admin…`) open only after an employee sign-in (two steps, account marked staff). Keep it `off` until .com marks staff accounts |
| `PERMISSIONS_FROM_COM` | `on`: every 15 minutes the permission table goes to .com and comes back from its Admin screen. Keep it `off` until .com has the endpoint |
| `PORTAL_FRAME=off` | Brings back the old header and footer instead of the shared frame |

Everything else (targets, hours, holidays, teams, lists, roles, mail texts, which parts are on) is changed in the portal
under **Setup** and kept in the database.

## On the server

`deploy-support.yml` tests the app, packs it with its production packages and runs `deploy/vps/deploy-node.sh` on the
VPS: database backup, switch of the `current` link, PM2 reload of `ooa-portal-support`, check of `/healthz`, and the
previous release back if the check fails. The app adds its new tables and columns itself when it starts. Steps for the
first setup are in `docs/SETUP.md`.
