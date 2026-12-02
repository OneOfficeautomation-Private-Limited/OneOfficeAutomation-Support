# OneOfficeAutomation portals

Four sites under `oneofficeautomation.com`, separate from the main website (which lives in `OneOfficeAutomation-Website`
and is not changed by anything here). They run on the same Hostinger VPS, each with its own folder, nginx site and HTTPS
certificate.

| Portal | Address | What it is | Status |
|---|---|---|---|
| Downloads | `downloads.oneofficeautomation.com` | Installation files (no licence or configuration inside), with SHA-256 from each release's signed manifest | **Built** (`apps/downloads`) |
| Docs | `docs.oneofficeautomation.com` | Product documentation per release: guides, a page for every Help link the product shows, every command and error code | **Built** (`apps/docs`) |
| Support | `support.oneofficeautomation.com` | Partner support tickets; the product's support bundle is attached here | Planned (`apps/support`) |
| Store | `store.oneofficeautomation.com` | Toolkits and templates to browse, publish and download (free first; paid later) | Planned (`apps/store`) |

Decided on 2 Dec 2026: same VPS as the main website, one repository for the four, own accounts (Google, GitHub and
e-mail sign-in) rather than the main website's.

## Layout

| Folder | What's in it |
|---|---|
| `apps/downloads` | Static site generator: reads GitHub releases of `OneOfficeAutomation-Customer-Build`, checks each signed manifest with the vendor public key, writes plain HTML (no scripts) and `releases.json` / `latest.json` |
| `apps/docs` | Docusaurus site. `scripts/generate.mjs` writes its pages from a Platform checkout (guides, Help keys, `docs/reference/action-catalog.jsonl`, `docs/reference/error-codes.md`); `scripts/check-help.mjs` fails the build if a Help address has no page; hand-written pages in `apps/docs/content/<path>.md` replace generated ones |
| `apps/support`, `apps/store` | Placeholders until each is built |
| `packages/brand` | One look for all four (`brand.css`, light and dark) |
| `deploy/vps` | `setup-portals.sh` (one-time, root), `deploy-static.sh` / `rollback-static.sh` (run by GitHub Actions), nginx sites |
| `.github/workflows` | `ci.yml` (tests on every pull request), `deploy-downloads.yml`, `deploy-docs.yml` |
| `docs/SETUP.md` | Hostinger DNS, VPS and GitHub steps |

## Work on it

Node 20 or later. The downloads site needs no packages; the docs site needs `npm install` once.

```
npm test                          # every portal's tests
npm run build:downloads:sample    # apps/downloads/dist from made-up releases (no GitHub calls)
npm run build:downloads           # apps/downloads/dist from the real releases
npm run generate --workspace apps/docs -- --platform C:\OOA\OneOfficeAutomation-Platform
npm run build --workspace apps/docs   # apps/docs/dist, then checks every Help address
npm run serve --workspace apps/docs   # http://localhost:3200/0.2.0/
```

Open `apps/downloads/dist/index.html` in a browser to look at the result.

## How the downloads site stays current

`deploy-downloads.yml` runs every hour, on a `release-published` event, on a change to its code, or by hand. It
rebuilds the site from GitHub releases and deploys only when the result differs from the live site (a fingerprint in
`build-id.txt`). The files themselves stay on GitHub Releases; the site only lists them. A file gets a checksum only when
the release's signed manifest lists it with the same size GitHub holds, exactly as the product's `ooa release page` does.

## How the docs site works

The product's Docs links are `https://docs.oneofficeautomation.com/<version>/<path>`, where the path comes from the
Help key (`page:activity` -> `pages/activity`, `command:excel.open-workbook` -> `commands/excel/open-workbook`,
`error:RUN.INPUT_MISSING` -> `errors/run-input-missing`; rule in `platform/ui/src/shell/helpCatalogue.ts`, copied in
`apps/docs/scripts/lib/helpkeys.mjs`). The generator reads every key from the Platform source and writes a page for
each, so no Docs link in the product is broken. `/latest/` points at the newest version (Studio on its own asks for it).

Guides included: `docs/user-guide`, `docs/infrastructure` and `docs/reference/cli.md` of the Platform. The functional
specification is left out (it holds internal comparison notes). Links to anything not included go to the Platform
repository on GitHub.

`deploy-docs.yml` builds nightly from the Platform's `master`, on a `platform-docs-changed` event, or by hand from a
tag. A second release adds a second version (Docusaurus `versions.json`); until then there is one version.
