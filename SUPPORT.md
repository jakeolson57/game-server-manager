# Support

Game Server Manager is a **solo-maintainer hobby project** with **no support SLA** and no guaranteed response time. Issues and questions are handled on a best-effort basis.

## Where to get help

- **Bugs and feature requests:** Open a [GitHub Issue](https://github.com/jakeolson57/game-server-manager/issues) using the bug report or feature request template.
- **Security vulnerabilities:** Do **not** open a public issue. Use GitHub's private [**Report a vulnerability**](https://github.com/jakeolson57/game-server-manager/security/advisories/new) form. See [`SECURITY.md`](SECURITY.md) for details.

## Supported install paths (v1)

- **Unraid (x86-64)** using the published `ghcr.io/jakeolson57/game-server-manager` image via:
  - Docker Compose ([`README.md`](README.md#quickstart-published-image) / [`UNRAID.md`](UNRAID.md)), or
  - The Unraid template ([`docs/unraid-template.md`](docs/unraid-template.md)).
- **Build from source** on Unraid or Linux for development and testing.
- **Game support:** Satisfactory dedicated servers only in v1 (`wolveix/satisfactory-server` and `ich777/steamcmd` Satisfactory images).

Other Docker hosts, ARM hosts, and other games are not supported in v1.

## What to include in a bug report

Including clear diagnostics makes it much easier to reproduce and fix a problem:

1. **Game Server Manager version:** Image tag (e.g. `1.0.0`) or git commit SHA.
2. **Install method:** Docker Compose, Unraid template, or source build.
3. **Host versions:** Unraid OS version (`cat /etc/unraid-version`) and Docker Engine version (`docker --version`).
4. **Game server details:** Satisfactory image name/tag and whether the server was deployed from the dashboard or imported.
5. **Steps to reproduce:** What you clicked or ran, what you expected, and what happened instead.
6. **Logs and events:** Relevant lines from `docker logs game-server-manager` and the server's recent dashboard event history.

## Redact secrets and personal details before posting

This repository and its issue tracker are public. Before pasting logs, compose files, or screenshots, remove or replace:

- Admin passwords, setup codes, and game server passwords
- Discord webhook URLs and `DISCORD_BOT_TOKEN`
- `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, and Tailscale auth keys (`TS_AUTHKEY`)
- Contents of `rclone.conf`, `/data/secrets.json`, and `/data/gameserver.db.secret`
- Real private/LAN IP addresses (use `192.168.1.50`), real Tailscale tailnet names (use `<your-tailnet>.ts.net`), and personal container or folder names
