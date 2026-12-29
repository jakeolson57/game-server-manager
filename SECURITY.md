# Security

## Report a vulnerability

Please report it privately, not in a public issue:
[**Report a vulnerability**](https://github.com/jakeolson57/game-server-manager/security/advisories/new)
(on GitHub: Security tab → Report a vulnerability).

Include the version, what someone could do with it, and the steps to
reproduce it. Leave out real passwords, tokens and addresses. This is a
one-person hobby project, so there is no guaranteed response time.

## Supported versions

| Version | Security fixes |
| --- | --- |
| Latest release | Yes |
| Older releases | No. Update to the latest. |
| `main` | Yes, but it is unreleased code. |

Fixes in what the image is built on (Alpine, Node, rclone, the Docker
client) reach the latest release through a weekly rebuild, under the same
version number. Pull the image again to get them.

Until v1.0.0 is on the
[releases page](https://github.com/jakeolson57/game-server-manager/releases),
only `main` is supported.

## The Docker socket is root on your server

The app starts, stops and creates game servers through
`/var/run/docker.sock`. Anything that controls that socket controls
Docker, which is effectively root on the Unraid server. **Anyone who logs
in as Admin, or breaks into the app, should be assumed to control the
whole server.**

- Never expose port 8478 to the internet. Do not port-forward it or put
  it behind a public reverse proxy.
- Use it on your LAN, or through the optional
  [Tailscale sidecar](tailscale-sidecar/README.md) when away from home.
- Give Admin only to people you would give root.
- Mounting the socket read-only (`:ro`) does not make this safer. It
  still accepts every command.

The app calls Docker only through `lib/docker.js`: a fixed argument list,
checked container and image names, and never a shell.

## Who can do what

**Every change needs a login and a role.** There is no setting that turns
this off. `scripts/guardrails.js` runs on every pull request and release,
and fails it if a route skips the check.

| Role | Can do |
| --- | --- |
| Viewer | Look only |
| Operator | Viewer, plus start, stop, pause, restart, back up, copy to cloud |
| Admin | Everything: deploy, import, update, restore, delete, settings, roles |

**Admin password (the main login).** Set on the first visit, with a
setup code printed in the container log, so only someone who can read the
log can claim a new install. It is stored only as a salted scrypt hash.
Five attempts from one address start a wait of up to a minute. To reset
it, see "Roles" in [`README.md`](README.md#roles).

**GitHub login (optional).** Only GitHub logins listed in
`ALLOWED_GITHUB_USERS` can create an account, and they start as Viewers.
Two things to know:

- The list is checked only when an account is created. Taking a name off
  it does not remove an existing account; set that account's role to
  Viewer instead.
- With no admin password and an empty list, the first GitHub user to log
  in becomes Admin. Set the password first.

**Discord bot (optional).** `DISCORD_OPERATORS` and `DISCORD_ADMINS` list
the user IDs that may start, stop or restart. Anyone in a channel the bot
can read can use `!status`. Update, restore and delete are not available
from Discord.

**Open without a login:**

- `/api/summary` (server names, state and player counts), `/api/config`
  and `/api/oauth/config` (which features are on, never their values).
- The login page and its files.
- The whole dashboard, read-only, until an admin password or GitHub login
  is set up.

**Sessions** last 30 days, in a signed, `HttpOnly`, `SameSite=Lax`
cookie. Role changes apply at once. **Log out** clears only that
browser's cookie. To sign everyone out, reset the admin password and
restart.

**The game server's certificate is not checked.** Satisfactory servers
sign their own, so there is nothing to check it against. The manager
sends that server's admin password to the address in `GAME_API_HOST`, so
someone already on your network who can impersonate that address could
capture it. Use a password you don't use anywhere else.

**Plain HTTP.** On `http://<unraid-lan-ip>:8478` the password and the
session cookie travel unencrypted. On a network you don't fully trust,
use the Tailscale sidecar, which adds HTTPS.

## Where secrets are kept

| Secret | Where |
| --- | --- |
| Admin password | `/data/secrets.json`, as a hash |
| Discord webhook set on the dashboard | `/data/secrets.json` |
| Game server admin passwords | `/data/secrets.json`, and in the game container's settings if set when deploying |
| Game server join password | The game container's settings |
| Session signing key | `/data/gameserver.db.secret` |
| Discord bot token, GitHub OAuth secret | `.env`, which you write |
| rclone config (optional) | Your own file, mounted read-only |

- `/data` is a Docker volume with the compose install, and
  `/mnt/user/appdata/game-server-manager` with the Unraid template.
- Both files in `/data` are readable only by the container's root user
  (mode `0600`). They are **not encrypted**: anyone with root or Docker
  access on the server can read them, and the container's settings.
- The database, API and dashboard hold only "set" or "not set" for
  passwords and webhooks, never the value.
- GitHub's access token is used once to read the login name, and is not
  stored.
- Backups contain save files only, not `.env` or anything in `/data`.
- Run `chmod 600 .env`, and never commit it or paste it into an issue.
  Container logs contain the setup code until a password is set.

If a secret leaks, replace it where it came from (Discord, GitHub or
Tailscale), then update it here.
