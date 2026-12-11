#!/usr/bin/env bash
# Runs on the VPS (installed at /srv/portals/bin/rollback-node.sh). Puts an earlier release of a Node portal back and
# reloads its process. The database stays as it is (new tables or columns are additive; the older release ignores them).
# To undo data changes too, restore a backup from /srv/portals/<app>/backups (see docs/SETUP.md).
# Usage: rollback-node.sh <app> [release-id]   (no id: the release before the current one)
set -euo pipefail

APP="${1:?app missing (support, store, partners or licenses)}"
case "$APP" in support) PORT=3101 ;; store) PORT=3102 ;; partners) PORT=3103 ;; licenses) PORT=3104 ;; *) echo "Not a Node portal: $APP" >&2; exit 2 ;; esac
BASE="/srv/portals/$APP"
CURRENT="$(readlink -f "$BASE/current" 2>/dev/null || true)"

if [ -n "${2:-}" ]; then
  case "$2" in *[!A-Za-z0-9._-]*) echo "Bad release id: $2" >&2; exit 2 ;; esac
  TARGET="$BASE/releases/$2"
else
  TARGET="$(ls -1dt "$BASE"/releases/*/ 2>/dev/null | sed 's:/$::' | grep -vxF "$CURRENT" | head -n 1 || true)"
fi
[ -n "$TARGET" ] && [ -f "$TARGET/src/server.mjs" ] || { echo "No release to go back to (${TARGET:-none})" >&2; exit 1; }

ln -sfn "$TARGET" "$BASE/current.new" && mv -Tf "$BASE/current.new" "$BASE/current"
pm2 startOrReload "$BASE/ecosystem.config.cjs" --update-env
for _ in $(seq 1 30); do
  if [ "$(curl -fsS --max-time 5 "http://127.0.0.1:$PORT/healthz" 2>/dev/null || true)" = ok ]; then
    pm2 save >/dev/null
    echo "==> $APP now runs $(basename "$TARGET") (was $(basename "${CURRENT:-none}"))"
    echo "Available releases:"; ls -1t "$BASE/releases"
    exit 0
  fi
  sleep 2
done
echo "!! $(basename "$TARGET") does not answer on /healthz. See: pm2 logs ooa-portal-$APP" >&2
exit 1
