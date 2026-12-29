#!/bin/bash
# Fresh-install smoke test: takes the compose file out of the README, installs
# it the way a new user would, and checks the way in: setup code, admin
# password, login, restart, update, password reset.
#
#   bash scripts/smoke_install.sh                  the image in the README
#   bash scripts/smoke_install.sh <image>          any other image
#   bash scripts/smoke_install.sh --template <image>
#                                                  install from the Unraid
#                                                  template instead (needs Node)
#
# CI runs it on every push and pull request with the image it just built.
# Needs docker compose and curl.
#
# Safe next to a real install: it uses its own project, container, volume and
# folder names and port 18478 (SMOKE_PORT changes it), and removes only those.
# It mounts the Docker socket, as the real install does, but never deploys,
# imports or touches a game server.

set -euo pipefail
cd "$(dirname "$0")/.."

FROM=README
if [ "${1:-}" = --template ]; then FROM=template; shift; fi
PORT="${SMOKE_PORT:-18478}"
ID="gsm-smoke-$$"
URL="http://127.0.0.1:$PORT"
WORK="$(mktemp -d)"
PASSWORD="smoke-$RANDOM-$RANDOM-$RANDOM"

say() { echo "-- $*"; }
fail() {
  echo "SMOKE TEST FAILED: $*"
  (cd "$WORK" && docker compose logs --tail 50 2>/dev/null) || true
  exit 1
}
cleanup() {
  if [ -f "$WORK/.env" ]; then
    (cd "$WORK" && docker compose down -v --timeout 5 >/dev/null 2>&1) || true
  fi
  # Docker made the data folders, as root.
  rm -rf "$WORK" 2>/dev/null || sudo -n rm -rf "$WORK" 2>/dev/null || echo "Left behind: $WORK"
}
trap cleanup EXIT

# status <expected> <curl args...>: the body is left in $WORK/body
status() {
  local want="$1" got; shift
  got="$(curl -sS -o "$WORK/body" -w '%{http_code}' --max-time 20 "$@")" || fail "no answer from: $*"
  [ "$got" = "$want" ] || fail "expected $want, got $got from ${*: -1}: $(head -c 300 "$WORK/body")"
}
post() { # post <expected> <path> <json> [curl args...]
  local want="$1" path="$2" body="$3"; shift 3
  status "$want" -H 'Content-Type: application/json' -d "$body" "$@" "$URL$path"
}
wait_up() {
  for _ in $(seq 60); do
    curl -fsS -o /dev/null --max-time 5 "$URL/api/summary" 2>/dev/null && return 0
    sleep 1
  done
  fail "the dashboard did not answer within 60 seconds"
}
setup_code() { # the newest one in the log
  (cd "$WORK" && docker compose logs --no-log-prefix game-server-manager) | sed -n 's/.*Setup code: \([0-9a-f-]*\).*/\1/p' | tail -1
}

if [ "$FROM" = template ]; then
  say "The Unraid template, as the container Unraid would create"
  node scripts/unraid_template.js > "$WORK/source.yml"
else
  say "Quickstart step 1: the compose file from the README"
  awk '/^ *```yaml$/ { inside = 1; text = ""; next }
     /^ *```$/ && inside { inside = 0; if (text ~ /image: ghcr\.io\//) { printf "%s", text; exit } }
     inside { sub(/^   /, ""); text = text $0 "\n" }' README.md > "$WORK/source.yml"
fi
[ -s "$WORK/source.yml" ] || fail "no compose file from the $FROM"
IMAGE="${1:-$(sed -n 's/^ *image: *//p' "$WORK/source.yml")}"

# Only names, the port and the host folders change, to stay clear of a real install.
sed -e "s|^name: .*|name: $ID|" \
    -e "s|^\( *image: \).*|\1$IMAGE|" \
    -e "s|^\( *container_name: \).*|\1$ID|" \
    -e "s|\"8478:8478\"|\"127.0.0.1:$PORT:8478\"|" \
    -e "s|^\( *- \)/mnt/user/|\1$WORK/mnt/user/|" \
    -e "s|^\( *name: \)game-server-manager_.*|\1$ID-data|" \
    "$WORK/source.yml" > "$WORK/docker-compose.yml"
for want in "name: $ID" "image: $IMAGE" "container_name: $ID" "127.0.0.1:$PORT:8478" "$WORK/mnt/user/appdata"; do
  grep -qF -- "$want" "$WORK/docker-compose.yml" || fail "the $FROM changed; this script could not set: $want"
done
# Nothing may still point at a real install's folders or volume.
if grep -E '^ *(- /mnt/|name: game-server-manager)' "$WORK/docker-compose.yml"; then fail "the lines above still point at a real install"; fi

say "Set the LAN IP, then start"
touch "$WORK/.env"
if (cd "$WORK" && env -u GAME_API_HOST docker compose config -q) 2>"$WORK/err"; then fail "compose accepted a .env without GAME_API_HOST"; fi
grep -q 'add GAME_API_HOST' "$WORK/err" || fail "unclear message for a missing GAME_API_HOST: $(cat "$WORK/err")"
echo 'GAME_API_HOST=192.168.1.50' > "$WORK/.env"
chmod 600 "$WORK/.env"
(cd "$WORK" && docker compose up -d) || fail "docker compose up"
wait_up

say "The first visit, before a password is set"
status 200 "$URL/"
grep -q 'Set an admin password' "$WORK/body" || fail "the dashboard has no password form"
status 200 "$URL/api/config"
grep -q '"password_set":false' "$WORK/body" || fail "a new install already has a password"
post 401 /api/servers '{"mode":"deploy"}'
CODE="$(setup_code)"
[ -n "$CODE" ] || fail "no setup code in the container log"
post 401 /api/admin-password/setup "{\"code\":\"0000-0000-0000\",\"password\":\"$PASSWORD\"}"
post 201 /api/admin-password/setup "{\"code\":\"$CODE\",\"password\":\"$PASSWORD\"}" -c "$WORK/cookies"

say "Logged in as Admin, and Docker answers"
status 200 -b "$WORK/cookies" "$URL/api/me"
grep -q '"role":"admin"' "$WORK/body" || fail "the password login is not an admin"
status 200 -b "$WORK/cookies" "$URL/api/ports/suggest"
grep -q '"docker_available":true' "$WORK/body" || fail "the app cannot reach Docker through the socket"

say "Logged out: nothing to read or change"
status 401 "$URL/api/servers"
post 401 /api/servers '{"mode":"deploy"}'
post 401 /api/login '{"password":"not-the-password"}'
post 200 /api/login "{\"password\":\"$PASSWORD\"}"

say "Secrets in the data volume are private"
modes="$(cd "$WORK" && docker compose exec -T game-server-manager stat -c '%a' /data/secrets.json /data/gameserver.db.secret | tr '\n' ' ')"
[ "$modes" = "600 600 " ] || fail "expected mode 600 on the secrets files, got: $modes"

say "Updating: a new container keeps the password and the login"
(cd "$WORK" && docker compose up -d --force-recreate --timeout 3) || fail "docker compose up --force-recreate"
wait_up
status 200 -b "$WORK/cookies" "$URL/api/servers"
post 200 /api/login "{\"password\":\"$PASSWORD\"}"

say "Forgotten password: the reset command, then a restart"
(cd "$WORK" && docker compose exec -T game-server-manager node server.js --reset-admin-password && docker compose restart --timeout 3) || fail "password reset"
wait_up
status 401 -b "$WORK/cookies" "$URL/api/me"
NEW_CODE="$(setup_code)"
[ -n "$NEW_CODE" ] && [ "$NEW_CODE" != "$CODE" ] || fail "no new setup code after the reset"

echo "SMOKE TEST PASSED ($IMAGE, from the $FROM)"
