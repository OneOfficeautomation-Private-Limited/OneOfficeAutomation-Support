#!/usr/bin/env bash
# Owner-only sign-in in front of a portal, with a public "Coming soon" front page. Run as root on the VPS:
#
#   sudo bash gate.sh on <app>        put the sign-in in front of <app>.oneofficeautomation.com
#   sudo bash gate.sh off <app>       take it away again: the site is public as before
#   sudo bash gate.sh status          show which portals have it
#
# <app> is docs, downloads, support or store. The whole picture, the password and undoing it: docs/SIGN-IN-GATE.md.
#
# What "on" does, each part checked before it is kept:
#   - /srv/portals/gate: the sign-in file (htpasswd: user name and password hash, never the password) and the Coming
#     soon page. The deploy workflows write both (organisation secret PORTAL_GATE_HTPASSWD); nginx only reads them.
#     Until a deployment has written the sign-in file nobody can sign in: the site is closed, not open.
#   - /etc/nginx/conf.d/ooa-portal-gate.conf and /etc/nginx/snippets/ooa-portal-gate*.conf, from nginx/ next to this.
#   - /etc/nginx/sites-available/ooa-portal-<app>: its HTTPS server block gets one include line, and a one-line
#     "location = /" in that block (docs has one) becomes a comment. Both carry the mark "ooa-portal-gate", which
#     "off" takes out again. A copy of the file as it was goes to /etc/nginx/ooa-portal-backups/ first.
#   - nginx -t, reload, then the site is asked for robots.txt, its front page, /gate-signin and a content page. If any
#     answer is not the expected one, the file as it was is put back and nginx reloaded.
#   - /srv/portals/bin/deploy-static.sh is refreshed: its check after a deployment takes "sign in first" as an answer.
# Nothing else changes: not the main website, the certificates, the port-80 (redirect) block or the apps.
set -euo pipefail

ACTION="${1:-}"
APP="${2:-}"
HERE="$(cd "$(dirname "$0")" && pwd)"

# Where things are. The CI test (test-gate.sh) points these at a scratch nginx; on the server leave them alone.
SITES="${GATE_SITES_DIR:-/etc/nginx/sites-available}"
SNIPPETS="${GATE_SNIPPETS_DIR:-/etc/nginx/snippets}"
CONFD="${GATE_CONFD_DIR:-/etc/nginx/conf.d}"
BACKUPS="${GATE_BACKUP_DIR:-/etc/nginx/ooa-portal-backups}"
NGINX_CONF="${GATE_NGINX_CONF:-/etc/nginx/nginx.conf}"
GATE="${GATE_DIR:-/srv/portals/gate}"
BIN="${GATE_BIN_DIR:-/srv/portals/bin}"
DOMAIN="${GATE_DOMAIN:-oneofficeautomation.com}"
HTTPS_PORT="${GATE_HTTPS_PORT:-443}"
APPUSER="${GATE_APPUSER:-deploy}"
TESTING="${GATE_TESTING:-0}"
read -r -a NGINX_CMD <<< "${GATE_NGINX:-nginx}"
read -r -a RELOAD_CMD <<< "${GATE_RELOAD:-systemctl reload nginx}"
read -r -a CURL_EXTRA <<< "${GATE_CURL_EXTRA:-}"
MARK=ooa-portal-gate

die() { echo "!! $*" >&2; exit 1; }
usage() { sed -n '2,9p' "$0" >&2; exit 2; }

BODY="$(mktemp)"; TMP="$(mktemp)"; HDRS="$(mktemp)"
trap 'rm -f "$BODY" "$TMP" "$HDRS"' EXIT

app_info() { # <app>: what this portal is and where its files are
  PORT=""
  case "$1" in
    docs)      KIND=static; PROBE=/latest/ ;;
    downloads) KIND=static; PROBE=/index.html ;;
    support)   KIND=node; PORT=3101; PROBE=/help ;;
    store)     KIND=node; PORT=3102; PROBE=/items ;;
    *) echo "Unknown portal: '$1' (docs, downloads, support or store)" >&2; exit 2 ;;
  esac
  HOST="$1.$DOMAIN"
  SITE="$SITES/ooa-portal-$1"
  SNIP="$SNIPPETS/ooa-portal-gate-$1.conf"
  INCLUDE="include $SNIP; # $MARK"
}

is_on() { grep -q "; # $MARK\$" "$1"; }

nginx_group() { # the group nginx's workers run as (www-data on Ubuntu)
  local u
  u="$(awk '$1 == "user" { sub(/;.*/, "", $2); print $2; exit }' "$NGINX_CONF")"
  id -gn "${u:-www-data}"
}

ask() { # <path> [user:password]: prints the status code, keeps the body in $BODY and the headers in $HDRS
  local auth=()
  if [ -n "${2:-}" ]; then auth=(-u "$2"); fi
  curl -s -o "$BODY" -D "$HDRS" -w '%{http_code}' --max-time 10 "${CURL_EXTRA[@]}" "${auth[@]}" \
    --resolve "$HOST:$HTTPS_PORT:127.0.0.1" "https://$HOST:$HTTPS_PORT$1" || true
}

expect() { # <what> <path> <status> [text the page must hold]: tries for 5 s (a reload takes a moment)
  local i code=""
  for i in 1 2 3 4 5 6 7 8 9 10; do
    code="$(ask "$2")"
    if [ "$code" = "$3" ] && { [ -z "${4:-}" ] || grep -q -- "$4" "$BODY"; }; then
      echo "    ok    $1 ($2 answers $code)"; return 0
    fi
    sleep 0.5
  done
  echo "    WRONG $1 ($2 answers $code, expected $3${4:+ with \"$4\"})" >&2
  return 1
}

expect_open() { # <what> <path>: answers, and not with this gate's sign-in (the browser box or the Coming soon page).
  # A 401 from the site itself is fine: a private portal (single sign-on) shows its own sign-in page.
  local i code=""
  for i in 1 2 3 4 5 6 7 8 9 10; do
    code="$(ask "$2")"
    if [ "$code" != 000 ] && ! grep -qi '^WWW-Authenticate: *Basic' "$HDRS" && ! grep -q 'data-ooa-soon' "$BODY"; then
      echo "    ok    $1 ($2 answers $code)"; return 0
    fi
    sleep 0.5
  done
  echo "    WRONG $1 ($2 answers $code)" >&2
  return 1
}

nginx_test() { "${NGINX_CMD[@]}" -t -q; }
# A reload is graceful: until the old workers have gone they still take new connections with the old settings, so the
# checks after a switch could pass (or fail) against the old ones. Wait up to 10 s for them to go and a new one to start.
nginx_workers() { pgrep -f '^nginx: worker process' || true; }
nginx_reload() {
  local old i p left
  old="$(nginx_workers)"
  "${RELOAD_CMD[@]}"
  for i in $(seq 1 40); do
    left=0
    for p in $old; do [ -d "/proc/$p" ] && left=1; done
    if [ "$left" = 0 ] && [ -n "$(nginx_workers)" ]; then return 0; fi
    sleep 0.25
  done
  echo "    (old nginx workers are still finishing their connections; carrying on)" >&2
}

backup() {
  install -d -m 700 "$BACKUPS"
  BACKUP="$BACKUPS/ooa-portal-$APP.$(date +%Y%m%d-%H%M%S)"
  cp -p "$SITE" "$BACKUP"
  echo "    The site file as it was: $BACKUP"
}

put_back() { # the site file as it was, then nginx again
  echo "!! Putting back $SITE as it was ($BACKUP)." >&2
  cat "$BACKUP" > "$SITE"
  if nginx_test; then nginx_reload; else echo "!! nginx -t still fails: look at it by hand (nginx -t)." >&2; fi
}

add_gate() { # writes the site file with the sign-in to stdout. Exit 3: not exactly one HTTPS block for the host;
             # exit 4: a "location = /" over several lines (not changed by hand here: look at it first).
  awk -v host="$HOST" -v port="$HTTPS_PORT" -v inc="$INCLUDE" -v mark="$MARK" '
    function strip(s) { sub(/#.*/, "", s); return s }
    function opens(s,   t) { t = strip(s); return gsub(/\{/, "{", t) - gsub(/\}/, "}", t) }
    function emit(   i, j, t, w, nw, https, named, target, added) {
      https = 0; named = 0
      for (i = 1; i <= n; i++) {
        t = strip(buf[i])
        if (t ~ ("^[ \t]*listen[ \t]+([^ \t;]*:)?" port "[ \t;]")) https = 1
        if (t ~ /^[ \t]*server_name[ \t]/) {
          nw = split(t, w, /[ \t;]+/)
          for (j = 1; j <= nw; j++) if (w[j] == host) named = 1
        }
      }
      target = https && named
      if (target) found++
      added = 0
      for (i = 1; i <= n; i++) {
        t = strip(buf[i])
        if (target && t ~ /^[ \t]*location[ \t]*=[ \t]*\/[ \t]*\{/) {
          if (t !~ /\}[ \t]*$/) bad = 1
          print "# " mark " (was) " buf[i]
          continue
        }
        print buf[i]
        if (target && !added && t ~ /^[ \t]*server_name[ \t]/) { print "    " inc; added = 1 }
      }
      n = 0
    }
    {
      if (!inblock && depth == 0 && strip($0) ~ /^[ \t]*server[ \t]*\{/) { inblock = 1; n = 0 }
      if (inblock) buf[++n] = $0; else print
      depth += opens($0)
      if (inblock && depth == 0) { emit(); inblock = 0 }
    }
    END { if (bad) exit 4; if (found != 1) exit 3 }
  ' "$SITE"
}

remove_gate() { sed -e "/; # $MARK\$/d" -e "s/^# $MARK (was) //" "$SITE"; }

prepare_gate_dir() {
  local group=""
  if [ "$TESTING" = 1 ]; then
    mkdir -p "$GATE"
  else
    group="$(nginx_group)"
    install -d -m 2750 -o "$APPUSER" -g "$group" "$GATE"
  fi
  if [ ! -f "$GATE/htpasswd" ]; then
    : > "$GATE/htpasswd"
    echo "    No sign-in file yet: nobody can sign in until a deployment writes it (organisation secret PORTAL_GATE_HTPASSWD)."
  fi
  if [ ! -f "$GATE/soon/index.html" ]; then
    # until the first deployment brings it, the page from this folder
    if [ ! -L "$GATE/soon" ]; then rm -rf "$GATE/soon"; fi
    rm -rf "$GATE/soon.initial"
    cp -r "$HERE/soon" "$GATE/soon.initial"
    ln -sfn soon.initial "$GATE/soon"
  fi
  if [ "$TESTING" != 1 ]; then
    # the deploy user writes here, nginx's group reads; new files and folders keep that group (setgid)
    chown -R "$APPUSER:$group" "$GATE"
    find "$GATE" -type d -exec chmod 2750 {} +
    find "$GATE" -type f -exec chmod 640 {} +
  fi
}

install_rules() {
  install -d -m 755 "$SNIPPETS" "$CONFD"
  install -m 644 "$HERE/nginx/gate-map.conf" "$CONFD/$MARK.conf"
  sed "s#@GATE_DIR@#$GATE#g" "$HERE/nginx/gate.conf" > "$SNIPPETS/$MARK.conf"
  {
    printf '# %s for %s, made by gate.sh from deploy/vps/gate/nginx/front-%s.conf: change it there, not here.\n' "$MARK" "$HOST" "$KIND"
    printf 'include %s/%s.conf;\n\n' "$SNIPPETS" "$MARK"
    sed "s#@PORT@#$PORT#g" "$HERE/nginx/front-$KIND.conf"
  } > "$SNIP"
  chmod 644 "$SNIPPETS/$MARK.conf" "$SNIP"
}

install_bin() {
  if [ "$TESTING" != 1 ] && [ -d "$BIN" ]; then
    install -m 755 -o "$APPUSER" -g "$APPUSER" "$HERE/../deploy-static.sh" "$BIN/deploy-static.sh"
  fi
}

gate_on() {
  [ -f "$SITE" ] || die "No nginx site $SITE: set the portal up first (setup-portals.sh $APP, then certbot)."
  grep -q 'conf\.d/\*\.conf' "$NGINX_CONF" || die "$NGINX_CONF does not include conf.d/*.conf, which the sign-in needs."
  echo "==> Sign-in in front of $HOST"
  prepare_gate_dir
  install_rules
  install_bin
  backup
  if is_on "$SITE"; then
    echo "    The site already has the sign-in: rules refreshed."
  else
    local rc=0
    add_gate > "$TMP" || rc=$?
    case "$rc" in
      0) ;;
      3) die "$SITE has no single HTTPS ($HTTPS_PORT) server block for $HOST. Nothing changed. Has certbot run?" ;;
      4) die "$SITE has a \"location = /\" over several lines. Nothing changed: look at it by hand." ;;
      *) die "Could not read $SITE (awk $rc). Nothing changed." ;;
    esac
    [ "$(grep -c "; # $MARK\$" "$TMP")" = 1 ] || die "The changed file does not have exactly one sign-in line. Nothing changed."
    cat "$TMP" > "$SITE"
  fi
  if ! nginx_test; then put_back; die "nginx -t failed with the sign-in: nothing kept."; fi
  nginx_reload
  echo "==> Asking $HOST"
  if expect "robots.txt asks search engines to list nothing" /robots.txt 200 "Disallow: /" &&
     expect "the front page is the Coming soon page" / 200 "data-ooa-soon" &&
     expect "Sign in asks for the user name and password" /gate-signin 401 "data-ooa-soon" &&
     expect "a content page asks for the user name and password" "$PROBE" 401; then
    echo "==> Done: $HOST asks for the sign-in. Its front page says Coming soon."
    if [ ! -s "$GATE/htpasswd" ]; then
      echo "    The sign-in file is still empty: run any portal's deploy workflow once the secret PORTAL_GATE_HTPASSWD is set."
    fi
  else
    put_back
    die "$HOST did not answer as expected: the sign-in is taken out again."
  fi
}

gate_off() {
  [ -f "$SITE" ] || die "No nginx site $SITE."
  echo "==> Taking the sign-in away from $HOST"
  if is_on "$SITE"; then
    backup
    remove_gate > "$TMP"
    cat "$TMP" > "$SITE"
    if ! nginx_test; then put_back; die "nginx -t failed without the sign-in: nothing changed."; fi
    nginx_reload
    if ! expect_open "a content page no longer asks for the owner sign-in" "$PROBE"; then
      put_back; die "$HOST did not answer as expected: the sign-in is back."
    fi
  else
    echo "    $SITE has no sign-in."
  fi
  rm -f "$SNIP"
  if ! grep -q "; # $MARK\$" "$SITES"/ooa-portal-* 2>/dev/null; then
    rm -f "$CONFD/$MARK.conf" "$SNIPPETS/$MARK.conf"
    if nginx_test; then nginx_reload; fi
    echo "    No portal has the sign-in now: its nginx rules are removed ($GATE is kept; delete it by hand if you like)."
  fi
  echo "==> Done: $HOST has no owner-only sign-in now (public, unless the site has its own single sign-on)."
}

gate_status() {
  local a state users
  echo "Owner-only sign-in (ooa-portal-gate):"
  for a in docs downloads support store; do
    app_info "$a"
    if [ ! -f "$SITE" ]; then state="no nginx site"; elif is_on "$SITE"; then state="ON"; else state="off (public)"; fi
    printf '  %-10s %s\n' "$a" "$state"
  done
  if [ -f "$GATE/htpasswd" ]; then users="$(grep -c ':' "$GATE/htpasswd" || true)"; else users="no file"; fi
  echo "  Sign-in file $GATE/htpasswd: $users user line(s)"
  if [ -f "$GATE/soon/index.html" ]; then echo "  Coming soon page: present"; else echo "  Coming soon page: missing"; fi
}

case "$ACTION" in
  on|off)
    [ -n "$APP" ] || usage
    [ "$TESTING" = 1 ] || [ "$(id -u)" = 0 ] || die "Run as root (sudo)."
    app_info "$APP"
    if [ "$ACTION" = on ]; then gate_on; else gate_off; fi ;;
  status) gate_status ;;
  *) usage ;;
esac
