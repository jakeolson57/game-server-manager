# Game Server Manager — v1.0.0 Launch Gate

Status: Pre-release launch gate for `v1.0.0` (Satisfactory on Unraid).
Scope: Operational, trust, and release-readiness gate before tagging `v1.0.0` and
making the GHCR package public. New features (including the in-UI cloud-backup
OAuth wizard) stay post-v1.

This document separates **verified repository facts**, **external launch
research recommendations**, and **unknowns**, and explicitly flags conflicts
between the two rather than silently choosing one.

---

## 1. Verified Current State vs. Unknowns

### Verified Repository & GitHub Facts

Verified directly against `main` (through PR #25) and GitHub repository settings:

- **Release state:** No git tags, no GitHub Releases, no open PRs, and no open
  issues exist yet. `v1.0.0` has not been tagged or published.
- **Core product & tests:** `bash scripts/check_all.sh` passes locally (syntax
  checks, `scripts/guardrails.js`, and 89 passing `node --test` tests).
- **CI & security automation:**
  - `.github/workflows/checks.yml` runs on every push/PR: guardrails,
    `check_all.sh`, Docker image build, container liveness check, and
    `scripts/smoke_install.sh` against both the `README.md` compose snippet and
    `unraid/game-server-manager.xml`.
  - `.github/workflows/release.yml` builds on `v*` tags, runs guardrails +
    `check_all.sh`, smoke-starts the container, labels the image with
    `org.opencontainers.image.{source,revision,licenses}`, and pushes
    `:<version>` and `:latest` (pre-releases push only `:<version>`). Manual
    `workflow_dispatch` supports a dry run or pushing `:test-<commit>` for
    rehearsals.
  - `.github/workflows/rebuild.yml` runs weekly (Tuesdays 09:17 UTC) to rebuild
    the latest stable tag on updated Alpine/Node/rclone/docker-cli packages and
    pushes only when packages actually changed and `smoke_install.sh` passes.
  - `.github/workflows/notify-failure.yml` sends Discord alerts when `Checks` or
    `Rebuild image` fails on `main`.
  - `.github/dependabot.yml` updates GitHub Actions weekly.
  - GitHub CodeQL (`dynamic`), Secret Scanning, Push Protection, Dependabot
    Security Updates, and Private Vulnerability Reporting are all **enabled**.
  - Branch protection on `main` requires the `checks` status check, enforces
    admins, and blocks force pushes and branch deletions.
- **First-run & auth:** Browser-only admin password setup gated by a setup code
  printed in the container log (no CLI bootstrap, no hardcoded default
  credentials, no forced MFA). Every mutating route requires `requireAction(...)`
  (enforced by `scripts/guardrails.js`). Secrets are stored in `/data` with mode
  `0600` and redacted in API responses/logs. Zero telemetry.
- **Satisfactory 1.1+ & backup/restore implementation:**
  - Deploy wizard publishes the game/API port as both TCP and UDP (default 7777)
    and the reliable messaging port as 1:1 TCP (default 8888) with
    `SERVERMESSAGINGPORT`, auto-suggesting free ports across all host containers.
  - `lib/games/satisfactory.js` selects the save path by image family
    (`saved/server` for `wolveix`/`robtme`; `.config/Epic/FactoryGame/Saved/SaveGames`
    for `ich777`).
  - Pre-stop/update/restore flows attempt a best-effort `SaveGame` snapshot (+10 s
    wait) when the game server admin password is set; updates and restores take
    mandatory `pre_update` / `pre_restore` backups.
  - Restore (`server.js`) preserves the existing save directory's `uid:gid`
    ownership recursively (`chownTree`).
  - Cloud sync (`lib/cloud.js`) uses `rclone copy --checksum` (never destructive
    `rclone sync --delete`) and prunes remote folders older than 30 days only
    after a successful sync.
  - `scripts/rollback_drill.sh` (PR #25) provides a safe test-server update
    failure drill.
- **Unraid template & docs already present:** `unraid/game-server-manager.xml`
  (with `<Project>`, `<Support>`, `<ReadMe>`, `<WebUI>http://[IP]:[PORT:8478]</WebUI>`,
  `<Privileged>false</Privileged>`, `<License>MIT</License>`, and replacement
  warning), `docs/unraid-template.md`, `docs/fresh-install-checklist.md`,
  `docs/releases/v1.0.0.md`, `README.md`, `UNRAID.md`, `SECURITY.md`, `SPEC.md`,
  `LICENSE` (MIT), and the GitHub issue and pull-request templates under
  `.github/`.

### Unknowns (Not Verifiable from the Repo Alone)

- **GHCR package visibility:** The container package
  `ghcr.io/jakeolson57/game-server-manager` cannot be inspected from the
  project's scoped token (HTTP 403 on user packages API). Whether the package
  already exists from a prior test push or is still private must be checked by
  Jake in GitHub Packages settings.
- **Real Unraid host rehearsal:** CI runs `scripts/smoke_install.sh` on
  `ubuntu-latest`, not on real Unraid OS. Unraid's Docker UI, template import,
  share permissions, LAN/Tailscale routing, and external Satisfactory client
  joins have not been verified from a clean published image yet.
- **Exact tested Unraid OS / Docker Engine versions:** Not recorded in the repo
  yet; must come from Jake's rehearsal box.
- **Community Apps template repository:** Does not exist yet (intentionally
  post-tag per `docs/unraid-template.md`, since `latest` must exist first).
- **Real-world Discord webhook / bot / `notify-failure.yml` secret:** Repo
  workflow expects a repository secret for Discord failure alerts; whether it is
  configured and tested in GitHub Actions settings is outside repo visibility.

### Conflicts Between Deep Research Recommendations and Repo Reality

These are areas where the launch research report recommends something that
differs from GSM's current design or docs. Do not silently resolve them—see
Section 7 for decisions reserved for Jake.

1. **Unraid Community Apps submission timing (Research M1 vs. `docs/unraid-template.md`):**
   - *Research:* Lists passing the live `ca.unraid.net/submit` scan and
     `ca_profile.xml` as a Must-Fix *before* `v1.0.0`.
   - *Repo reality:* `docs/unraid-template.md` explicitly states "Release v1.0.0
     first, so that `latest` exists," because `unraid/game-server-manager.xml`
     references `:latest` and CA's live validator pulls/checks the repository
     and image.
   - *Recommended resolution:* Validate the XML locally (`test/unraid-template.test.js`
     and real Unraid template install via `:test-<commit>`) **before** tagging,
     then create the separate template repo and submit to `ca.unraid.net/submit`
     immediately **after** `v1.0.0` is tagged and GHCR is public.
2. **Container user (`PUID`/`PGID` 99:100) & default appdata path (Research M1 vs. `Dockerfile` & template):**
   - *Research:* Recommends honoring `PUID` / `PGID` (`99:100`, `nobody:users`)
     and defaulting Unraid template paths to `/mnt/cache/appdata/game-server-manager`.
   - *Repo reality:* The container runs as root (no `PUID`/`PGID` support) to
     access `/var/run/docker.sock` and keep `/data/secrets.json` and
     `/data/gameserver.db.secret` at mode `0600`. On restore, `server.js`
     preserves the existing save directory's `uid:gid` (`chownTree`). The
     template defaults to `/mnt/user/appdata/game-server-manager` and
     `/mnt/user/appdata` (with cache-pool guidance in `README.md` and
     `docs/fresh-install-checklist.md`) so it works even on Unraid servers
     without a pool named `cache`.
3. **Docker stop timeout (Research M2 vs. `lib/docker.js`):**
   - *Research:* Recommends a generous graceful stop timeout (60 s+) for game
     servers.
   - *Repo reality:* `lib/docker.js` runs `docker stop <name>` without `-t`, so
     Docker uses its 10-second default SIGTERM-to-SIGKILL grace period (the
     60 000 ms timeout in `lib/docker.js` is only the `execFile` wrapper
     timeout). Satisfactory autosave/shutdown can take longer than 10 s on large
     worlds.
4. **GHCR tag set, Actions pinning, CVE scanning, and Cosign/SBOM (Research M4 vs. `.github/workflows/release.yml`):**
   - *Research:* Lists multi-tag SemVer (`1.0.0`, `1.0`, `1`, `latest`) + Git
     SHA, extra OCI labels (`title`, `description`, `ref.name`), Actions pinned
     to full commit SHAs, container CVE scanning (Trivy/Grype), and SBOM/Cosign
     attestation under M4.
   - *Repo reality:* `release.yml` intentionally stays minimal—pushing `:1.0.0`
     and `:latest` with 3 OCI labels, Actions on `@v7` updated weekly by
     Dependabot, CodeQL + Secret Scanning enabled, and weekly base-image
     rebuilds in `rebuild.yml`. Treating Cosign/SBOM/SHA-pinning as hard
     blockers vs. "should-fix-if-cheap" is a maintainer decision.
5. **Repo governance files (Research M5 vs. current docs):**
   - *Research:* Calls for `CHANGELOG.md`, `SUPPORT.md`, `CONTRIBUTING.md` (with
     an AI-assisted PR/issue policy), screenshots, and a Tested Compatibility
     Matrix before `v1.0.0`.
   - *Repo reality:* The repo has `docs/releases/v1.0.0.md`, `SECURITY.md`,
     `README.md`, `UNRAID.md`, and structured issue/PR templates, but no
     `CHANGELOG.md`, `SUPPORT.md`, `CONTRIBUTING.md`, screenshots, or exact
     tested-version matrix.
6. **GSM self-backup / rollback clarity (Research M3 vs. current docs):**
   - *Research:* Flags recovering the manager's own config/DB/keys (analogous to
     Pelican's encryption key warning).
   - *Repo reality:* GSM's `gameserver.db.secret` only signs session cookies
     (losing it signs users out; it does **not** encrypt the SQLite DB or
     `secrets.json`). However, neither `README.md` nor `UNRAID.md` explicitly
     documents how to back up `/data` or roll back GSM itself to a previous
     image tag.

---

## 2. Must-Fix-Before-v1 Checklist

Only items that are real launch blockers (verified gaps or uncompleted required
steps) are listed here. Each item names its owner and concrete verification
method.

| ID | Item | Source | Owner | Verification Method |
| --- | --- | --- | --- | --- |
| G1 | **Fresh-install rehearsal on real Unraid** using a `:test-<commit>` GHCR image (compose path and side-by-side template test on port 8479), including Satisfactory deploy, external player join on 7777+8888, backup, restore, and `scripts/rollback_drill.sh`. | Repo plan + Research M1/M2/M3 | Jake | Complete Section 4 rehearsal checklist with all mandatory steps passing and record tested Unraid OS / Docker versions. |
| G2 | **Close v1.0.0 documentation gaps:** add `CHANGELOG.md`, `SUPPORT.md`, `CONTRIBUTING.md` (with AI PR/issue policy), and update `README.md` / `UNRAID.md` with: (a) Tested Compatibility Matrix from the rehearsal, (b) explicit "Zero telemetry" note, (c) Satisfactory INI-edit-while-stopped warning, (d) GSM self-backup & image-tag rollback note, and (e) rclone Google Drive shared-client-ID caveat for cloud-backup users. | Research M2/M3/M5/M6 | Agent (PR) + Jake (review/versions) | All files present, linked from `README.md`, consistent with `docs/releases/v1.0.0.md`, and `bash scripts/check_all.sh` passes. |
| G3 | **Confirm graceful stop timeout for Satisfactory containers** (pass `-t 60` to `docker stop`, or keep 10 s consciously). Currently `lib/docker.js` uses Docker's default 10 s. | Research M2 (repo conflict #3) | Jake (decision) + Agent (if code change) | If changed: unit test in `test/lib.test.js` verifies `-t 60` argv and `check_all.sh` passes. If kept at 10 s: documented rationale in `SPEC.md` / launch notes. |
| G4 | **Verify `v1.0.0` release notes & README/UNRAID pre-release banners** match the actual tagged release (update or keep the "Until that release is listed..." notes accurately; confirm `docs/releases/v1.0.0.md` matches `CHANGELOG.md`). | Repo reality + Research M5 | Agent (PR) + Jake (sign-off) | Diff review of `docs/releases/v1.0.0.md`, `CHANGELOG.md`, `README.md`, `UNRAID.md`, `SECURITY.md`. |
| G5 | **Tag `v1.0.0`, verify `Release image` workflow succeeds, and set GHCR package to Public.** | Repo plan + Research M4 | Jake | Logged-out `docker pull ghcr.io/jakeolson57/game-server-manager:1.0.0` and `:latest` succeed; `bash scripts/smoke_install.sh` passes against the published `1.0.0` image. |
| G6 | **Publish GitHub Release `v1.0.0`** using `docs/releases/v1.0.0.md` and verify every link in the release notes resolves on tag `v1.0.0`. | Repo plan + Research M4/M5 | Jake | Visit the GitHub Releases page logged out; confirm all links (`UNRAID.md`, `SECURITY.md`, `docs/unraid-template.md`) return HTTP 200. |

---

## 3. Should-Fix-If-Cheap & Post-v1 Lists

### Should Fix If Cheap (Before or Shortly After v1.0.0, Non-Blocking)

- **Container CVE scan in CI (Trivy/Grype)** on the built image in `checks.yml`
  and `release.yml`, failing on unfixed critical vulnerabilities.
- **Additional GHCR tags & OCI labels** in `release.yml`: add `:1.0`, `:1`,
  `:sha-<7>`, and `org.opencontainers.image.{title,description}` labels.
- **Pin GitHub Actions to full commit SHAs** (Dependabot already updates
  Actions weekly and supports SHA-pinned updates).
- **Sigstore Cosign keyless image signing + SBOM attestation** in `release.yml`
  (strong credibility signal for Hacker News / r/selfhosted).
- **README screenshots or a short walkthrough GIF** showing the dashboard,
  deploy wizard, and restore picker (also useful for Unraid CA Spotlights).
- **One-page Unraid Troubleshooting FAQ** covering ports 7777+8888 forwarding,
  CGNAT/Tailscale, SteamCMD error `0x6`, and cache vs. array appdata paths.
- **Explicit `docker-socket-proxy` note/example** in `SECURITY.md` or
  `UNRAID.md` (verify whether the bundled `docker` CLI works cleanly with a
  remote Docker socket proxy before documenting).
- **Concise headless `rclone.conf` recipe** (`rclone authorize` + custom Google
  Drive OAuth client ID) for users opting into experimental cloud copies.
- **3–5 curated `good first issue` tickets** (docs, tests, small UI polish)
  opened right after `v1.0.0` is live.

### Post-v1 (Explicitly Deferred — Do Not Pull Into v1.0.0)

- **In-UI cloud-backup OAuth wizard** (already decided post-v1; keep optional
  `rclone.conf` mount only for v1).
- **Additional game adapters** (Minecraft Java/Bedrock, Palworld, Valheim) —
  prove v1 on Satisfactory first.
- **User management UI page** (v1 keeps the Admin role API documented in
  `README.md`).
- **Automated backup verification / "verified" badge** in the UI.
- **Automatic update rollback** (v1 keeps manual restore + `<name>-pre-update`
  instructions and `scripts/rollback_drill.sh`).
- **Multi-host / remote agent orchestration** (Swarm, Kubernetes, remote
  nodes).
- **Mod management, save editing, voice chat, plugin marketplace, or native
  mobile app.**
- **Unraid OS plugin** (stay a clean Docker container + CA XML template).
- **Built-in telemetry or analytics backend.**
- **Multi-branch backports** (support latest `1.x` only, as already stated in
  `SECURITY.md`).

---

## 4. Fresh-Install Rehearsal Script & Checklist

Run this on a real Unraid server **before** tagging `v1.0.0`.

> **Safety rule:** If the Unraid box already runs a live Game Server Manager or
> a live Satisfactory world, **never** overwrite the real container, port 8478,
> or live world. Use the isolated test steps below (`gsm-template-test` on port
> 8479 and `satisfactory-test` on free ports).

### Phase A — Build a Rehearsal Image (No `v1.0.0` Tag Yet)

1. In GitHub: **Actions → Release image → Run workflow**, tick
   `push_test_image` ("Also push a test-<commit> image"), and run on `main`.
2. Wait for green and copy the published tag from the workflow summary, e.g.:
   `ghcr.io/jakeolson57/game-server-manager:test-<short-sha>`.
3. Verify the automated smoke test against that exact image from a clean clone
   on any x86-64 Linux/Unraid host with Docker Compose:

   ```sh
   image=ghcr.io/jakeolson57/game-server-manager:test-<short-sha>
   bash scripts/smoke_install.sh "$image"
   bash scripts/smoke_install.sh --template "$image"
   ```

   Both must end with `SMOKE TEST PASSED`.

### Phase B — Manual Unraid Host Rehearsal

Record the Unraid OS version (`cat /etc/unraid-version`) and Docker version
(`docker --version`) for the Tested Compatibility Matrix.

- [ ] **1. Compose install check** (on a clean Unraid box, follow
      [docs/fresh-install-checklist.md](../fresh-install-checklist.md) steps
      1–17 using the `:test-<short-sha>` image; if testing next to a live
      install, use `scripts/smoke_install.sh "$IMAGE"` for compose and test the
      live UI via step 2 below).
- [ ] **2. Unraid template install check:** Follow
      [docs/unraid-template.md](../unraid-template.md#test-it-next-to-a-real-install)
      (or "Install from it" on a clean box), pointing Repository at
      `:test-<short-sha>`. Verify:
  - [ ] Clicking the container icon → **WebUI** opens the right port.
  - [ ] Setup code appears in container logs; wrong code is rejected; real code
        sets the admin password.
  - [ ] Logged-out private window is locked; container restart preserves login
        and settings.
  - [ ] **Discord notifications** test message arrives (if testing Discord).
- [ ] **3. Satisfactory deploy & external join:**
  - [ ] Deploy `satisfactory-test` from the dashboard on suggested free game
        and reliable ports (e.g., 7777+8888 or next free pair).
  - [ ] Container reaches healthy within the 10-minute start grace and takes
        its first backup under `/mnt/user/backups/game-servers/satisfactory-test/`.
  - [ ] Join `satisfactory-test` from the Satisfactory client (confirm both
        game port and reliable messaging port work without `ConnectionTimeout`).
  - [ ] Dashboard player count increments to 1, then returns to 0 on disconnect.
- [ ] **4. Backup, restore, and permission check:**
  - [ ] Build a recognizable landmark in `satisfactory-test`, save, and run
        **Backup now**.
  - [ ] Build a second landmark and save.
  - [ ] Run **Restore** from the earlier backup; wait for healthy; join and
        confirm the first landmark is present and the second is gone.
  - [ ] Confirm file ownership inside the save directory still allows the game
        container to write new saves without permission errors.
- [ ] **5. Update & rollback drill:**
  - [ ] Run `bash scripts/rollback_drill.sh satisfactory-test` and follow
        "Practise it" in `README.md`.
  - [ ] Confirm failure alert arrives (~16 min), manual recovery
        (Pause → swap `<name>-pre-update` → Restore `pre_update` backup)
        restores the world, and cleanup removes the temporary drill images.
- [ ] **6. Clean teardown:** Delete `satisfactory-test` from the dashboard
      (verifying the two-step container + data delete prompt), then remove the
      rehearsal manager container, its test folder/volume, and test template.

---

## 5. Release Sequence (In Exact Order)

Do not reorder these steps. Steps 1–3 must complete before any public
announcement.

1. **Freeze `main` and confirm green CI:**
   - Merge all pre-v1 PRs (this launch-gate PR, the docs/governance PR, and any
     approved Must-Fix code PR such as stop timeout).
   - Confirm `Checks` and `CodeQL` are green on the exact `main` commit to be
     tagged, and no open PRs or Dependabot blockers remain.
2. **Tag `v1.0.0` and push the tag:**

   ```sh
   git checkout main
   git pull --ff-only origin main
   git tag -a v1.0.0 -m "Game Server Manager v1.0.0"
   git push origin v1.0.0
   ```

   This triggers `.github/workflows/release.yml`, which runs guardrails,
   `check_all.sh`, builds the image, smoke-starts it, and pushes
   `ghcr.io/jakeolson57/game-server-manager:1.0.0` and `:latest`.
3. **Make the GHCR package public (manual step — Jake):**
   - Open GitHub → Packages → `game-server-manager` → **Package settings** →
     **Danger Zone** → **Change package visibility** → **Public**.
   - Verify the package is linked to `jakeolson57/game-server-manager`.
4. **Verify anonymous pull and published smoke install:**
   - On a machine **not** logged into `ghcr.io` (or after `docker logout ghcr.io`):

     ```sh
     docker pull ghcr.io/jakeolson57/game-server-manager:1.0.0
     docker pull ghcr.io/jakeolson57/game-server-manager:latest
     bash scripts/smoke_install.sh
     bash scripts/smoke_install.sh --template ghcr.io/jakeolson57/game-server-manager:latest
     ```

   - Confirm `docker image inspect ghcr.io/jakeolson57/game-server-manager:1.0.0`
     shows the expected OCI labels and revision matching the `v1.0.0` commit.
5. **Publish the GitHub Release:**
   - Create GitHub Release `v1.0.0` on tag `v1.0.0` using the body of
     `docs/releases/v1.0.0.md`.
   - Open the release page in a logged-out browser and click every link
     (`UNRAID.md`, `SECURITY.md`, `docs/unraid-template.md`) to verify HTTP 200.
6. **Submit to Unraid Community Applications (post-tag, before broad promos):**
   - Follow `docs/unraid-template.md` ("Submit it to Community Apps"): create a
     dedicated template repository from `unraid/unraid-community-apps-starter`,
     copy `unraid/game-server-manager.xml`, complete `ca_profile.xml`, create
     the Unraid Forum support thread, and run **Validate** and **Scan** at
     `ca.unraid.net/submit/new` until zero errors.
7. **Announce (in recommended channel order):**
   1. **Unraid Community Applications + Official Unraid Forum Support Thread**
      (primary channel; highest-intent audience).
   2. **Reddit:** `r/unRAID`, `r/SatisfactoryGame`, and the `r/selfhosted`
      Weekly New Project Megathread (disclose authorship; follow each
      subreddit's rules; avoid `r/opensource` unless its solo-dev/age rules are
      verified first).
   3. **Show HN (Hacker News):** Link directly to the GitHub repo, write the
      post human-authored with license, stack, and specific feedback sought, and
      stay available to answer comments candidly.
   4. *(Later, after 4-month repo age threshold)*: `awesome-selfhosted`.

---

## 6. Rollback & Abort Criteria

### Abort Before Tagging (During Rehearsal)

Stop and fix on a branch before tagging `v1.0.0` if **any** of the following
occur:

- `bash scripts/check_all.sh` or `scripts/smoke_install.sh` (compose or
  template) fails.
- A fresh install on Unraid requires manual SSH workarounds beyond the
  documented Quickstart/template steps, or the WebUI link opens the wrong port.
- A Satisfactory client cannot join on the deployed game + reliable ports, or
  player-count polling fails to detect joins/leaves.
- A restore fails, loses saves, or leaves save files unwritable by the game
  container.
- The rollback drill fails to alert or cannot recover the test world via the
  documented steps.
- Any secret, private IP, real tailnet, or personal detail appears in logs,
  image layers, or repo files.

### Abort / Rollback During or After Tagging

- **If `release.yml` fails before pushing to GHCR:** Do not publish the GitHub
  Release. Delete the broken tag (`git push --delete origin v1.0.0` and
  `git tag -d v1.0.0`), fix via PR on `main`, and re-tag only after CI is green.
- **If a bad image was already pushed to GHCR (before announcing):**
  1. Do **not** publish announcements or submit to Community Apps.
  2. If the package is still private, keep it private until fixed.
  3. If the package is already public and `v1.0.0` has a critical defect
     (broken startup, auth bypass, data loss): mark the `v1.0.0` GitHub Release
     with a clear warning (or yank/delete only if zero external pulls occurred),
     and ship a fixed **`v1.0.1`** release forward—never silently overwrite an
     already-announced immutable `1.0.0` tag with different app code.
- **If a critical bug is discovered after public announcement:**
  1. Triage immediately and post a pinned issue or update the GitHub Release
     notes with a clear workaround.
  2. Cut `v1.0.1` via normal PR → `check_all.sh` → tag so `:latest` moves to
     the fixed release and Compose users can bump `1.0.0` → `1.0.1`.

---

## 7. Decisions Reserved for Jake

The following choices are intentionally left to Jake rather than decided by an
agent:

1. **Graceful stop timeout (`lib/docker.js`):** Change `docker stop` to pass
   `-t 60` before `v1.0.0` (recommended by research for large Satisfactory
   worlds), or keep Docker's 10-second default?
2. **Governance docs scope before `v1.0.0`:** Ship `CHANGELOG.md`,
   `SUPPORT.md`, and `CONTRIBUTING.md` (with an explicit AI PR/issue policy)
   before tagging `v1.0.0`, or defer any of them? What exact AI-contribution
   policy should `CONTRIBUTING.md` state (e.g., human-reviewed AI-assisted PRs
   welcome with disclosure vs. rejected)?
3. **CI/GHCR hardening before vs. after `v1.0.0`:** Which (if any) of these
   should be added before `v1.0.0` vs. left in "should-fix-if-cheap":
   - Trivy/Grype container CVE scan in `checks.yml` / `release.yml`
   - Extra SemVer tags (`:1.0`, `:1`, `:sha-<7>`) and extra OCI labels
   - Pinning GitHub Actions to full commit SHAs
   - Sigstore Cosign keyless signing + SBOM attestation
4. **Unraid template defaults (`unraid/game-server-manager.xml`):** Keep
   `/mnt/user/appdata/game-server-manager` and root user (current design for Docker socket +
   `0600` secrets + no cache-pool assumption), or add cache-path notes directly
   in the XML description?
5. **Rehearsal & release timing:** When to run the live Unraid rehearsal
   (Section 4), flip the GHCR package to Public, create the Unraid Community
   Apps template repo (`unraid-templates`), and post launch announcements.
6. **Support channels & Unraid Forum thread:** Confirm which channels
   `SUPPORT.md` should list (GitHub Issues, Unraid Forum thread URL once
   created, and whether to enable GitHub Discussions).
