#!/usr/bin/env bash
# Runs on the VPS (installed at /srv/portals/bin/deploy-node.sh). Activates a new release of a Node portal (support,
# store): unpack, back up its database, switch the "current" link, reload the PM2 process, check /healthz.
# If the check fails, the previous release is put back. The release archive carries its own production dependencies
# (built in GitHub Actions), so nothing is downloaded here.
# The app adds new tables and columns itself when it starts; they are additive, so the previous release still runs on them.
# Usage: deploy-node.sh <app> <release-id>   (the archive must already be at /srv/portals/<app>/incoming/<release-id>.tgz)
set -euo pipefail

APP="${1:?app missing (support, store, partners or licenses)}"
ID="${2:?release id missing}"
case "$APP" in support) PORT=3101 ;; store) PORT=3102 ;; partners) PORT=3103 ;; licenses) PORT=3104 ;; *) echo "Not a Node portal: $APP" >&2; exit 2 ;; esac
case "$ID" in *[!A-Za-z0-9._-]*|'') echo "Bad release id: $ID" >&2; exit 2 ;; esac

BASE="/srv/portals/$APP"
ARCHIVE="$BASE/incoming/$ID.tgz"
REL="$BASE/releases/$ID"
KEEP=5

[ -f "$ARCHIVE" ] || { echo "Archive not found: $ARCHIVE" >&2; exit 1; }
[ -f "$BASE/shared/$APP.env" ] || { echo "Settings file missing: $BASE/shared/$APP.env (run setup-portals.sh $APP)" >&2; exit 1; }

healthy() {
  for _ in $(seq 1 30); do
    if [ "$(curl -fsS --max-time 5 "http://127.0.0.1:$PORT/healthz" 2>/dev/null || true)" = ok ]; then return 0; fi
    sleep 2
  done
  return 1
}
reload() { pm2 startOrReload "$BASE/ecosystem.config.cjs" --update-env; }

echo "==> Unpacking $APP $ID"
rm -rf "$REL"; mkdir -p "$REL"
tar -xzf "$ARCHIVE" -C "$REL"
for f in package.json src/server.mjs node_modules; do
  [ -e "$REL/$f" ] || { echo "!! $f is not in the release: not switching" >&2; rm -rf "$REL"; exit 1; }
done

echo "==> Backing up the database"
/srv/portals/bin/backup-db.sh "$APP" "pre-$ID" || echo "WARNING: backup failed; continuing" >&2

PREVIOUS="$(readlink -f "$BASE/current" 2>/dev/null || true)"
echo "==> Switching to $ID (previous: ${PREVIOUS:-none})"
ln -sfn "$REL" "$BASE/current.new" && mv -Tf "$BASE/current.new" "$BASE/current"
reload

if healthy; then
  pm2 save >/dev/null   # started again after a server restart
  echo "==> Live: $APP release $ID"
else
  echo "!! Health check failed. Last lines of the log:" >&2
  pm2 logs "ooa-portal-$APP" --lines 30 --nostream >&2 || true
  if [ -n "$PREVIOUS" ] && [ -d "$PREVIOUS" ] && [ "$PREVIOUS" != "$REL" ]; then
    ln -sfn "$PREVIOUS" "$BASE/current.new" && mv -Tf "$BASE/current.new" "$BASE/current"
    reload
    healthy && echo "!! Previous release put back: $PREVIOUS" >&2
  fi
  exit 1
fi

echo "==> Cleaning up old releases (keeping $KEEP)"
ls -1dt "$BASE"/releases/*/ 2>/dev/null | tail -n +$((KEEP + 1)) | xargs -r rm -rf
rm -f "$ARCHIVE"
