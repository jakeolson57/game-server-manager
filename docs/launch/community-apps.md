# Unraid Community Apps submission checklist & draft copy

Ready-to-use checklist and listing copy for submitting Game Server Manager to
Unraid Community Applications (`ca.unraid.net/submit/new`) **after** `v1.0.0`
is tagged and the GHCR package is public.

> **Do not submit before `v1.0.0` is live.** `unraid/game-server-manager.xml`
> points at `ghcr.io/jakeolson57/game-server-manager:latest`, and Community
> Apps validates the live repository and image during submission.

---

## 1. Pre-submission gate (complete in order)

- [ ] **G1 real-Unraid rehearsal passed** (see
      [Section 5](#5-rehearsal-only-unknowns-for-the-jan-3-g1-run) and
      [`v1-launch-gate.md`](v1-launch-gate.md#4-fresh-install-rehearsal-script--checklist)).
- [ ] **`v1.0.0` tagged on `main`** and the **Release image** workflow is
      green, publishing both `:1.0.0` and `:latest`.
- [ ] **GHCR package is Public** and linked to
      `jakeolson57/game-server-manager`.
- [ ] **Anonymous pull verified** on a machine logged out of `ghcr.io`:
      ```sh
      docker pull ghcr.io/jakeolson57/game-server-manager:1.0.0
      docker pull ghcr.io/jakeolson57/game-server-manager:latest
      ```
- [ ] **GitHub Release `v1.0.0` published** using
      [`docs/releases/v1.0.0.md`](../releases/v1.0.0.md).
- [ ] **Unraid Forum support thread created** (optional but recommended for
      Community Apps; GitHub Issues is also accepted in `<Support>`).

---

## 2. Create the dedicated Community Apps template repository

Community Apps requires one public repository per maintainer containing only
templates (not the application's source repo), an OSI-approved `LICENSE`, and
a root `ca_profile.xml`.

- [ ] **1. Create repo from official starter:** Open
      [unraid/unraid-community-apps-starter](https://github.com/unraid/unraid-community-apps-starter)
      and click **Use this template** → create a public repo (for example
      `jakeolson57/unraid-templates`).
- [ ] **2. Clean up starter examples:** Delete `templates/example-app.xml` and
      `plugins/example-plugin.xml` (and the empty `plugins/` directory).
- [ ] **3. Update `LICENSE`:** Keep MIT and replace the placeholder copyright
      line with your name and year.
- [ ] **4. Add repository icon:** Copy `unraid/icon.png` from this repo (or
      your own maintainer avatar/logo) to the new repo root, and reference its
      `raw.githubusercontent.com` URL in `ca_profile.xml`.
- [ ] **5. Write `ca_profile.xml`** in the new repo root using the draft in
      [Section 3](#3-draft-ca_profilexml).
- [ ] **6. Copy the template XML:** Copy `unraid/game-server-manager.xml` to
      `templates/game-server-manager.xml` in the new repo.
- [ ] **7. Update `<TemplateURL>`** inside `templates/game-server-manager.xml`
      so it points to the raw GitHub URL of that file in the new repo:
      ```xml
      <TemplateURL>https://raw.githubusercontent.com/jakeolson57/unraid-templates/main/templates/game-server-manager.xml</TemplateURL>
      ```
      If you created an Unraid Forum support thread, optionally update
      `<Support>` to that thread URL (or leave GitHub Issues).
- [ ] **8. Verify every external URL returns HTTP 200 logged-out:**
      - `<TemplateURL>` (`raw.githubusercontent.com/.../templates/game-server-manager.xml`)
      - `<Icon>` (`https://raw.githubusercontent.com/jakeolson57/game-server-manager/main/unraid/icon.png`)
      - `<Registry>` (`https://github.com/jakeolson57/game-server-manager/pkgs/container/game-server-manager`)
      - `<Project>` (`https://github.com/jakeolson57/game-server-manager`)
      - `<Support>` (`https://github.com/jakeolson57/game-server-manager/issues` or forum thread)
      - `<ReadMe>` (`https://github.com/jakeolson57/game-server-manager/blob/main/UNRAID.md`)
      - `ca_profile.xml` `<Icon>` (must be on an approved host such as `raw.githubusercontent.com`)
- [ ] **9. Validate and Scan at `ca.unraid.net/submit/new`:**
      - Sign in at [ca.unraid.net/submit/new](https://ca.unraid.net/submit/new).
      - Enter the new template repository URL and run **Validate**, then **Scan**.
      - Review the generated listing preview (icon, category, overview,
        required fields, support/project links) and resolve any scanner
        warnings or errors.
      - Submit for Community Apps review.
- [ ] **10. Post-approval cleanup:** Once listed in Community Apps, update the
      "not in Community Apps yet" notes in `README.md`, `UNRAID.md`, and
      `docs/unraid-template.md`, and keep `unraid/game-server-manager.xml` and
      `templates/game-server-manager.xml` in sync whenever ports, paths, or
      environment variables change.

---

## 3. Draft `ca_profile.xml`

Paste into `ca_profile.xml` at the root of `jakeolson57/unraid-templates`
(replace placeholders in angle brackets before pushing):

```xml
<CommunityApplications>
  <Profile>
    Self-hoster and Unraid user building small, zero-telemetry tools for running dedicated game servers for friends.
  </Profile>
  <Icon>https://raw.githubusercontent.com/jakeolson57/game-server-manager/main/unraid/icon.png</Icon>
  <WebPage>https://github.com/jakeolson57</WebPage>
  <!-- Optional: uncomment after creating an Unraid Forum support thread -->
  <!-- <Forum>https://forums.unraid.net/topic/<thread-id>-</Forum> -->
</CommunityApplications>
```

---

## 4. Draft Community Apps listing & Unraid Forum support post

### Template listing metadata (already in `unraid/game-server-manager.xml`)

- **Name:** `game-server-manager`
- **Repository:** `ghcr.io/jakeolson57/game-server-manager:latest`
- **Category:** `GameServers:`
- **License:** `MIT`
- **Icon:** `https://raw.githubusercontent.com/jakeolson57/game-server-manager/main/unraid/icon.png` (512x512 PNG on `raw.githubusercontent.com`)
- **ExtraSearchTerms:** `satisfactory backup dedicated server discord idle`
- **Overview (plain text, 679 chars):**
  > ALREADY RUNNING IT? Change the Name, WebUI port and App data first. Unraid removes an existing container with the same name.
  >
  > Looks after a Satisfactory dedicated server for a small group of friends. Deploy a new server or import one you already run, back up and restore its saves, update it with a backup taken first, stop it when nobody is playing, and start it again from your phone.
  >
  > First start: open the WebUI and set an admin password. It asks for a setup code, which is in this container's log.
  >
  > Security: this app controls Docker through the Docker socket, which is effectively root on your server. Use it on your LAN or over a VPN such as Tailscale. Never expose it to the internet.

### Draft Unraid Forum support thread (optional, ready to paste)

**Title:** `[Support] Game Server Manager — Satisfactory lifecycle manager for Unraid`

**Body:**

```markdown
**Game Server Manager** is a lightweight, self-hosted web app (Node 22 Alpine, SQLite, zero npm dependencies, zero telemetry) that manages the full lifecycle of a **Satisfactory** dedicated server on Unraid for a small group of friends.

### What it does
- **Deploy or import:** Deploy a new Satisfactory container (`wolveix/satisfactory-server` or `ich777/steamcmd`) from the dashboard, or import one you already run without restarting it.
- **Backups & restore:** Hourly and daily save-only backups stored in a central backup folder, mandatory pre-update and pre-restore backups, and one-click restore from the dashboard.
- **Idle auto-stop:** Stops and pauses the server after 48 hours with 0 players online (adjustable per server), with one-tap restart from a browser or Discord.
- **Safe updates:** Refuses to update while players are online (unless confirmed), takes a pre-update backup first, and verifies health after restart.
- **Notifications & optional extras:** Discord webhook alerts (configured in the dashboard), optional Discord bot (`!status`, `!start`, `!stop`, `!restart`), optional GitHub OAuth for friend roles, optional Tailscale HTTPS sidecar, and optional experimental rclone cloud copies.

### First-run setup
1. Install from Community Applications and enter your **Unraid LAN IP** (`GAME_API_HOST`) and **Timezone** (`TZ`).
2. Open the **WebUI** (`http://<unraid-lan-ip>:8478`).
3. Click the container icon → **Logs** to copy the one-time `Setup code:`, then set your admin password (8+ characters).

### Security note
This container mounts `/var/run/docker.sock` so it can start, stop, and deploy game containers. Keep it on your LAN or behind a VPN/Tailscale — **never expose port 8478 to the internet**.

### Links & support
- **Project & docs:** https://github.com/jakeolson57/game-server-manager
- **Unraid guide:** https://github.com/jakeolson57/game-server-manager/blob/main/UNRAID.md
- **Bug reports / issues:** https://github.com/jakeolson57/game-server-manager/issues
- **Security model:** https://github.com/jakeolson57/game-server-manager/blob/main/SECURITY.md

Note: Solo-maintainer hobby project, best-effort support. Please redact passwords, tokens, webhooks, and private IPs before posting logs.
```

---

## 5. Rehearsal-only unknowns for the Jan 3 G1 run

CI (`scripts/smoke_install.sh`) tests the compose snippet and template on
`ubuntu-latest`, not on Unraid OS. The following install-path behaviors can
**only** be proven during the Jan 3 real-Unraid rehearsal:

1. **Unraid template rendering & WebUI link:** Confirm Unraid's **Add Container**
   form renders all `unraid/game-server-manager.xml` fields (including `TZ` and
   advanced mounts) cleanly, enforces required `GAME_API_HOST`, and that
   clicking the container icon → **WebUI** opens `http://<unraid-lan-ip>:<port>`
   (including when tested side-by-side on port `8479`).
2. **Unraid share & host-path creation/permissions:** Confirm Unraid's Docker
   manager creates `/mnt/user/appdata/game-server-manager` and
   `/mnt/user/backups/game-servers` cleanly on a box without pre-existing
   folders, keeps `/data/secrets.json` and `/data/gameserver.db.secret` at mode
   `0600`, and preserves game-container save ownership after a **Restore** so
   Satisfactory can write new saves without permission errors.
3. **Cache-pool vs. `/mnt/user/appdata` imports:** Confirm whether an imported
   Satisfactory container whose config is mounted from
   `/mnt/cache/appdata/satisfactory` backs up and restores cleanly once
   `/mnt/cache/appdata` is mapped (and fails with a clear message if unmapped).
4. **Satisfactory 1.1+ live deploy & external client join:** Confirm a
   dashboard-deployed `satisfactory-test` reaches healthy within the 10-minute
   grace window, accepts a real Satisfactory client join over both the game
   port (`7777` TCP+UDP or suggested free port) and reliable messaging port
   (`8888` TCP), and updates dashboard player count (`0 → 1 → 0`) via
   `GAME_API_HOST`.
5. **Compose Manager Plus + real Unraid OS/Docker versions:** Confirm the
   documented `docker compose` flow works with **Compose Manager Plus** on
   current Unraid OS, and record `cat /etc/unraid-version` and
   `docker --version` for the Tested Compatibility Matrix in `README.md` and
   `UNRAID.md`.
6. **Live Discord webhook/bot & Tailscale sidecar:** Confirm real Discord
   webhook delivery, optional bot commands, and Tailscale `serve.json` HTTPS
   proxying to `127.0.0.1:8478` on `:8450` (not exercised in CI).
7. **Live `ca.unraid.net/submit/new` scanner:** Confirm Unraid's hosted
   Validate & Scan pipeline accepts `ca_profile.xml` and
   `templates/game-server-manager.xml` with zero errors once `v1.0.0` is tagged
   and GHCR is public.
