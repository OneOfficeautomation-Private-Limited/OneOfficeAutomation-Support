#!/usr/bin/env bash
# Runs in the deploy workflows (GitHub Actions), after "Set up SSH". Copies the Coming soon page (soon/) and the
# sign-in file to /srv/portals/gate on the VPS, as the deploy user. The sign-in file comes from the organisation secret
# PORTAL_GATE_HTPASSWD: "user:hash" lines only (make one with: openssl passwd -6), never a password. nginx uses both
# once gate.sh has switched the sign-in on for a portal; before that they are unused. All four portals' workflows
# write the same files, one at a time (a lock on the server).
# Needs: ~/.ssh/id_deploy and ~/.ssh/known_hosts, HOST, USER, PORT, and GATE_HTPASSWD (may be empty: file left as it is).
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
umask 077
W="$(mktemp -d)"
trap 'rm -rf "$W"' EXIT
mkdir -p "$W/pack"
cp -r "$HERE/soon" "$W/pack/soon"

if [ -n "${GATE_HTPASSWD:-}" ]; then
  printf '%s\n' "$GATE_HTPASSWD" | tr -d '\r' | sed '/^[[:space:]]*$/d' > "$W/pack/htpasswd"
  # user:hash lines only (SHA-512 or SHA-256 crypt, bcrypt, yescrypt): a plain password must never reach the server
  if [ ! -s "$W/pack/htpasswd" ] || grep -qvE '^[A-Za-z0-9._-]{1,64}:\$(6|5|2[aby]|y)\$[./A-Za-z0-9$=,]{20,}$' "$W/pack/htpasswd"; then
    echo "::error::PORTAL_GATE_HTPASSWD must hold user:hash lines (openssl passwd -6). Nothing was copied." >&2
    exit 1
  fi
  echo "Sign-in file: $(wc -l < "$W/pack/htpasswd") user line(s)."
else
  echo "::warning::The organisation secret PORTAL_GATE_HTPASSWD is not set: the sign-in file on the server is left as it is."
fi
tar -czf "$W/gate.tgz" -C "$W/pack" .

# On the server, as the deploy user. Inside /srv/portals/gate (setgid, nginx's group, after gate.sh on) new files
# keep that group, so nginx can read them; umask 027 keeps everyone else out.
REMOTE='set -eu
umask 027
G=/srv/portals/gate
mkdir -p "$G"
exec 9>"$G/.lock"
flock -w 120 9
T="$(mktemp -d "$G/.in.XXXXXX")"
trap '"'"'rm -rf "$T"'"'"' EXIT
tar -xzf - -C "$T" --no-same-owner --no-same-permissions
ID="$(date +%Y%m%d%H%M%S)-$$"
mv "$T/soon" "$G/soon.$ID"
# mktemp makes 700 folders and the files came over as 600: open them to the nginx group before the switch.
find "$G/soon.$ID" -type d -exec chmod 2750 {} +
find "$G/soon.$ID" -type f -exec chmod 640 {} +
ln -sfn "soon.$ID" "$G/soon.new"
mv -Tf "$G/soon.new" "$G/soon"
for d in "$G"/soon.*; do
  [ "$d" = "$G/soon.$ID" ] || rm -rf "$d"
done
if [ -f "$T/htpasswd" ]; then
  chmod 640 "$T/htpasswd"
  mv -f "$T/htpasswd" "$G/htpasswd"
fi
echo "Gate files updated on the server (page soon.$ID)."'

ssh -i ~/.ssh/id_deploy -p "${PORT:-22}" -o BatchMode=yes -o StrictHostKeyChecking=yes "$USER@$HOST" "$REMOTE" < "$W/gate.tgz"
