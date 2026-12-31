# Fresh-install checklist

From the README to a running dashboard with the admin password set, on an
Unraid server that has never had Game Server Manager. Allow about 15
minutes. Each step says what you should see; if you see something else,
stop there and [report it](https://github.com/jakeolson57/game-server-manager/issues/new/choose).

> **Already running Game Server Manager on this server? Don't follow this
> here.** It uses the same folder, container name, port and data volume as
> your real install, so it would replace it. Run the
> [automated version](#automated-version) instead, or use another server.

Steps marked **⚠️** still assume something about your server. The
[list at the end](#what-this-still-assumes) explains each one.

This follows the README's `docker compose` install. Using the
[Unraid template](unraid-template.md) instead? Skip step 3, and follow
"Install from it" there in place of steps 7 and 8.

## Before you start

- [ ] **1. Unraid is x86-64 and the array is started.** ⚠️
      `uname -m` in the Unraid terminal prints `x86_64`.
- [ ] **2. Docker is on.** Unraid shows a **Docker** tab.
- [ ] **3. Docker Compose is installed.** Apps tab → search for
      **Compose Manager Plus** → Install. Then `docker compose version`
      prints a version.
- [ ] **4. Port 8478 and the name are free.** ⚠️ Both of these print
      nothing:

      ```sh
      docker ps -a --format '{{.Names}} {{.Ports}}' | grep -E '^game-server-manager |:8478->'
      docker volume ls -q | grep game-server-manager
      ```

- [ ] **5. You know the server's LAN IP.** ⚠️ It is the address you open
      Unraid with, such as `192.168.1.50`. It should not change: reserve
      it in your router, or set a static one in Unraid.
- [ ] **6. The image can be downloaded without logging in.** ⚠️

      ```sh
      docker pull ghcr.io/jakeolson57/game-server-manager:1.0.0
      ```

      It ends with `Status: Downloaded newer image`. `manifest unknown`
      means that version is not released yet; `denied` or `unauthorized`
      means the image is not public.

## Install

- [ ] **7. Save the compose file.** Follow step 1 of the
      [README Quickstart](../README.md#quickstart-published-image). ⚠️
      `ls` shows `docker-compose.yml`.
- [ ] **8. Write `.env` and start it.** Follow step 2 of the Quickstart,
      with your own IP. `docker compose ps` shows `game-server-manager`
      as `Up`. If it says `add GAME_API_HOST=...`, the `.env` file is
      missing or in another folder.
- [ ] **9. It becomes healthy.** Within two minutes, `docker compose ps`
      (or `docker ps` for template installs) shows `(healthy)`.

## Set the admin password

- [ ] **10. Open `http://<unraid-lan-ip>:8478`** from another device on
      your network. You see **Set an admin password** and "No password
      set — read-only".
- [ ] **11. Get the setup code.** Docker tab → the container's icon →
      Logs, or `docker compose logs game-server-manager`. It is on the
      line with `Setup code:`, like `xxxx-xxxx-xxxx`.
- [ ] **12. A wrong code is refused.** Enter `0000-0000-0000` and any
      password. You see "Wrong setup code".
- [ ] **13. Set the password** with the real code. The top of the page
      now shows `admin`, the Admin badge and **Log out**, and the form is
      gone.

## Check that it holds

- [ ] **14. Logged out means locked.** Open the page in a private window.
      It asks for the password and shows no servers.
- [ ] **15. A restart keeps everything.** Run `docker compose restart`
      (or Docker tab → container icon → **Restart** for template
      installs), then reload the page. You are still logged in.
- [ ] **16. The manager can reach Docker.** Add server → **Deploy new**.
      Under the port fields it says "Ports checked against every
      container on this host". You don't need to deploy anything.
- [ ] **17. Discord (optional).** Paste a webhook URL into **Discord
      notifications** and press **Send test message**. It arrives.

**The install works when 1 to 16 pass.** Next, deploy a test server:
[`UNRAID.md`](../UNRAID.md#try-it-on-a-test-server-first).

To remove a compose rehearsal and all its settings, run
`docker compose down -v` in the app's folder, then delete the folder.
(For a template install, remove the container from Unraid's Docker tab
and delete its appdata folder.)

## Automated version

From a clone of this repo, on any x86-64 Linux machine with Docker
Compose, Unraid included:

```sh
bash scripts/smoke_install.sh                                     # the released image
docker build -t gsm:local . && bash scripts/smoke_install.sh gsm:local   # this source
```

`--template` before the image name installs from the Unraid template
instead of the README. That needs Node as well.

It takes the compose file out of the README, installs it under its own
names on port 18478, and covers steps 8 and 10 to 16 through the API, then an
update and a password reset. It then removes everything it made. CI runs
it on every push and pull request.

It cannot check Unraid itself (steps 1 to 4), the public download
(step 6), how the pages look, or Discord.

## What this still assumes

| Step | Assumes | If yours is different |
| --- | --- | --- |
| 1 | x86-64, and Unraid | There is no ARM image. Other Docker hosts are not supported in v1. |
| 4 | Port 8478 is free | Change the first `8478` in `"8478:8478"`, and use your port in the address. |
| 5 | Game servers publish their ports on the LAN IP, and it stays the same | Update `GAME_API_HOST` in `.env` when it changes, then `docker compose up -d`. Until then the manager can't see player counts, so idle auto-stop won't run. |
| 6 | v1.0.0 is released, and its image is public | Until then, use [Build from source](../UNRAID.md#build-from-source). |
| 7 | App data is in `/mnt/user/appdata` | Change both sides of that line. A game server whose data is mounted from `/mnt/cache/appdata` or another pool needs that path added, or its backups fail. |
| 7 | Backups can go in `/mnt/user/backups` | If you have no `backups` share, Docker creates one with Unraid's default share settings. Create it yourself first to choose the disks, or set `BACKUP_ROOT` and change the mount to match. |
| 7 | The timezone defaults to `UTC` if unset | Set `TZ=<your zone>` in `.env` (or the template's **Timezone** field), for example `TZ=Europe/London`. Daily backups, and weekly updates if you turn them on, run at 03:00 in this zone. |

These parts are optional, and each needs something of yours:

- **Build from source:** the repo's `docker-compose.yml` mounts
  `/mnt/cache/appdata` and `/boot/config/rclone/rclone.conf`. Delete the
  ones you don't have before starting it.
- **Auto-deploy (`watch.sh`):** only for source installs in
  `/mnt/user/appdata/game-server-manager`, on port 8478, following `main`.
- **Tailscale sidecar:** needs a Tailscale account, your tailnet name in
  `serve.json`, and port 8450.
- **GitHub login:** needs your own GitHub OAuth app.
- **Cloud copies:** need an rclone remote you already set up (for
  example `/boot/config/plugins/rclone/.rclone.conf` with the Unraid
  rclone plugin, or `/boot/config/rclone/rclone.conf`). Set
  `RCLONE_REMOTE` to your remote name (defaults to `gdrive-crypt` if
  unset).
