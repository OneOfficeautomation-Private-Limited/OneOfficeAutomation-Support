#!/usr/bin/env bash
# Runs on the VPS (installed at /srv/portals/bin/deploy-static.sh). Activates a new release of a static portal
# (downloads, docs): unpack, check, switch the "current" link, check the site answers. On failure the previous
# release is put back. Nginx serves the files straight from "current", so no reload is needed.
# Usage: deploy-static.sh <app> <release-id>   (the archive must already be at /srv/portals/<app>/incoming/<release-id>.tgz)
set -euo pipefail

APP="${1:?app missing (downloads or docs)}"
ID="${2:?release id missing}"
case "$APP" in downloads|docs) ;; *) echo "Not a static portal: $APP" >&2; exit 2 ;; esac
case "$ID" in *[!A-Za-z0-9._-]*|'') echo "Bad release id: $ID" >&2; exit 2 ;; esac

BASE="/srv/portals/$APP"
ARCHIVE="$BASE/incoming/$ID.tgz"
REL="$BASE/releases/$ID"
KEEP=5
HOST="$APP.oneofficeautomation.com"
# the page that must answer 200 after the switch
case "$APP" in docs) CHECK=/latest/ ;; *) CHECK=/ ;; esac

[ -f "$ARCHIVE" ] || { echo "Archive not found: $ARCHIVE" >&2; exit 1; }

answers() {
  # 200 over HTTP, or a redirect to HTTPS once certbot has run; then the HTTPS page itself must be 200.
  # With the owner-only sign-in on (deploy/vps/gate/gate.sh), 401 "sign in first" counts too: nginx serves the site,
  # and the page's file was checked on disk before the switch.
  local code
  code="$(curl -s -o /dev/null -w '%{http_code}' -H "Host: $HOST" http://127.0.0.1$CHECK || true)"
  if [ "$code" = 200 ] || [ "$code" = 401 ]; then return 0; fi
  if [ "$code" = 301 ] || [ "$code" = 308 ]; then
    code="$(curl -s -o /dev/null -w '%{http_code}' --resolve "$HOST:443:127.0.0.1" "https://$HOST$CHECK" || true)"
    if [ "$code" = 200 ] || [ "$code" = 401 ]; then return 0; fi
  fi
  echo "Site answered $code" >&2
  return 1
}

echo "==> Unpacking $APP $ID"
rm -rf "$REL"; mkdir -p "$REL"
tar -xzf "$ARCHIVE" -C "$REL"
[ -f "$REL/index.html" ] || { echo "!! No index.html in the release: not switching" >&2; rm -rf "$REL"; exit 1; }

# Docs: /latest/ is a link to the newest version folder named in latest-version.txt.
if [ -f "$REL/latest-version.txt" ]; then
  V="$(tr -d '[:space:]' < "$REL/latest-version.txt")"
  case "$V" in *[!A-Za-z0-9._-]*|'') echo "!! Bad latest-version.txt" >&2; rm -rf "$REL"; exit 1 ;; esac
  [ -d "$REL/$V" ] || { echo "!! latest-version.txt names $V, which is not in the release" >&2; rm -rf "$REL"; exit 1; }
  ln -sfn "$V" "$REL/latest"
fi
# The page the check below asks for must be in the release (with the sign-in on, nginx answers 401 before looking).
[ -f "$REL${CHECK}index.html" ] || { echo "!! No ${CHECK}index.html in the release: not switching" >&2; rm -rf "$REL"; exit 1; }

PREVIOUS="$(readlink -f "$BASE/current" 2>/dev/null || true)"
echo "==> Switching to $ID (previous: ${PREVIOUS:-none})"
ln -sfn "$REL" "$BASE/current.new" && mv -Tf "$BASE/current.new" "$BASE/current"

if answers; then
  echo "==> Live: $APP release $ID"
else
  echo "!! Check failed." >&2
  if [ -n "$PREVIOUS" ] && [ -d "$PREVIOUS" ]; then
    ln -sfn "$PREVIOUS" "$BASE/current.new" && mv -Tf "$BASE/current.new" "$BASE/current"
    echo "!! Previous release put back: $PREVIOUS" >&2
  fi
  exit 1
fi

echo "==> Cleaning up old releases (keeping $KEEP)"
ls -1dt "$BASE"/releases/*/ 2>/dev/null | tail -n +$((KEEP + 1)) | xargs -r rm -rf
rm -f "$ARCHIVE"
