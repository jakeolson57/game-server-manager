# Game Server Manager — MVP spec (Satisfactory-first)

Status: **Local draft only — Nov 25, 2026. Do NOT push to GitHub, do NOT touch Unraid live, do NOT create repos.**
Purpose: the public-shippable candidate Jake is considering for the 2027 "ship something publicly to GitHub" goal. A builder should be able to implement v1 from this spec alone.

Source of truth for the behaviour below: `~/workspace/satisfactory-server/babysitter.sh` + `INSTALL.md` (the live babysitter, Oct 10 – Nov 22, 2026) and `~/workspace/commandpost/services/watch-manager/SPEC.md` (the standard shape this service copies).

## 1. Goal, non-goals, and why existing tools don't fit

### Goal

One lightweight, self-hosted web app on Unraid that owns the whole lifecycle of a game server, for one box, for a small group of friends:

- **Deploy** a server from a template in minutes, with sane ports/volumes/env.
- **Monitor** it — status, players, health, version, backups — on one dashboard, with Discord pings only when something actually changes.
- **Update** it safely — check, snapshot + back up first, pull, start, verify, roll back on failure.
- **Back up** it locally *and* to encrypted cloud storage, and **restore** from either in one click.
- **Stop it when idle and start it again with one tap** — no SSH, no Unraid UI, no detached background loop that won't die.

v1 is Satisfactory-only. The point of v1 is to prove the lifecycle on the one server Jake already runs, then generalise.

### The problem today (grounded)

Jake's Satisfactory server on Unraid (192.168.5.9):

- Container `Satisfactory_Jake`, image `ich777/steamcmd:satisfactory`, later `wolveix/satisfactory-server`; game port 7779; game files `/mnt/cache/appdata/satisfactory_jake`; saves at `.config/Epic/FactoryGame/Saved/SaveGames` under that path; no join/admin password; shared with his Stardew co-op buddy, sometimes others.
- Babysitter: `~/workspace/satisfactory-server/babysitter.sh`, installed Oct 10, 2026 via Unraid User Scripts, schedule "At Startup of Array", run in background. It did three things well: Discord join/leave pings (count-only — the game API exposes player *counts*, not names), hourly save backups keeping 24, and auto-start if down / restart if the game HTTPS API was unresponsive for 6 minutes straight.
- **Stopped Nov 22, 2026 because nobody is playing.** The stop itself is the design driver for this spec: User Scripts Abort did *not* kill the detached loop (PID 12497, parent 1, running since Oct 25). Jake had to `kill 12497` manually, then `docker stop Satisfactory_Jake`, verify `running=false` after a full poll cycle, and confirm the User Scripts schedule is `disabled` in `schedule.json` so it will not return on array startup.

So today deploy is manual Community Apps, monitoring is Discord-only with no dashboard, updating is "restart the container and hope the image pulls the update", and stopping is a manual PID hunt. That is the gap.

### Non-goals (v1)

- Not a multi-host orchestrator, not a hosting business, not a panel for strangers. One Unraid box, one admin, a handful of trusted players.
- Not a game-server host in the cloud. The manager runs *on* the Unraid box next to the game containers.
- Not a replacement for Unraid itself, Docker, or Community Apps. It sits on top of Docker and uses them.
- Not a mod manager, not a save editor, not a voice/chat server.
- Not a generic Docker manager. It only manages game servers it knows (v1: Satisfactory). Ordinary containers stay in Unraid / Docker.

### Why existing tools don't fit

- **Pterodactyl** — the capable answer, but heavy: panel + wings + MySQL + Redis, multiple services to run and maintain, built for hosting many customers on many nodes. Overkill for one Unraid box and two players, and not Unraid-native.
- **AMP (CubeCoders)** — capable and game-aware, but paid / licensed. Jake's standing rule is subscription-free first; a paid panel is the wrong default for a public, self-hosted ship.
- **LinuxGSM** — solid CLI game-server scripts, but CLI-only, per-server, no shared dashboard, no Discord start/stop from a phone, no Unraid Docker-native flow. It solves the server, not the lifecycle.
- **Unraid Community Apps** — solves *deploy* (find an image, fill in a template, start it). It does not solve monitoring across games, safe updates with backup + rollback, idle auto-stop, one-tap start for a friend, or cloud backup of saves. That is the gap this manager fills; it should reuse Community Apps images/templates where they exist, not re-implement them.

The fit is therefore: **lightweight, single-container, Unraid-native, same stack as Jake's other services** (see §2). If it needs MySQL/Redis/a second panel, it has failed its own brief.

## 2. Standard shape

Copy `watch-manager` / the trackers exactly. Do not invent a new stack.

- `server.js` + `lib/*`, **zero npm dependencies** — `node:http`, `node:sqlite`, `node:crypto`, `node:child_process`, global `fetch`. No framework, no ORM.
- Runtime: `node:22-alpine` in a custom `Dockerfile` (see Docker note below), port **8478** (verified free Nov 25, 2026 — live `docker ps` on Unraid showed running app ports 8472–8477 in use, no 8478). Tailscale sidecar port **8450** (verified free in the same check — no container publishes 8450, and existing sidecar serve ports run 8443–8449, so 8450 is the next free in sequence).
- Data: SQLite at `DB_PATH` (default `/data/gameserver.db`) in a pinned named volume `game-server-manager-data`, so server configs, run history, and backup records survive container rebuilds. No data in the repo, no data in `/app`.
- `tailscale-sidecar/` (optional, same pattern as watch-manager): dedicated node, HTTPS to the app port. LAN `:8478` keeps working without it.
- Auto-deploy: same watcher pattern as the other services — a `watch.sh` + User Scripts entry polling the repo; changes recreate only this container. Standalone public repo first (not the CommandPost monorepo); monorepo move is a later decision, not v1.
- Secrets live in `.env` on Unraid only. Never in chat, never in the repo, never in this spec. `.env.example` lists every variable with an empty value and a comment.
- Dark dashboard UI matching the trackers / watch-manager (one card per server, status dot, expandable history).
- Times: America/Chicago for display/schedules, as in watch-manager (`lib/scheduler.js`). Make the timezone an env var (`TZ`) in the public version — do not hard-code it in a second place.

### Docker access (the one privileged bit)

The manager must start/stop/restart/inspect game containers. v1 does that the same way the babysitter did — by shelling out to the Docker CLI — not by re-implementing the Docker API:

- The manager image is `node:22-alpine` **plus `docker-cli`** (`apk add docker-cli` in the `Dockerfile`). No Docker daemon inside the manager.
- `docker-compose.yml` mounts the host socket: `/var/run/docker.sock:/var/run/docker.sock`. This is privileged by design (see §5). It also mounts the game-data parent read-write only for the paths the manager owns (backups, restores), and the server configs it creates.
- All Docker calls go through one `lib/docker.js` wrapper (`inspect`, `ps`, `start`, `stop`, `restart`, `stats`, `pull`, `images`). It validates container names against `^[a-z0-9][a-z0-9_-]{0,63}$`, rejects anything else, logs the exact command, and never interpolates user input into a shell string — `execFile` with an argv array only.
- `docker stats` is polled at most every 60 s per running server (CPU/RAM on the dashboard). Do not stream it.

### Auth

Copy the watch-manager tracker pattern, then fix its one known gap:

- GitHub OAuth is the login (`GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` / `OAUTH_CALLBACK_URL`). Reads are public on the tailnet; **every mutation requires login**.
- **Allowlist (new, required for public):** `ALLOWED_GITHUB_USERS` — comma-separated GitHub logins. Only those users can log in and mutate. Anyone else gets a 403 on the OAuth callback. If the variable is empty, the first user to log in becomes the admin and is recorded in the DB; every later login is denied until the admin adds them. Document this in the README — do not silently allow any GitHub account to start/stop servers.
- **Roles — DECIDED Nov 25, 2026:** three roles, assigned per GitHub login by an Admin (stored in the DB, not in `.env` beyond the initial allowlist). Viewer (read-only): dashboard, status, players, backup list, event history — no mutations. Operator (start/stop): Viewer + Start, Stop, Pause/Resume, Restart, Backup now, Cloud sync now, and Status — no Update, no Restore, no Delete, no settings changes. Admin (modify): Operator + Update (including scheduled updates), Restore, Delete server, change server settings (idle timeout, backup retention, ports, passwords), and manage users/roles. Discord commands follow the same roles: a Discord user mapped to Viewer can run `!status` only; Operator can run `!start` / `!stop` / `!status`; Admin can also run `!restart` — no Update/Restore/Delete via Discord in v1. Every mutation logs who did it (GitHub login or Discord user ID) and when.
- Session: same HMAC-signed cookie as watch-manager, secret persisted next to the DB (`DB_PATH + '.secret'`, mode 0600), 30-day expiry.
- Discord: `DISCORD_WEBHOOK_URL` in `.env`; `DISCORD_DRY_RUN=1` logs payloads instead of POSTing. Quiet-unless-changed, same as watch-manager: green embed on change, red embed on failure-threshold / backup / cloud-sync failure, nothing on no-change. Per-server `discord_mention` optional.

### `.env.example` (sketch — values empty, comments only)

```text
PORT=8478
DB_PATH=/data/gameserver.db
TZ=America/Chicago

# Discord webhook for change/failure pings. Empty = no notifications.
DISCORD_WEBHOOK_URL=
DISCORD_DRY_RUN=

# GitHub OAuth ("Log in with GitHub"). Empty = login disabled (reads stay public on tailnet).
GITHUB_CLIENT_ID=
GITHUB_CLIENT_SECRET=
OAUTH_CALLBACK_URL=https://game-server-manager.<your-tailnet>.ts.net:8450/api/oauth/callback
ALLOWED_GITHUB_USERS=

# Satisfactory admin password, only if a client join password is set or
# pre-backup snapshots are wanted. Empty = PasswordlessLogin only.
# Stored in .env on Unraid only.
SATISFACTORY_ADMIN_PASSWORD=

# Cloud backup (optional, §4). Empty = local backups only.
# Rclone config is mounted read-only from the host; do NOT put a crypt
# password in this file.
RCLONE_CONFIG=/config/rclone/rclone.conf
RCLONE_REMOTE=gdrive-crypt
RCLONE_CLOUD_PATH=game-server-backups
CLOUD_SYNC_ENABLED=
```

### `docker-compose.yml` (sketch)

```yaml
services:
  game-server-manager:
    build: .
    image: game-server-manager
    container_name: game-server-manager
    ports:
      - "8478:8478"
    environment:
      - PORT=8478
      - DB_PATH=/data/gameserver.db
      - TZ=${TZ:-America/Chicago}
      - DISCORD_WEBHOOK_URL=${DISCORD_WEBHOOK_URL:-}
      - DISCORD_DRY_RUN=${DISCORD_DRY_RUN:-}
      - GITHUB_CLIENT_ID=${GITHUB_CLIENT_ID:-}
      - GITHUB_CLIENT_SECRET=${GITHUB_CLIENT_SECRET:-}
      - OAUTH_CALLBACK_URL=${OAUTH_CALLBACK_URL:-}
      - ALLOWED_GITHUB_USERS=${ALLOWED_GITHUB_USERS:-}
      - RCLONE_CONFIG=${RCLONE_CONFIG:-/config/rclone/rclone.conf}
      - RCLONE_REMOTE=${RCLONE_REMOTE:-gdrive-crypt}
      - RCLONE_CLOUD_PATH=${RCLONE_CLOUD_PATH:-game-server-backups}
      - CLOUD_SYNC_ENABLED=${CLOUD_SYNC_ENABLED:-}
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - /mnt/user/appdata:/mnt/user/appdata
      - /mnt/cache/appdata:/mnt/cache/appdata
      - /boot/config/rclone/rclone.conf:/config/rclone/rclone.conf:ro
      - game-server-manager-data:/data
    restart: unless-stopped

volumes:
  game-server-manager-data:
```

Notes on the sketch: the `/mnt/user/appdata` and `/mnt/cache/appdata` mounts are what let the manager back up and restore Satisfactory saves at their real host paths (see §3/§4). Scope them down at implementation time if a narrower bind is practical; do not widen them. The rclone config mount is `:ro` and is only used when cloud sync is enabled.

### Storage (SQLite)

- `servers`: name PK, game (`satisfactory` in v1), title, enabled, config JSON (image, container, ports, volumes, env, passwords *reference only* — see §5), state (`running` / `stopped` / `paused` / `failed`), `idle_since`, `last_run_at`, `last_ok_at`, `last_state` JSON, `consecutive_failures`.
- `events`: id, server, started/finished_at, kind (`start` / `stop` / `restart` / `update` / `backup` / `cloud_sync` / `restore` / `player_join` / `player_leave` / `health_failed`), status (`ok` / `changed` / `failed`), summary, detail JSON.
- `backups`: id, server, created_at, kind (`hourly` / `daily` / `pre_update` / `manual`), local_path, size_bytes, cloud_path (null if not synced), cloud_synced_at, verified_at, checksum.
- Boot seeds `servers` from the DB only — there is no file-based seed in v1. Import (§3) is how an existing server enters the DB.

### API (v1, all mutations login-required)

- `GET /api/servers` — list with status, players, uptime, last backup, version, next idle check.
- `GET /api/servers/:name` — full config (passwords redacted) + recent events.
- `POST /api/servers/:name/start` | `/stop` | `/restart` — manual lifecycle. `stop` with `{mode:"pause"}` parks the babysitter in sleep (see §3).
- `POST /api/servers/:name/update` — the §3 update flow. `POST /api/servers/:name/update/check` — version check only, no restart.
- `POST /api/servers/:name/backup` — manual local backup now. `POST /api/servers/:name/cloud-sync` — manual cloud sync now (403/503 if cloud not configured).
- `GET /api/servers/:name/backups?limit=25` — local + cloud backup list with size, verified state, cloud path.
- `POST /api/servers/:name/restore` `{backup_id, source:"local"|"cloud"}` — §4 restore flow.
- `POST /api/servers/:name/enabled` `{enabled}`.
- `GET /api/me`, `GET /api/oauth/*` — GitHub OAuth (watch-manager pattern).
- `GET /` — dashboard; `GET /api/servers/:name/events?limit=25` — history.

### Pre-push gate (standing rule, same as watch-manager)

`node --check` every JS file, no mojibake, HTML balance check, `node server.js` boots and serves the dashboard locally (with `DISCORD_DRY_RUN=1`, no Docker socket, no cloud) before any push. Add a `--once` smoke mode (see §3) that the gate runs against a test container name that does not exist, to prove the failure path is handled, not just the happy path.

## 3. MVP scope — Satisfactory-only

### 3.1 Satisfactory adapter (`lib/games/satisfactory.js`)

One adapter file owns everything Satisfactory-specific. The core (`server.js`, `lib/docker.js`, `lib/backup.js`, `lib/cloud.js`, `lib/discord.js`) never hard-codes a game. v2 adds one adapter per game (§6); nothing else changes shape.

What the adapter must implement (all grounded in `babysitter.sh`):

- **Game API:** HTTPS API on the game port itself — same port number, TCP (the game itself is UDP on that port), self-signed cert — `curl -k` / `rejectUnauthorized: false` for this host only, never globally. Functions: `HealthCheck`, `PasswordlessLogin` (first try; works when no client join password is set), `PasswordLogin` with admin password (fallback, and required for snapshots), `QueryServerState` (player count + `activeSessionName`), `SaveGame` (`{"SaveName":"babysitter-snapshot"}`).
- **Player counts, not names:** the official API exposes counts only. Dashboard and Discord must say "N online", never invent a name. Join/leave logic is exactly the babysitter's: `0 -> N` = join, `N -> 0` = empty, `N -> M>N` = another joined.
- **Save path (image-dependent):** game files under the server's config dir; saves at `.config/Epic/FactoryGame/Saved/SaveGames` for the **ich777** image (Jake's live path: `/mnt/cache/appdata/satisfactory_jake/.config/Epic/FactoryGame/Saved/SaveGames`), but at `saved/server` under the config dir for the **robtme/wolveix** image — its `run.sh` symlinks the Unreal save dir to `/config/saved` on every start, so the game writes `<configDir>/saved/server/*.sav`. The adapter picks the layout from the server's image name (`saveDirFor`), it is not hard-coded to Jake's path in the public version.
- **Update behaviour:** the `wolveix/satisfactory-server` image checks for game updates on container start (unless `SKIPUPDATE=true`). So a restart *is* an update pull — the update flow in §3.5 must account for that, and must not treat a slow post-update start as a crash.
- **Version:** read from the game API / server state where available; otherwise record the image digest/tag that is running (`docker inspect` image ID) and the last pull time. Do not invent a version number the game does not report.

### 3.2 Import / adopt existing (`Satisfactory_Jake`)

This is the first-run path for Jake, and the test case for the public version:

1. Dashboard → Add server → Import existing container.
2. User picks a running/stopped container from `docker ps -a` (filtered to images matching the Satisfactory template), or types a container name.
3. Manager `docker inspect`s it: image, ports, binds, env. It fills the wizard fields from the inspect output and asks the user to confirm/correct: title, game (fixed `satisfactory` in v1), config dir, save dir, API port, game port, reliable port (derived from the TCP mapping whose container port isn't the game port, or from the `SERVERMESSAGINGPORT` env var — e.g. `Satisfactory_Jake`'s 8890).
4. On confirm, it writes a `servers` row, takes a first local backup immediately (so there is a known-good restore point before the manager ever restarts it), and starts polling. It does **not** restart, stop, or update the container on import.
5. If the container name is already managed, import is rejected. If inspect fails, the error is shown and nothing is written.

Jake's import values (for local testing only, not defaults in the public repo): container `Satisfactory_Jake`, image `wolveix/satisfactory-server`, game port 7779 (the API rides on the same port, TCP), reliable port 8890, config `/mnt/cache/appdata/satisfactory_jake`.

### 3.3 Deploy wizard (new server)

For a server that does not exist yet. All fields have a template default; the user can override.

- **Template:** `satisfactory` — image `wolveix/satisfactory-server` (default; allow override), no join password by default, `SKIPUPDATE=false` by default.
- **Fields:** server title, container name (validated, default `satisfactory-server`), host game port — one port for game + API (auto-assign: `GET /api/ports/suggest` proposes the next free port — checked against every container's `PortBindings`, running or stopped, plus the manager's own servers; a port counts as taken if bound for either protocol), reliable port — TCP reliable messaging, default 8888 (auto-assign: `GET /api/ports/suggest` proposes the next free port from 8888 over the same taken set; the server tells joining players to use this port, so it is mapped 1:1 — host port = container port — and the image is told the number with the `SERVERMESSAGINGPORT` env var; it must differ from the game port), config-dir host path (default `/mnt/user/appdata/<container>` — note Jake's live server is on `/mnt/cache/appdata`, so the wizard must allow that path, not force the default), admin password (optional, empty = PasswordlessLogin only), join password (optional), CPU/memory limits (optional, blank = Docker default).
- **Validation before create:** container name free, ports free, config dir creatable, image pullable (`docker pull` dry-run / pull now with progress in the UI). On any failure, show the Docker error verbatim and write nothing to the DB. A port conflict names the container holding the port and offers the next free port of the same kind (game or reliable) — the user never has to hunt for a free port. The form also validates live while typing (`GET /api/ports/check` with `?port=` and `?reliable=`): a taken port warns in red naming the holder and disables Deploy until both ports are free.
- **Create:** `docker run -d` (via the `lib/docker.js` wrapper, argv only) with the confirmed ports/volumes/env — the game port published as **both UDP (game) and TCP (API)** to the container's default port 7777 (publishing the game port as TCP-only, or mapping the game to a container port nothing listens on, makes a server nobody can join), and the reliable port published as **TCP 1:1** (host port = container port) with `SERVERMESSAGINGPORT` set to that number (the server advertises this port to joining clients — publishing it under a different host number, or not publishing it at all, makes a player join and then drop with ConnectionTimeout once the client tries the reliable channel; proven Nov 30, 2026 on satisfactory-test-2) — then wait for health (see §3.4) with the start grace, then take a first backup. Record the image digest actually running.
- **Delete server (v1, explicit):** stops the container, then asks separately whether to delete the container *and* whether to delete the game data. Both default to **no**. Deleting data requires typing the server name. This is the one destructive action in v1; it must not be one click.

### 3.4 Dashboard

One card per server (v1: one card, but build the list, not a single-server page):

- Status dot: green running + healthy, amber running but health failing / starting (in grace), red failing / restart loop, gray stopped / paused.
- Players online (count), session name, uptime, CPU/RAM (from `docker stats`, 60 s poll), game version / image tag, last backup (time + size + cloud-synced ✓/—), next idle check, consecutive failures.
- Buttons (login required): Start, Stop, Restart, Update, Backup now, Cloud sync now (hidden/disabled if cloud not configured), Restore (opens backup picker).
- Expandable event history (last 25, same shape as watch-manager run history).
- A "Paused" state is distinct from "Stopped": paused means the manager is *not* babysitting it (no auto-start, no health restarts, no idle checks) until a human starts it again. This is the Nov 22 state, made explicit.

### 3.5 Health checks — the babysitter's conservative thresholds, carried over verbatim

Do not retune these in v1. They are proven on Jake's server; retuning is a v2 experiment with data.

- Poll every **60 s** (`POLL_INTERVAL=60`).
- Health = `HealthCheck` returns `"health":"healthy"`. The game API is briefly unavailable while a save is loading — that alone is never a restart.
- **Fail threshold 6:** 6 consecutive failed health checks (6 minutes) before a restart is considered.
- **Restart cooldown 30 min:** never restart more than once per 1800 s (`RESTART_COOLDOWN=1800`).
- **Start grace 10 min:** skip health failures for 600 s after a start/restart (`START_GRACE=600`), so a game update on start does not trigger a restart loop.
- **Auto-start if down:** if the container is not running and the server is *not* paused and not idle-stopped, `docker start` it, Discord-ping "was down — started it", and set the grace. If `docker start` fails, Discord red-ping "is down and `docker start` failed — needs a human" and do not retry more than once per poll cycle.
- **Player polling:** login each cycle (tokens are short-lived), `QueryServerState`, apply the join/leave/empty logic from §3.1. If login fails, log "API login failed — set admin password if a client join password is configured" and skip player counting that cycle; do not count it as a health failure.
- **Failure counter:** a later success resets `consecutive_failures` silently (same as watch-manager). At the threshold, Discord red embed once per incident, not per poll.
- **Smoke mode:** `node server.js --once` runs a single poll cycle for every enabled server (container check, health, login, backup if due) and exits. It never restarts anything on the first run. This is the babysitter's `--once` contract, kept.

### 3.6 Start / stop / restart from web + Discord

- **Web:** the dashboard buttons above. Every action writes an `events` row with who did it (GitHub login), when, and the result. A start when already running is a no-op with a note; a stop when already stopped is a no-op.
- **Discord — DECIDED Nov 25, 2026: both web AND Discord for start/stop.** A Discord *webhook* cannot receive commands, so v1 adds a Discord bot (bot token in `.env`, new secret, explicitly scoped): allowlisted Discord user IDs mapped to the Roles in §2, commands `!start <server>` / `!stop <server>` / `!status` only for Operator+, `!restart` Admin-only. No Update / Restore / Delete via Discord in v1. Web dashboard remains the full control surface; Discord is the phone-friendly shortcut for start/stop. If the bot token is not configured, Discord falls back to notify-only and web is the only way to start/stop. **Dec 3, 2026:** `!stop` from Discord is a **Pause** (alias `!pause`) — a plain stop leaves babysitting on, so the poller would start the server again within a minute. The bot identifies with the MESSAGE_CONTENT intent (it must also be enabled in the Discord developer portal), without which it never sees command text.
- **Restart:** `docker restart`, then grace + health verification. If health does not recover within grace + fail threshold, Discord red-ping and stop auto-restarting (cooldown applies).

### 3.7 Update flow

The wolveix image updates on start, so "update" is a controlled restart with a safety net — not a blind restart.

1. **Check:** `POST /api/servers/:name/update/check` — `docker pull <image>` (or check the registry tag/digest) and compare the running image digest. Report "update available" / "up to date" / "check failed" with the error. No restart, no backup yet. Dashboard shows the result.
2. **Pre-update backup (mandatory, not optional):** if a player is online, refuse the update unless the user confirms "update anyway". Then, if an admin password is set, request an in-game `SaveGame` snapshot (`babysitter-snapshot`, wait 10 s as in the babysitter), then take a local backup labelled `pre_update` (§4). If the backup fails, abort the update and Discord red-ping.
3. **Pull + restart:** `docker pull`, then `docker restart` if the image is unchanged (the game itself updates via SteamCMD on boot). If the image changed: a manager-deployed container (`config.managed`) is recreated on the new image — stop + start alone keeps the old image — and the old container is kept as `<name>-pre-update` until the new one is healthy; an imported container is restarted and the image update is left to Unraid's Docker page (the manager does not own its template). Set the 10-min grace.
4. **Verify:** poll health through the grace period. On healthy, record the new image digest + version, Discord green "updated to <version>, healthy". On failure after grace + threshold, **roll back**: stop the container, restore the `pre_update` local backup (§4 restore, saves only — the image rollback is `docker pull <previous digest>` + restart with that digest if it is still available locally; if the previous image was pruned, restore saves and restart on the new image and Discord red-ping "rollback to previous image unavailable — saves restored, needs a human"). Never leave the server down silently. **v1 as built (Dec 3, 2026):** rollback is not automatic — on failed verification the manager red-pings with the `pre_update` backup id and, for a recreated container, how to switch back to `<name>-pre-update`; a human restores from the dashboard.
5. **Scheduled updates — DECIDED Nov 25, 2026: on by default, with a per-server option to change to manual.** Default schedule: weekly, only when empty (exact day/time is a per-server setting, Admin-only). Rule: only run if the server is empty at the scheduled time; if a player is online, skip that run and log it, do not queue it. Never update while a player is online on a schedule. Setting a server to Manual disables scheduled updates entirely — Update is then manual-only via the dashboard (Admin).

### 3.8 Idle auto-stop and one-tap start

This is the Nov 22 lesson, made into a feature instead of a manual PID kill.

- **Idle definition — DECIDED Nov 25, 2026:** 0 players online continuously for `IDLE_TIMEOUT` = **48 hours** by default. The timer resets on any join. This is a per-server setting, modifiable in the UI by an Admin (see Roles in §2) — not hard-coded. Changing it takes effect on the next idle check; it does not retroactively stop/start a server.
- **On idle timeout:** Discord ping "empty for X — stopping to save resources", then `docker stop`, then set the server state to **paused** (babysitter parked in sleep). The manager process itself keeps running — it is a container with PID 1, not a background bash loop. There is no detached loop to kill, no lockfile to clean, no User Scripts schedule to disable. Pausing is a DB flag; resuming is a DB flag + `docker start`.
- **What pauses with it:** auto-start, health restarts, scheduled backups, scheduled updates, cloud sync. What does *not* pause: the dashboard, manual start, manual backup/restore, version check.
- **One-tap start:** dashboard Start button, or (if §7 picks it) Discord start command. On start: `docker start`, grace, health verify, Discord green "up — N players can join now" (or just "up"). If start fails, Discord red-ping with the Docker error.
- **Manual pause / resume:** a Pause button distinct from Stop. Pause = stop + park. Resume = start + unpark. Stop without pause (v1: the Stop button) stops the container but leaves babysitting on, so the manager will auto-start it on the next poll if it is enabled — the dashboard must label this clearly ("Stop — manager will restart it if it stays down" vs "Pause — stays down until you start it"). This distinction is the whole point; do not collapse the two buttons.

## 4. Backups — local AND cloud (required MVP section)

Local backups alone are not enough for a public ship, and cloud backups alone are not a substitute for a fast local restore. v1 does both, with cloud opt-in.

### 4.1 Local backups

Carry over the babysitter's local behaviour, then add the daily tier:

- **What is backed up:** the save directory only — `.config/Epic/FactoryGame/Saved/SaveGames` for ich777 images, `saved/server` under the config dir for robtme/wolveix images (see §3.3 save path) — not the whole game install. Copy with `rsync -a --delete` (babysitter) or the Node equivalent (`cp -r` + manifest — pick one at implementation, document it; do not back up a half-written save).
- **Pre-backup snapshot:** if `SNAPSHOT_BEFORE_BACKUP=true` and an admin password is set, request `SaveGame {"SaveName":"babysitter-snapshot"}` via an admin login, wait 10 s, then copy. If the snapshot call fails, log a warning and back up the current files anyway (babysitter behaviour). If no admin password is set, skip the snapshot silently — do not fail the backup.
- **Save before stop:** stop, pause, restart, and idle auto-stop request the same `SaveGame` snapshot first when an admin password is set for that server (wait 10 s), best effort — a failed snapshot logs and the stop proceeds; the stop is never blocked on a snapshot. Without a password the world relies on the server's autosave.
- **Schedule:** hourly local backups (every 3600 s, `BACKUP_EVERY=3600`), plus a daily backup at a configured time (default 03:00 America/Chicago — aligns with Jake's other ~3 AM jobs, but per-server configurable). Manual "Backup now" any time.
- **Rotation (local):** hourly keep **24** (babysitter's `BACKUP_KEEP=24`); daily keep **7**. Prune oldest first, after a successful new backup. Pre-update backups are kept as daily-tier (keep 7) regardless of when they were taken.
- **Location — DECIDED Nov 25, 2026: separate folder from the servers.** Local backups live in a central folder, **not** under the server's config dir: `/mnt/user/backups/game-servers/<server>/<kind>-YYYY-MM-DD_HHMM/` (seconds added since Dec 3, 2026: `_HHMMSS`, so two backups in one minute never share a folder), e.g. `/mnt/user/backups/game-servers/satisfactory/daily-2026-11-25_0300/`. This matches Jake's existing `/mnt/user/backups/web-apps/` pattern and survives a server container / config dir being deleted. Keep the babysitter's `babysitter-YYYY-MM-DD_HHMM` naming only for the imported babysitter's existing backups — do not rename old backups on import, and do not move them automatically.
- **Record:** every backup writes a `backups` row (time, kind, local path, size, checksum). A backup that cannot find the save dir, or whose copy fails, is a failed event + Discord red-ping (fail loudly, same as Jake's backup job), and the partial destination is removed (babysitter behaviour).

### 4.2 Cloud sync — reuse Jake's rclone pattern, do not invent a new cloud

Jake's existing offsite pattern (reuse it, do not replace it):

- User Scripts job `web-app-db-backups` runs daily ~3 AM CT, tars named Docker volumes, keeps 7 local copies in `/mnt/user/backups/web-apps/`, then rclone-copies to Google Drive via crypt remote `gdrive-crypt` (password in his password manager, never in chat or in this spec), `rclone.conf` at `/boot/config/rclone/rclone.conf`, and **fails loudly**.
- The game manager's cloud sync follows the same shape, but is a *separate* sync for game saves — it does not reuse that job's tar, and it does not write into `/mnt/user/backups/web-apps/`.

How it works in v1:

- **Transport:** `rclone` binary bundled in the manager image (install in the `Dockerfile`; do not assume it exists on the host). Config is mounted read-only: `/boot/config/rclone/rclone.conf:/config/rclone/rclone.conf:ro` (see §2 compose sketch). The manager never writes to `rclone.conf` and never needs the crypt password as a separate value — rclone reads the obscured password from the existing config, same as the existing backup job does.
- **Remote / path:** remote from env (`RCLONE_REMOTE`, default `gdrive-crypt`), path `RCLONE_CLOUD_PATH` (default `game-server-backups`) + `/<server>/<kind>/` + the backup folder name. Example logical path (not a real URL): `gdrive-crypt:game-server-backups/satisfactory/daily/satisfactory-daily-2026-11-25_0300/`.
- **What syncs to cloud:** **daily backups only, plus pre-update backups.** Hourly backups stay local-only. This is deliberate: hourly cloud sync of a growing Satisfactory world would burn bandwidth and Drive storage for little restore value. A daily cloud copy is the disaster-recovery copy; an hourly local copy is the "oops I broke my factory" copy.
- **When:** daily cloud sync runs after the daily local backup completes (default ~03:00, after the local daily). Plus on-demand "Cloud sync now" (manual, login required). Plus an automatic cloud sync of a `pre_update` backup immediately after it is taken.
- **How:** `rclone copy <local backup dir> <remote>:<path> --checksum` (or `--update` if checksum is too slow on large worlds — pick one at implementation and document the trade-off; do not use `rclone sync` with `--delete` against the cloud, so a local prune never deletes the cloud copy). Record `cloud_path` + `cloud_synced_at` on the `backups` row only after rclone exits 0. On non-zero exit, record a failed `cloud_sync` event, Discord red-ping with the last line of rclone stderr (truncated), and keep the local backup — cloud failure never deletes or blocks a local backup.
- **Retention (cloud) — DECIDED Nov 25, 2026:** keep **30 days** of daily cloud backups per server. Daily cloud sync confirmed. Prune by listing the remote and deleting folders older than the retention, *only* after a successful new cloud sync. Never prune the cloud on a failed sync. Log every cloud delete.
- **Opt-in:** if `CLOUD_SYNC_ENABLED` is empty/false, or `rclone.conf` is not mounted, or the remote does not exist, cloud sync is **disabled** and the dashboard shows "Cloud backup: not configured — local backups only". Local backups work with no cloud configured. The manager must boot and run fully with no cloud. Do not require a Google account to use the manager.

### 4.3 Size / cost / bandwidth

- Satisfactory worlds grow over time; a single save set is not tiny, and 24 hourly + 7 daily local copies is a real disk cost. The dashboard must show per-server backup disk usage (sum of `size_bytes` for local backups) and warn when the backup volume is over 80% full (threshold configurable).
- Cloud: daily-only sync caps the upload to roughly one world-copy per day per server. Google Drive storage counts against Jake's Drive quota; the copy is encrypted via the crypt remote, so Google sees opaque data and cannot deduplicate it. Note this in the README — encrypted cloud backup costs more storage than an unencrypted one, and that is the trade-off for privacy.
- Do not sync while a player is online if a backup would stutter the server — local hourly backups already copy the save dir while the server runs (babysitter behaviour); the snapshot step is what makes that safe. Cloud sync is a copy of an already-finished local backup, so it never touches the live save dir.
- If a world gets very large, the operator can lower the daily retention or disable cloud sync per server. That is a config change, not a code change.

### 4.4 Verification — do not claim a backup works until a restore is tested

- **Checksum:** every local backup records a checksum (e.g. SHA-256 of the manifest / file list + sizes; full-file hash if the world is small enough — pick at implementation and document it). Cloud sync uses `rclone check` (or `--checksum` on copy) to verify the remote copy matches the local copy; record `verified_at` only after that passes.
- **List / verify in the UI:** `GET /api/servers/:name/backups` shows local size + checksum state + cloud path + cloud verified state. A "Verify cloud copy" button runs `rclone check` for that backup and updates the row.
- **Test-restore drill (documented, not automated in v1):** the README must include a drill — monthly, or after any restore-path change: pick a daily backup, restore it to a *separate* test container / test config dir (never over the live server), start it, confirm the world loads and the session name matches. Record the drill date in the README / a `backups` note. **A backup with no successful test restore is "unverified" in the UI, even if the copy succeeded.** Do not display a green "backed up" badge for an unverified backup.
- **Failure alerts:** any backup or cloud-sync failure is a Discord red-ping immediately (fail loudly, like the existing `web-app-db-backups` job). A backup job that fails silently is a bug, not a feature.

### 4.5 Restore — one click, from local or cloud

- **Picker:** dashboard → server → Backups → pick a backup row (local and/or cloud). Show kind, time, size, verified state. Cloud-only backups are downloadable; local backups are restorable in place.
- **Flow (both sources):**
  1. Confirm dialog: "Restore <backup> to <server>? The current saves will be replaced. A pre-restore backup of the current saves will be taken first." The pre-restore backup is mandatory and labelled `pre_restore`.
  2. Stop the server container first (`docker stop`). Never restore over a running server.
  3. If source is cloud: `rclone copy <remote>:<cloud_path> <temp restore dir> --checksum`, verify checksum, then copy into the save dir. If the download/checksum fails, abort, leave the current saves untouched, Discord red-ping, and do not start the server.
  4. If source is local: copy the backup dir into the save dir (same `rsync -a --delete` semantics as the backup).
  5. Start the container, wait the 10-min grace, verify health (`HealthCheck` healthy + `QueryServerState` returns a session). On healthy, Discord green "restored <backup> — healthy". On failure, Discord red-ping and leave the server stopped with the pre-restore backup intact — a human decides the next step, the manager does not retry a failed restore automatically.
- **What restore does not do in v1:** it does not restore the whole game install, mods, or container config — saves only. Container config is in the `servers` row and can be re-created from the wizard.

## 5. Security notes

- **Docker socket is privileged.** Whoever controls the manager controls Docker on the host, which is effectively root on Unraid. Treat this as the single most sensitive part of the design:
  - Tailnet-only. Never expose port 8478 to the internet, never put the manager behind a public reverse proxy without auth. The Tailscale sidecar is the intended remote path; LAN is the fallback.
  - GitHub OAuth + `ALLOWED_GITHUB_USERS` allowlist (§2) on every mutation. No anonymous start/stop/update/restore.
  - `docker` calls only via `lib/docker.js`, argv-only `execFile`, validated container names, no shell interpolation, no user input in a shell string.
  - Game adapters run only from trusted admin config (the adapter files shipped in the repo, plus the server config the admin entered). There is no "paste a check script" feature in v1 — that is the watch-manager pattern, deliberately *not* copied here, because a game adapter that runs arbitrary code with Docker-socket access would be a privilege-escalation hole.
- **Secrets only in `.env` on Unraid.** Discord webhook, GitHub OAuth client/secret, Satisfactory admin password, rclone config (mounted `:ro`). No secret value in the repo, in this spec, in chat, or in a backup (backups contain *saves*, not `.env`). The manager's own DB must not store plaintext passwords — store a reference / flag ("admin password set: yes/no"). Per-server admin passwords are set in the server's Settings form (Admin only) and stored in a `secrets.json` file next to the DB (mode 0600, written atomically, never logged, never returned by any API, deleted with the server); the `SATISFACTORY_ADMIN_PASSWORD` env var remains as the fallback — one password for all servers — and a per-server secret, when set, wins over it. The deploy form's admin password goes to the game container (so the image can claim the server) and is also stored in the per-server secrets file, so the manager can use it right away; changing it later happens in Settings (or the env var fallback).
- **Rclone config:** mounted read-only, used only for the configured remote/path. The manager never lists other remotes, never writes the config, and never logs the config contents. If the crypt password ever needs rotating, that is a host-side rclone operation, not a manager feature.
- **Discord webhook:** a webhook URL is a bearer credential for one channel. Keep it in `.env`, never log it, never return it via the API. `DISCORD_DRY_RUN=1` is the safe default for local dev.
- **Game passwords:** join/admin passwords are env/config values, never shown in the dashboard or API (redacted as `••••` / `set: true/false`). Do not log them, do not include them in event detail JSON.

## 6. v2 sketch

v1 proves the lifecycle on Satisfactory. v2 generalises it — one adapter per game, no core rewrite.

- **Template adapters (one file each under `lib/games/`):**
  - **Minecraft Java** — health via server-list ping (MC protocol) / RCON; players = names (RCON `list`); update = check the server jar / Paper version, backup = world folder, snapshot = RCON `save-all` + `save-off`/`save-on` around the copy.
  - **Minecraft Bedrock** — health via Bedrock ping (RakNet); players via Bedrock query; update = image pull (Bedrock server image updates on start, like wolveix).
  - **Palworld** — health via RCON / server query; players via RCON `ShowPlayers` (names); update = SteamCMD pull on start; backup = `Saved/SaveGames` folder; snapshot = RCON `Save`.
  - **Valheim** — health via Steam query (A2S); players via A2S player list; update = SteamCMD; backup = world files (`.db` + `.fwl`).
  - Each adapter implements the same interface: `health()`, `players()`, `snapshot()`, `savePath()`, `version()`, `updateCheck()`. If a game cannot implement one (e.g. no player names), it returns the honest subset (count-only, like Satisfactory) and the UI says so. **No one-size-fits-all adapter.**
- **Multi-server dashboard polish:** filter by game, sort by players, bulk start/stop (with per-server confirm), total backup disk usage.
- **Discord bot expansion (v1 has `!start` / `!stop` / `!status` — see §3.6):** v2 could add `!restart` for Admins via Discord and per-role Discord commands, still no Update/Restore/Delete via Discord.
- **Update channels:** per-server update channel (stable / beta) where the game supports it.
- **Homelab-status / CommandPost integration:** the manager exposes a read-only summary endpoint (`GET /api/summary` — aggregate only, no per-player detail, same pattern as the trackers) so CommandPost can show server status without a login.
- **What stays out of v1 (and stays out of v2 unless Jake asks):** mod management, save editing, voice chat, multi-host, public hosting, billing, a mobile app. The manager is a lifecycle tool, not a game host.

## 7. Open questions for Jake

Do not invent answers to these — they decide defaults and v1 scope.

1. **Idle timeout — DECIDED Nov 25, 2026:** 48 hours by default, per-server modifiable in the UI by an Admin (see §3.8).
2. **Cloud sync — DECIDED Nov 25, 2026:** daily cloud sync + 30-day retention, via the existing `gdrive-crypt` remote (see §4.2). A second remote is v2, not v1.
3. **Roles — DECIDED Nov 25, 2026:** Viewer (read-only) / Operator (start/stop) / Admin (modify) — see Roles in §2. Buddy is Operator by default: can start/stop via web (GitHub login) or Discord, but cannot update, restore, delete, or change settings. Jake is Admin.
4. **Discord start/stop — DECIDED Nov 25, 2026:** both web AND Discord. Bot token in `.env`, allowlisted Discord user IDs mapped to Roles (see §3.6). No Update/Restore/Delete via Discord in v1.
5. **Update policy — DECIDED Nov 25, 2026:** scheduled updates on by default (weekly, only when empty), per-server option to change to manual-only (see §3.7). Manual update while a player is online still requires Admin confirmation; scheduled updates never run while online.
6. **Test subject — DECIDED Nov 25, 2026:** v1 is built/tested against a **fresh test Satisfactory container**, not `Satisfactory_Jake`. The live world is never at risk during development. Import of `Satisfactory_Jake` remains a v1 feature, but it is not the test subject.
7. **Ports — DECIDED / VERIFIED Nov 25, 2026:** 8478 (app) / 8450 (Tailscale sidecar) are free. Live check via Pi → Unraid read-only `docker ps` / `docker ps -a` at 15:30 CT Nov 25: running published ports were 8472, 8473, 8474, 8475, 8476, 8477, 6060, 8008, 13378 — no 8478, no 8450. `Satisfactory_Jake` was Exited (143), 2 days ago. No `game-server-manager` folder exists yet in `/mnt/user/appdata`.
8. **Backup disk — DECIDED Nov 25, 2026:** central separate folder, **not** under the server config dir: `/mnt/user/backups/game-servers/<server>/` (see §4.1). Survives the server container being deleted.

---

*Draft history: Nov 25, 2026 — first draft, from `babysitter.sh` + `watch-manager/SPEC.md`. No code written, nothing pushed, nothing deployed.*
