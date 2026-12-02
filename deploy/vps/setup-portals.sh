#!/usr/bin/env bash
# One-time setup of the portals on the VPS that already runs the main website. Run as root:
#   git clone https://github.com/OneOfficeautomation-Private-Limited/OneOfficeAutomation-Portals
#   cd OneOfficeAutomation-Portals/deploy/vps
#   sudo bash setup-portals.sh downloads            (later: docs, support, store as each one is built)
# Read it first. It changes nothing of the main website: it does not edit /etc/nginx/sites-available/ooa, /srv/ooa,
# the main database or the firewall. It needs the main website's setup to have run (nginx, certbot, the deploy user).
# Safe to run again: it only adds what is missing and refreshes the scripts and the nginx site of the named portals.
set -euo pipefail

[ "$(id -u)" = 0 ] || { echo "Run as root (sudo)." >&2; exit 1; }
[ $# -ge 1 ] || { echo "Usage: setup-portals.sh <portal>...   portals: downloads docs" >&2; exit 2; }

HERE="$(cd "$(dirname "$0")" && pwd)"
BASE=/srv/portals
APPUSER=deploy

id "$APPUSER" >/dev/null 2>&1 || { echo "The '$APPUSER' user is missing: run the main website's setup-server.sh first." >&2; exit 1; }
command -v nginx >/dev/null || { echo "nginx is missing: run the main website's setup-server.sh first." >&2; exit 1; }

echo "==> Scripts in $BASE/bin"
install -d -m 755 -o "$APPUSER" -g "$APPUSER" "$BASE" "$BASE/bin"
install -m 755 -o "$APPUSER" -g "$APPUSER" "$HERE/deploy-static.sh" "$HERE/rollback-static.sh" "$BASE/bin/"

for APP in "$@"; do
  case "$APP" in
    downloads|docs) ;;
    support|store) echo "!! $APP is not built yet; skipped." >&2; continue ;;
    *) echo "!! Unknown portal: $APP; skipped." >&2; continue ;;
  esac
  echo "==> $APP.oneofficeautomation.com"
  install -d -m 755 -o "$APPUSER" -g "$APPUSER" "$BASE/$APP" "$BASE/$APP/releases" "$BASE/$APP/incoming"

  # Until the first deployment, a holding page so nginx has something to serve.
  if [ ! -e "$BASE/$APP/current" ]; then
    install -d -m 755 -o "$APPUSER" -g "$APPUSER" "$BASE/$APP/releases/initial"
    printf '<!doctype html><meta charset="utf-8"><title>Coming soon</title><p>This site is being set up.</p>\n' > "$BASE/$APP/releases/initial/index.html"
    cp "$BASE/$APP/releases/initial/index.html" "$BASE/$APP/releases/initial/404.html"
    chown -R "$APPUSER:$APPUSER" "$BASE/$APP/releases/initial"
    ln -sfn "$BASE/$APP/releases/initial" "$BASE/$APP/current"
    chown -h "$APPUSER:$APPUSER" "$BASE/$APP/current"
  fi

  SITE="/etc/nginx/sites-available/ooa-portal-$APP"
  if [ -f "$SITE" ] && grep -q 'managed by Certbot' "$SITE"; then
    echo "    $SITE already has HTTPS from certbot: left as it is (compare it with $HERE/nginx/$APP.conf by hand)."
  else
    install -m 644 "$HERE/nginx/$APP.conf" "$SITE"
  fi
  ln -sfn "$SITE" "/etc/nginx/sites-enabled/ooa-portal-$APP"
done

nginx -t
systemctl reload nginx

cat <<EOF

Done. Next steps (see docs/SETUP.md):
  1. DNS in Hostinger hPanel: an A record for each portal ($*) pointing at this server's IP address.
  2. When the name resolves, HTTPS for each:   certbot --nginx -d <portal>.oneofficeautomation.com
  3. GitHub secrets in the Portals repository, then run the "Deploy downloads" workflow once.
EOF
