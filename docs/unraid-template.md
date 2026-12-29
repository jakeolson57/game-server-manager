# The Unraid template

`unraid/game-server-manager.xml` fills in Unraid's **Add Container** form,
so an install needs no compose file. It is not in Community Apps yet.

## Install from it

1. Put the template on the Unraid server. In the Unraid terminal:

   ```sh
   wget -O /boot/config/plugins/dockerMan/templates-user/my-game-server-manager.xml \
     https://raw.githubusercontent.com/jakeolson57/game-server-manager/main/unraid/game-server-manager.xml
   ```

   Community Apps does this step for you once the app is listed there.
2. Docker tab → **Add Container** → **Template** → game-server-manager.
3. Enter your **Unraid LAN IP** and press **Apply**. Everything else has a
   default; optional settings are under "Show more settings".
4. Click the container's icon → **WebUI**, and set the admin password with
   the setup code from the container's log.

Until v1.0.0 is on the
[releases page](https://github.com/jakeolson57/game-server-manager/releases)
there is no `latest` image, and step 3 fails to download it.

It differs from the compose install in two ways:

- Settings and stored passwords are in
  `/mnt/user/appdata/game-server-manager`, not a Docker volume.
- It follows `latest`. Update it from the Docker tab.

Use one or the other. They share a name and port, and they do not share
settings.

## Test it next to a real install

Safe on a server that already runs Game Server Manager, if you change
four fields before pressing Apply:

| Field | Set it to |
| --- | --- |
| Name | `gsm-template-test` |
| Repository | A [test image](#test-images), until v1.0.0 is out |
| WebUI port | `8479` |
| App data | `/mnt/user/appdata/gsm-template-test` |

Then follow steps 9 to 16 of the
[fresh-install checklist](fresh-install-checklist.md) on port 8479.

**Do not import or deploy a server you care about in it.** Two managers
looking after one server would both restart and stop it. When you are
done, remove the container, its folder and its template.

### Test images

Actions → **Release image** → **Run workflow**, and tick "Also push a
test-<commit> image". The run's summary shows the tag, such as
`ghcr.io/jakeolson57/game-server-manager:test-abc1234`.

## Submit it to Community Apps

Community Apps reads one public repository per developer that holds only
templates, not the app's own repository.

1. Release v1.0.0 first, so that `latest` exists.
2. On GitHub, open
   [the official starter](https://github.com/unraid/unraid-community-apps-starter)
   and press **Use this template** to make a repository, such as
   `unraid-templates`.
3. In it, copy `unraid/game-server-manager.xml` to `templates/`, delete the
   two example files, and replace the placeholders in `ca_profile.xml`
   (it describes you, not the app), `README.md`, `LICENSE` and `icon.svg`.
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
