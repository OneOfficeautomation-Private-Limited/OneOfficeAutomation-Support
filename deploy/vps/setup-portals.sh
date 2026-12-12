#!/usr/bin/env bash
# One-time setup of the portals on the VPS that already runs the main website. Run as root:
#   git clone https://github.com/OneOfficeautomation-Private-Limited/OneOfficeAutomation-Support
#   cd OneOfficeAutomation-Support/deploy/vps
#   sudo bash setup-portals.sh support
# Read it first. It changes nothing of the main website: it does not edit /etc/nginx/sites-available/ooa, /srv/ooa,
# the main database, the main PM2 process or the firewall. It needs the main website's setup to have run (nginx, certbot,
# Node, PM2, MySQL and the deploy user). For support and store it adds each one's own database and database user.
# Safe to run again: it only adds what is missing and refreshes the scripts and the nginx site of the named portals.
# It never replaces a settings file or a database password that already exists.
set -euo pipefail

[ "$(id -u)" = 0 ] || { echo "Run as root (sudo)." >&2; exit 1; }
[ $# -ge 1 ] || { echo "Usage: setup-portals.sh support" >&2; exit 2; }

HERE="$(cd "$(dirname "$0")" && pwd)"
BASE=/srv/portals
APPUSER=deploy

id "$APPUSER" >/dev/null 2>&1 || { echo "The '$APPUSER' user is missing: run the main website's setup-server.sh first." >&2; exit 1; }
command -v nginx >/dev/null || { echo "nginx is missing: run the main website's setup-server.sh first." >&2; exit 1; }

echo "==> Scripts in $BASE/bin"
install -d -m 755 -o "$APPUSER" -g "$APPUSER" "$BASE" "$BASE/bin"
install -m 755 -o "$APPUSER" -g "$APPUSER" "$HERE/deploy-static.sh" "$HERE/rollback-static.sh" \
  "$HERE/deploy-node.sh" "$HERE/rollback-node.sh" "$HERE/backup-db.sh" "$BASE/bin/"

holding_page() { # <folder> <file>: a plain page so nginx has something to show
  printf '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Back soon</title><p>This site is being set up or updated. Try again in a minute.</p>\n' > "$1/$2"
}

nginx_site() { # <app>: install the site unless certbot has already added HTTPS to it
  local SITE="/etc/nginx/sites-available/ooa-portal-$1"
  if [ -f "$SITE" ] && grep -q 'managed by Certbot' "$SITE"; then
    echo "    $SITE already has HTTPS from certbot: left as it is (compare it with $HERE/nginx/$1.conf by hand)."
  else
    install -m 644 "$HERE/nginx/$1.conf" "$SITE"
  fi
  ln -sfn "$SITE" "/etc/nginx/sites-enabled/ooa-portal-$1"
}

setup_static() { # downloads, docs
  local APP="$1"
  install -d -m 755 -o "$APPUSER" -g "$APPUSER" "$BASE/$APP" "$BASE/$APP/releases" "$BASE/$APP/incoming"
  # Until the first deployment, a holding page so nginx has something to serve.
  if [ ! -e "$BASE/$APP/current" ]; then
    install -d -m 755 -o "$APPUSER" -g "$APPUSER" "$BASE/$APP/releases/initial"
    holding_page "$BASE/$APP/releases/initial" index.html
    cp "$BASE/$APP/releases/initial/index.html" "$BASE/$APP/releases/initial/404.html"
    chown -R "$APPUSER:$APPUSER" "$BASE/$APP/releases/initial"
    ln -sfn "$BASE/$APP/releases/initial" "$BASE/$APP/current"
    chown -h "$APPUSER:$APPUSER" "$BASE/$APP/current"
  fi
  nginx_site "$APP"
}

skip() { echo "!! $1; $APP skipped." >&2; }

setup_node() { # support, store: PM2 process, own database, settings file, nightly backup
  local APP="$1" PORT="$2" DBNAME="ooa_$1" DBUSER="ooa_$1" V
  V="$(echo "$1" | tr '[:lower:]' '[:upper:]')"   # SUPPORT_..., STORE_...
  local D="$BASE/$APP" ENVF="$BASE/$APP/shared/$APP.env"

  command -v node >/dev/null || { skip "Node is missing (the main website's setup installs it)"; return 0; }
  node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>20||(a===20&&b>=6)?0:1)' \
    || { skip "Node $(node -v) is too old (needs 20.6 or later)"; return 0; }
  su - "$APPUSER" -c 'command -v pm2' >/dev/null || { skip "PM2 is missing for the $APPUSER user"; return 0; }
  command -v mysql >/dev/null || { skip "The mysql client is missing"; return 0; }

  install -d -m 755 -o "$APPUSER" -g "$APPUSER" "$D" "$D/releases" "$D/incoming" "$D/holding"
  install -d -m 700 -o "$APPUSER" -g "$APPUSER" "$D/shared" "$D/shared/data" "$D/backups"
  holding_page "$D/holding" holding.html
  chmod 644 "$D/holding/holding.html"
  install -m 644 -o "$APPUSER" -g "$APPUSER" "$HERE/$APP/ecosystem.config.cjs" "$D/ecosystem.config.cjs"

  mysql -e "CREATE DATABASE IF NOT EXISTS \`$DBNAME\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
  if [ ! -f "$ENVF" ]; then
    echo "    Creating the database user $DBUSER and $ENVF"
    local DBPASS SETUP
    DBPASS="$(openssl rand -hex 24)"
    SETUP="$(openssl rand -hex 24)"
    mysql -e "CREATE USER IF NOT EXISTS '$DBUSER'@'localhost' IDENTIFIED BY '$DBPASS'; ALTER USER '$DBUSER'@'localhost' IDENTIFIED BY '$DBPASS'; GRANT ALL ON \`$DBNAME\`.* TO '$DBUSER'@'localhost'; FLUSH PRIVILEGES;"
    ( umask 077
      cat > "$ENVF" <<EOF
# Settings for $APP.oneofficeautomation.com. Only the deploy user can read this file. Never commit it.
# After a change: pm2 reload ooa-portal-$APP --update-env   (as the deploy user)
${V}_BASE_URL=https://$APP.oneofficeautomation.com
${V}_HOST=127.0.0.1
${V}_PORT=$PORT
${V}_DATA_DIR=$D/shared/data
# Creates the first administrator at https://$APP.oneofficeautomation.com/setup. Delete this line afterwards.
${V}_SETUP_TOKEN=$SETUP

DB_DIALECT=mysql
DB_HOST=127.0.0.1
DB_PORT=3306
DB_NAME=$DBNAME
DB_USER=$DBUSER
DB_PASSWORD=$DBPASS

# Mail out. Without SMTP_URL, messages are only written to the log (pm2 logs ooa-portal-$APP).
# SMTP_URL=smtps://$APP%40oneofficeautomation.com:PASSWORD@smtp.example.com:465
# MAIL_FROM="ONEOFFICEAUTOMATION $APP <$APP@oneofficeautomation.com>"

# Sign in with Google / GitHub (callback addresses in docs/SETUP.md). Leave out to offer e-mail sign-in only.
# GOOGLE_CLIENT_ID=
# GOOGLE_CLIENT_SECRET=
# GITHUB_CLIENT_ID=
# GITHUB_CLIENT_SECRET=
EOF
      if [ "$APP" = support ]; then cat >> "$ENVF" <<EOF

# Replies by e-mail: the mailbox that receives them (IMAP). Then switch on "Reply by e-mail" under Setup > Parts on and off.
# IMAP_HOST=imap.example.com
# IMAP_PORT=993
# IMAP_USER=support@oneofficeautomation.com
# IMAP_PASSWORD=
# INBOUND_ADDRESS=support@oneofficeautomation.com

# DOCS_URL=https://docs.oneofficeautomation.com
# DOCS_LINKS=on    (links to the docs site in the help centre; off by default: no portal links to another one)
EOF
      fi
      if [ "$APP" = store ]; then cat >> "$ENVF" <<EOF

# The ONEOFFICEAUTOMATION public key that signed template catalogues must check out with. Built in; set it only if
# the vendor key is ever replaced. The private key never comes to this server.
# VENDOR_PUBLIC_KEY=
EOF
      fi
    )
    chown "$APPUSER:$APPUSER" "$ENVF"; chmod 600 "$ENVF"
    NEW_SETUP_TOKEN="$NEW_SETUP_TOKEN
     $APP: the setup token is ${V}_SETUP_TOKEN in $ENVF"
  else
    echo "    $ENVF already exists: left as it is."
  fi

  # Nightly database backup as the deploy user (02:20 server time), the 14 newest kept.
  printf '20 2 * * * %s %s/bin/backup-db.sh %s nightly >/dev/null 2>>%s/backups/backup-errors.log\n' "$APPUSER" "$BASE" "$APP" "$D" > "/etc/cron.d/ooa-portal-$APP-backup"
  chmod 644 "/etc/cron.d/ooa-portal-$APP-backup"

  nginx_site "$APP"
}

NEW_SETUP_TOKEN=""
for APP in "$@"; do
  echo "==> $APP.oneofficeautomation.com"
  case "$APP" in
    downloads|docs) setup_static "$APP" ;;
    support) setup_node support 3101 ;;
    store) setup_node store 3102 ;;
    partners) setup_node partners 3103 ;;
    licenses) setup_node licenses 3104 ;;
    *) echo "!! Unknown portal: $APP; skipped." >&2 ;;
  esac
done

nginx -t
systemctl reload nginx

cat <<EOF

Done. Next steps (see docs/SETUP.md):
  1. DNS in Hostinger hPanel: an A record for each portal ($*) pointing at this server's IP address.
  2. When the name resolves, HTTPS for each:   certbot --nginx -d <portal>.oneofficeautomation.com
  3. GitHub secrets in OneOfficeAutomation-Support, then run each portal's "Deploy ..." workflow once.
EOF
if [ -n "$NEW_SETUP_TOKEN" ]; then
  echo "  4. After the first deployment of support or store, open https://<portal>.oneofficeautomation.com/setup and create the first"
  echo "     administrator with the setup token, then delete the token line and reload (see docs/SETUP.md).$NEW_SETUP_TOKEN"
fi
