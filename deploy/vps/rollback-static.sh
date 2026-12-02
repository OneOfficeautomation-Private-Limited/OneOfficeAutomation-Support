#!/usr/bin/env bash
# Runs on the VPS (installed at /srv/portals/bin/rollback-static.sh). Puts an earlier release of a static portal back.
# Usage: rollback-static.sh <app> [release-id]   (no id: the release before the current one)
set -euo pipefail

APP="${1:?app missing (downloads or docs)}"
case "$APP" in downloads|docs) ;; *) echo "Not a static portal: $APP" >&2; exit 2 ;; esac
BASE="/srv/portals/$APP"
CURRENT="$(readlink -f "$BASE/current" 2>/dev/null || true)"

if [ -n "${2:-}" ]; then
  case "$2" in *[!A-Za-z0-9._-]*) echo "Bad release id: $2" >&2; exit 2 ;; esac
  TARGET="$BASE/releases/$2"
else
  TARGET="$(ls -1dt "$BASE"/releases/*/ 2>/dev/null | sed 's:/$::' | grep -vxF "$CURRENT" | head -n 1 || true)"
fi
[ -n "$TARGET" ] && [ -f "$TARGET/index.html" ] || { echo "No release to go back to (${TARGET:-none})" >&2; exit 1; }

ln -sfn "$TARGET" "$BASE/current.new" && mv -Tf "$BASE/current.new" "$BASE/current"
echo "==> $APP now serves $(basename "$TARGET") (was $(basename "${CURRENT:-none}"))"
echo "Available releases:"; ls -1t "$BASE/releases"
