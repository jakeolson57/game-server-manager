// lib/games/satisfactory.js — Satisfactory adapter.
// Owns everything Satisfactory-specific. The core never hard-codes a game.
// Grounded in an earlier babysitter shell script (Oct 10 – Nov 22, 2026).
//
// Game API: HTTPS on the game API port (7777/tcp by default), self-signed
// cert — rejectUnauthorized:false is scoped to this host's agent ONLY, never
// global. Player counts only — the official API exposes counts, never names.
// All functions return { ok: true, ... } or { ok: false, error } and never
// throw on network failure.

import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { getServerSecret } from '../secrets.js';

// Thresholds verbatim from SPEC §3.5 / babysitter.sh — do not retune in v1.
export const POLL = 60; // POLL_INTERVAL, seconds between checks
export const POLL_INTERVAL = 60;
export const FAIL_THRESHOLD = 6; // consecutive failed health checks before restart
export const START_GRACE = 600; // seconds to skip health failures after start/restart
export const RESTART_COOLDOWN = 1800; // minimum seconds between automatic restarts
export const BACKUP_EVERY = 3600; // seconds between hourly save backups
export const BACKUP_KEEP = 24; // hourly backups kept (babysitter)

export function configDirFor(server) {
  const cfg = server?.config || {};
  return cfg.config_dir || cfg.configDir || server?.config_dir || '';
}

export function saveDirFor(server) {
  const cfgDir = configDirFor(server);
  const image = String(server?.config?.image || server?.image || '').toLowerCase();
  // The save location depends on the IMAGE, not the game:
  // - robtme/wolveix (the manager's deploy default): run.sh symlinks the
  //   Unreal save dir to /config/saved on every start, so the game writes
  //   <configDir>/saved/server/*.sav (verified in the image's run.sh).
  // - ich777: the server runs with HOME inside
  //   the config dir, so saves land at
  //   <configDir>/.config/Epic/FactoryGame/Saved/SaveGames (verified by
  //   find on the live server, Oct 10 2026).
  // Unknown/empty image falls back to the ich777 layout.
  if (image.includes('robtme') || image.includes('wolveix')) {
    return path.join(cfgDir, 'saved', 'server');
  }
  return path.join(cfgDir, '.config', 'Epic', 'FactoryGame', 'Saved', 'SaveGames');
}

// Which bind mount of an existing container holds the game data (import).
// `mounts` is docker inspect's Mounts; its order means nothing, and an ich777
// container also binds a shared steamcmd folder. Picking that one would
// import fine and then never back up a save. So: the mount that has a save
// folder right now, else the image's known data path, else anything that is
// not steamcmd.
export function configDirFromMounts(mounts, image, isDir = (p) => {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}) {
  const binds = (mounts || []).filter((m) => m.Type === 'bind' && m.Source);
  const pick = binds.find((m) => isDir(saveDirFor({ config: { image, config_dir: m.Source } })))
    || binds.find((m) => m.Destination === '/config')
    || binds.find((m) => m.Destination === '/serverdata/serverfiles')
    || binds.find((m) => !/steamcmd/i.test(m.Destination || ''));
  return pick?.Source || '';
}

export function apiBaseFor(server) {
  const cfg = server?.config || {};
  const apiPort = cfg.api_port ?? cfg.apiPort ?? 7777;
  // The manager runs inside a container, so 127.0.0.1 is the manager
  // container itself — not the Unraid host the game servers run on.
  // GAME_API_HOST is the host (LAN IP) the game API ports are published
  // on; a per-server config.api_host overrides it. Default 127.0.0.1
  // keeps local dev (manager running directly on the host) working.
  // `||`, not `??`: docker compose passes an unset GAME_API_HOST through
  // as an empty string, and an empty host makes every health check fail
  // (which would then auto-restart the server every cooldown).
  const apiHost =
    cfg.api_host || cfg.apiHost || process.env.GAME_API_HOST || '127.0.0.1';
  return `https://${apiHost}:${apiPort}/api/v1`;
}

function apiAgent() {
  // Self-signed cert for THIS host only. Never set a global agent option.
  return new https.Agent({ rejectUnauthorized: false });
}

// POST {"function": fn, "data": data} to the game API.
// Returns { ok: true, data: <parsed JSON body> } or { ok: false, error }.
// `data` is sent verbatim as the "data" field (usually an object).
export function apiCall(server, fn, data = {}, token = null) {
  return new Promise((resolve) => {
    let url;
    try {
      url = new URL(apiBaseFor(server));
    } catch (err) {
      resolve({ ok: false, error: `bad api base: ${err.message}` });
      return;
    }
    const body = JSON.stringify({ function: fn, data });
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    const req = https.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        headers,
        agent: apiAgent(),
        timeout: 20000, // babysitter: curl --max-time 20
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const success = res.statusCode >= 200 && res.statusCode < 300;
          let data = null;
          if (text) {
            try {
              data = JSON.parse(text);
            } catch (err) {
              resolve({ ok: false, error: `invalid JSON from ${fn}: ${err.message}`, statusCode: res.statusCode });
              return;
            }
          }
          if (!success) {
            // The API reports errors as a non-2xx status with a JSON body
            // such as { errorCode, errorMessage }. Never treat that as ok.
            const detail = data?.errorMessage || data?.errorCode || text.slice(0, 200) || 'no details';
            resolve({ ok: false, error: `${fn} failed (HTTP ${res.statusCode}): ${detail}`, statusCode: res.statusCode, data });
            return;
          }
          if (data === null) {
            // Functions with nothing to return (SaveGame, Shutdown, ...)
            // answer 204 No Content. That is success, not an empty reply.
            if (res.statusCode === 204) {
              resolve({ ok: true, data: null, statusCode: 204 });
              return;
            }
            resolve({ ok: false, error: `empty response from ${fn} (HTTP ${res.statusCode})`, statusCode: res.statusCode });
            return;
          }
          resolve({ ok: true, data, statusCode: res.statusCode });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error(`timeout calling ${fn}`)));
    req.on('error', (err) => resolve({ ok: false, error: `${fn}: ${err.message}` }));
    try {
      req.end(body);
    } catch (err) {
      resolve({ ok: false, error: `${fn}: ${err.message}` });
    }
  });
}

function extractToken(apiResult) {
  if (!apiResult || !apiResult.ok) return '';
  const d = apiResult.data;
  if (!d || typeof d !== 'object') return '';
  // API wraps in { data: { authenticationToken } }; tolerate a flat shape too.
  return d.data?.authenticationToken || d.authenticationToken || '';
}

// Admin password: the per-server secret set in Settings wins; the
// SATISFACTORY_ADMIN_PASSWORD env var is the fallback (one password for
// all servers, the pre-existing behaviour). Never from the DB —
// server.config.admin_password_set is a flag, not a value.
// Exported for unit tests; the adapter itself uses it in login/adminLogin.
export function adminPasswordFor(server) {
  return getServerSecret(server?.name, 'admin_password') || process.env.SATISFACTORY_ADMIN_PASSWORD || '';
}

// Login: PasswordlessLogin first (works when no client join password is set),
// then PasswordLogin with the admin password. Never throws; a failed login
// is { ok: false, error }.
export async function login(server) {
  try {
    const pwless = await apiCall(server, 'PasswordlessLogin', {
      MinimumPrivilegeLevel: 'Client',
    });
    const tok = extractToken(pwless);
    if (tok) return { ok: true, token: tok };

    // Only try a password login when an admin password is actually set —
    // never send an empty password (babysitter behaviour).
    if (!server?.config?.admin_password_set) {
      return { ok: false, error: 'API login failed — set admin password if a client join password is configured' };
    }
    const password = adminPasswordFor(server);
    const pw = await apiCall(server, 'PasswordLogin', {
      MinimumPrivilegeLevel: 'Administrator',
      Password: password,
    });
    const tok2 = extractToken(pw);
    if (tok2) return { ok: true, token: tok2 };
    return {
      ok: false,
      error:
        'API login failed — set admin password if a client join password is configured',
    };
  } catch (err) {
    return { ok: false, error: `login: ${err.message}` };
  }
}

// Admin login (Administrator privilege), needed for SaveGame snapshots.
async function adminLogin(server) {
  try {
    if (!server?.config?.admin_password_set) return { ok: false, error: 'admin login failed — no admin password set' };
    const password = adminPasswordFor(server);
    const pw = await apiCall(server, 'PasswordLogin', {
      MinimumPrivilegeLevel: 'Administrator',
      Password: password,
    });
    const tok = extractToken(pw);
    if (tok) return { ok: true, token: tok };
    return { ok: false, error: 'admin login failed' };
  } catch (err) {
    return { ok: false, error: `admin login: ${err.message}` };
  }
}

// Health = HealthCheck returns "health":"healthy". The API is briefly
// unavailable while a save is loading — that alone is never a restart;
// the caller applies FAIL_THRESHOLD / START_GRACE.
export async function healthCheck(server) {
  try {
    const res = await apiCall(server, 'HealthCheck', { clientCustomData: '' });
    if (!res.ok) return { ok: false, healthy: false, error: res.error };
    const health = res.data?.data?.health ?? res.data?.health;
    return { ok: true, healthy: health === 'healthy', health: health ?? null };
  } catch (err) {
    return { ok: false, healthy: false, error: `healthCheck: ${err.message}` };
  }
}

// Player state via QueryServerState. Count only — NEVER invent player names.
export async function getPlayerState(server) {
  try {
    const logged = await login(server);
    if (!logged.ok) return { ok: false, count: 0, session: null, error: logged.error };
    const res = await apiCall(server, 'QueryServerState', {}, logged.token);
    if (!res.ok) return { ok: false, count: 0, session: null, error: res.error };
    const d = res.data?.data ?? res.data ?? {};
    const count =
      typeof d.numConnectedPlayers === 'number' ? d.numConnectedPlayers : 0;
    const session = d.activeSessionName || null;
    return { ok: true, count, session };
  } catch (err) {
    return { ok: false, count: 0, session: null, error: `getPlayerState: ${err.message}` };
  }
}

// Ask the server to write a fresh save named "babysitter-snapshot" via an
// admin login. Returns immediately — waiting (10 s, babysitter behaviour)
// is the caller's job.
export async function requestSnapshot(server) {
  try {
    const logged = await adminLogin(server);
    if (!logged.ok) return { ok: false, error: logged.error };
    const res = await apiCall(
      server,
      'SaveGame',
      { SaveName: 'babysitter-snapshot' },
      logged.token,
    );
    if (!res.ok) return { ok: false, error: res.error };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `requestSnapshot: ${err.message}` };
  }
}
