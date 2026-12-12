#!/usr/bin/env bash
# Packs a Node portal (support, store) into a folder that runs on its own: the app, the shared brand (stylesheet, logo, fonts), the
# shared core (packages/portal-core), the shared page frame (packages/portal-frame) and the production packages exactly as pinned in the lock file. Used by the deploy
# workflows; nothing is downloaded on the VPS.
# Usage: deploy/pack-node.sh <app> <out-dir>     (from the repository root, after npm ci; it reinstalls node_modules)
set -euo pipefail

APP="${1:?app missing (support, store, partners or licenses)}"
OUT="${2:?output folder missing}"
case "$APP" in support|store|partners|licenses) ;; *) echo "Not a Node portal: $APP" >&2; exit 2 ;; esac
[ -f package-lock.json ] || { echo "Run it from the repository root" >&2; exit 2; }

rm -rf "$OUT"; mkdir -p "$OUT"
cp -r "apps/$APP/package.json" "apps/$APP/src" "$OUT/"
mkdir -p "$OUT/public"
[ -d "apps/$APP/public" ] && cp -r "apps/$APP/public/." "$OUT/public/"
[ -d "apps/$APP/scripts" ] && cp -r "apps/$APP/scripts" "$OUT/"
cp packages/brand/brand.css "$OUT/public/brand.css"
cp -r packages/brand/brand "$OUT/public/brand"            # logo, icons, fonts, screenshots (brand.css loads brand/fonts/)
echo "${GITHUB_SHA:-$(git rev-parse HEAD 2>/dev/null || echo local)}" > "$OUT/REVISION"

# Production packages of this app only. Most are shared at the top; a package another portal needs in a different
# version stays under apps/<app>/node_modules or packages/portal-core/node_modules.
rm -rf node_modules apps/*/node_modules packages/*/node_modules
npm ci --omit=dev --workspace "apps/$APP" --ignore-scripts --no-audit --no-fund
find node_modules -maxdepth 2 -type l -delete            # links to the workspaces themselves
CORE="node_modules/@ooa-portals/portal-core"

merge() {   # copies the packages in $1 into the release, refusing a package that is already there
  local from="$1"
  [ -d "$from" ] || return 0
  local clash
  clash="$(comm -12 <(ls "$OUT/node_modules" | sort) <(ls "$from" | sort) | grep -v '^\.bin$' || true)"
  [ -z "$clash" ] || { echo "Packages in two places, cannot merge: $clash (from $from)" >&2; exit 1; }
  cp -r "$from/." "$OUT/node_modules/"
}
cp -r node_modules "$OUT/node_modules"
merge "apps/$APP/node_modules"
mkdir -p "$OUT/$CORE"
cp -r packages/portal-core/package.json packages/portal-core/src packages/portal-core/public "$OUT/$CORE/"
# the shared page frame (packages/portal-frame), which the core imports
FRAME="node_modules/@ooa-portals/portal-frame"
mkdir -p "$OUT/$FRAME"
cp -r packages/portal-frame/package.json packages/portal-frame/*.mjs packages/portal-frame/*.css packages/portal-frame/*.js packages/portal-frame/text "$OUT/$FRAME/"   # every file the frame exports (frame, kit, text, roles, sites)
if [ -d packages/portal-core/node_modules ]; then
  # the core's own packages (for example Express 5 while the docs site keeps Express 4 at the top) stay beside it
  find packages/portal-core/node_modules -maxdepth 2 -type l -delete
  cp -r packages/portal-core/node_modules "$OUT/$CORE/node_modules"
fi
for f in package.json src/server.mjs node_modules "$CORE/src/app.mjs" "$FRAME/frame.mjs" "$FRAME/frame.css" public/brand.css public/brand/logo.svg public/brand/fonts; do
  [ -e "$OUT/$f" ] || { echo "!! $f is missing from the release" >&2; exit 1; }
done
echo "Release of $APP: $(du -sh "$OUT" | cut -f1), $(ls "$OUT/node_modules" | wc -l) top-level packages"
