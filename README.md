# Game Server Manager

One lightweight, self-hosted web app that owns the whole lifecycle of a
game server on one Unraid box, for a small group of friends: deploy it,
watch it, update it with a backup taken first, back it up locally,
restore it from the dashboard — and stop it when nobody is playing, then
start it again with one tap.

v1 is **Satisfactory-only**. The point of v1 is to prove the lifecycle
on one game, then generalise (one adapter per game — Minecraft,
Palworld, Valheim and the rest).

A small stack: `server.js` + `lib/*`, **zero npm dependencies** (Node
built-ins only), **zero telemetry**, SQLite, `node:22-alpine`, one
container, port 8478, optional Tailscale sidecar on 8450.

> **It has access to the Docker socket, which is effectively root on your
> server.** Keep it on your LAN or tailnet, never on the internet. See
> [`SECURITY.md`](SECURITY.md).

## Why this exists

Deploying a game server is easy (Community Apps). The rest is not:
monitoring, updates with a backup taken first, idle auto-stop, one-tap
start for a friend on their phone, and backups of the saves. This manager
does those from one container. Pausing is a database flag, not a
background script you have to track down and kill.

## Quickstart (published image)

> **The published image arrives with the v1.0.0 release.** Until that
> release is listed on the
> [releases page](https://github.com/jakeolson57/game-server-manager/releases),
> use [Build from source](#build-from-source).

You need Unraid with `docker compose` (the **Compose Manager Plus**
plugin from Community Apps adds it) and port `8478` free (change the
first `8478` in `"8478:8478"` below if another service uses it). You do
not need to clone this repo. There is also an
[Unraid template](docs/unraid-template.md) for the **Add Container**
form; it is not in Community Apps yet.

1. Make a folder for the app and save the file below in it as
   `docker-compose.yml`:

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

2. Tell it your Unraid server's LAN IP and your IANA timezone (used for
   03:00 daily backups and optional weekly updates), then start it:

   ```sh
   cat > .env <<'EOF'
   GAME_API_HOST=192.168.1.50
   TZ=America/New_York
   EOF
   # Replace both values with your Unraid LAN IP and IANA timezone (e.g. Europe/London).
   chmod 600 .env
   docker compose up -d
   ```

3. Wait a few seconds for the container to start, then open
   `http://<unraid-lan-ip>:8478`. The first visit asks you to set an
   admin password (at least 8 characters) along with the setup code
   printed in the container log (`docker compose logs game-server-manager`
   or Unraid's Docker tab → `game-server-manager` icon → **Logs**). Until
   then the dashboard is read-only.

4. For Discord notifications, paste a webhook URL into the dashboard's
   **Discord notifications** card and press **Send test message**.

5. Dashboard → Add server → Deploy new server (or Import existing
   container to adopt a server you already run). The wizard validates the
   container name, ports, and config dir before it writes anything, and
   takes a first backup before the manager ever restarts the server. For
   friends joining Satisfactory 1.1+ from outside your LAN, forward the
   game/API port (`7777` TCP+UDP by default) and reliable messaging port
   (`8888` TCP) — never forward port `8478`.

[`UNRAID.md`](UNRAID.md) covers the optional parts: Discord bot, GitHub
login, cloud copies and the Tailscale sidecar. To check an install step
by step, follow the
[fresh-install checklist](docs/fresh-install-checklist.md).

### Updating

The snippet pins one version so nothing changes until you choose. To
update, change the version in the `image:` line to the one on the
[releases page](https://github.com/jakeolson57/game-server-manager/releases),
then run:

```sh
docker compose pull && docker compose up -d
```

Your servers, users and settings stay in the data volume.

The newest release is also rebuilt each week if something it is built on
(Alpine, Node, rclone, the Docker client) has an update. The app itself
doesn't change, and neither does the version number. The same command
fetches it.

**Back up GSM's own appdata and roll back by tag:** Game server backups
store only world saves. Back up GSM's own `.env` and `/data` directory
(`gameserver.db`, `secrets.json`, and `gameserver.db.secret` — stored in
the `game-server-manager-data` Docker volume for Compose, or
`/mnt/user/appdata/game-server-manager` for the Unraid template) before
upgrading. Losing `gameserver.db.secret` signs users out but does not
encrypt or lose the database. To roll back GSM itself, change the image
tag back to the previous release (e.g. `1.0.0`) in `docker-compose.yml`
or the Unraid template's Repository field, then recreate the container.

**Unraid template defaults:** The Unraid template defaults to
`/mnt/user/appdata/game-server-manager` so it works without assuming a
pool named `cache` (set your `appdata` share to use cache or point App
data at `/mnt/cache/appdata/game-server-manager` if you prefer
cache-backed appdata). The container runs as `root` for
`/var/run/docker.sock` access and mode `0600` secret files; save
restores preserve the existing save directory's ownership.

## Build from source

The alternative, for development or to run unreleased changes:

1. Clone the repo and create `.env`:

   ```sh
   git clone https://github.com/jakeolson57/game-server-manager.git
   cd game-server-manager
   cp .env.example .env
   nano .env   # set GAME_API_HOST to your Unraid LAN IP and TZ to your timezone
   chmod 600 .env
   ```

2. **Before starting it**, edit the repo's `docker-compose.yml` and
   delete any optional mounts you do not have (otherwise Docker creates
   empty directories on your host):

   - `/boot/config/rclone/rclone.conf` — only for cloud copies (or change
     the left side to your own rclone config path).
   - `/mnt/cache/appdata` — only if you have a pool named `cache`.

3. Build and start the container:

   ```sh
   docker compose up -d
   ```

Local dev (no Docker socket, no cloud):

```sh
cp .env.example .env
DISCORD_DRY_RUN=1 node server.js   # serves :8478 and prints the setup code
```

## Roles

Changes always require login: the admin password, or GitHub for friends.
Once either is set up, the dashboard needs a login to read too;
`/api/summary` (totals and server status) stays public.

**Admin password.** Set on the first visit with the setup code from the
container log, and stored only as a hash. It logs in as `admin`. After
five wrong guesses, logins from that address wait a minute.

**Forgot it?** Open the container's console (Unraid: Docker tab → the
container's icon → Console) and run:

```sh
node server.js --reset-admin-password
```

Then restart the container. That signs everyone out and prints a new
setup code in the log. Servers, backups and users are kept.

**GitHub login (optional)** gives friends their own accounts
([`UNRAID.md`](UNRAID.md), "Optional extras"). Once the admin password
is set, only logins listed in `ALLOWED_GITHUB_USERS` can join, as Viewers
until an admin changes their role.

| Role | Who | Can do |
| --- | --- | --- |
| **Viewer** | Anyone allowed in | Dashboard, status, players, backup list, event history — read-only |
| **Operator** | Trusted players (e.g. a co-op partner) | Viewer + Start, Stop, Pause/Resume, Restart, Backup now, Cloud sync now, Status |
| **Admin** | You | Operator + Update (incl. scheduled updates), Restore, Delete server, change server settings (idle timeout, update mode, admin password), manage users/roles |

The admin password always logs in as Admin. GitHub accounts get their
role from an Admin, and it is stored in the database. **v1 has no page
for changing roles.** Until it does, log in to the dashboard as Admin,
open the browser's console (F12), and run these with your friend's `id`:

```js
await (await fetch('/api/users')).json()   // lists every account and its id
await (await fetch('/api/users/2/role', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ role: 'operator' }),   // viewer, operator or admin
})).json()
```

`ALLOWED_GITHUB_USERS` in `.env` decides who can join, and is checked
only the first time someone logs in. Taking a name off the list later
does not remove their account: set its role to `viewer` to stop them
changing anything. If the list is empty and no admin password is set, the
first GitHub user to log in becomes the admin, so set the password first.
Every change to a server logs who did it and when.

Discord commands follow the same roles (see below).

## Discord bot setup

A Discord *webhook* can only send notifications — it cannot receive
commands. Start/stop from Discord needs a bot:

1. Discord Developer Portal → New Application → Bot → Reset Token →
   copy the token into `.env` as `DISCORD_BOT_TOKEN` (never into chat
   or the repo).
2. Invite the bot to your server (OAuth2 → URL Generator → scope
   `bot`, permissions: Send Messages, Read Message History).
3. Enable **Message Content Intent** (Bot → Privileged Gateway Intents)
   so the bot can read `!` commands.
4. In `.env`, list the Discord user IDs allowed to use it
   (right-click a user → Copy User ID, with Developer Mode on):
   `DISCORD_OPERATORS` for start/stop, `DISCORD_ADMINS` for restart.
   Anyone not listed can still run `!status` (and `!help`); other
   commands are refused. Only invite the bot to channels where that is
   fine.

Commands (in any channel the bot can read):

| Command | Who | What it does |
| --- | --- | --- |
| `!status` | Anyone in the channel | Players online, uptime, last backup |
| `!start <server>` | Operator+ | Start the server |
| `!stop <server>` (or `!pause`) | Operator+ | Stop the server and pause it — it stays down until someone starts it (from Discord this is always a Pause; a plain Stop would be auto-started again within a minute) |
| `!restart <server>` | Admin only | Restart the server |

**No Update, Restore, or Delete via Discord in v1** — those stay on
the web dashboard, behind the Admin role. If `DISCORD_BOT_TOKEN` is
empty, Discord falls back to notify-only and the web dashboard is the
only way to start/stop.

Notifications go to a Discord webhook. Set it in the dashboard's
**Discord notifications** card (admins only): paste the URL from Server
Settings → Integrations → Webhooks, save, and use **Send test message**.
The URL is kept in the `0600` secrets file next to the database, never
in the DB and never shown again. `DISCORD_WEBHOOK_URL` in `.env` still
works as a fallback; a webhook saved in the dashboard overrides it.
Notifications are quiet-unless-changed:
a green embed when something changes, a red embed on a failure
threshold / backup / cloud-sync failure, nothing on no-change.

### Stop vs Pause — the distinction that matters

- **Stop** stops the container but leaves babysitting on: if the server
  is enabled, the manager will auto-start it on the next poll. The
  dashboard labels this clearly.
- **Pause** stops the container *and* parks the babysitter (no
  auto-start, no health restarts, no idle checks, no scheduled backups
  or updates) until a human starts it again. This is the "nobody is
  playing" state — a database flag, not a background loop to kill.
- **Editing Satisfactory `.ini` files:** Only edit Satisfactory `.ini`
  configuration files while the server is **paused** (stopped). The
  dedicated server overwrites `.ini` changes made while it is running
  when it shuts down.

### Idle auto-stop

Default: **48 hours** with 0 players online, then the manager pings
Discord ("empty for 48h — stopping to save resources"), stops the
container, and sets it to Paused. The timer resets on any join.
`IDLE_TIMEOUT_HOURS` in `.env` sets the default; an Admin can change it
per server in the UI. Scheduled updates never run while a player is
online (they skip that run and log it).

## Backups

**Local (always on):** hourly backups of the *save directory only*
(never the whole game install), keep 24; daily backup at 03:00,
keep 7. v1 has no dashboard field for either number. Every other kind is
its own tier, so they never push each other out: manual keep 7,
pre-update keep 3, pre-restore keep 3. A pruned backup's database row
is removed with it, so the backup list only shows backups that exist.
Location is a central folder, separate from any server config dir, so
backups survive a server being deleted:

```
/mnt/user/backups/game-servers/<server>/<kind>-YYYY-MM-DD_HHMMSS/
```

(Backups made before Dec 2026 are named `..._HHMM`; both are read.)

Every backup records a checksum and a database row. A failed backup is
a Discord red ping immediately — a backup job that fails silently is a
bug. A failed scheduled backup is retried an hour later, not every
poll, so a broken disk pings once an hour rather than once a minute.

Scheduled and manual backups copy the save files as they are on disk, so
they are as fresh as the game's last autosave. Before a stop, restart,
update or restore, the manager asks the game to save first, if that
server's admin password is set.

**Cloud copies (optional, advanced, experimental):** for people who
already use rclone. You bring your own configured remote; v1 has no
sign-in wizard. Daily backups are copied automatically. Pre-update and
manual backups are copied when you press **Cloud sync now**. Hourly
backups stay local-only, deliberately, to cap bandwidth and storage.
After the daily local backup completes, the manager runs
`rclone copy --checksum` to your configured remote (set `RCLONE_REMOTE`
to your remote name; if unset, it falls back to `gdrive-crypt`, path
`game-server-backups/<server>/<kind>/`). The
manager does not run `rclone check` on the result. Cloud retention is **30 days** of daily backups per
server, pruned only after a successful new sync — never on a failed
sync, and never with `rclone sync --delete`, so a local prune can never
delete the cloud copy. Set `CLOUD_SYNC_ENABLED=1`, `RCLONE_REMOTE=<your remote name>`,
and mount your existing rclone config read-only (for example
`/boot/config/plugins/rclone/.rclone.conf` with the Unraid rclone
plugin, or `/boot/config/rclone/rclone.conf`). With no cloud
configured the dashboard says so and local backups work fine. The copy
is encrypted only if that remote is an rclone `crypt` remote. If your
remote uses Google Drive, avoid rclone's default shared client ID (which
is rate-limited across all rclone users) and configure your own personal
Google Drive OAuth client ID in `rclone.conf` for reliability.

**Updates:** both supported images update the game itself (SteamCMD)
every time the container starts, so "update" is a controlled restart
with a safety net: refuse while a player is online unless an Admin
confirms, take a mandatory `pre_update` backup (snapshot first if
possible), `docker pull` the image, then:

- **Image unchanged:** `docker restart` — the game updates on boot.
- **New image, server deployed by the manager:** the container is
  *recreated* on the new image (a restart alone would keep running the
  old image) with the same ports, mounts, env, restart policy,
  network and CPU/memory limits. The old container is kept, stopped, as
  `<name>-pre-update` and removed once the new one is healthy.
- **New image, imported container:** the manager does not own that
  container's Unraid template, so it restarts it (game files update)
  and tells you to apply the image update from Unraid's Docker page.

Health is then verified through the 10-minute start grace. Rollback is
not automatic: on failure the manager red-pings with the `pre_update`
backup id and, if the container was recreated, how to switch back to
`<name>-pre-update`. [Undo a failed update](#undo-a-failed-update) has
the steps. "Check for
update" compares the running container's image with what the image
name points to after a pull. Weekly updates are off by default. Set
a server's update mode to **scheduled** to run them (only when empty).

## Restore a backup

On the server's card, press **Restore**, pick a backup and confirm
(Admin only). A backup can only go back to the server it came from.

1. The current saves are backed up first, as a `pre_restore` backup.
2. A cloud copy is downloaded and checked. If that fails, nothing changes.
3. The server stops, the backup replaces its saves, and it starts again.

If the copy or the start fails, the server is left paused and the
`pre_restore` backup is kept. The manager never retries a failed restore
by itself.

**Mods.** Backups hold saves only, so a restore leaves the server's mods
as they are. The game does update itself on every start, though, and a
mod may then need an update of its own before anyone can join. Your game
also refuses to join a server that lacks one of your mods.

The list has every backup that is kept, newest first. Hourly ones come
first on a server that has been running all day; scroll down for daily
and `pre_update` backups.

## Undo a failed update

After an update, the manager waits for the server to become healthy. If
it doesn't (about 16 minutes), Discord gets a message with the number of
the `pre_update` backup and, if there is one, the name of the old
container.

1. On the server's card, press **Pause**, so the manager leaves it alone.
2. Only if the message names an old container (`<name>-pre-update`), put
   it back. In the Unraid terminal, with your container's name:

   ```sh
   docker rm <name>
   docker rename <name>-pre-update <name>
   ```

3. Press **Restore** and pick the `pre_update` backup. That also starts
   the server.
4. Join and check that it is the right world.

This brings back the old image and your saves, not the old version of the
game: the game updates itself each time its container starts. If a new
game version is the problem, keep the server paused until it is fixed.

If the new container turns out to be fine after all, remove the old one
with `docker rm <name>-pre-update`. The next image update is refused
while it is still there.

### Practise it

Do this once on a test server, before you need it. The script moves the
server onto a copy of its image, waits for you to press **Update**, then
cuts the new container off the network so that the update fails. It only
runs on a container with `test` in its name that the dashboard deployed.

1. Join the test server, build something you will recognise, and save.
2. In the Unraid terminal, from a copy of this repo:

   ```sh
   bash scripts/rollback_drill.sh satisfactory-test
   ```

3. When it says READY and the card is healthy, press **Update**. The
   script says when the update is broken.
4. Wait about 16 minutes for the message that the update failed.
5. Recover with the steps above, step 2 included. Join and check the
   world, then write down the date.
6. Press **Update** once more, to move the server back to the normal
   image. When it is healthy, delete the copy:

   ```sh
   docker image rm gsm-rollback-drill:old gsm-rollback-drill:base
   ```

## Test-restore drill

**Do not trust a backup you have never restored from.** The dashboard
labels every backup "unverified": v1 has no way to mark one as tested.

Do this on a test server ([`UNRAID.md`](UNRAID.md#try-it-on-a-test-server-first)),
never on the one you play on. Repeat it monthly.

**Does restoring work?**

1. Let the test server run past 03:00, so it has a daily backup.
2. Join it and build something you will recognise. Save.
3. Restore the daily backup. When the card says it is healthy, join: what
   you built is gone, and the rest of the world is right.
4. Write down the date.

**Is your real server's backup good?** The dashboard can't restore it to
another server, so copy the save files over by hand. This only reads the
backup; your real server keeps running.

1. Pause the test server on the dashboard.
2. In the Unraid terminal, with your own server and backup names:

   ```sh
   backup=/mnt/user/backups/game-servers/<server>/<daily-backup>
   saves=/mnt/user/appdata/satisfactory-test/saved/server
   find "$backup" -name '*.sav' -exec cp {} "$saves/" \;
   chown --reference="$saves" "$saves"/*.sav
   ```

   `saves` is right for a test server deployed from the dashboard that
   has a world already.
3. Start the test server and join it. If it opens its old world, load the
   copied save from the game's Server Manager.
4. Check that it is the right world, then write down the date.

## Security warning

[`SECURITY.md`](SECURITY.md) has the full picture, and how to report a
vulnerability privately.

**The Docker socket is privileged.** Whoever controls this app controls
Docker on the host, which is effectively root on Unraid.

- **Tailnet-only.** Never expose port 8478 to the internet, never put
  the manager behind a public reverse proxy without auth. The
  Tailscale sidecar is the intended remote path; LAN is the fallback.
- A login on every change: the admin password, or a GitHub account you
  allowed. No anonymous start/stop/update/restore.
- Over plain HTTP on the LAN the password travels unencrypted. Use the
  Tailscale HTTPS address where that matters.
- Docker is called only through one wrapper (`lib/docker.js`),
  `execFile` with an argv array, validated container names, no shell
  interpolation, no user input in a shell string.
- The dashboard's admin password is kept only as a hash, in the `0600`
  secrets file in the data volume.
- Secrets live on Unraid only, in `.env` or the data volume's `0600`
  secrets file: Discord webhook and bot token, GitHub OAuth client/secret, Satisfactory admin password,
  rclone config (mounted `:ro`). No secret value in the repo, in chat,
  or in a backup — backups contain *saves*, not `.env`. The database
  stores only a flag ("admin password set: yes/no"), never the
  password. Game passwords are redacted in the dashboard and API
  (`set: true/false`, never the value).

## Deploy

See [`UNRAID.md`](UNRAID.md) — install, `.env`, sidecar, and the
fresh-test-container flow. Auto-deploy (source installs only): `watch.sh`
(User Scripts, every 5 min) rebuilds only this container when app
files change on `main`.

## Tested Compatibility Matrix

| Component | Tested version / notes |
| --- | --- |
| Unraid OS | *Pending pre-release Unraid rehearsal* |
| Docker Engine | *Pending pre-release Unraid rehearsal* |
| Host architecture | x86-64 only (no ARM image in v1) |
| Satisfactory images | `wolveix/satisfactory-server`, `ich777/steamcmd` (Satisfactory) |
| Manager runtime | `node:22-alpine` (bundled inside container, zero npm dependencies) |

## License

MIT — see `LICENSE`.

## Links

- [`CHANGELOG.md`](CHANGELOG.md) — release history and notable changes.
- [`SUPPORT.md`](SUPPORT.md) — where to get help, diagnostics, and supported install paths.
- [`CONTRIBUTING.md`](CONTRIBUTING.md) — local setup, checks, PR workflow, and AI policy.
- [`SECURITY.md`](SECURITY.md) — security model and private reporting.
- [`docs/fresh-install-checklist.md`](docs/fresh-install-checklist.md) —
  from this README to a running dashboard, one check at a time.
- `bash scripts/check_all.sh` — every check, in one command. CI runs it on
  each push and pull request, then builds the image and installs it from
  the Quickstart above.
- [`UNRAID.md`](UNRAID.md) — Unraid install, test, and import steps.
- [`docs/unraid-template.md`](docs/unraid-template.md) — installing from,
  testing and submitting the Unraid template.
- [`docs/releases/`](docs/releases/) — release notes.
- [`tailscale-sidecar/README.md`](tailscale-sidecar/README.md) — sidecar setup.
