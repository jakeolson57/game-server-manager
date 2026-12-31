# The Unraid template

`unraid/game-server-manager.xml` fills in Unraid's **Add Container** form,
so an install needs no compose file. It is not in Community Apps yet.

> **Already running Game Server Manager on this server? Stop here.**
> Unraid **removes** a container that has the same name as the one you
> add, without asking. Pressing Apply with the defaults takes your real
> manager down. Use [Test it next to a real install](#test-it-next-to-a-real-install),
> and change the four fields there **before** you press Apply.
> Already pressed it? [Get it back](#if-it-replaced-your-real-install).

## Install from it

Only on a server that has never had Game Server Manager. This prints
nothing if the name is free:

```sh
docker ps -a --format '{{.Names}}' | grep -x game-server-manager
```

1. Put the template on the Unraid server. In the Unraid terminal:

   ```sh
   mkdir -p /boot/config/plugins/dockerMan/templates-user
   wget -O /boot/config/plugins/dockerMan/templates-user/my-game-server-manager.xml \
     https://raw.githubusercontent.com/jakeolson57/game-server-manager/main/unraid/game-server-manager.xml
   ```

   Community Apps does this step for you once the app is listed there.
2. Docker tab → **Add Container** → **Template** → game-server-manager.
3. Enter your **Unraid LAN IP** and **Timezone** (for example
   `America/New_York` or `Europe/London`) and press **Apply**.
   Everything else has a default; optional settings are under "Show more
   settings". If you plan to import an existing game server whose files
   are mounted from `/mnt/cache/appdata` (instead of `/mnt/user/appdata`),
   click **Add another Path, Port, Variable, Label or Device** → Path
   and map `/mnt/cache/appdata` to `/mnt/cache/appdata` (rw).
4. Click the container's icon → **WebUI**, and set the admin password with
   the setup code from the container's log.

Until v1.0.0 is on the
[releases page](https://github.com/jakeolson57/game-server-manager/releases)
there is no `latest` image, and step 3 fails to download it.

It differs from the compose install in two ways:

- Settings and stored passwords are in
  `/mnt/user/appdata/game-server-manager`, not a Docker volume.
- It follows `latest`. Update it from the Docker tab.

Use one or the other. They do not share settings.

## Test it next to a real install

1. Put the template on the server with the `wget` command
   [above](#install-from-it).
2. Docker tab → **Add Container** → **Template** → game-server-manager.
   Don't press Apply yet.
3. Press "Show more settings", then change **all four** of these:

   | Field | Set it to |
   | --- | --- |
   | Name | `gsm-template-test` |
   | Repository | A [test image](#test-images), until v1.0.0 is out |
   | WebUI port | `8479` |
   | App data | `/mnt/user/appdata/gsm-template-test` |

4. Enter your **Unraid LAN IP**. Check that Name says
   `gsm-template-test`, then press **Apply**.

Then follow steps 9 to 16 of the
[fresh-install checklist](fresh-install-checklist.md) on port 8479.

**Do not import or deploy a server you care about in it.** Two managers
looking after one server would both restart and stop it. When you are
done, remove the container, its folder and its template.

### If it replaced your real install

A compose install keeps its settings in a Docker volume, which removing
the container leaves alone. Don't run `docker compose down -v` or
`docker volume prune`, and don't delete the app's folder.

1. Check that the volume is there. This prints
   `game-server-manager_game-server-manager-data`:

   ```sh
   docker volume ls -q | grep game-server-manager
   ```

2. If the Docker tab shows a new `game-server-manager`, remove that
   container.
3. Start the real one again, from the folder with its
   `docker-compose.yml`:

   ```sh
   cd /mnt/user/appdata/game-server-manager
   docker compose up -d
   ```

Log in with your original password. Game servers are separate containers
and are not affected, but nothing backs them up or restarts them while
the manager is down.

### Test images

Actions → **Release image** → **Run workflow**, and tick "Also push a
test-<commit> image". The run's summary shows the tag, such as
`ghcr.io/jakeolson57/game-server-manager:test-abc1234`.

## Submit it to Community Apps

Community Apps reads one public repository per developer that holds only
templates, not the app's own repository. For the full submission
checklist and ready-to-paste listing copy, see
[`docs/launch/community-apps.md`](launch/community-apps.md).

1. Release v1.0.0 first, so that `latest` exists and the GHCR package is
   public.
2. On GitHub, open
   [the official starter](https://github.com/unraid/unraid-community-apps-starter)
   and press **Use this template** to make a repository, such as
   `unraid-templates`.
3. In it, copy `unraid/game-server-manager.xml` to `templates/`, update
   its `<TemplateURL>` to point at that file's raw URL in your new
   repository, delete the two example files, and replace the
   placeholders in `ca_profile.xml` (it describes you, not the app),
   `README.md`, `LICENSE` and `icon.svg`.
4. Run **Validate** and **Scan** at
   [ca.unraid.net/submit/new](https://ca.unraid.net/submit/new), then
   submit.

After that, a changed setting, port or folder means changing the template
in both places. New app versions need no template change.

## When it changes

`test/unraid-template.test.js` checks it against the Community Apps rules
and the README's compose file, and the guardrails fail it if it names a
setting the app doesn't have. CI installs the image from it. None of that
runs Unraid itself.
