# Changelog

All notable changes to Game Server Manager are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

- Pending final Unraid fresh-install rehearsal and tested-version sign-off before tagging `v1.0.0`.

## [1.0.0] - Unreleased (pending tag)

First public release of Game Server Manager for **Satisfactory** dedicated servers on Unraid (x86-64).

### Added

- **Web dashboard and lifecycle control:** Deploy new Satisfactory servers or import existing containers (without restarting on import), view status, player count, session name, uptime, CPU/RAM, and event history, and run Start, Stop, Pause/Resume, Restart, Backup, Update, Restore, and two-step Delete actions.
- **Role-based authentication:** First-run browser setup for the admin password gated by a setup code printed in the container log, optional GitHub OAuth allowlist (`ALLOWED_GITHUB_USERS`), and Viewer / Operator / Admin roles enforced on every mutating route.
- **Idle auto-stop and pause:** Automatically stops and pauses empty servers after a configurable idle timeout (48 hours by default), with one-tap start from the dashboard or Discord.
- **Local backups and dashboard restore:** Automatic hourly (keep 24) and daily (keep 7) save backups, plus mandatory `pre_update` and `pre_restore` backups with checksums, per-tier retention, ownership preservation on restore, and optional experimental rclone cloud copies for daily backups.
- **Controlled updates and rollback drill:** Pulls images and recreates manager-deployed containers while keeping the previous container as `<name>-pre-update` until healthy; includes `scripts/rollback_drill.sh` to practise recovery on a test server.
- **Discord integration:** Quiet-unless-changed webhook notifications configured in the dashboard, plus an optional Discord bot (`!status`, `!start`, `!stop`/`!pause`, `!restart`).
- **Unraid deployment options:** Published GHCR Docker image (`node:22-alpine`, zero npm dependencies, zero telemetry), Docker Compose quickstart, optional Tailscale HTTPS sidecar, and an Unraid template (`unraid/game-server-manager.xml`).
- **Release and security automation:** Weekly base-image rebuilds, release guardrails (`scripts/guardrails.js`), CodeQL, Dependabot, and `SECURITY.md` with private vulnerability reporting.

### Fixed (pre-release)

- **Graceful stop timeout:** `docker stop` now passes `-t 60` (with a 90-second wrapper timeout) instead of Docker's 10-second default, giving large Satisfactory worlds time to finish saving on shutdown.
- **Restore safety:** The restore picker lists every retained backup (newest first) and never prunes the backup being restored when a tier is full.
- **Update defaults and resource limits:** Scheduled weekly updates default to off (manual mode), CPU/memory limits are applied when creating or recreating containers, and `docker run` errors report the underlying daemon message instead of `--help`.
- **Security hardening:** Closed CodeQL alerts around Discord webhook handling and static dashboard file serving, and enforced `requireAction(...)` on every mutating route.
