#!/usr/bin/env bash
# Tests the owner-only sign-in (gate.sh and nginx/) with a real nginx: the same 1.24 as the server on ubuntu-24.04.
# It makes a scratch copy of this repository's portal site the way certbot leaves it (the HTTPS block, then a
# redirect block), switches the sign-in on with gate.sh, asks the site what a visitor, the owner and a search engine
# would ask, switches it off again and checks the site file is back byte for byte.
# Needs nginx, curl, openssl, and python3 for a Node portal. CI runs it; on a PC: bash deploy/vps/gate/test-gate.sh
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
CONF="$(ls "$REPO"/deploy/vps/nginx/*.conf | head -n 1)"   # this repository's portal site
APP="$(basename "$CONF" .conf)"
HOST="$APP.oneofficeautomation.com"
HTTPS=8443
HTTP=8080
W="$(mktemp -d)"
UP_PID=""
cleanup() {
  nginx -p "$W" -c "$W/nginx.conf" -e "$W/error.log" -s stop 2>/dev/null || true
  if [ -n "$UP_PID" ]; then kill "$UP_PID" 2>/dev/null || true; fi
  rm -rf "$W"
}
trap cleanup EXIT

case "$APP" in
  docs)      KIND=static; PROBE=/latest/ ;;
  downloads) KIND=static; PROBE=/index.html ;;
  support)   KIND=node; PORT=3101; PROBE=/help ;;
  store)     KIND=node; PORT=3102; PROBE=/items ;;
  *) echo "Unknown portal $APP" >&2; exit 2 ;;
esac
echo "==> Testing the sign-in for $APP ($CONF) with $(nginx -v 2>&1)"

# --- a scratch nginx with the site as certbot leaves it ---------------------------------------------------------
mkdir -p "$W/sites-available" "$W/sites-enabled" "$W/snippets" "$W/conf.d" "$W/tmp" "$W/srv/$APP/current" \
  "$W/srv/$APP/holding" "$W/up"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=$HOST" -keyout "$W/key.pem" -out "$W/cert.pem" 2>/dev/null
cat > "$W/nginx.conf" <<EOF
worker_processes 1;
pid $W/nginx.pid;
events { worker_connections 64; }
http {
    include /etc/nginx/mime.types;
    default_type application/octet-stream;
    access_log off;
    client_body_temp_path $W/tmp/body;
    proxy_temp_path $W/tmp/proxy;
    fastcgi_temp_path $W/tmp/fastcgi;
    uwsgi_temp_path $W/tmp/uwsgi;
    scgi_temp_path $W/tmp/scgi;
    include $W/conf.d/*.conf;
    include $W/sites-enabled/*;
}
EOF
SITE="$W/sites-available/ooa-portal-$APP"
{
  sed -e '/^[[:space:]]*listen[[:space:]]/d' -e "s#/srv/portals/$APP#$W/srv/$APP#g" "$CONF" |
    awk -v cert="$W/cert.pem" -v key="$W/key.pem" -v port="$HTTPS" '
      { line[NR] = $0 }
      END {
        for (i = NR; i > 0; i--) if (line[i] ~ /^}/) { last = i; break }
        for (i = 1; i <= NR; i++) {
          if (i == last) {
            print ""
            print "    listen " port " ssl; # managed by Certbot"
            print "    ssl_certificate " cert "; # managed by Certbot"
            print "    ssl_certificate_key " key "; # managed by Certbot"
          }
          print line[i]
        }
      }'
  cat <<EOF

server {
    if (\$host = $HOST) {
        return 301 https://\$host\$request_uri;
    } # managed by Certbot

    listen $HTTP;
    server_name $HOST;
    return 404; # managed by Certbot
}
EOF
} > "$SITE"
ln -s "$SITE" "$W/sites-enabled/ooa-portal-$APP"
cp "$SITE" "$W/site.original"

# the portal's content: pages that only the owner may see
echo '<p>REAL HOME</p>' > "$W/srv/$APP/current/index.html"
echo '<p>not here</p>' > "$W/srv/$APP/current/404.html"
mkdir -p "$W/srv/$APP/current/latest"
echo '<p>REAL CONTENT</p>' > "$W/srv/$APP/current/latest/index.html"
echo 'Back soon' > "$W/srv/$APP/holding/holding.html"
if [ "$KIND" = node ]; then
  echo '<p>REAL HOME</p>' > "$W/up/index.html"
  echo '<p>REAL CONTENT</p>' > "$W/up/help"
  echo '<p>REAL CONTENT</p>' > "$W/up/items"
  python3 -m http.server "$PORT" --bind 127.0.0.1 --directory "$W/up" >/dev/null 2>&1 &
  UP_PID=$!
fi
case "$APP" in downloads) WANT_PROBE='REAL HOME' ;; *) WANT_PROBE='REAL CONTENT' ;; esac

nginx -p "$W" -c "$W/nginx.conf" -e "$W/error.log"
for i in $(seq 1 20); do
  curl -sk -o /dev/null --resolve "$HOST:$HTTPS:127.0.0.1" "https://$HOST:$HTTPS/robots.txt" && break
  sleep 0.25
done

export GATE_TESTING=1 GATE_SITES_DIR="$W/sites-available" GATE_SNIPPETS_DIR="$W/snippets" GATE_CONFD_DIR="$W/conf.d" \
  GATE_BACKUP_DIR="$W/backups" GATE_NGINX_CONF="$W/nginx.conf" GATE_DIR="$W/gate" GATE_HTTPS_PORT="$HTTPS" \
  GATE_NGINX="nginx -p $W -c $W/nginx.conf -e $W/error.log" \
  GATE_RELOAD="nginx -p $W -c $W/nginx.conf -e $W/error.log -s reload" GATE_CURL_EXTRA="-k"

# --- the checks ---------------------------------------------------------------------------------------------------
FAILS=0
H="$W/headers"; B="$W/body"
get() { # <path> [user:password] [extra curl option]: status code; headers in $H, body in $B
  local auth=()
  if [ -n "${2:-}" ]; then auth=(-u "$2"); fi
  curl -sk -D "$H" -o "$B" -w '%{http_code}' --max-time 10 "${auth[@]}" ${3:-} \
    --resolve "$HOST:$HTTPS:127.0.0.1" "https://$HOST:$HTTPS$1" || true
}
check() { # <what> <status got> <status wanted> [body must hold] [headers must hold]
  local ok=1
  [ "$2" = "$3" ] || ok=0
  if [ -n "${4:-}" ] && ! grep -q -- "$4" "$B"; then ok=0; fi
  if [ -n "${5:-}" ] && ! grep -qi -- "$5" "$H"; then ok=0; fi
  if [ "$ok" = 1 ]; then echo "  ok    $1"; else
    echo "  FAIL  $1 (got $2, wanted $3${4:+, body with \"$4\"}${5:+, header \"$5\"})"; FAILS=$((FAILS + 1)); fi
}
refuse() { # <what> <status got>: anything but the owner's content
  if grep -q REAL "$B"; then echo "  FAIL  $1 (got $2 with content)"; FAILS=$((FAILS + 1)); else echo "  ok    $1 ($2)"; fi
}
OWNER='test-owner:Test-Pass-1234'

echo "==> A site file that is not as expected is left alone"
sed "s/listen $HTTPS ssl;/listen 9443 ssl;/" "$W/site.original" > "$SITE"
cp "$SITE" "$W/site.odd"
if bash "$HERE/gate.sh" on "$APP" >/dev/null 2>&1; then echo "  FAIL  gate.sh on went ahead"; FAILS=$((FAILS + 1));
else echo "  ok    gate.sh on stops"; fi
cmp -s "$SITE" "$W/site.odd" && echo "  ok    the file is unchanged" || { echo "  FAIL  the file was changed"; FAILS=$((FAILS + 1)); }
cp "$W/site.original" "$SITE"

echo "==> On, before any deployment has written the sign-in file"
bash "$HERE/gate.sh" on "$APP"
check "front page: Coming soon" "$(get /)" 200 data-ooa-soon
check "nobody can sign in yet" "$(get "$PROBE" "$OWNER")" 401

echo "==> The sign-in file arrives (as the deploy workflow writes it)"
printf 'test-owner:%s\n' "$(printf '%s\n' 'Test-Pass-1234' | openssl passwd -6 -stdin)" > "$W/gate/htpasswd"
rm -rf "$W/gate/soon.initial" "$W/gate/soon"
mkdir -p "$W/gate/soon.1"; cp -r "$HERE/soon/." "$W/gate/soon.1/"; ln -s soon.1 "$W/gate/soon"

echo "==> Signed out"
check "front page: Coming soon, no sign-in box" "$(get /)" 200 data-ooa-soon
check "front page: not cached, not indexed" "$(get /)" 200 "" "Cache-Control: no-cache"
check "front page: noindex header" "$(get /)" 200 "" "X-Robots-Tag: noindex"
check "content page: sign-in box" "$(get "$PROBE")" 401 data-ooa-soon "WWW-Authenticate: Basic"
check "content page: noindex header" "$(get "$PROBE")" 401 "" "X-Robots-Tag: noindex"
check "unknown page: sign-in box, nothing given away" "$(get /no-such-page)" 401 data-ooa-soon
check "Sign in link: sign-in box" "$(get /gate-signin)" 401 "" "WWW-Authenticate: Basic"
check "Coming soon page links to the gate sign-in" "$(get /)" 200 'href="/gate-signin"'
check "portal's own /signin: sign-in box first" "$(get /signin)" 401 "" "WWW-Authenticate: Basic"
code="$(get /api/sso/backchannel-logout '' -X POST)"
if [ "$code" = 401 ]; then echo "  FAIL  the sign-out call from oneofficeautomation.com asks for the sign-in"; FAILS=$((FAILS + 1));
else echo "  ok    the sign-out call from oneofficeautomation.com needs no sign-in ($code)"; fi
refuse "/api/sso/backchannel-logout/.. does not reach content" "$(get /api/sso/backchannel-logout/../../..$PROBE '' --path-as-is)"
check "robots.txt: list nothing" "$(get /robots.txt)" 200 "Disallow: /"
check "Coming soon style sheet" "$(get /_soon/soon.css)" 200 "Poppins"
check "Coming soon font" "$(get /_soon/fonts/poppins-latin-600-normal.woff2)" 200
check "Coming soon logo" "$(get /_soon/logo.svg)" 200 "<svg"
code="$(get /.well-known/acme-challenge/test-token)"
if [ "$code" = 401 ]; then echo "  FAIL  certificate renewal address asks for the sign-in"; FAILS=$((FAILS + 1));
else echo "  ok    certificate renewal address needs no sign-in ($code)"; fi
refuse "/_soon/../ does not reach content" "$(get /_soon/../latest/ '' --path-as-is)"
refuse "/_soon/..%2F does not reach content" "$(get /_soon/..%2Flatest/ '' --path-as-is)"
refuse "/_soon%2F../ does not reach content" "$(get /_soon%2F..%2Findex.html '' --path-as-is)"
refuse "/robots.txt/.. does not reach content" "$(get /robots.txt/../index.html '' --path-as-is)"
refuse "wrong password" "$(get "$PROBE" 'test-owner:wrong')"
refuse "wrong user name" "$(get "$PROBE" 'someone:Test-Pass-1234')"
code="$(curl -s -o /dev/null -w '%{http_code}' --resolve "$HOST:$HTTP:127.0.0.1" "http://$HOST:$HTTP$PROBE" || true)"
check "port 80 still sends to HTTPS" "$code" 301

echo "==> Signed in"
check "content page" "$(get "$PROBE" "$OWNER")" 200 "$WANT_PROBE"
check "front page: the real one" "$(get / "$OWNER")" 200 "REAL HOME"
check "Sign in link: on to the front page" "$(get /gate-signin "$OWNER")" 200 'url=/'
if [ "$APP" = docs ]; then check "docs content under /latest/" "$(get /latest/ "$OWNER")" 200 "REAL CONTENT"; fi

echo "==> On again changes nothing"
bash "$HERE/gate.sh" on "$APP" >/dev/null
n="$(grep -c '; # ooa-portal-gate$' "$SITE")"
check "one sign-in line in the site" "$n" 1

echo "==> Status"
bash "$HERE/gate.sh" status

echo "==> Off"
bash "$HERE/gate.sh" off "$APP"
cmp -s "$SITE" "$W/site.original" && echo "  ok    the site file is back byte for byte" || {
  echo "  FAIL  the site file differs from before:"; diff "$W/site.original" "$SITE" || true; FAILS=$((FAILS + 1)); }
check "content page is public again" "$(get "$PROBE")" 200 "$WANT_PROBE"
[ ! -e "$W/conf.d/ooa-portal-gate.conf" ] && echo "  ok    the nginx rules are removed" || { echo "  FAIL  rules left"; FAILS=$((FAILS + 1)); }

if [ "$KIND" = node ]; then
  echo "==> Off in front of a private portal (its own sign-in answers 401)"
  bash "$HERE/gate.sh" on "$APP" >/dev/null
  kill "$UP_PID" 2>/dev/null || true; wait "$UP_PID" 2>/dev/null || true
  cat > "$W/private.py" <<'PY'
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer
class H(BaseHTTPRequestHandler):
    def do_GET(self):
        b = b'<h1>Sign in to the portal</h1>'
        self.send_response(200 if self.path == '/' else 401)
        self.send_header('Content-Type', 'text/html'); self.send_header('Content-Length', str(len(b)))
        self.end_headers(); self.wfile.write(b)
    def log_message(self, *a): pass
HTTPServer(('127.0.0.1', int(sys.argv[1])), H).serve_forever()
PY
  python3 "$W/private.py" "$PORT" & UP_PID=$!
  for i in $(seq 1 20); do curl -s -o /dev/null "http://127.0.0.1:$PORT/" && break; sleep 0.25; done
  if bash "$HERE/gate.sh" off "$APP"; then echo "  ok    off works in front of a private portal"; else echo "  FAIL  off put the gate back in front of a private portal"; FAILS=$((FAILS + 1)); fi
  check "no gate line left" "$(grep -c '; # ooa-portal-gate$' "$SITE" || true)" 0
  check "content page: the portal's own sign-in" "$(get "$PROBE")" 401 "Sign in to the portal"
  get "$PROBE" >/dev/null
  if grep -qi '^WWW-Authenticate: *Basic' "$H"; then echo "  FAIL  the browser sign-in box is still asked for"; FAILS=$((FAILS + 1)); else echo "  ok    no browser sign-in box"; fi
fi

if [ "$FAILS" -gt 0 ]; then
  echo "!! $FAILS check(s) failed. nginx error log:"; tail -n 30 "$W/error.log" || true
  exit 1
fi
echo "==> All checks passed for $APP."
