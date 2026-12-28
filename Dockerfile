# Game Server Manager — app image
#
# node:22-alpine + docker-cli (talk to the host Docker socket) + rclone
# (cloud backup sync) + rsync (save backup/restore copies, SPEC §4.1).
# Zero npm dependencies — server.js uses node:http, node:sqlite,
# node:crypto, node:child_process and global fetch only.
#
# Package-note (Nov 25, 2026): `docker-cli` and `rclone` are both real
# Alpine community packages (pkgs.alpinelinux.org lists rclone, e.g.
# 1.74.4-r1 on edge; docker-cli likewise), and node:22-alpine ships
# with main + community repos enabled, so `apk add docker-cli rclone`
# is expected to work. The rclone version will be whatever Alpine
# ships for the base image — older than upstream, which is fine for
# `rclone copy` / `rclone check`. If the build ever fails with
# "unsatisfiable constraints" for rclone, the documented fallback is
# to download the rclone release binary instead:
#   curl -sL https://downloads.rclone.org/rclone-current-linux-amd64.zip
#   -o /tmp/rclone.zip && unzip -p /tmp/rclone.zip '*/rclone' > /usr/local/bin/rclone
#   && chmod +x /usr/local/bin/rclone
# (not used here — only if the apk package disappears).
FROM node:22-alpine

RUN apk add --no-cache docker-cli rclone rsync

WORKDIR /app

# Copy only the app code. No .env, no database, no secrets — those live
# in the /data volume and the .env file on Unraid, never in the image.
COPY package.json server.js ./
COPY lib/ ./lib/
COPY public/ ./public/

# Keep the database and secrets in /data (mount a volume there). Without this
# the database lands in /app and is lost when the container is replaced.
ENV DB_PATH=/data/gameserver.db

EXPOSE 8478

# /api/summary is public (no login needed), so it is a real liveness check.
HEALTHCHECK --interval=60s --timeout=10s --start-period=30s --retries=3 \
  CMD wget -qO /dev/null "http://127.0.0.1:${PORT:-8478}/api/summary" || exit 1

CMD ["node", "server.js"]
