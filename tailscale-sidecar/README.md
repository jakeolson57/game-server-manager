# Tailscale sidecar — Game Server Manager

Gives the dashboard its own MagicDNS name,
`https://game-server-manager.<your-tailnet>.ts.net:8450`, served over
HTTPS by Tailscale to the app on `http://127.0.0.1:8478`. LAN access on
`:8478` keeps working without the sidecar.

## Setup

Prerequisites: enable **MagicDNS** and **HTTPS Certificates** in
Tailscale Admin → DNS (this page also shows your tailnet name for
replacing `TAILNET` below). If you installed the published image or
Unraid template without cloning this repo, use the `wget` commands in
[`UNRAID.md`](../UNRAID.md#optional-extras) to download
`docker-compose.yml` and `serve.json`.

1. Copy `serve.json` to the host path the sidecar compose mounts:

   ```sh
   mkdir -p /mnt/user/appdata/game-server-manager-tailscale
   cp serve.json /mnt/user/appdata/game-server-manager-tailscale/serve.json
   # Edit that copy: replace TAILNET with your tailnet name.
   # If GSM runs on a host port other than 8478, update the proxy port too.
   ```

2. Create the auth key: Tailscale admin → Settings → Keys → generate a
   **reusable** auth key.

3. **The `.env` goes NEXT TO the sidecar `docker-compose.yml`** — in
   this `tailscale-sidecar/` directory (the checkout on Unraid, e.g.
   `/mnt/user/appdata/game-server-manager/tailscale-sidecar/.env`).
   Docker Compose only reads `.env` from the directory you run it in,
   so putting the key anywhere else (for example next to `serve.json`
   in `/mnt/user/appdata/game-server-manager-tailscale/`) does **not**
   work — the sidecar will fail with `TS_AUTHKEY is missing`. The
   `.env` is gitignored, so it survives repo pulls.

   ```sh
   cd tailscale-sidecar
   printf 'TS_AUTHKEY=<paste the reusable key here>\n' > .env
   chmod 600 .env
   docker compose up -d
   ```

4. Open `https://game-server-manager.<your-tailnet>.ts.net:8450`.
   (Use your real tailnet name in place of `<your-tailnet>`; the
   `TAILNET` placeholder in `serve.json` must match it too.)

## Notes

- The sidecar is optional. Without it, the dashboard is reachable on
  the LAN at `http://<unraid-lan-ip>:8478`.
- Never commit `.env` or the auth key. If a key leaks, revoke it in
  the Tailscale admin console and generate a new one.
- The sidecar's Tailscale state lives in the named volume
  `game-server-manager-ts-state`, so restarts keep the same node
  identity.
