#!/bin/bash
#
# game-server-manager auto-deploy watcher (Unraid)
# -------------------------------------------------
# Polls GitHub for new commits on main. When the app code changed
# (server.js, lib/, public/, Dockerfile, docker-compose.yml), pulls the
# latest code and recreates the container. Run every 5 minutes via the
# Unraid "User Scripts" plugin (custom cron: */5 * * * *), in the
# background.
#
# Adapted from the watch-manager watcher. Standalone repo (not the
# CommandPost monorepo) — a monorepo move is a later decision, not v1.
#
# Safety: this script only ever pulls code and recreates this one
# container. It never deletes data — the SQLite DB and session secret
# live in the named volume game-server-manager-data, and .env is
# untracked so `git reset --hard` never touches it. It never touches
# any game container or game data.
#
# Outbound network use: git fetch to github.com on every run;
# a single curl to ntfy.sh only on deploy, and only if NTFY_TOPIC is set.
#
# Optional setup:
#   - Private repo auth:  echo "YOUR_TOKEN" > /boot/config/game-server-manager-gh-token
#                         chmod 600 /boot/config/game-server-manager-gh-token
#     (fine-grained PAT, read-only, this repo only; only needed if
#      `git fetch` fails without it)
#   - Phone notifications: set NTFY_TOPIC below and subscribe to it in
#     the ntfy iOS/Android app. Leave empty to disable.

set -u

REPO_DIR="/mnt/user/appdata/game-server-manager"
TOKEN_FILE="/boot/config/game-server-manager-gh-token"
NTFY_TOPIC=""   # e.g. "jake-game-server-manager-deploys-x7q2" — empty disables notifications
# /api/summary is public even with GitHub login on, so -f (fail on any
# HTTP error) is a real health check. /api/servers answers 401 then.
HEALTH_URL="http://localhost:8478/api/summary"
# Last commit that was deployed AND passed the health check. Comparing
# against this (not HEAD) means a failed deploy is retried on the next
# run instead of being forgotten once `git reset` has moved HEAD.
DEPLOYED_FILE="$REPO_DIR/.deployed-commit"
COMPOSE_FILE="$REPO_DIR/docker-compose.yml"
# App files whose change triggers a rebuild. Docs-only changes pull
# the code but do not recreate the container.
WATCH_PATHS="server.js lib public Dockerfile docker-compose.yml"

log() { echo "[$(date '+%F %T')] $*"; }
die() { log "ERROR: $*"; exit 1; }

notify() {
  [ -n "$NTFY_TOPIC" ] || return 0
  curl -s -o /dev/null --max-time 10 -d "$1" "https://ntfy.sh/${NTFY_TOPIC}" || true
}

cd "$REPO_DIR" || die "repo dir not found: $REPO_DIR"

# Authenticate git for the private repo if a token file exists
if [ -f "$TOKEN_FILE" ]; then
  TOKEN="$(cat "$TOKEN_FILE")"
  git remote set-url origin "https://x-access-token:${TOKEN}@github.com/jakeolson57/game-server-manager.git" 2>/dev/null || true
fi

git fetch origin main --quiet 2>/dev/null || die "git fetch failed — check network access and token ($TOKEN_FILE)"

REMOTE="$(git rev-parse origin/main)"
[ -n "$REMOTE" ] || die "could not resolve origin/main"
# No record yet (first run of this watcher, or the file was deleted):
# HEAD says nothing about what the container runs — the code may have
# been pulled without a rebuild — so rebuild once and start recording.
LOCAL="$(cat "$DEPLOYED_FILE" 2>/dev/null || true)"

if [ "$LOCAL" = "$REMOTE" ]; then
  exit 0  # nothing new — quiet, cron-friendly
fi

if [ -z "$LOCAL" ]; then
  log "No deploy recorded yet — rebuilding ${REMOTE:0:7} once to be sure the container runs it."
else
  log "New commit on main: ${LOCAL:0:7} -> ${REMOTE:0:7}."
fi

# Did any watched app file change? (Docs-only commits skip the rebuild.)
# If the last deployed commit is unknown to git, rebuild to be safe.
if [ -n "$LOCAL" ] && git cat-file -e "${LOCAL}^{commit}" 2>/dev/null; then
  CHANGED="$(git diff --name-only "$LOCAL" "$REMOTE" -- $WATCH_PATHS)"
else
  CHANGED="(no usable deploy record)"
fi

# Sync working tree exactly to origin/main
git checkout -q main 2>/dev/null || git checkout -qb main origin/main
git reset -q --hard "origin/main" || die "git reset failed"

if [ -z "$CHANGED" ]; then
  echo "$REMOTE" > "$DEPLOYED_FILE"
  log "Docs-only change — code pulled, container left running."
  exit 0
fi

log "App files changed: $(echo "$CHANGED" | tr '\n' ' '). Rebuilding..."

# Recreate the container with the new code
cd "$REPO_DIR"
docker compose -f "$COMPOSE_FILE" up -d --build || die "docker compose failed — will retry next run"

# Health check: up to ~30 s for the app to start answering.
for _ in 1 2 3 4 5 6 7 8 9 10; do
  sleep 3
  if curl -fsS -o /dev/null --max-time 10 "$HEALTH_URL"; then
    echo "$REMOTE" > "$DEPLOYED_FILE"
    log "Deploy OK — game server manager live at $HEALTH_URL"
    notify "Game server manager redeployed (${REMOTE:0:7})"
    exit 0
  fi
done
die "health check failed after redeploy — will retry next run"
