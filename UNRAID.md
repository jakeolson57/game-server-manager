# Game Server Manager — Unraid install

## Ports

App **8478**, Tailscale sidecar **8450** — both verified free Nov 25, 2026
via a live `docker ps` on Unraid (running published ports were 8472–8477,
6060, 8008, 13378 — no 8478, no 8450; existing sidecar serve ports run
8443–8449, so 8450 is the next free in sequence).

## One-time setup

1. **Create the GitHub repo** (the agent's GitHub connection can't create
   repos — Jake creates it): new repository
   `jakeolson57/game-server-manager`, public (this is the public-ship
   candidate) or private — your call. Nothing is pushed until you say so.

2. **Discord webhook** — in your Discord server, create a channel for
   server alerts (or reuse an existing alerts channel), then
   Server Settings → Integrations → Webhooks → New Webhook → copy the URL.
   You'll paste it into `.env` below. (Never into chat.)

3. **Discord bot (optional, for `!start` / `!stop` from Discord)** — see
   "Discord bot setup" in `README.md`. If you skip it, the bot token
   stays empty and Discord is notify-only; the web dashboard is the
   only way to start/stop.

4. **GitHub OAuth app (for logins)** — GitHub Settings → Developer
   settings → OAuth Apps → New OAuth App, callback URL
   `https://game-server-manager.<your-tailnet>.ts.net:8450/api/oauth/callback`
   (replace `<your-tailnet>` with your tailnet name; or the LAN
   `http://<unraid-lan-ip>:8478/api/oauth/callback` variant if you skip
   the sidecar). Copy the client ID and client secret into `.env` below.
   Set `ALLOWED_GITHUB_USERS` to your GitHub login (comma-separated if
   more people get access later).

5. **On Unraid**, open a terminal (or the User Scripts plugin's script editor):

   ```sh
   cd /mnt/user/appdata
   git clone https://github.com/jakeolson57/game-server-manager.git
   cd game-server-manager
   cp .env.example .env
   nano .env   # DISCORD_WEBHOOK_URL, GITHUB_CLIENT_ID/SECRET,
               # ALLOWED_GITHUB_USERS, DISCORD_BOT_TOKEN (if using the bot),
               # SATISFACTORY_ADMIN_PASSWORD (only if a join password is set),
               # CLOUD_SYNC_ENABLED=1 (only if you want cloud backups).
               # Secrets live here only — never in chat, never in the repo.
   docker compose up -d
   ```

   Cloud backup (optional): the manager reads your existing rclone
   config at `/boot/config/rclone/rclone.conf` (mounted read-only) and
   uses the existing `gdrive-crypt` remote. No new rclone setup, no
   crypt password in `.env`. Leave `CLOUD_SYNC_ENABLED` empty for
   local-only backups.

6. **Tailscale sidecar** — same pattern as the other services:

   ```sh
   mkdir -p /mnt/user/appdata/game-server-manager-tailscale
   cp tailscale-sidecar/serve.json /mnt/user/appdata/game-server-manager-tailscale/serve.json
   # Edit that copy: replace TAILNET with your tailnet name.
   cd tailscale-sidecar
   printf 'TS_AUTHKEY=<reusable key from Tailscale admin -> Settings -> Keys>\n' > .env
   chmod 600 .env
   docker compose up -d
   ```

   The `.env` with `TS_AUTHKEY` goes **next to the sidecar
   `docker-compose.yml`** (in `tailscale-sidecar/`), not next to
   `serve.json` — Compose only reads `.env` from the directory you run
   it in. See `tailscale-sidecar/README.md`.

7. **Auto-deploy watcher** — in Unraid User Scripts, add `watch.sh`
   (from the repo root) as a custom-cron script (`*/5 * * * *`).
   It polls `main`; when `server.js`, `lib/`, `public/`,
   `Dockerfile`, or `docker-compose.yml` changed, it pulls and runs
   `docker compose up -d --build` for this container only. Silent
   when nothing changed. It never touches game containers or data.

8. Open it: `https://game-server-manager.<your-tailnet>.ts.net:8450`
   (or `http://<unraid-lan-ip>:8478` on the LAN).

## Test with a FRESH test container — never Satisfactory_Jake

v1 is built and tested against a **fresh test Satisfactory container**,
not the live `Satisfactory_Jake` world. The live world is never at risk
during development.

1. Dashboard → Add server → Deploy new server. Use a test container
   name (e.g. `satisfactory-test`), a free game port (the wizard
   proposes one and checks it), and a test config dir
   (e.g. `/mnt/user/appdata/satisfactory-test`).
2. Wait for health (10-min start grace — a game update on start is
   normal, not a crash), confirm the dashboard shows it healthy with
   0 players, then confirm the first backup was taken.
3. Exercise the lifecycle on the test server: Stop, Start, Restart,
   Backup now, and — with a save in it — a manual Update (pre-update
   backup first) and a Restore to the test container.
4. If cloud sync is enabled, confirm the daily backup appears under
   `gdrive-crypt:game-server-backups/<server>/daily/` and `rclone check`
   passes for it.

## Importing the live server (only after the test server works)

1. Dashboard → Add server → Import existing container.
2. Pick `Satisfactory_Jake` from the container list (or type the name).
   The manager inspects it (image, ports, binds, env) and fills the
   wizard: container `Satisfactory_Jake`, image
   `wolveix/satisfactory-server`, game port 7779, API 7777/tcp, config
   `/mnt/cache/appdata/satisfactory_jake`. Confirm/correct, then import.
3. Import takes a first local backup immediately and starts polling.
   **It does not restart, stop, or update the container on import.**
4. If the container is already managed, import is rejected. If inspect
   fails, the error is shown and nothing is written.

## Verify

- Dashboard loads at
  `https://game-server-manager.<your-tailnet>.ts.net:8450` and on the
  LAN at `http://<unraid-lan-ip>:8478`.
- `GET /api/servers` returns the test server with status, players,
  uptime, last backup.
- The test server survives a manager restart (`docker compose restart`)
  with its config and history intact (named volume
  `game-server-manager-data`).
- Backups appear under `/mnt/user/backups/game-servers/<server>/`.
- When you are done testing, delete the test server from the dashboard
  (Delete asks separately about the container and the game data — both
  default to no; deleting data requires typing the server name).
