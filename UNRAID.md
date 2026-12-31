# Game Server Manager — Unraid install

## Ports

App **8478** (change the left side of `"8478:8478"` if it is in use);
optional Tailscale sidecar **8450** (only needed if you install the
sidecar). Check running containers with `docker ps` (and verify no other
host service binds `8478`) before installing.

## Install (published image)

> **The published image arrives with the v1.0.0 release.** Until that
> release is listed on the
> [releases page](https://github.com/jakeolson57/game-server-manager/releases),
> use [Build from source](#build-from-source).

You do not need to clone the repo. Game Server Manager sends **zero
telemetry**. Prefer Unraid's own **Add Container** form to a compose
file? Use the [Unraid template](docs/unraid-template.md) instead of
these steps, but not on a server that already runs the manager: it
replaces it. It is not in Community Apps yet.

- **Template defaults (path and user):** The template defaults to
  `/mnt/user/appdata/game-server-manager` so it works on Unraid servers
  without a pool named `cache` (if you prefer cache-backed appdata, set
  your `appdata` share to use cache or point App data at
  `/mnt/cache/appdata/game-server-manager`). The container runs as
  `root` so it can access `/var/run/docker.sock` and keep
  `/data/secrets.json` and `/data/gameserver.db.secret` at mode `0600`;
  restoring game saves preserves the existing save folder's ownership.

1. In Community Apps, install the **Compose Manager Plus** plugin. It
   adds `docker compose` to Unraid.

2. Open a terminal on Unraid, make a folder for the app, and save the
   file below in it as `docker-compose.yml`:

   ```sh
   mkdir -p /mnt/user/appdata/game-server-manager
   cd /mnt/user/appdata/game-server-manager
   nano docker-compose.yml
   ```

   ```yaml
   name: game-server-manager
   services:
     game-server-manager:
       image: ghcr.io/jakeolson57/game-server-manager:1.0.0
       container_name: game-server-manager
       ports:
         - "8478:8478"
       # Every other setting goes in the .env file next to this one.
       env_file: .env
       environment:
         - DB_PATH=/data/gameserver.db
         - TZ=${TZ:-UTC}
         - GAME_API_HOST=${GAME_API_HOST:?add GAME_API_HOST=<your Unraid LAN IP> to .env}
       volumes:
         # Lets the manager control Docker on this host. See "Security warning".
         - /var/run/docker.sock:/var/run/docker.sock
         - /mnt/user/appdata:/mnt/user/appdata
         - /mnt/user/backups/game-servers:/mnt/user/backups/game-servers
         - game-server-manager-data:/data
         # Uncomment only if a game server's data is mounted from /mnt/cache/appdata:
         # - /mnt/cache/appdata:/mnt/cache/appdata
         # Uncomment only for cloud copies, using your own existing rclone config file
         # (e.g. /boot/config/plugins/rclone/.rclone.conf with the Unraid rclone plugin):
         # - /boot/config/plugins/rclone/.rclone.conf:/config/rclone/rclone.conf:ro
       restart: unless-stopped

   volumes:
     game-server-manager-data:
       name: game-server-manager_game-server-manager-data
   ```

   If you do not already have a `backups` share on Unraid, create it in
   Unraid's **Shares** tab first (to choose its disks/cache policy) or
   point the left side of the backups mount at an existing share.

3. Put your Unraid server's LAN IP and your IANA timezone in `.env`,
   then start the app:

   ```sh
   cat > .env <<'EOF'
   GAME_API_HOST=192.168.1.50
   TZ=America/New_York
   EOF
   # Replace both values with your Unraid LAN IP and IANA timezone (e.g. Europe/London).
   chmod 600 .env
   docker compose up -d
   ```

4. Wait a few seconds for the container to start (`docker compose ps`
   shows `(healthy)` within two minutes), then open
   `http://<unraid-lan-ip>:8478`.

5. **Set the admin password** — on that first visit, enter the setup
   code from the container log (Docker tab → the container's icon →
   Logs, or `docker compose logs game-server-manager`) and a password of
   at least 8 characters. To reset a forgotten password, see "Roles" in
   `README.md`.

6. **Discord notifications** (optional) — in your Discord server, pick or create an
   alerts channel, then Server Settings → Integrations → Webhooks → New
   Webhook → copy the URL. Paste it into the dashboard's **Discord
   notifications** card, save, and press **Send test message**.
   (`DISCORD_WEBHOOK_URL` in `.env` is only a fallback.)

## Optional extras

Add settings to `.env`, then run `docker compose up -d` again. Secrets
in that file stay on your server — never put them in chat or a repo.
[`.env.example`](.env.example) lists every setting.

- **Discord bot** (`!start` / `!stop` from Discord): see "Discord bot
  setup" in `README.md`. Without it, Discord is notify-only and the web
  dashboard is the only way to start or stop.

- **GitHub login** (only to give friends their own logins): GitHub
  Settings → Developer settings → OAuth Apps → New OAuth App, callback
  URL `https://game-server-manager.<your-tailnet>.ts.net:8450/api/oauth/callback`
  (or `http://<unraid-lan-ip>:8478/api/oauth/callback` without the
  sidecar). Put `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`,
  `OAUTH_CALLBACK_URL` and `ALLOWED_GITHUB_USERS` in `.env`. Set the
  admin password first. Friends join as Viewers; "Roles" in `README.md`
  shows how to change that.

- **`SATISFACTORY_ADMIN_PASSWORD`**: the game server's own admin
  password (not the dashboard's). Needed if the game server has a client
  join password, or if you want the game to save before a stop, restart
  or update. You can also set it per server in the server's Settings.

- **Cloud copies** (advanced, experimental): copies daily backups to
  cloud storage. There is no sign-in wizard; it needs an rclone remote
  you have already set up (for example in
  `/boot/config/plugins/rclone/.rclone.conf` with the Unraid rclone
  plugin, or `/boot/config/rclone/rclone.conf`). Uncomment the rclone
  line in `docker-compose.yml` and point the left side at your existing
  config file, then set `CLOUD_SYNC_ENABLED=1` and
  `RCLONE_REMOTE=<your remote name>` in `.env` (if `RCLONE_REMOTE` is
  left unset, the app falls back to `gdrive-crypt`). If your remote uses
  Google Drive, avoid rclone's default shared client ID (it is heavily
  rate-limited across all rclone users) and configure your own personal
  Google Drive OAuth client ID in `rclone.conf` for reliability.

- **Tailscale sidecar** (HTTPS access away from home): requires
  **MagicDNS** and **HTTPS Certificates** enabled in Tailscale Admin →
  DNS (where you can also find your tailnet name to replace `TAILNET`
  below). If you changed GSM's host port from `8478`, update the proxy
  port in `serve.json` to match. (The `v1.0.0` URL below arrives with
  the `v1.0.0` release; before then, use `main` in place of `v1.0.0`.)

  ```sh
  mkdir -p /mnt/user/appdata/game-server-manager-tailscale
  mkdir -p /mnt/user/appdata/game-server-manager/tailscale-sidecar
  cd /mnt/user/appdata/game-server-manager/tailscale-sidecar
  base=https://raw.githubusercontent.com/jakeolson57/game-server-manager/v1.0.0/tailscale-sidecar
  wget "$base/docker-compose.yml"
  wget -O /mnt/user/appdata/game-server-manager-tailscale/serve.json "$base/serve.json"
  nano /mnt/user/appdata/game-server-manager-tailscale/serve.json   # replace TAILNET
  printf 'TS_AUTHKEY=<reusable key from Tailscale admin -> Settings -> Keys>\n' > .env
  chmod 600 .env
  docker compose up -d
  ```

  See [`tailscale-sidecar/README.md`](tailscale-sidecar/README.md).

## Updating

Change the version in the `image:` line of `docker-compose.yml` to the
one on the
[releases page](https://github.com/jakeolson57/game-server-manager/releases),
then run `docker compose pull && docker compose up -d`.

- **Back up GSM's own appdata:** Before upgrading, back up `.env` and
  GSM's `/data` directory (`gameserver.db`, `secrets.json`, and
  `gameserver.db.secret` — stored in the `game-server-manager-data`
  Docker volume for Compose, or `/mnt/user/appdata/game-server-manager`
  for the Unraid template). Game server backups contain world saves
  only.
- **Roll back GSM by tag:** Change the image tag back to the previous
  version (e.g. `1.0.0`) in `docker-compose.yml` (then `docker compose
  pull && docker compose up -d`) or in the Unraid template's Repository
  field and press **Apply**.
- **Editing Satisfactory `.ini` files:** Always **Pause** (stop) the
  Satisfactory server before editing its `.ini` config files; edits made
  while the server is running are overwritten on shutdown.

## Build from source

The alternative to the published image, for development or to follow
`main`:

1. Clone the repo and configure `.env`:

   ```sh
   cd /mnt/user/appdata
   git clone https://github.com/jakeolson57/game-server-manager.git
   cd game-server-manager
   cp .env.example .env
   nano .env   # set GAME_API_HOST to your Unraid LAN IP and TZ to your timezone
   chmod 600 .env
   ```

2. **Before starting it**, edit the repo's `docker-compose.yml` and
   delete any optional mounts you do not have (otherwise Docker creates
   empty directories on your host): `/boot/config/rclone/rclone.conf`
   (only for cloud copies — or point it at your own rclone config file)
   and `/mnt/cache/appdata` (only if you have a pool named `cache`).

3. Build and start the container:

   ```sh
   docker compose up -d
   ```

**Auto-deploy watcher** (source installs only) — in Unraid User Scripts,
add `watch.sh` (from the repo root) as a custom-cron script
(`*/5 * * * *`). It polls `main`; when `server.js`, `lib/`, `public/`,
`Dockerfile`, or `docker-compose.yml` changed, it pulls and runs
`docker compose up -d --build` for this container only. Silent when
nothing changed. It never touches game containers or data.

## Try it on a test server first

Before you import a world you care about, run through this with a new
test server.

1. Dashboard → Add server → Deploy new server. Use a test container
   name (e.g. `satisfactory-test`), a free game port (the wizard
   proposes one and checks it — Satisfactory 1.1+ uses the game/API port
   on TCP+UDP, default `7777`, plus the reliable messaging port on TCP,
   default `8888`), and a test config dir
   (e.g. `/mnt/user/appdata/satisfactory-test`). For friends joining
   from outside your LAN, forward those game ports (or use a VPN) —
   never forward the manager port `8478`.
2. Wait for health (10-min start grace — a game update on start is
   normal, not a crash), confirm the dashboard shows it healthy with
   0 players, then confirm the first backup was taken.
3. Exercise the lifecycle on the test server: Stop, Start, Restart,
   Backup now, and — with a save in it — a manual Update (pre-update
   backup first) and a Restore to the test container.
4. If you turned on cloud copies, press **Cloud sync now** and confirm
   the backup appears on your remote under
   `game-server-backups/<server>/`. The manager does not verify copies,
   so run `rclone check` on it yourself.

## Importing a server you already run

1. Dashboard → Add server → Import existing container.
2. Pick your container from the list (or type the name). The manager
   inspects it (image, ports, binds, env).
3. Import takes a first local backup immediately and starts polling.
   **It does not restart, stop, or update the container on import.**
   Read the note it shows: it names the game data folder it found and
   says whether the first backup worked.
4. If the container is already managed, import is rejected. If inspect
   fails, the error is shown and nothing is written.

## Verify

For the install itself, see the
[fresh-install checklist](docs/fresh-install-checklist.md).

- Dashboard loads on the LAN at `http://<unraid-lan-ip>:8478`, and with
  the sidecar at
  `https://game-server-manager.<your-tailnet>.ts.net:8450`.
- The test server's card shows its status, players, uptime and last
  backup.
- The test server survives a manager restart (`docker compose restart`)
  with its config and history intact (named volume
  `game-server-manager-data`).
- Backups appear under `/mnt/user/backups/game-servers/<server>/`.
- When you are done testing, delete the test server from the dashboard
  (Delete asks separately about the container and the game data — both
  default to no; deleting data requires typing the server name).

## Tested Compatibility Matrix

| Component | Tested version / notes |
| --- | --- |
| Unraid OS | *Pending pre-release Unraid rehearsal* |
| Docker Engine | *Pending pre-release Unraid rehearsal* |
| Host architecture | x86-64 only (no ARM image in v1) |
| Satisfactory images | `wolveix/satisfactory-server`, `ich777/steamcmd` (Satisfactory) |
| Manager runtime | `node:22-alpine` (bundled inside container, zero npm dependencies) |
