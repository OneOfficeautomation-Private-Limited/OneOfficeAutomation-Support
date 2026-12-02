# OneOfficeAutomation portals

Four sites under `oneofficeautomation.com`, separate from the main website (which lives in `OneOfficeAutomation-Website`
and is not changed by anything here). They run on the same Hostinger VPS, each with its own folder, nginx site and HTTPS
certificate.

| Portal | Address | What it is | Status |
|---|---|---|---|
| Downloads | `downloads.oneofficeautomation.com` | Installation files (no licence or configuration inside), with SHA-256 from each release's signed manifest | **Built** (`apps/downloads`) |
| Docs | `docs.oneofficeautomation.com` | Product documentation, versioned per release, with an offline copy | Next (`apps/docs`) |
| Support | `support.oneofficeautomation.com` | Partner support tickets; the product's support bundle is attached here | Planned (`apps/support`) |
| Store | `store.oneofficeautomation.com` | Toolkits and templates to browse, publish and download (free first; paid later) | Planned (`apps/store`) |

Decided on 2 Dec 2026: same VPS as the main website, one repository for the four, own accounts (Google, GitHub and
e-mail sign-in) rather than the main website's.

## Layout

| Folder | What's in it |
|---|---|
| `apps/downloads` | Static site generator: reads GitHub releases of `OneOfficeAutomation-Customer-Build`, checks each signed manifest with the vendor public key, writes plain HTML (no scripts) and `releases.json` / `latest.json` |
| `apps/docs`, `apps/support`, `apps/store` | Placeholders until each is built |
| `packages/brand` | One look for all four (`brand.css`, light and dark) |
| `deploy/vps` | `setup-portals.sh` (one-time, root), `deploy-static.sh` / `rollback-static.sh` (run by GitHub Actions), nginx sites |
| `.github/workflows` | `ci.yml` (tests on every pull request), `deploy-downloads.yml` |
| `docs/SETUP.md` | Hostinger DNS, VPS and GitHub steps |

## Work on it

Node 20 or later; no packages to install for the downloads site.

```
npm test                          # every portal's tests
npm run build:downloads:sample    # apps/downloads/dist from made-up releases (no GitHub calls)
npm run build:downloads           # apps/downloads/dist from the real releases
```

Open `apps/downloads/dist/index.html` in a browser to look at the result.

## How the downloads site stays current

`deploy-downloads.yml` runs every hour, on a `release-published` event, on a change to its code, or by hand. It
rebuilds the site from GitHub releases and deploys only when the result differs from the live site (a fingerprint in
`build-id.txt`). The files themselves stay on GitHub Releases; the site only lists them. A file gets a checksum only when
the release's signed manifest lists it with the same size GitHub holds, exactly as the product's `ooa release page` does.
