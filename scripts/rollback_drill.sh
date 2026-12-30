#!/bin/bash
# Makes the next update of a TEST server fail, to practise "Undo a failed
# update" in the README. Run it on the Unraid server:
#
#   bash scripts/rollback_drill.sh <container>
#
# 1. Moves the server onto a relabelled copy of its own image, so that the next
#    update is a real image change and the old container is kept.
# 2. Waits for you to press Update on the dashboard.
# 3. Cuts the new container off the network, so it never becomes healthy.
#
# It refuses any container without "test" in its name, and any that the
# dashboard didn't deploy. It never touches saves, backups or other containers.

# The {{...}} templates are Docker's, not the shell's.
# shellcheck disable=SC2016
set -euo pipefail

NAME="${1:-}"
WAIT_MINUTES=15
DRILL=gsm-rollback-drill

die() { echo "STOPPED: $*" >&2; exit 1; }
get() { docker inspect --type container --format "$2" "$1"; }
exists() { docker inspect --type container "$1" >/dev/null 2>&1; }

[ -n "$NAME" ] || die "say which container: bash scripts/rollback_drill.sh <container>"
[[ "$NAME" =~ (^|[-_])test([-_0-9]|$) ]] || die "$NAME does not have \"test\" in its name. This breaks an update on purpose, so it only runs on a test server."
docker info >/dev/null 2>&1 || die "cannot reach Docker"
exists "$NAME" || die "there is no container called $NAME"
[ "$(get "$NAME" '{{.State.Running}}')" = true ] || die "$NAME is not running. Start it on the dashboard first."
[ -z "$(get "$NAME" '{{index .Config.Labels "net.unraid.docker.managed"}}')" ] \
  || die "$NAME was added in Unraid, not deployed from the dashboard. The manager does not recreate those, so there is nothing to practise."
for other in "$NAME-pre-update" "$NAME-before-drill"; do
  if exists "$other"; then die "$other already exists. Finish or remove what it is left over from first."; fi
done
NETWORK="$(get "$NAME" '{{.HostConfig.NetworkMode}}')"
case "$NETWORK" in
  default|bridge) NETWORK=bridge ;;
  host|none|container:*) die "$NAME uses the $NETWORK network, which this script cannot cut." ;;
esac

echo "-- Copying the image of $NAME"
docker tag "$(get "$NAME" '{{.Image}}')" "$DRILL:base"
printf 'FROM %s:base\nLABEL gsm.drill=old\n' "$DRILL" | docker build -q -t "$DRILL:old" - >/dev/null \
  || die "could not make the copy. Nothing was changed."

# The same container again, on the copy.
args=(-d --name "$NAME" --network "$NETWORK")
while read -r host port; do [ -z "$host" ] || args+=(-p "$host:$port"); done \
  < <(get "$NAME" '{{range $p, $all := .HostConfig.PortBindings}}{{range $all}}{{.HostPort}} {{$p}}{{println}}{{end}}{{end}}')
while IFS='|' read -r from to rw; do
  [ -n "$from" ] || continue
  if [ "$rw" = true ]; then args+=(-v "$from:$to"); else args+=(-v "$from:$to:ro"); fi
done < <(get "$NAME" '{{range .Mounts}}{{if eq .Type "bind"}}{{.Source}}|{{.Destination}}|{{.RW}}{{println}}{{end}}{{end}}')
while IFS= read -r entry; do [ -z "$entry" ] || args+=(-e "$entry"); done \
  < <(get "$NAME" '{{range .Config.Env}}{{println .}}{{end}}')
policy="$(get "$NAME" '{{.HostConfig.RestartPolicy.Name}}')"
case "$policy" in ''|no) ;; *) args+=(--restart "$policy") ;; esac
cpus="$(get "$NAME" '{{.HostConfig.NanoCpus}}')"
[ "$cpus" = 0 ] || args+=(--cpus "$((cpus / 1000000000)).$(printf '%09d' "$((cpus % 1000000000))")")
memory="$(get "$NAME" '{{.HostConfig.Memory}}')"
[ "$memory" = 0 ] || args+=(--memory "${memory}b")

echo "-- Moving $NAME onto the copy (it restarts)"
docker stop -t60 "$NAME" >/dev/null
docker rename "$NAME" "$NAME-before-drill"
if ! docker run "${args[@]}" "$DRILL:old" >/dev/null; then
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker rename "$NAME-before-drill" "$NAME"
  docker start "$NAME" >/dev/null
  die "could not start the copy. $NAME is back as it was."
fi
docker rm "$NAME-before-drill" >/dev/null

echo
echo "READY. Leave this window open."
echo "  1. Wait until the dashboard shows $NAME healthy."
echo "  2. Press Update."
echo "Waiting up to $WAIT_MINUTES minutes..."
old="$(get "$NAME" '{{.Image}}')"
for _ in $(seq $((WAIT_MINUTES * 60))); do
  if exists "$NAME-pre-update" && exists "$NAME" \
    && [ "$(get "$NAME" '{{.Image}}')" != "$old" ] && [ "$(get "$NAME" '{{.State.Running}}')" = true ]; then
    docker network disconnect -f "$NETWORK" "$NAME"
    echo
    echo "BROKEN ON PURPOSE. The updated $NAME has no network, so it can't become healthy."
    echo "In about 16 minutes the dashboard and Discord say that the update failed."
    echo "Then recover with only the README: \"Undo a failed update\"."
    exit 0
  fi
  sleep 1
done
die "no update in $WAIT_MINUTES minutes. Nothing is broken: $NAME is running normally. Run this again when you are ready."
