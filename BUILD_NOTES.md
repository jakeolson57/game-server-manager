# Game Server Manager — build notes (MVP, Satisfactory-first)

Built Nov 25, 2026, from `SPEC.md`. **Local build only.** Nothing was
pushed to GitHub, no repo was created, nothing was deployed to Unraid, and
no live container (including `Satisfactory_Jake`) was touched or run
against. All tests below ran locally in this VM, with a temp DB in `/tmp`
(deleted after) and fake save data under `/tmp` (deleted after).

## What was built

| File | Lines | What it does |
|---|---|---|
| `server.js` | 1777 | HTTP server + API + scheduler + update/restore flows. Node 22, zero npm deps. |
| `lib/store.js` | 308 | SQLite: servers, events, backups, users (roles). |
| `lib/auth.js` | 103 | HMAC session cookies, role ranks, `canPerform` matrix. |
| `lib/scheduler.js` | 151 | America/Chicago (env `TZ`) schedule math + idle-due helper. |
| `lib/docker.js` | 236 | The only Docker access. argv-only `execFile`, validated names, never a shell. |
| `lib/games/satisfactory.js` | 205 | Satisfactory HTTPS API (self-signed, host-only), login, player counts only, snapshot, save path. Thresholds verbatim: poll 60s, fail 6, grace 600s, cooldown 1800s. |
| `lib/backup.js` | 198 | Local backups to central `/mnt/user/backups/game-servers/<server>/`, manifest checksum, rotation hourly 24 / daily 7. |
| `lib/cloud.js` | 223 | rclone cloud sync (`copy --checksum`, never `sync --delete`), verify, 30-day prune gated on a successful sync. |
| `lib/discord.js` | 85 | Webhook embeds (watch-manager style), dry-run mode. |
| `lib/discord-bot.js` | 336 | Discord gateway bot: `!start` / `!stop` / `!status`, Admin-only `!restart`. No update/restore/delete via Discord. No token = notify-only, no crash. |
| `public/index.html` | 136 | Single-page dashboard shell. |
| `public/app.js` | 787 | Vanilla JS, no framework/CDN. Role-gated buttons, Pause vs Stop labelled distinctly, restore/delete dialogs. |
| `public/style.css` | 153 | Dark theme, watch-manager palette. |
| `Dockerfile` | 35 | `node:22-alpine` + `docker-cli` + `rclone` + `rsync`. |
| `docker-compose.yml` | 53 | App :8478, Docker socket, appdata/cache mounts, backups mount, rclone.conf `:ro`, pinned volume. |
| `.env.example` | — | Every variable, empty values only. |
| `.gitignore` | — | `.env`, `*.db`, `*.secret`, `node_modules/`, `backups/`. |
| `tailscale-sidecar/` | — | Sidecar compose + `serve.json` (8450 → 8478) + README (`.env` goes next to the compose file). |
| `watch.sh` | — | Standalone-repo auto-deploy watcher (rebuilds only on code changes). |
| `README.md` | 231 | Public quickstart, roles, Discord bot setup, backups/cloud, test-restore drill, Docker-socket warning. |
| `UNRAID.md` | 130 | Jake's deploy steps, fresh-test-container flow. |

Decided spec implemented: ports 8478/8450; roles Viewer / Operator /
Admin with GitHub OAuth + `ALLOWED_GITHUB_USERS` (first login becomes
admin if empty); idle auto-stop 48h default, per-server modifiable by
Admin, Paused distinct from Stopped; scheduled updates ON by default
(weekly, only when empty), per-server Manual option; backups local
hourly 24 + daily 7, cloud daily + 30 days via rclone `gdrive-crypt`;
one-click restore with mandatory pre-restore backup, stop-first,
health verification after; start/stop via web AND Discord bot.

## Smoke tests — all run locally, Nov 25, 2026

- `node --check` on all 11 JS files: **pass**.
- HTML balance (`public/index.html`): div 9/9, section 1/1, button 10/10,
  dialog 2/2, form 4/4, label 18/18 — **no errors**. Zero `innerHTML`
  uses in `app.js` (one mention is a code comment). No U+FFFD mojibake.
- No secrets in shipped files: grep for webhook URLs, tokens, keys,
  and `forest-bortle` finds nothing outside `SPEC.md` (which is the
  internal blueprint — see below, do not ship it verbatim).
- Compose files parse as valid YAML; `serve.json` parses as JSON;
  `watch.sh` passes `bash -n`.
- Boot test (`DISCORD_DRY_RUN=1 PORT=8479 DB_PATH=/tmp/gsm-verify.db`):
  `GET /` 200 with title "Game Server Manager"; `GET /api/servers`
  `{"servers":[]}`; `GET /api/config`
  `{"cloud_configured":false,"cloud_sync_enabled":false,"discord_webhook_configured":false,"discord_bot_configured":false,"oauth_enabled":false}`;
  `GET /api/summary` totals zeroed; `GET /api/oauth/config`
  `{"enabled":false}`; unauthenticated `POST …/start` → 401
  `{"error":"Not logged in"}`. Bot logs "no token — notify-only mode".
- `--once` test (seeded server `test-fresh`, fake save dir, Docker
  absent in this VM): **exit 0**, logs
  `test-fresh: {"status":"docker-unavailable","error":"docker not available"}`,
  records `last_run_at`, takes no action, never restarts/stops/starts.
- Backup integration test (same seeded server, fake saves):
  `doLocalBackup` copied 2 files byte-identical to
  `/tmp/gsm-backups/test-fresh/manual-2026-11-25_2153`, size 24 bytes,
  checksum `e1bb0b8e…90daa2a`, DB row written, `backupDiskUsage` 24 bytes.
  Earlier module tests (by the backup agent): prune kept exactly 24
  hourly / 7 daily-tier; cloud correctly reported "not configured"
  with no rclone here; Discord dry-run embeds green `0x2ecc71` /
  red `0xe74c3c`.
- Live Unraid was **not** tested against — see "What remains". Docker
  behaviour on Unraid (pull/start/stop/health against a real
  Satisfactory container) is unverified until the fresh-container test.

## Integration fixes made during verification

These were real bugs found when the four pieces were joined, fixed
here before reporting:

1. **UI never sent `name` on create.** `POST /api/servers` required
   `body.name`, the dashboard sent only `container`/`container_name`,
   so Import and Deploy would both 400. Fixed server-side:
   `handleCreateServer` now derives the lowercase server slug from
   `body.name || body.container_name || body.container`, and the UI
   now also sends `name` explicitly. The deploy form's
   `idle_timeout_hours` / `update_mode` were also ignored server-side;
   they are now honoured (validated, defaults 48h / `scheduled`).
2. **Lowercase-only container regex rejected `Satisfactory_Jake`.**
   Docker container names may be mixed-case. Widened
   `lib/docker.js` `CONTAINER_RE` and the UI's `CONTAINER_RE` to
   `/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/`. The manager's server slug
   stays lowercase; the Docker container name is separate.
3. **No endpoint exposed cloud configuration.** Added
   `GET /api/config` (no secrets: booleans only) and the UI now fetches
   it on load to hide Cloud sync up front instead of only after a
   403/503.
4. **Empty-password login attempt.** `satisfactory.js` tried
   `PasswordLogin` with `''` after PasswordlessLogin failed, even with
   no admin password set. Now it returns the "set admin password"
   error without calling, matching the babysitter.
5. **Cloud prune gating was caller-only.** `pruneCloud` now hard-refuses
   unless called with `{afterSync: true}` — the only caller
   (`server.js`, after a successful sync) already passes that.

## Spec deviations (deliberate, do not silently "fix" later)

- **No automatic rollback on failed update verification** (SPEC §3.7
  step 4). The poller verifies a pending update once healthy (green
  ping); on failure past grace+threshold it red-pings with the
  pre-update backup id and leaves the server down for a human to
  restore. Auto-restoring saves + pulling a previous image digest
  unattended was judged too destructive for v1. The pre-update backup
  is mandatory and retained, so the one-click restore is the rollback.
- **Backup checksum is a manifest/size hash**, not a full-file content
  hash: SHA-256 over sorted `relativePath:size` lines. Content-level
  verification is `rclone check` on cloud sync. Documented in
  `lib/backup.js`.
- **Restore lives in `server.js`, not `lib/backup.js`.**
  `backup.js` has no restore primitive and `cloud.js` has no download,
  so `server.js` implements restore (pre-restore backup, stop, copy
  or `rclone copy --checksum`, checksum verify, start, poller
  verification). Works, just not where the spec sketched it.
- **Dockerfile adds `rsync`.** SPEC §4.1 defines backup/restore in
  `rsync -a --delete` semantics, so the binary is in the image. The
  Node implementation uses `fs.cp`; rsync is present for parity and
  for manual recovery on the box.
- **`.env.example` values are empty**, including PORT/DB_PATH/TZ
  (defaults live in comments and in compose), per the no-secrets rule.
- **`SPEC.md` is not shippable verbatim.** It contains Jake-specific
  details (LAN IP, `Satisfactory_Jake`, live port survey, PID 12497
  history). It is the internal blueprint. The public ship doc is
  `README.md`; scrub or omit `SPEC.md` from the public repo, or keep
  it as an internal-only file.

## What remains (Jake's steps — not done here)

1. **Create the repo** (Muse cannot create repos): new public repo
   `jakeolson57/game-server-manager` (name is a suggestion — his
   call), then push this directory to `main`. Add a `LICENSE` file
   (MIT, as noted in README) before or with the first push.
2. **On Unraid:** `cd /mnt/user/appdata && git clone … game-server-manager`,
   `cp .env.example .env`, fill in `DISCORD_WEBHOOK_URL`,
   GitHub OAuth app (callback
   `https://game-server-manager.<your-tailnet>.ts.net:8450/api/oauth/callback`),
   `ALLOWED_GITHUB_USERS` (his login first), Discord bot token +
   `DISCORD_OPERATORS`/`DISCORD_ADMINS` if using Discord start/stop,
   `RCLONE_CONFIG` path if using cloud sync. Then
   `docker compose up -d`, sidecar, and the `watch.sh` User Scripts
   entry (see `UNRAID.md`).
3. **Fresh test container first** (decided Nov 25): deploy a new
   Satisfactory server from the wizard — do NOT import
   `Satisfactory_Jake` until the fresh container has been started,
   stopped, updated, backed up, cloud-synced, restored, and idle-stopped
   cleanly. That live test is the one thing this local build could not
   prove: Docker pull/start/stop/health against a real game server,
   and the Discord bot gateway in production.
4. **Discord bot:** create the bot in the Discord developer portal,
   invite it to the server, set the token + allowlisted user IDs.
   Without it, the manager is notify-only + web-only start/stop.
5. **First live checks:** dashboard loads over Tailscale, a Viewer
   cannot mutate, an Operator can start/stop but not update/restore,
   a scheduled update is skipped while a player is online, and the
   monthly test-restore drill (README) is run once against the test
   container before trusting any backup badge.

## Fix — port suggestion + game-port UDP (Nov 28, 2026, evening)

Jake deployed the manager and hit the Add-server form's hardcoded
defaults (7779/7777 — the live server's own ports). 7780 and 7778 were
already taken by other containers, and the form had no way to tell him
that before submit. Two real bugs, both in the deploy path:

1. **No verified-free ports.** The form shipped hardcoded defaults and
   the server only checked `docker ps` `Ports` strings at submit — which
   are empty for stopped containers, so a stopped container's reserved
   ports were invisible. The 409 was a bare "already in use" with no
   holder and no alternative.
2. **Game port published as TCP.** `runCreate` mapped every port as
   `-p host:container` (Docker defaults to TCP). Satisfactory game
   traffic is UDP, so a "successful" deploy would have produced a server
   nobody could join.

Fix (this commit):

- `lib/docker.js`: new `usedHostPorts()` — one `docker ps -aq` + one
  `docker inspect` over all ids, reads `HostConfig.PortBindings`, so the
  taken-set covers running AND stopped containers and names the holder.
  New `nextFreePort(used, from)` helper. `runCreate` accepts
  `proto: 'udp' | 'tcp'` per port and emits `-p host:container/proto`.
- `server.js`: new `GET /api/ports/suggest` (next free game + API pair,
  scanned up from 7779/7777 over the taken-set plus the manager's own
  servers; falls back to the defaults with `docker_available: false`
  when Docker can't be read). Deploy publishes game as UDP, API as TCP,
  checks `usedHostPorts()` on submit, and a 409 now reads e.g.
  "Host port 7780 is already in use by container X. Next free ports on
  this host: game 7781, API 7782." `parseInspectPorts` records proto.
- `public/app.js` + `index.html`: the Deploy tab fetches the suggestion
  when opened and fills the fields (only when they still hold the
  defaults — never overwrites user input), with a note that the ports
  were checked against every container. On a 409 it re-fetches, fills
  the next free pair, and tells the user to try again.
- `SPEC.md` §3.3 updated (local only, not shipped): the suggest
  mechanism and the UDP rule are now in the blueprint.

Tests (Nov 28): fake-docker test — `usedHostPorts` finds all four
ports including a stopped container's 7780/7778 (the old check would
have missed them); suggestion game 7781 / API 7782; `runCreate` argv
`-p 7781:7779/udp -p 7782:7777/tcp`. Boot test — suggest falls back to
7779/7777 with `docker_available: false` when Docker is absent, no
crash. `node --check` on all JS files passes; HTML balanced.

## Follow-up — live port check while typing (Nov 28, 2026, evening)

Jake asked for the port fields to warn while typing, not just fail at
submit. Added `GET /api/ports/check?game=X&api=Y`: reports each port
free/taken with the holding container's name (same taken-set as
suggest, including stopped containers and the manager's own servers),
flags game == API, and reports `docker_available: false` with
everything free when Docker can't be read so the form is never blocked
by an unreadable check. The dashboard calls it debounced (300 ms) on
every keystroke in either port field: a taken port shows a red warning
naming the holder and disables the Deploy button until both ports are
free. The submit-time check stays as the backstop for races.

Tests (Nov 28): boot test with no Docker — check reports free,
`docker_available: false`; equal ports still flagged. Fake-docker
boot test — 7780/7778 correctly reported taken by `stopped-other`,
7781/7782 free, suggest 7781/7782. `node --check` passes.

## Follow-up — no-cache static assets (Nov 28, 2026, evening)

Jake reported the live port check "isn't working automatically" after
rebuilding with it. Diagnosis: the server was fully up to date —
`/api/ports/check` answered live on Unraid and correctly reported
7778 taken by `Satisfactory_Brady` (a stopped container; the earlier
7780/7778 suggestion was wrong because 7778 is Brady's, not free) and
`/api/ports/suggest` returned 7780/7781 — but the browser served a
cached copy of the old `app.js`, which has no live-check code at all.
`curl .../app.js | grep -c checkPortsLive` returned 5 on the server,
proving the new JS was deployed; only the browser's copy was stale.
Fix: `serveStatic` in `server.js` now sends `Cache-Control: no-store`
on every static file, so after any redeploy the browser fetches the
new dashboard JS instead of trusting its cache. Correct test ports
are game 7780 / API 7781 (suggest-verified, not 7778).

## Follow-up — live-check race + silent failure (Nov 28, 2026, evening)

Jake reported the live check still said "ports are free" after typing
7778, even though the server knows 7778 is taken by
`Satisfactory_Brady` and the ports auto-filled to 7780/7781 (so the new
JS was loaded). Two real bugs in `checkPortsLive` (`public/app.js`):

1. **Race:** the auto-fill check and a typed check can be in flight at
   once, and whichever response arrived last won — so the auto-fill's
   "7780/7781 free" answer could overwrite the typed "7778 taken"
   answer (or vice versa). Fixed with a sequence counter: only the
   newest check may update the note and the Deploy button; stale
   responses return without touching the UI.
2. **Silent failure:** when the fetch threw, the `catch` fell through
   to the green "these are free right now" note — a failed check looked
   identical to a free port. Now a failed check shows "Could not check
   ports right now — the server still validates them when you deploy."
   and leaves the button enabled, with the submit-time check as the
   backstop.

Tests (Nov 28): `node --check` passes; boot test serves the new
`app.js` with `Cache-Control: no-store`. The live behaviour (type 7778
→ red warning, Deploy disabled) is verified by Jake on Unraid, since
only the browser can produce the overlapping in-flight checks.

## Root cause — variable shadowing broke every live check (Nov 28, 2026, evening)

After the race fix above, the note changed to "Could not check ports
right now" on every keystroke, no matter what Jake typed — while the
server was proven fine (curl and the console `api()` test both returned
the correct answer, OAuth proven off, logs clean). The bug was in the
page's own code, not the server, the network, or auth:

`checkPortsLive` (`public/app.js`) declared `const api =
Number(apiEl.value)` — a local number that **shadowed the global
`api()` fetch helper**. The next line, `await api('/api/ports/check?…
')`, then tried to call the number as a function and threw
`TypeError: api is not a function` on every single check, before any
network request happened. The `catch` swallowed it and showed the
generic "could not check" note, which hid the real error all evening.
The console test worked because the console evaluates in global scope,
where `api` is still the function — the exact clue that pointed at a
scope bug rather than a server bug.

Fix: renamed the locals to `gamePort` / `apiPort`, and the `catch` now
also does `console.error('[ports] live check failed:', e)` so a future
failure prints its real cause instead of only the opaque note. Verified
with a minimal repro (shadowed version throws `TypeError: api is not
a function`; fixed version returns the check result and the 7778-taken
answer flows through to the red warning) plus `node --check`.

## Follow-up — config-dir auto-fill + deploy blocked by login (Nov 30, 2026, evening)

Jake rebuilt (git already up to date, container running), tried to deploy,
and hit `Login required` on submit. The form itself looked good otherwise.
Two separate findings:

1. **Login is a dead end on this instance, by design.** `requireAction`
   in `server.js` always requires a logged-in user for mutations, while
   `requireRead` lets reads through when OAuth is disabled — and OAuth
   *is* disabled here (`/api/oauth/config` returned
   `enabled:false`, no login button). So there is no way to get a session
   cookie, and deploy/import/start/stop all 401. This is not a port-check
   bug. The fix is a decision, not a patch: either enable GitHub OAuth
   on Unraid (SPEC §2 path — client/secret + allowlist in `.env`), or
   add an explicit test-only local-mutations bypass for this instance.
   Neither was applied in this change; deploy stays blocked until Jake
   picks one.
2. **Config-dir auto-fill (this fix).** The deploy form's config-dir
   field was empty with only a placeholder, and the frontend rejected an
   empty value even though the server defaults to
   `/mnt/user/appdata/<container>`. Now typing a container name fills
   the config dir with `/mnt/user/appdata/<container>`; a manual edit
   sticks (e.g. `/mnt/cache/appdata/...` for a cache-based server), and
   clearing the field re-enables auto-fill. Same "never overwrite user
   input" rule as the port suggestion.

Tests (Nov 30): `node --check` passes on all JS files; boot test serves
the dashboard (HTTP 200) with the new `app.js` (grep finds
`syncConfigDirFromContainer` in the served file) and OAuth still
correctly reports `enabled:false`.

## Follow-up — test-only local bypass for mutations (Nov 30, 2026, evening)

Jake picked the test-only bypass over enabling GitHub OAuth (his call,
Nov 30). Root cause, proven in code: `requireAction` in `server.js`
always required a logged-in user for mutations, while OAuth is off on
this instance, so no session could ever be obtained and deploy/import/
start/stop all 401'd. Reads already worked (public when OAuth is off).

Fix: `ALLOW_LOCAL_MUTATIONS=1` in `.env` (plumbed through
`docker-compose.yml`, documented in `.env.example` and `README.md`)
lets mutations run with no login — but ONLY while OAuth is
unconfigured. The moment OAuth is enabled the flag is ignored and login
is required again. Mutations under the bypass run as actor `local-test`
with the admin role, so the audit trail still records who did what.
The dashboard shows a red test-mode banner while the bypass is active
(via `local_bypass` in `GET /api/config`), and the server logs a
WARNING at boot (or that the flag is ignored, when OAuth is on).
**Must be removed before the public ship.**

Tests (Nov 30, three boot cases, all as designed): bypass ON + OAuth
off → `local_bypass:true`, `POST /api/servers {}` → 400 (past auth,
failed validation — not 401), `GET /api/users` → 200, served `app.js`
contains the bypass notice, boot log carries the WARNING. Bypass OFF +
OAuth off → `local_bypass:false`, POST → 401 (unchanged). Bypass ON +
OAuth ON (dummy creds) → `local_bypass:false`, `oauth_enabled:true`,
POST → 401, log says the bypass is ignored.

## Follow-up — game API host: 127.0.0.1 is the manager container, not Unraid (Nov 30, 2026, evening)

First test deploy (`satisfactory-test-1`, game 7780 / API 7781) came up
Running with live CPU/RAM, but Players/Session/Version stayed `—` and
every poll logged `API login failed` + `unhealthy (0/6)`. The game
server itself was fine — its log showed `Server API listening on
[::]:7777`, engine initialized, map loading (the Wwise/Lobby/
ServerSettings warnings are normal first-boot noise).

Root cause: `apiBaseFor` in `lib/games/satisfactory.js` hardcoded
`https://127.0.0.1:<apiPort>`. That was correct for `babysitter.sh`,
which ran directly on the Unraid host — but the manager runs inside a
container (bridge network, no `network_mode: host`), so 127.0.0.1
inside it is the manager container itself, where nothing listens on
7781. Every HealthCheck/PasswordlessLogin got connection refused, so
health was always false (failures stayed 0 only because the 10-min
start grace was still active) and player state never populated. The
"set admin password" hint in the login error is misleading here — no
password is set; the request never reached the game.

Fix: `apiBaseFor` now reads `config.api_host ?? GAME_API_HOST ??
'127.0.0.1'`. `GAME_API_HOST` is plumbed through
`docker-compose.yml` and documented in `.env.example`; on Unraid it
must be the host LAN IP (192.168.5.9). Default 127.0.0.1 keeps local
dev (manager on the host) working. The first-backup failure in the
same deploy (`save dir not found`) is expected on a fresh server —
no saves exist yet; the poller retries hourly.

Tests (Nov 30): `node --check` passes; `apiBaseFor` unit-checked for
all three cases (env set → `https://192.168.5.9:7781/api/v1`, env
unset → `https://127.0.0.1:7781/api/v1`, per-server `config.api_host`
override wins); boot test with `GAME_API_HOST=192.168.5.9` serves the
dashboard (HTTP 200). Live proof still needs Jake's rebuild on
Unraid with `GAME_API_HOST=192.168.5.9` in `.env` — Players should
show 0 and Session should appear within a poll cycle or two.

## Follow-up — one port for game + API, not two (Nov 30, 2026, evening)

The test server was healthy by every manager check (Players 0 online,
Failures 0 past grace) but showed **offline in the game client** when
Jake tried to join it. His read was right: the TCP/UDP should be the
same port. The babysitter's own comment says so ("The game's HTTPS API
runs on the game port"), and the live servers prove it — Jake's maps
7779 TCP/UDP, Brady's 7778 TCP/UDP, one port number for both protocols.

Root cause: the deploy mapped the game to container **7779/UDP** and
the API to container **7777/TCP**, on the assumption that 7779 was the
server's game port. It isn't — the wolveix image, run with no port
configuration, listens on its default **7777** for both game (UDP) and
API (TCP). Nothing listens on container 7779, so the game mapping was
dead while the API mapping worked by accident (which is why the
dashboard looked healthy). The game log confirms the server's port is
7777 (`ServerSettings.7777.sav`).

Fix (single-port model): one host port per server, carrying game (UDP)
and API (TCP), both mapped to container 7777. `suggestFreePorts`
suggests one free port (from 7777) returned as both `game_port` and
`api_port`; deploy builds `-p <port>:7777/udp -p <port>:7777/tcp` and
stores `game_port = api_port`; `/api/ports/check` takes `?port=` and
the "must be different" rule is gone; import derives the shared port
(a container port mapped for both TCP and UDP, e.g. Jake's 7779), with
a fallback to the old separate-port reading; the deploy form has a
single Game port field. SPEC §3.2/§3.3 updated to the single-port
model. The old test server can't be remapped in place (Docker can't
change a container's ports) — it must be deleted and redeployed fresh
on one port (7780).

Tests (Nov 30): `node --check` passes on all JS files; boot test
serves the dashboard (HTTP 200); `/api/ports/suggest` and
`/api/ports/check?port=` return the new single-port shape. Live proof
still needs Jake's rebuild on Unraid, then Delete satisfactory-test-1
and deploy fresh on port 7780 — the game client should then see it
online at 192.168.5.9:7780.

## Follow-up — delete dialog never sent confirm_name (Nov 30, 2026, evening)

Deleting satisfactory-test-1 with "Delete the game data" checked always
failed with `Deleting server data requires confirm_name to match the
server name`, even with the name typed exactly right. The dialog
validated the typed name locally (the Delete button enabled), but the
DELETE request body only sent `{delete_container, delete_data}` — the
server requires `body.confirm_name` to equal the server name when data
deletion is requested, and `undefined` never matches. One-line fix in
`public/app.js`: include `confirm_name` (the typed value) in the
request body. The server-side check is unchanged and correct — it is
the safety guard; the frontend just wasn't sending the value.

Tests (Nov 30): `node --check` passes; boot test serves the dashboard
(HTTP 200). A live delete can't be exercised in this VM (no Docker),
so the proof is Jake's rebuild + delete on Unraid.

## Follow-up — join drops without the ReliablePort; deploy maps it now (Nov 30, 2026, evening)

satisfactory-test-2 (fresh redeploy, single-port 7780) booted clean and
Jake JOINED it — `Join succeeded: fizzysota`, InitialAdmin — then
dropped after ~10s with `ConnectionTimeout`, right after `Net Load
Initial Complete`. The tell in the server log: a
`LogReliableMessaging: Received connection announcement from client`
arrived, and the client then opens a reliable-messaging channel over
TCP port 8888 — which the container did not publish, so the channel
could never come up. Satisfactory 1.1+ needs two port numbers: the
game port (7777, UDP game + TCP API) and the reliable port (8888,
TCP). The live servers map 8889/8890 for exactly this; the manager
didn't map it at all.

Proven the same night by hand: recreating test-2 with
`-p 8888:8888/tcp` (same name/config dir, no re-download) let Jake
join and stay in. The server advertises the reliable port to clients
during the join handshake, so the host port and the port the server
listens on must be the SAME number — a 1:1 mapping. The robtme
image sets both with the `SERVERMESSAGINGPORT` env var (its default
is 8888); `-ExternalReliablePort=` exists only for tunnels where
internal and external differ, which is not this setup.

Manager change (this commit): deploy now takes a Reliable port
(default 8888, suggested free from 8888 by `/api/ports/suggest`),
maps it 1:1 (`-p <reliable>:<reliable>/tcp`), sets
`SERVERMESSAGINGPORT=<reliable>`, and stores `reliable_port`. The
conflict check covers it exactly like the game port — against every
container's `PortBindings`, running OR stopped (`docker ps -aq`),
because a stopped container still owns its bindings: the old
"Satisfactory" container (stopped) holds 8888, Brady holds 8889,
Jake holds 8890, so a fresh deploy suggests 8891. The form checks
both ports live (`/api/ports/check?port=&reliable=`) and blocks
Deploy while either is taken or they are equal; a 409 at submit
refills both fields from suggest. Import derives `reliable_port`
from `SERVERMESSAGINGPORT` or from the TCP mapping whose container
port isn't the game port (7777).

Note: satisfactory-test-2 was recreated by hand, so its manager
record predates this feature — its stored `ports` lack the 8888
mapping and `reliable_port` is null. Monitoring is unaffected (it
polls by container name and the game API port), and the Docker-level
port check still sees test-2's real 8888 binding, so no other deploy
can take it. To refresh the record, delete just the record in the
manager (no checkboxes) and re-import the container — the new import
derivation reads 8888 back.

Tests (Nov 30): `node --check` on server.js and public/app.js;
boot test serves the dashboard (HTTP 200) and `/api/ports/suggest`
returns the fallback shape with `reliable_port: 8888` (Docker
unavailable in this VM); import derivation unit-checked for test-2
(7780/7777 + 8888/8888 → 8888), Satisfactory_Jake (7779/7779 +
8890/8890 → 8890), and a no-reliable container (→ null). Live proof
is Jake's rebuild + a fresh deploy (or the test-2 record refresh).

## Follow-up — "no saves yet" is a skip, not a failed backup (Nov 30, 2026, evening)

On a fresh server with no world/session created, Backup now failed
with a red banner: `save dir not found:
.../satisfactory-test-2/.config/Epic/FactoryGame/Saved/SaveGames`.
That path is correct — it is where the robtme image writes saves —
but the dir only exists once a world has been created in the game
(the dashboard showed Session —, i.e. no session). There was nothing
to back up, yet the manager treated it as a broken backup. Worse,
the same failure would have fired the hourly/daily poller's Discord
failure ping every hour, and the mandatory pre-update / pre-restore
backups would have ABORTED an update or restore on a fresh server
even though there was nothing to preserve.

Fix: `doLocalBackup` now returns `code: 'no_saves'` when the save
dir is missing, and every caller treats it as a skip —
- Manual Backup now: answers 200 with "No saves yet — create a
  world in the game first, then back up." (dashboard shows it as
  info, not a red banner) and records an 'ok' event.
- Deploy / import first backup: logs/records a skip instead of a
  failure.
- Hourly/daily poller: logs the skip to the console only — no
  failure event, no Discord ping.
- Pre-update: proceeds with backupId null (nothing to roll back
  to); the verification-failure notice says so instead of naming a
  nonexistent backup #null.
- Pre-restore: proceeds (no current saves to preserve).

Tests (Nov 30): `node --check` on server.js and lib/backup.js;
`doLocalBackup` unit-checked directly — a server with no save dir
returns `{ok:false, code:'no_saves'}`, and a server with a save
file returns ok:true with a backup record; boot test serves the
dashboard (HTTP 200) and the port endpoints still answer. Live
proof is Jake's rebuild + Backup now on test-2 before a world
exists (info notice) and again after creating one (a real backup).

## Follow-up — save dir is image-dependent, not one path (Nov 30, 2026, evening)

Correction to the entry above: the "save dir not found" path was NOT
correct for the robtme image. Jake created a game session and Backup
now still failed — because the manager was looking in the wrong place.

Root cause, proven in the image's own scripts (wolveix/satisfactory-server
Dockerfile + run.sh + init.sh, main): `GAMESAVESDIR` is
`/home/steam/.config/Epic/FactoryGame/Saved/SaveGames`, but on every
start run.sh does `rm -rf "$GAMESAVESDIR" && ln -sf "/config/saved"
"$GAMESAVESDIR"` — so the game actually writes
`<configDir>/saved/server/*.sav` on the host. The manager's
`saveDirFor` assumed the ich777 layout
(`<configDir>/.config/Epic/FactoryGame/Saved/SaveGames`), which is
right for Satisfactory_Jake/Brady (verified by find on the live
server, Oct 10 2026) and wrong for every robtme/wolveix deploy —
including the test server the manager itself deploys. The good news:
the session Jake created is already safe on the host volume under
`<configDir>/saved/server/`, not trapped inside the container.

Fix: `saveDirFor` in lib/games/satisfactory.js is now image-aware —
image name containing `robtme` or `wolveix` resolves to
`<configDir>/saved/server`, anything else (including an unknown or
empty image) keeps the ich777 `.config/...` layout. Backup and
restore both go through this one function, so both are fixed.
SPEC §3.3 and §4.1 updated to document both layouts. A future image
with yet another layout would need a save-dir override — not built.

Tests (Nov 30): `node --check` on lib/games/satisfactory.js;
`saveDirFor` unit-checked for wolveix, robtme, ich777, and no-image
(4/4); `doLocalBackup` against a fake robtme server whose save dir
is `saved/server` with one .sav returns ok:true with a backup
record; boot test serves the dashboard (HTTP 200). Live proof is
Jake's rebuild + Backup now on test-2 (should find the session's
save) and, later, a Backup now on Satisfactory_Jake after import
(still the .config path).

## Follow-up — Last backup card field never read the API's value (Nov 30, 2026, evening)

Jake asked how often the dashboard reads the Last backup field.
Answer: the dashboard re-fetches the server list every 60 s
(auto-refresh, skipped while a dialog is open or a form field is
focused), plus on the refresh button and after any action — but the
field would never have filled in on any refresh. The card's
`lastBackupText` read `s.last_backup`, while `publicServer` sends
`last_backup_at` (and `last_backup_kind`) — a name mismatch, so the
field was always '—' even after the successful 23:15 backup.

Fix: one line in public/app.js — `lastBackupText` now reads
`s.last_backup || s.last_backup_at`. The ISO string takes the
string branch (`fmtTime`), so the card shows the backup time; the
cloud indicator falls back to `s.cloud_synced`, which the API does
not send, so it shows '—' until cloud sync exists. The other display
gaps from 21:52 (Uptime, Idle timeout, Update mode, Version) are
still open — Version IS sent (`ls.version`) but Uptime/Idle
timeout/Update mode are not in `publicServer` at all.

Tests (Nov 30): `node --check` on public/app.js; boot test serves
the dashboard (HTTP 200). Live proof is Jake's rebuild — the card
should show the ~23:15 backup time on test-2.

## Follow-up — Last backup cloud indicator in plain words (Nov 30, 2026, evening)

Jake: he doesn't mind the card noting whether the save was backed
up to cloud, he just wants it clearer. The old rendering was
`time · cloud ✓/—` — the '—' was ambiguous (no cloud? unknown?
not synced?).

Fix, two parts:
- server.js `publicServer` now sends `last_backup_cloud`, derived
  at read time from the latest backup row's `cloud_path` (set when a
  backup is synced via rclone). A newer local backup resets it until
  that backup is synced, so the flag is always about the backup the
  time refers to.
- public/app.js `lastBackupText` renders plain words instead of the
  symbol: `time · local only` when the latest backup is only on the
  Unraid box, `time · backed up to cloud` when it has also been
  copied to Drive. It still accepts the old `last_backup` object
  shape and the `cloud_synced` fallback.

Tests (Nov 30): `node --check` on server.js and public/app.js;
`lastBackupText` checked in isolation with stubbed formatters —
no backup → '—', backup + cloud false → 'time · local only',
backup + cloud true → 'time · backed up to cloud' (3/3); boot test
serves the dashboard (HTTP 200). Live proof is Jake's rebuild —
test-2's card should read 'local only' (cloud sync is off on this
instance) until cloud sync is ever enabled and a backup syncs.

## Follow-up — per-server admin password in Settings + save before stop (Nov 30, 2026, evening)

Jake's question: he has an admin password set for the test server
but there was nowhere to input it after deploy, so save-on-stop
couldn't work. Root cause: the deploy form sends the password to the
game container only (so the image can claim the server) and the
manager keeps just the `admin_password_set` flag; the adapter read
the password from the single global `SATISFACTORY_ADMIN_PASSWORD`
env var, and the Settings form had no password field.

Fix:
- New `lib/secrets.js`: per-server secrets in a JSON file next to the
  DB (`SECRETS_PATH`, default `<db-dir>/secrets.json`), mode 0600,
  written atomically (tmp + rename). Never in the DB (SPEC §5),
  never logged, never returned by any API, deleted with the server
  (DELETE handler). The adapter resolves the password per-server
  first, falling back to the env var. Deploy also stores the
  deploy-time password in the secrets file (best effort — a write
  failure warns but never fails a deploy that already succeeded), so
  the manager can use it right away without a trip to Settings.
- PATCH `/api/servers/:name/settings` (Admin) accepts
  `admin_password`: non-empty sets it (flag on), empty string clears
  it (flag off). The settings event records only the request's keys.
  `publicServer` exposes `admin_password_set` top-level so the
  dashboard can show the state.
- Settings form (Admin only) gains an Admin password field
  (type=password, blank keeps the current value) plus a Clear
  checkbox, and a line stating whether one is set and what it
  enables.
- Save before stop: new `requestSaveSnapshot(server, context)`
  helper — best-effort `SaveGame` snapshot + 10 s wait, never throws,
  never blocks the caller. Wired into stop/pause, restart (only when
  running), idle auto-stop, and the pre-update snapshot block now
  calls the same helper instead of its own copy. Without a password
  the world still relies on autosave.

Tests (Nov 30): `node --check` on server.js, lib/secrets.js,
lib/games/satisfactory.js, public/app.js; secrets module
unit-checked (set/get/delete per server, file mode 0600, one
server's secret invisible to another, delete-all on server
removal); adapter password resolution unit-checked (per-server
secret wins, env fallback, empty when neither); boot test serves
the dashboard (HTTP 200). Live proof is Jake's rebuild: enter the
test server's password in Settings, then Stop — the world should
save first (snapshot log line), and the password field should show
"Set" afterwards.
