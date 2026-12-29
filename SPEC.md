# Game Server Manager — MVP spec (Satisfactory-first)

Status: v1 is built. This is the design behind it. For installing and using it, the README is authoritative.

The behaviour below is carried over from a shell "babysitter" script that previously looked after a single Satisfactory server.

## 1. Goal, non-goals, and why existing tools don't fit

### Goal

One lightweight, self-hosted web app on Unraid that owns the whole lifecycle of a game server, for one box, for a small group of friends:

- **Deploy** a server from a template in minutes, with sane ports/volumes/env.
- **Monitor** it — status, players, health, version, backups — on one dashboard, with Discord pings only when something actually changes.
- **Update** it safely — check, snapshot + back up first, pull, start, verify, and keep what a rollback needs.
- **Back it up** locally, and optionally to your own rclone remote, and **restore** from either in one click.
- **Stop it when idle and start it again with one tap** — no SSH, no Unraid UI, no detached background loop that won't die.

v1 is Satisfactory-only. The point of v1 is to prove the lifecycle on one existing server, then generalise.

### The problem today

A Satisfactory server on Unraid, shared by a couple of friends, looked after by a shell script run through User Scripts. The script did three things well: Discord join/leave pings (count-only, because the game API exposes player *counts*, not names), hourly save backups keeping 24, and auto-start if down or restart if the game HTTPS API was unresponsive for 6 minutes straight.

Stopping it was the hard part, and is the design driver for this spec: aborting the user script did not kill the detached loop, so it had to be killed by process id before the container would stay stopped.

So deploy is manual Community Apps, monitoring is Discord-only with no dashboard, updating is "restart the container and hope the image pulls the update", and stopping is a manual process hunt. That is the gap.

### Non-goals (v1)

- Not a multi-host orchestrator, not a hosting business, not a panel for strangers. One Unraid box, one admin, a handful of trusted players.
- Not a game-server host in the cloud. The manager runs *on* the Unraid box next to the game containers.
- Not a replacement for Unraid itself, Docker, or Community Apps. It sits on top of Docker and uses them.
- Not a mod manager, not a save editor, not a voice/chat server.
- Not a generic Docker manager. It only manages game servers it knows (v1: Satisfactory). Ordinary containers stay in Unraid / Docker.

### Why existing tools don't fit

- **Pterodactyl** — the capable answer, but heavy: panel + wings + MySQL + Redis, multiple services to run and maintain, built for hosting many customers on many nodes. Overkill for one Unraid box and two players, and not Unraid-native.
- **AMP (CubeCoders)** — capable and game-aware, but paid / licensed. The project is subscription-free first; a paid panel is the wrong default for a public, self-hosted ship.
- **LinuxGSM** — solid CLI game-server scripts, but CLI-only, per-server, no shared dashboard, no Discord start/stop from a phone, no Unraid Docker-native flow. It solves the server, not the lifecycle.
- **Unraid Community Apps** — solves *deploy* (find an image, fill in a template, start it). It does not solve monitoring across games, safe updates with backup + rollback, idle auto-stop, one-tap start for a friend, or cloud backup of saves. That is the gap this manager fills; it should reuse Community Apps images/templates where they exist, not re-implement them.

The fit is therefore: **lightweight, single-container, Unraid-native, a small zero-dependency stack** (see §2). If it needs MySQL/Redis/a second panel, it has failed its own brief.

## 2. Standard shape

Keep the stack small and boring.

- `server.js` + `lib/*`, **zero npm dependencies** — `node:http`, `node:sqlite`, `node:crypto`, `node:child_process`, global `fetch`. No framework, no ORM.
- Install: the published image, `ghcr.io/jakeolson57/game-server-manager`, built from the `Dockerfile` by `.github/workflows/release.yml` on a version tag. Building from source is the alternative.
- Runtime: `node:22-alpine` in a custom `Dockerfile` (see Docker note below), port **8478** (change it if taken). Tailscale sidecar port **8450** (likewise).
- Data: SQLite at `DB_PATH` (default `/data/gameserver.db`) in a pinned named volume `game-server-manager-data`, so server configs, run history, and backup records survive container rebuilds. No data in the repo, no data in `/app`.
- `tailscale-sidecar/` (optional, same pattern as watch-manager): dedicated node, HTTPS to the app port. LAN `:8478` keeps working without it.
- Auto-deploy (source installs only): same watcher pattern as the other services — a `watch.sh` + User Scripts entry polling the repo; changes recreate only this container. Standalone public repo first (not the CommandPost monorepo); monorepo move is a later decision, not v1.
- Secrets live on Unraid only: in `.env`, or in the `0600` secrets file in the data volume for the ones set on the dashboard. Never in chat, never in the repo, never in this spec. `.env.example` lists every variable with an empty value and a comment.
- Dark dashboard UI matching the trackers / watch-manager (one card per server, status dot, expandable history).
- Times: America/Chicago for display/schedules, as in watch-manager (`lib/scheduler.js`). Make the timezone an env var (`TZ`) in the public version — do not hard-code it in a second place.

### Docker access (the one privileged bit)

The manager must start/stop/restart/inspect game containers. v1 does that the same way the babysitter did — by shelling out to the Docker CLI — not by re-implementing the Docker API:

- The manager image is `node:22-alpine` **plus `docker-cli`** (`apk add docker-cli` in the `Dockerfile`). No Docker daemon inside the manager.
- `docker-compose.yml` mounts the host socket: `/var/run/docker.sock:/var/run/docker.sock`. This is privileged by design (see §5). It also mounts the game-data parent read-write only for the paths the manager owns (backups, restores), and the server configs it creates.
- All Docker calls go through one `lib/docker.js` wrapper (`inspect`, `ps`, `start`, `stop`, `restart`, `stats`, `pull`, `images`). It validates container names against `^[a-z0-9][a-z0-9_-]{0,63}$`, rejects anything else, logs the exact command, and never interpolates user input into a shell string — `execFile` with an argv array only.
- `docker stats` is polled at most every 60 s per running server (CPU/RAM on the dashboard). Do not stream it.

### Auth

The local admin password is the login. GitHub is an optional extra for friends.

- **Admin password — DECIDED Dec 23, 2026:** one password, set on the first visit and stored only as a hash (scrypt, in the 0600 secrets file). Setting it also needs a setup code printed in the container log, or an admin already logged in through GitHub. `node server.js --reset-admin-password` plus a restart is the reset step.
- **GitHub OAuth — optional:** an extra login for friends (`GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` / `OAUTH_CALLBACK_URL`). **Every mutation requires login.** Once either login is set up, reads require it too, except `/api/summary`.
- **Allowlist:** `ALLOWED_GITHUB_USERS` — comma-separated GitHub logins that may create an account. Anyone else is turned away after GitHub sends them back. It is checked only the first time someone logs in, so removing a name does not remove an existing account. If the variable is empty and no admin password is set, the first user to log in becomes the admin; every later new login is denied until it is listed. Document this in the README — do not silently allow any GitHub account to start/stop servers.
- **Roles — DECIDED Nov 25, 2026:** three roles. The admin password logs in as Admin; a GitHub account starts as Viewer and an Admin can change it (stored in the DB). v1 has the API for that but no dashboard page. Viewer (read-only): dashboard, status, players, backup list, event history — no mutations. Operator (start/stop): Viewer + Start, Stop, Pause/Resume, Restart, Backup now, Cloud sync now, and Status — no Update, no Restore, no Delete, no settings changes. Admin (modify): Operator + Update (including scheduled updates), Restore, Delete server, change server settings (idle timeout, backup retention, ports, passwords), and manage users/roles. Discord commands follow the same roles: a Discord user mapped to Viewer can run `!status` only; Operator can run `!start` / `!stop` / `!status`; Admin can also run `!restart` — no Update/Restore/Delete via Discord in v1. Every mutation logs who did it (GitHub login or Discord user ID) and when.
- Session: same HMAC-signed cookie as watch-manager, secret persisted next to the DB (`DB_PATH + '.secret'`, mode 0600), 30-day expiry.
- Discord: the webhook is set on the dashboard and kept in the secrets file; `DISCORD_WEBHOOK_URL` in `.env` is a fallback. `DISCORD_DRY_RUN=1` logs payloads instead of POSTing. Quiet-unless-changed, same as watch-manager: green embed on change, red embed on failure-threshold / backup / cloud-sync failure, nothing on no-change. Per-server `discord_mention` optional.

### Settings and compose files

- `.env.example` lists every setting, with an empty value and a comment.
- The compose file for the published image is in the README. `docker-compose.yml` in the repo is for building from source.

The `/mnt/user/appdata` mount (and `/mnt/cache/appdata`, for servers whose data is mounted from there) is what lets the manager back up and restore saves at their real host paths (see §3/§4). Do not widen it. The rclone config mount is `:ro` and is only needed for cloud copies, so it is commented out in the README's file.

### Storage (SQLite)

- `servers`: name PK, game (`satisfactory` in v1), title, enabled, config JSON (image, container, ports, volumes, env, passwords *reference only* — see §5), state (`running` / `stopped` / `paused` / `failed`), `idle_since`, `last_run_at`, `last_ok_at`, `last_state` JSON, `consecutive_failures`.
- `events`: id, server, started/finished_at, kind (`start` / `stop` / `restart` / `update` / `backup` / `cloud_sync` / `restore` / `player_join` / `player_leave` / `health_failed`), status (`ok` / `changed` / `failed`), summary, detail JSON.
- `backups`: id, server, created_at, kind (`hourly` / `daily` / `pre_update` / `pre_restore` / `manual`), local_path, size_bytes, cloud_path (null if not synced), cloud_synced_at, verified_at, checksum.
- Boot seeds `servers` from the DB only — there is no file-based seed in v1. Import (§3) is how an existing server enters the DB.

### API (v1, all mutations login-required)

- `GET /api/servers` — list with status, players, uptime, last backup, version, next idle check.
- `GET /api/servers/:name` — full config (passwords redacted) + recent events.
- `POST /api/servers/:name/start` | `/stop` | `/restart` | `/pause` | `/resume` — manual lifecycle. Pause parks the babysitter in sleep (see §3).
- `POST /api/servers/:name/update` — the §3 update flow. `POST /api/servers/:name/update/check` — version check only, no restart.
- `POST /api/servers/:name/backup` — manual local backup now. `POST /api/servers/:name/cloud-sync` — manual cloud sync now (403/503 if cloud not configured).
- `GET /api/servers/:name/backups` — every backup kept (`?limit=` for fewer), local + cloud, with size, verified state, cloud path.
- `POST /api/servers/:name/restore` `{backup_id, source:"local"|"cloud"}` — §4 restore flow.
- `POST /api/servers/:name/enabled` `{enabled}`. `PATCH /api/servers/:name/settings`. `DELETE /api/servers/:name`.
- `POST /api/servers` — deploy or import. `GET /api/ports/suggest` and `/api/ports/check` — free host ports for the deploy form.
- `PUT /api/settings/discord-webhook`, `POST /api/settings/discord-webhook/test`.
- `GET /api/users`, `POST /api/users/:id/role` — Admin only.
- `POST /api/admin-password/setup`, `POST /api/login`, `POST /api/logout` — the admin password (§2).
- `GET /api/me`, `GET /api/oauth/*` — GitHub OAuth (watch-manager pattern).
- `GET /` — dashboard; `GET /api/servers/:name/events?limit=25` — history.

### Pre-push gate

`bash scripts/check_all.sh` must end `ALL CHECKS PASSED`. It parses every JS and shell file, runs the release guardrails (`scripts/guardrails.js`) and the tests. CI runs the same script on every push and pull request, then builds the image and installs it from the README's compose file (`scripts/smoke_install.sh`). `node server.js --once` (see §3.5) polls once without restarting anything.

## 3. MVP scope — Satisfactory-only

### 3.1 Satisfactory adapter (`lib/games/satisfactory.js`)

One adapter file owns everything Satisfactory-specific. The core (`server.js`, `lib/docker.js`, `lib/backup.js`, `lib/cloud.js`, `lib/discord.js`) never hard-codes a game. v2 adds one adapter per game (§6); nothing else changes shape.

What the adapter must implement (all grounded in `babysitter.sh`):

- **Game API:** HTTPS API on the game port itself — same port number, TCP (the game itself is UDP on that port), self-signed cert — `curl -k` / `rejectUnauthorized: false` for this host only, never globally. Functions: `HealthCheck`, `PasswordlessLogin` (first try; works when no client join password is set), `PasswordLogin` with admin password (fallback, and required for snapshots), `QueryServerState` (player count + `activeSessionName`), `SaveGame` (`{"SaveName":"babysitter-snapshot"}`).
- **Player counts, not names:** the official API exposes counts only. Dashboard and Discord must say "N online", never invent a name. Join/leave logic is exactly the babysitter's: `0 -> N` = join, `N -> 0` = empty, `N -> M>N` = another joined.
- **Save path (image-dependent):** game files under the server's config dir; saves at `.config/Epic/FactoryGame/Saved/SaveGames` for the **ich777** image (under the server's config dir), but at `saved/server` under the config dir for the **robtme/wolveix** image — its `run.sh` symlinks the Unreal save dir to `/config/saved` on every start, so the game writes `<configDir>/saved/server/*.sav`. The adapter picks the layout from the server's image name (`saveDirFor`), it is not hard-coded.
- **Update behaviour:** the `wolveix/satisfactory-server` image checks for game updates on container start (unless `SKIPUPDATE=true`). So a restart *is* an update pull — the update flow in §3.5 must account for that, and must not treat a slow post-update start as a crash.
- **Version:** read from the game API / server state where available; otherwise record the image digest/tag that is running (`docker inspect` image ID) and the last pull time. Do not invent a version number the game does not report.

### 3.2 Import / adopt existing

This is the first-run path for someone who already runs a server:

1. Dashboard → Add server → Import existing container.
2. User picks a running/stopped container from `docker ps -a` (filtered to images matching the Satisfactory template), or types a container name.
3. Manager `docker inspect`s it: image, ports, binds, env. It fills the wizard fields from the inspect output and asks the user to confirm/correct: title, game (fixed `satisfactory` in v1), config dir, save dir, API port, game port, reliable port (derived from the TCP mapping whose container port isn't the game port, or from the `SERVERMESSAGINGPORT` env var — e.g. 8888).
4. On confirm, it writes a `servers` row, takes a first local backup immediately (so there is a known-good restore point before the manager ever restarts it), and starts polling. It does **not** restart, stop, or update the container on import.
5. If the container name is already managed, import is rejected. If inspect fails, the error is shown and nothing is written.

### 3.3 Deploy wizard (new server)

For a server that does not exist yet. All fields have a template default; the user can override.

- **Template:** `satisfactory` — image `wolveix/satisfactory-server` (default; allow override), no join password by default, `SKIPUPDATE=false` by default.
- **Fields:** server title, container name (validated, default `satisfactory-server`), host game port — one port for game + API (auto-assign: `GET /api/ports/suggest` proposes the next free port — checked against every container's `PortBindings`, running or stopped, plus the manager's own servers; a port counts as taken if bound for either protocol), reliable port — TCP reliable messaging, default 8888 (auto-assign: `GET /api/ports/suggest` proposes the next free port from 8888 over the same taken set; the server tells joining players to use this port, so it is mapped 1:1 — host port = container port — and the image is told the number with the `SERVERMESSAGINGPORT` env var; it must differ from the game port), config-dir host path (default `/mnt/user/appdata/<container>` — note many servers live on `/mnt/cache/appdata`, so the wizard must allow that path, not force the default), admin password (optional, empty = PasswordlessLogin only), join password (optional), CPU/memory limits (optional, blank = no limit; kept when an update recreates the container).
- **Validation before create:** container name free, ports free, config dir creatable, image pullable (`docker pull` dry-run / pull now with progress in the UI). On any failure, show the Docker error verbatim and write nothing to the DB. A port conflict names the container holding the port and offers the next free port of the same kind (game or reliable) — the user never has to hunt for a free port. The form also validates live while typing (`GET /api/ports/check` with `?port=` and `?reliable=`): a taken port warns in red naming the holder and disables Deploy until both ports are free.
- **Create:** `docker run -d` (via the `lib/docker.js` wrapper, argv only) with the confirmed ports/volumes/env — the game port published as **both UDP (game) and TCP (API)** to the container's default port 7777 (publishing the game port as TCP-only, or mapping the game to a container port nothing listens on, makes a server nobody can join), and the reliable port published as **TCP 1:1** (host port = container port) with `SERVERMESSAGINGPORT` set to that number (the server advertises this port to joining clients — publishing it under a different host number, or not publishing it at all, makes a player join and then drop with ConnectionTimeout once the client tries the reliable channel; proven Nov 30, 2026 on a test server) — then wait for health (see §3.4) with the start grace, then take a first backup. Record the image digest actually running.
- **Delete server (v1, explicit):** stops the container, then asks separately whether to delete the container *and* whether to delete the game data. Both default to **no**. Deleting data requires typing the server name. This is the one destructive action in v1; it must not be one click.

### 3.4 Dashboard

One card per server (v1: one card, but build the list, not a single-server page):

- Status dot: green running + healthy, amber running but health failing / starting (in grace), red failing / restart loop, gray stopped / paused.
- Players online (count), session name, uptime, CPU/RAM (from `docker stats`, 60 s poll), game version / image tag, last backup (time + size + cloud-synced ✓/—), next idle check, consecutive failures.
- Buttons (login required): Start, Stop, Restart, Update, Backup now, Cloud sync now (hidden/disabled if cloud not configured), Restore (opens backup picker).
- Expandable event history (last 25, same shape as watch-manager run history).
- A "Paused" state is distinct from "Stopped": paused means the manager is *not* babysitting it (no auto-start, no health restarts, no idle checks) until a human starts it again. This is the Nov 22 state, made explicit.

### 3.5 Health checks — the babysitter's conservative thresholds, carried over verbatim

Do not retune these in v1. They are proven in use; retuning is a v2 experiment with data.

- Poll every **60 s**.
- Health = `HealthCheck` returns `"health":"healthy"`. The game API is briefly unavailable while a save is loading — that alone is never a restart.
- **Fail threshold 6:** 6 consecutive failed health checks (6 minutes) before a restart is considered.
- **Restart cooldown 30 min:** never restart more than once per 1800 s.
- **Start grace 10 min:** skip health failures for 600 s after a start/restart, so a game update on start does not trigger a restart loop.
- **Auto-start if down:** if the container is not running and the server is *not* paused and not idle-stopped, `docker start` it, Discord-ping "was down — started it", and set the grace. If `docker start` fails, Discord red-ping "is down and `docker start` failed — needs a human" and do not retry more than once per poll cycle.
- **Player polling:** login each cycle (tokens are short-lived), `QueryServerState`, apply the join/leave/empty logic from §3.1. If login fails, log "API login failed — set admin password if a client join password is configured" and skip player counting that cycle; do not count it as a health failure.
- **Failure counter:** a later success resets `consecutive_failures` silently (same as watch-manager). At the threshold, Discord red embed once per incident, not per poll.
- **Smoke mode:** `node server.js --once` runs a single poll cycle for every enabled server (container check, health, login, backup if due) and exits. It never restarts anything on the first run. This is the babysitter's `--once` contract, kept.

### 3.6 Start / stop / restart from web + Discord

- **Web:** the dashboard buttons above. Every action writes an `events` row with who did it (GitHub login), when, and the result. A start when already running is a no-op with a note; a stop when already stopped is a no-op.
- **Discord — DECIDED Nov 25, 2026: both web AND Discord for start/stop.** A Discord *webhook* cannot receive commands, so v1 adds a Discord bot (bot token in `.env`, new secret, explicitly scoped): allowlisted Discord user IDs mapped to the Roles in §2, commands `!start <server>` / `!stop <server>` for Operator+, `!restart` Admin-only, `!status` for anyone in a channel the bot can read. No Update / Restore / Delete via Discord in v1. Web dashboard remains the full control surface; Discord is the phone-friendly shortcut for start/stop. If the bot token is not configured, Discord falls back to notify-only and web is the only way to start/stop. **Dec 3, 2026:** `!stop` from Discord is a **Pause** (alias `!pause`) — a plain stop leaves babysitting on, so the poller would start the server again within a minute. The bot identifies with the MESSAGE_CONTENT intent (it must also be enabled in the Discord developer portal), without which it never sees command text.
- **Restart:** `docker restart`, then grace + health verification. If health does not recover within grace + fail threshold, Discord red-ping and stop auto-restarting (cooldown applies).

### 3.7 Update flow

The wolveix image updates on start, so "update" is a controlled restart with a safety net — not a blind restart.

1. **Check:** `POST /api/servers/:name/update/check` — `docker pull <image>` (or check the registry tag/digest) and compare the running image digest. Report "update available" / "up to date" / "check failed" with the error. No restart, no backup yet. Dashboard shows the result.
2. **Pre-update backup (mandatory, not optional):** if a player is online, refuse the update unless the user confirms "update anyway". Then, if an admin password is set, request an in-game `SaveGame` snapshot (`babysitter-snapshot`, wait 10 s as in the babysitter), then take a local backup labelled `pre_update` (§4). If the backup fails, abort the update and Discord red-ping.
3. **Pull + restart:** `docker pull`, then `docker restart` if the image is unchanged (the game itself updates via SteamCMD on boot). If the image changed: a manager-deployed container (`config.managed`) is recreated on the new image — stop + start alone keeps the old image — and the old container is kept as `<name>-pre-update` until the new one is healthy; an imported container is restarted and the image update is left to Unraid's Docker page (the manager does not own its template). Set the 10-min grace.
4. **Verify:** poll health through the grace period. On healthy, record the new image digest + version, Discord green "updated to <version>, healthy". On failure after grace + threshold, **roll back**: stop the container, restore the `pre_update` local backup (§4 restore, saves only — the image rollback is `docker pull <previous digest>` + restart with that digest if it is still available locally; if the previous image was pruned, restore saves and restart on the new image and Discord red-ping "rollback to previous image unavailable — saves restored, needs a human"). Never leave the server down silently. **v1 as built (Dec 3, 2026):** rollback is not automatic — on failed verification the manager red-pings with the `pre_update` backup id and, for a recreated container, how to switch back to `<name>-pre-update`; a human restores from the dashboard.
5. **Scheduled updates — DECIDED Dec 23, 2026: off by default, with a per-server option to turn them on** (previously on by default). Schedule: weekly, only when empty (exact day/time is a per-server setting, Admin-only). Rule: only run if the server is empty at the scheduled time; if a player is online, skip that run and log it, do not queue it. Never update while a player is online on a schedule. Manual, the default, means Update runs only from the dashboard (Admin). Turning the schedule on waits for the next slot. Servers added before this change keep the mode they had.

### 3.8 Idle auto-stop and one-tap start

This is the Nov 22 lesson, made into a feature instead of a manual PID kill.

- **Idle definition — DECIDED Nov 25, 2026:** 0 players online continuously for **48 hours** by default (`IDLE_TIMEOUT_HOURS`). The timer resets on any join. This is a per-server setting, modifiable in the UI by an Admin (see Roles in §2) — not hard-coded. Changing it takes effect on the next idle check; it does not retroactively stop/start a server.
- **On idle timeout:** Discord ping "empty for X — stopping to save resources", then `docker stop`, then set the server state to **paused** (babysitter parked in sleep). The manager process itself keeps running — it is a container with PID 1, not a background bash loop. There is no detached loop to kill, no lockfile to clean, no User Scripts schedule to disable. Pausing is a DB flag; resuming is a DB flag + `docker start`.
- **What pauses with it:** auto-start, health restarts, scheduled backups, scheduled updates, cloud sync. What does *not* pause: the dashboard, manual start, manual backup/restore, version check.
- **Started outside the manager (Dec 22, 2026):** if a paused server's container is found running (Unraid's Docker page, a host reboot), the manager un-pauses it, logs it and pings Discord, so it never runs without backups. A start also counts as the week's update, because the game updates when its container boots.
- **One-tap start:** dashboard Start button, or `!start` in Discord. On start: `docker start`, grace, health verify, Discord green "up — N players can join now" (or just "up"). If start fails, Discord red-ping with the Docker error.
- **Manual pause / resume:** a Pause button distinct from Stop. Pause = stop + park. Resume = start + unpark. Stop without pause (v1: the Stop button) stops the container but leaves babysitting on, so the manager will auto-start it on the next poll if it is enabled — the dashboard must label this clearly ("Stop — manager will restart it if it stays down" vs "Pause — stays down until you start it"). This distinction is the whole point; do not collapse the two buttons.

## 4. Backups — local always, cloud copies optional

Local backups are always on. Copies to the cloud are an optional, experimental extra for people who already use rclone: v1 has no sign-in wizard (that comes after v1, §6).

### 4.1 Local backups

Carry over the babysitter's local behaviour, then add the daily tier:

- **What is backed up:** the save directory only — `.config/Epic/FactoryGame/Saved/SaveGames` for ich777 images, `saved/server` under the config dir for robtme/wolveix images (see §3.3 save path) — not the whole game install. Copy with `rsync -a --delete` (babysitter) or the Node equivalent (`cp -r` + manifest — pick one at implementation, document it; do not back up a half-written save).
- **Save first:** stop, pause, restart, update, restore and idle auto-stop ask the game for a fresh save (`SaveGame`, then wait 10 s) when an admin password is set for that server. Best effort: if it fails, that is logged and the operation goes on. Without a password the world relies on the game's autosave. Hourly, daily and manual backups copy the current files and do not ask for a save.
- **Schedule:** hourly local backups (every 3600 s), plus a daily backup at a configured time (default 03:00 America/Chicago — a quiet hour, per-server configurable). Manual "Backup now" any time.
- **Rotation (local):** hourly keep **24**; daily keep **7** (both adjustable per server, in v1 only through the API); manual keep 7; pre-update and pre-restore keep 3 each. Every kind is its own tier, so they never push each other out. Prune oldest first, after a successful new backup.
- **Location — DECIDED Nov 25, 2026: separate folder from the servers.** Local backups live in a central folder, **not** under the server's config dir: `/mnt/user/backups/game-servers/<server>/<kind>-YYYY-MM-DD_HHMM/` (seconds added since Dec 3, 2026: `_HHMMSS`, so two backups in one minute never share a folder), e.g. `/mnt/user/backups/game-servers/satisfactory/daily-2026-11-25_0300/`. This survives a server container / config dir being deleted. Keep the babysitter's `babysitter-YYYY-MM-DD_HHMM` naming only for the imported babysitter's existing backups — do not rename old backups on import, and do not move them automatically.
- **Record:** every backup writes a `backups` row (time, kind, local path, size, checksum). A backup that cannot find the save dir, or whose copy fails, is a failed event + Discord red-ping (fail loudly, never silently), and the partial destination is removed (babysitter behaviour).

### 4.2 Cloud copies — rclone to a remote you already have (optional)

Cloud sync copies finished game-save backups to an rclone remote, ideally an encrypted (`crypt`) one. It reads the host's existing `rclone.conf`, keeps its own path on the remote, and **fails loudly**.

How it works in v1:

- **Transport:** `rclone` binary bundled in the manager image (install in the `Dockerfile`; do not assume it exists on the host). Config is mounted read-only: `/boot/config/rclone/rclone.conf:/config/rclone/rclone.conf:ro` (see §2 compose sketch). The manager never writes to `rclone.conf` and never needs the crypt password as a separate value — rclone reads the obscured password from the existing config, as any other rclone job on the host would.
- **Remote / path:** remote from env (`RCLONE_REMOTE`, default `gdrive-crypt`), path `RCLONE_CLOUD_PATH` (default `game-server-backups`) + `/<server>/<kind>/` + the backup folder name. Example logical path (not a real URL): `gdrive-crypt:game-server-backups/satisfactory/daily/daily-2026-11-25_030000/`.
- **What syncs to cloud:** daily backups, automatically. Pre-update and manual backups when someone presses **Cloud sync now**. Hourly backups stay local-only. This is deliberate: hourly cloud sync of a growing Satisfactory world would burn bandwidth and Drive storage for little restore value. A daily cloud copy is the disaster-recovery copy; an hourly local copy is the "oops I broke my factory" copy.
- **When:** daily cloud sync runs after the daily local backup completes (default ~03:00, after the local daily). Plus on-demand "Cloud sync now" (manual, login required).
- **How:** `rclone copy <local backup dir> <remote>:<path> --checksum` (never `rclone sync` with `--delete` against the cloud, so a local prune never deletes the cloud copy). Record `cloud_path` + `cloud_synced_at` on the `backups` row only after rclone exits 0. On non-zero exit, record a failed `cloud_sync` event, Discord red-ping with the last line of rclone stderr (truncated), and keep the local backup — cloud failure never deletes or blocks a local backup.
- **Retention (cloud) — DECIDED Nov 25, 2026:** keep **30 days** of daily cloud backups per server. Daily cloud sync confirmed. Prune by listing the remote and deleting folders older than the retention, *only* after a successful new cloud sync. Never prune the cloud on a failed sync. Log every cloud delete.
- **Opt-in:** if `CLOUD_SYNC_ENABLED` is empty/false, or `rclone.conf` is not mounted, or the remote does not exist, cloud sync is **disabled** and the dashboard shows "Cloud backup: not configured — local backups only". Local backups work with no cloud configured. The manager must boot and run fully with no cloud. Do not require a Google account to use the manager.

### 4.3 Size / cost / bandwidth

- Satisfactory worlds grow over time; a single save set is not tiny, and 24 hourly + 7 daily local copies is a real disk cost. v1 lists each backup's size but does not add them up or warn about a full disk; Unraid's own disk warnings cover that.
- Cloud: daily-only sync caps the upload to roughly one world-copy per day per server. The copies count against your provider's storage quota. With an rclone `crypt` remote the provider sees only opaque data; with a plain remote the copies are not encrypted.
- Do not sync while a player is online if a backup would stutter the server — local hourly backups already copy the save dir while the server runs (babysitter behaviour). Cloud sync is a copy of an already-finished local backup, so it never touches the live save dir.
- If a world gets very large, the operator can lower the daily retention, or turn cloud copies off for the whole manager. That is a config change, not a code change.

### 4.4 Verification — do not claim a backup works until a restore is tested

- **Checksum:** every local backup records a SHA-256 of its file list and sizes. That catches missing or cut-off files, not a change inside a file of the same size. A restore from the cloud checks the download against it. The manager does not run `rclone check` on cloud copies.
- **In the UI:** the backup list shows size, where each copy is, and "unverified". v1 has no way to mark a backup as tested, so every backup says so. Do not display a green "backed up" badge for an unverified backup.
- **Test-restore drill (documented, not automated in v1):** the README has it — monthly, on a test server, never over the live one: restore one of its own daily backups and confirm the world. A restore only goes back to the server the backup came from, so checking a live server's backup means copying its save files to the test server by hand.
- **Failure alerts:** any backup or cloud-sync failure is a Discord red-ping immediately (fail loudly). A backup job that fails silently is a bug, not a feature.

### 4.5 Restore — one click, from local or cloud

- **Picker:** dashboard → server → Backups → pick a backup row (local and/or cloud). Show kind, time, size, verified state. Cloud-only backups are downloadable; local backups are restorable in place.
- **Flow (both sources):**
  1. Confirm dialog: "Restore <backup> to <server>? The current saves will be replaced. A pre-restore backup of the current saves will be taken first." The pre-restore backup is mandatory and labelled `pre_restore`.
  2. If source is cloud: `rclone copy <remote>:<cloud_path> <temp restore dir> --checksum` and check it against the recorded checksum. If either fails, abort with the current saves untouched and the server as it was.
  3. Stop the server container. Never restore over a running server.
  4. Clear the save dir and copy the backup in (same `rsync -a --delete` semantics as the backup).
  5. Start the container; the poller verifies health after the 10-min grace. If the copy or the start fails, the server is left paused with the pre-restore backup intact — a human decides the next step, the manager does not retry a failed restore automatically.
- **What restore does not do in v1:** it does not restore the whole game install, mods, or container config — saves only. Container config is in the `servers` row and can be re-created from the wizard.

## 5. Security notes

- **Docker socket is privileged.** Whoever controls the manager controls Docker on the host, which is effectively root on Unraid. Treat this as the single most sensitive part of the design:
  - Tailnet-only. Never expose port 8478 to the internet, never put the manager behind a public reverse proxy without auth. The Tailscale sidecar is the intended remote path; LAN is the fallback.
  - A login on every mutation: the admin password, or GitHub OAuth + the `ALLOWED_GITHUB_USERS` allowlist (§2). No anonymous start/stop/update/restore. `scripts/guardrails.js` fails the build if a route skips the check.
  - `docker` calls only via `lib/docker.js`, argv-only `execFile`, validated container names, no shell interpolation, no user input in a shell string.
  - Game adapters run only from trusted admin config (the adapter files shipped in the repo, plus the server config the admin entered). There is no "paste a check script" feature in v1 — that is the watch-manager pattern, deliberately *not* copied here, because a game adapter that runs arbitrary code with Docker-socket access would be a privilege-escalation hole.
- **Secrets only on Unraid** — in `.env`, or in the secrets file described below. Admin password hash, Discord webhook and bot token, GitHub OAuth client/secret, Satisfactory admin password, rclone config (mounted `:ro`). No secret value in the repo, in this spec, in chat, or in a backup (backups contain *saves*, not `.env`). The manager's own DB must not store plaintext passwords — store a reference / flag ("admin password set: yes/no"). Per-server admin passwords are set in the server's Settings form (Admin only) and stored in a `secrets.json` file next to the DB (mode 0600, written atomically, never logged, never returned by any API, deleted with the server); the `SATISFACTORY_ADMIN_PASSWORD` env var remains as the fallback — one password for all servers — and a per-server secret, when set, wins over it. The deploy form's admin password goes to the game container (so the image can claim the server) and is also stored in the per-server secrets file, so the manager can use it right away; changing it later happens in Settings (or the env var fallback).
- **Rclone config:** mounted read-only, used only for the configured remote/path. The manager never lists other remotes, never writes the config, and never logs the config contents. If the crypt password ever needs rotating, that is a host-side rclone operation, not a manager feature.
- **Discord webhook:** a webhook URL is a bearer credential for one channel. Set on the dashboard, it is kept in the secrets file (`.env` is a fallback); never log it, never return it via the API. `DISCORD_DRY_RUN=1` is the safe default for local dev.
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
- **Cloud sign-in wizard:** connect cloud storage from the dashboard instead of bringing an rclone config. Decided Dec 22, 2026: after v1.
- **User management page:** change GitHub users' roles from the dashboard, and remove users. v1 has only the role API (§2).
- **Discord:** still no Update/Restore/Delete.
- **Update channels:** per-server update channel (stable / beta) where the game supports it.
- **Homelab-status / CommandPost integration:** the manager exposes a read-only summary endpoint (`GET /api/summary` — aggregate only, no per-player detail, same pattern as the trackers) so CommandPost can show server status without a login.
- **What stays out of v1 (and stays out of v2 unless there is demand):** mod management, save editing, voice chat, multi-host, public hosting, billing, a mobile app. The manager is a lifecycle tool, not a game host.

## 7. Design decisions

These set the defaults and v1 scope.

1. **Idle timeout — DECIDED Nov 25, 2026:** 48 hours by default, per-server modifiable in the UI by an Admin (see §3.8).
2. **Cloud sync — DECIDED Nov 25, 2026:** daily cloud sync + 30-day retention, optional, through an rclone remote you already have (`RCLONE_REMOTE`, see §4.2). A second remote is v2, not v1.
3. **Roles — DECIDED Nov 25, 2026:** Viewer (read-only) / Operator (start/stop) / Admin (modify) — see Roles in §2. A second player is Operator by default: can start/stop via web (GitHub login) or Discord, but cannot update, restore, delete, or change settings. The owner is Admin.
4. **Discord start/stop — DECIDED Nov 25, 2026:** both web AND Discord. Bot token in `.env`, allowlisted Discord user IDs mapped to Roles (see §3.6). No Update/Restore/Delete via Discord in v1.
5. **Update policy — DECIDED Dec 23, 2026:** scheduled updates off by default, with a per-server option to turn them on (weekly, only when empty; see §3.7). Manual update while a player is online still requires Admin confirmation; scheduled updates never run while online.
6. **Test subject — DECIDED Nov 25, 2026:** v1 is built/tested against a **fresh test Satisfactory container**, not a live server. A live world is never at risk during development. Import of an existing server remains a v1 feature, but it is not the test subject.
7. **Ports:** 8478 (app) and 8450 (Tailscale sidecar) by default.
8. **Backup disk — DECIDED Nov 25, 2026:** central separate folder, **not** under the server config dir: `/mnt/user/backups/game-servers/<server>/` (see §4.1). Survives the server container being deleted.
9. **Login — DECIDED Dec 23, 2026:** a local admin password is the main login; GitHub is an optional extra for friends (see §2).
10. **Install:** the published GHCR image, pinned to a version, is the main path; building from source is the alternative.
11. **Unraid template:** `unraid/game-server-manager.xml`, for the Add Container form and Community Apps. Its data goes in `/mnt/user/appdata/game-server-manager`, as Unraid users expect.
