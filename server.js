// server.js — Game Server Manager backend (MVP, Satisfactory-first).
// Zero npm dependencies: node:http, node:sqlite (via lib/store.js),
// node:crypto (via lib/auth.js), node:child_process, node:fs, global fetch.
// Serves the dashboard UI, a JSON API, polls game servers, and pings
// Discord only when something actually changes.
//
//   Env: PORT, DB_PATH, TZ, DISCORD_WEBHOOK_URL, DISCORD_DRY_RUN,
//        GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, OAUTH_CALLBACK_URL,
//        ALLOWED_GITHUB_USERS, DISCORD_BOT_TOKEN, DISCORD_OPERATORS,
//        DISCORD_ADMINS, SATISFACTORY_ADMIN_PASSWORD, RCLONE_CONFIG,
//        RCLONE_REMOTE, RCLONE_CLOUD_PATH, CLOUD_SYNC_ENABLED,
//        BACKUP_ROOT
//
//   node server.js [--port N]          serve the dashboard + poller
//   node server.js --once              one poll cycle, never restarts
//                                      anything, logs results, exits 0
//   node server.js --reset-admin-password
//                                      remove the admin password, sign
//                                      everyone out, exit (then restart)
//
// Thresholds verbatim from SPEC §3.5 / babysitter.sh — do not retune:
//   poll 60s, fail threshold 6, start grace 600s, restart cooldown 1800s,
//   hourly backup 3600s, idle auto-stop after idle_timeout_hours (48).
//
// Optional sibling modules are loaded dynamically and NEVER crash the
// server when missing:
//   ./lib/games/satisfactory.js — game adapter (health/players/snapshot)
//   ./lib/backup.js             — local backups (doLocalBackup, ...)
//   ./lib/cloud.js              — rclone cloud sync
//   ./lib/discord.js            — webhook pings (sendChange/sendFailure)
//   ./lib/discord-bot.js        — Discord bot (startBot)
// A mutation that needs a missing module answers 503 '... not ready'
// instead of crashing. Discord pings fall back to a console log.

import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import {
  readFileSync, readdirSync, existsSync, rmSync,
} from 'node:fs';
import { cp, rm, stat, readdir, lchown } from 'node:fs/promises';
import { dirname, join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore } from './lib/store.js';
import {
  setServerSecret, deleteServerSecret, deleteServerSecrets,
  getGlobalSecret, setGlobalSecret, deleteGlobalSecret,
} from './lib/secrets.js';
import {
  loadSecret, signToken, verifyToken, canPerform, makeState, SESSION_MAX_AGE,
} from './lib/auth.js';
import {
  passwordProblem, hashPassword, verifyPassword, makeSetupCode, matchesSetupCode, createThrottle,
} from './lib/password.js';
import {
  nextDue, isIdleDue, updateMode, isUpdateDue, dailyBackupSchedule,
  idleTimeoutHours, defaultIdleTimeoutHours,
} from './lib/scheduler.js';
import * as docker from './lib/docker.js';
import { unsafeDataDirReason } from './lib/paths.js';

const ROOT = dirname(fileURLToPath(import.meta.url));
const ARGS = process.argv.slice(2);
const ONCE = ARGS.includes('--once');
const PORT_ARG = ARGS.includes('--port') ? Number(ARGS[ARGS.indexOf('--port') + 1]) : null;
const PORT = Number.isInteger(PORT_ARG) && PORT_ARG > 0 ? PORT_ARG : parseInt(process.env.PORT || '8478', 10);
const DB_PATH = process.env.DB_PATH || join(ROOT, '.dev-gameserver.db');
const TZ = process.env.TZ || 'America/Chicago';
const DISCORD_WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL || '';
// The webhook set in the dashboard (secrets file) wins; DISCORD_WEBHOOK_URL
// in .env is the fallback. Read on every send, so a change applies at once.
const WEBHOOK_SECRET_KEY = 'discord_webhook_url';
function discordWebhookUrl() {
  return getGlobalSecret(WEBHOOK_SECRET_KEY) || DISCORD_WEBHOOK_URL;
}
function discordWebhookSource() {
  if (getGlobalSecret(WEBHOOK_SECRET_KEY)) return 'dashboard';
  if (DISCORD_WEBHOOK_URL) return 'env';
  return null;
}
const DISCORD_DRY_RUN = process.env.DISCORD_DRY_RUN === '1';
const BACKUP_ROOT = process.env.BACKUP_ROOT || '/mnt/user/backups/game-servers';
const CLOUD_SYNC_ENABLED = ['1', 'true', 'yes', 'on'].includes(
  String(process.env.CLOUD_SYNC_ENABLED || '').trim().toLowerCase(),
);
const RCLONE_CONFIG = process.env.RCLONE_CONFIG || '/config/rclone/rclone.conf';

const GITHUB_CLIENT_ID = process.env.GITHUB_CLIENT_ID || '';
const GITHUB_CLIENT_SECRET = process.env.GITHUB_CLIENT_SECRET || '';
const OAUTH_CALLBACK_URL =
  process.env.OAUTH_CALLBACK_URL || 'https://game-server-manager.<your-tailnet>.ts.net:8450/api/oauth/callback';
const ALLOWED_GITHUB_USERS = String(process.env.ALLOWED_GITHUB_USERS || '')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const DISCORD_BOT_TOKEN = process.env.DISCORD_BOT_TOKEN || '';

const COOKIE_NAME = 'gsm_session';
const OAUTH_STATE_COOKIE = 'gsm_oauth_state';
const USERNAME_RE = /^[a-zA-Z0-9_-]{2,24}$/;
const SERVER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SECRET_KEY_RE = /(password|passwd|secret|token|api[_-]?key|private)/i;

// Thresholds verbatim from babysitter.sh (SPEC §3.5).
const FAIL_THRESHOLD = 6;
const START_GRACE_S = 600;
const RESTART_COOLDOWN_S = 1800;
const POLL_INTERVAL_S = 60;
const HOURLY_BACKUP_S = 3600;
// After a failed (or skipped: no saves) scheduled backup, wait this long
// before trying again — never retry, and red-ping, every poll.
const BACKUP_RETRY_S = 3600;
const TICK_MS = 30 * 1000;
const MAX_BODY = 1024 * 1024;

const oauthEnabled = () => Boolean(GITHUB_CLIENT_ID && GITHUB_CLIENT_SECRET);

// Local admin password: the hash lives in the 0600 secrets file.
const PASSWORD_KEY = 'admin_password_hash';
const passwordSet = () => Boolean(getGlobalSecret(PASSWORD_KEY));
const passwordThrottle = createThrottle();
// Needed to set the first password; printed to the log, never sent anywhere.
let setupCode = null;
function currentSetupCode() {
  if (!setupCode) {
    setupCode = makeSetupCode();
    console.log(`[auth] No admin password is set. Setup code: ${setupCode} (enter it on the dashboard to set one).`);
  }
  return setupCode;
}

// ---------------------------------------------------------------------------
// Store + session secret
// ---------------------------------------------------------------------------

loadSecret(DB_PATH);
const store = openStore(DB_PATH);

if (ARGS.includes('--reset-admin-password')) {
  deleteGlobalSecret(PASSWORD_KEY);
  // A new session secret on the next start, so old logins stop working.
  rmSync(`${DB_PATH}.secret`, { force: true });
  console.log('Admin password removed. Restart the container now: that signs everyone out and prints a new setup code in the log.');
  process.exit(0);
}

// In-memory runtime state (not in the DB; grace/restart times are also
// mirrored into last_state so a process restart does not lose them).
const graceUntil = new Map(); // name -> ms epoch
const lastPollAt = new Map(); // name -> ms epoch
const pollInFlight = new Set(); // names currently being polled
// Servers in the middle of a restore or update. The poller and the
// lifecycle actions leave them alone — e.g. the poller must never
// auto-start a container a restore stopped to replace its saves.
const maintenance = new Set();
const warnedAdapterMissing = new Set();

// A pending update awaiting health verification lives in last_state
// (not just memory), so a manager restart does not lose it.
function getPendingUpdate(name) {
  return store.getServer(name)?.last_state?.pending_update || null;
}
function setPendingUpdate(name, pending) {
  store.patchLastState(name, { pending_update: pending || undefined });
}

async function withMaintenance(name, fn) {
  if (maintenance.has(name)) throw httpError(409, `${name} is busy with a restore or update — try again when it finishes`);
  maintenance.add(name);
  try {
    return await fn();
  } finally {
    maintenance.delete(name);
  }
}

// ---------------------------------------------------------------------------
// Optional modules (dynamic import; missing file => null, never a crash)
// ---------------------------------------------------------------------------

const moduleCache = new Map();
async function loadOptional(rel) {
  if (moduleCache.has(rel)) return moduleCache.get(rel);
  const abs = join(ROOT, rel);
  if (!existsSync(abs)) {
    moduleCache.set(rel, null);
    return null;
  }
  try {
    const mod = await import(abs);
    moduleCache.set(rel, mod);
    return mod;
  } catch (e) {
    console.log(`[modules] failed to load ${rel}: ${e.message}`);
    moduleCache.set(rel, null);
    return null;
  }
}

// Throws an error with .status = 503 when the module is not installed.
// Mutation handlers turn that into a 503 '... not ready' response.
async function requireModule(rel, label) {
  const mod = await loadOptional(rel);
  if (!mod) {
    const e = new Error(`${label} not ready — ${rel} is not installed yet`);
    e.status = 503;
    throw e;
  }
  return mod;
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

// ---------------------------------------------------------------------------
// Discord notify (webhook). Missing discord.js => console log, never crash.
// ---------------------------------------------------------------------------

async function notify(kind, { title, summary, mention = '' }) {
  const mod = await loadOptional('./lib/discord.js');
  if (!mod) {
    console.log(`[discord:${kind}] ${title} — ${summary} (discord.js not installed)`);
    return;
  }
  const args = {
    webhookUrl: discordWebhookUrl(),
    dryRun: DISCORD_DRY_RUN,
    title,
    summary,
    mention,
  };
  try {
    if (kind === 'failure' && typeof mod.sendFailure === 'function') {
      await mod.sendFailure({ ...args, failures: 1, lastError: summary });
    } else if (kind === 'change' && typeof mod.sendChange === 'function') {
      await mod.sendChange(args);
    } else if (typeof mod.sendInfo === 'function') {
      await mod.sendInfo(args);
    } else {
      console.log(`[discord:${kind}] ${title} — ${summary} (no send function in discord.js)`);
    }
  } catch (e) {
    console.log(`[discord] ping failed: ${e.message}`);
  }
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}
function err(res, status, message) {
  return json(res, status, { error: message });
}
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(httpError(413, 'body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(httpError(400, 'invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}
// The dashboard's own files, listed once at start. A request can only pick one
// of these, so no path in a request ever reaches the disk.
const PUBLIC_FILES = new Map(readdirSync(join(ROOT, 'public'), { withFileTypes: true })
  .filter((f) => f.isFile())
  .map((f) => [`/${f.name}`, join(ROOT, 'public', f.name)]));
PUBLIC_FILES.set('/', PUBLIC_FILES.get('/index.html'));

function serveStatic(req, res) {
  const file = PUBLIC_FILES.get(req.url.split('?')[0]);
  if (!file) return err(res, 404, 'Not found');
  const types = {
    '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
    '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml',
  };
  // Never cache the dashboard: after a redeploy the browser must fetch
  // the new app.js, or a fix (e.g. the live port check) looks broken
  // until a hard refresh. The files are tiny; re-fetching is cheap.
  // Proven Nov 28, 2026: the server had the new check, the browser
  // served a cached app.js without it.
  res.writeHead(200, {
    'Content-Type': (types[extname(file)] || 'application/octet-stream') + '; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(readFileSync(file));
}

// ---------------------------------------------------------------------------
// Auth helpers
// ---------------------------------------------------------------------------

function getCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const pair of header.split(';')) {
    const i = pair.indexOf('=');
    if (i < 0) continue;
    if (pair.slice(0, i).trim() === name) return pair.slice(i + 1).trim();
  }
  return null;
}
function authUser(req) {
  const uid = verifyToken(getCookie(req, COOKIE_NAME));
  if (!uid) return null;
  return store.getUserById(uid);
}
// Secure whenever login runs over HTTPS (the Tailscale URL), so the
// session cookie is never sent over plain HTTP.
const COOKIE_SECURE = /^https:/i.test(OAUTH_CALLBACK_URL) ? '; Secure' : '';
function setSessionCookie(res, userId, secure = COOKIE_SECURE) {
  const expiry = Math.floor(Date.now() / 1000) + SESSION_MAX_AGE;
  res.setHeader(
    'Set-Cookie',
    `${COOKIE_NAME}=${signToken(userId, expiry)}; Path=/; HttpOnly; SameSite=Lax${secure}; Max-Age=${SESSION_MAX_AGE}`,
  );
}
// Password login must work on plain-HTTP LAN addresses too, where a browser
// drops a Secure cookie. So it follows the request: Secure only behind HTTPS
// (the Tailscale sidecar sets X-Forwarded-Proto).
const secureFor = (req) => (req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '');

// The one local account behind the admin password (no GitHub id).
const isLocalAdmin = (u) => u.github_id == null && (u.username === 'admin' || u.username === 'local-admin');
function localAdmin() {
  const existing = store.listUsers().find(isLocalAdmin);
  if (existing) return existing;
  const username = store.getUserByUsername('admin') ? 'local-admin' : 'admin';
  return store.createUser({ username, role: 'admin' });
}

// Cross-site request guard for every mutating API call. Without it, any
// web page the user visits could POST here (a "simple" cross-site request
// needs no CORS preflight). On top of the SameSite=Lax session cookie, two
// independent checks:
//  - Sec-Fetch-Site (sent by every current browser) must be same-origin
//    (or none: typed/bookmarked, or a non-browser client like curl).
//  - Content-Type must be application/json, which a cross-site page
//    cannot send without a CORS preflight this server never approves.
function crossSiteRejection(req) {
  const site = String(req.headers['sec-fetch-site'] || '');
  if (site && site !== 'same-origin' && site !== 'none') {
    return [403, 'Cross-site request refused'];
  }
  const ct = String(req.headers['content-type'] || '');
  if (!/^application\/json\b/i.test(ct)) {
    return [415, 'Content-Type must be application/json'];
  }
  return null;
}
// Reads: login required once there is a way to log in (GitHub OAuth or the
// admin password), else public on tailnet.
function requireRead(req, res) {
  if (!oauthEnabled() && !passwordSet()) return { anonymous: true };
  const user = authUser(req);
  if (!user) {
    err(res, 401, 'Not logged in');
    return null;
  }
  return user;
}
// Mutations: always login + role. With neither GitHub OAuth nor an admin
// password set up, nobody can log in.
function requireAction(req, res, action) {
  const user = authUser(req);
  if (!user) {
    err(res, 401, 'Not logged in');
    return null;
  }
  if (!canPerform(user.role, action)) {
    err(res, 403, `Role ${user.role} cannot perform ${action}`);
    return null;
  }
  return user;
}

// ---------------------------------------------------------------------------
// Config redaction — passwords are never returned, only set:true/false.
// ---------------------------------------------------------------------------

function redactConfig(config) {
  if (!config || typeof config !== 'object') return config;
  const out = Array.isArray(config) ? [] : {};
  for (const [k, v] of Object.entries(config)) {
    if (SECRET_KEY_RE.test(k)) {
      out[k] = { set: v !== '' && v != null && v !== false };
    } else if (v && typeof v === 'object') {
      out[k] = redactConfig(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

// Split an env object into safe-to-store values + secret flags. Secret
// values are never persisted in the DB (SPEC §5).
function splitEnvSecrets(env) {
  const safe = {};
  const flags = {};
  for (const [k, v] of Object.entries(env || {})) {
    if (SECRET_KEY_RE.test(k)) {
      flags[`${k.toLowerCase()}_set`] = v !== '' && v != null;
      if (/admin/i.test(k)) flags.admin_password_set = v !== '' && v != null;
      if (/join/i.test(k)) flags.join_password_set = v !== '' && v != null;
    } else {
      safe[k] = v;
    }
  }
  return { safe, flags };
}

// Seconds since the container started, as of the last poll's reading.
function uptimeSeconds(state, startedAt) {
  const since = Date.parse(startedAt);
  if (state !== 'running' || !Number.isFinite(since)) return null;
  return Math.max(0, Math.floor((Date.now() - since) / 1000));
}

function publicServer(s) {
  const cfg = s.config || {};
  const ls = s.last_state || {};
  let nextIdleCheck = null;
  if (s.idle_since) {
    const idleMs = idleTimeoutHours(s) * 3600 * 1000;
    const since = Date.parse(s.idle_since);
    if (Number.isFinite(since)) nextIdleCheck = new Date(since + idleMs).toISOString();
  }
  // Whether the latest backup has been synced to the cloud, so the card
  // can say so in plain words. Derived from the backup row at read time:
  // a newer local backup resets it until that backup is synced.
  let lastBackupCloud = false;
  try {
    const rows = store.listBackups(s.name, 1);
    lastBackupCloud = !!(rows.length && rows[0].cloud_path);
  } catch { lastBackupCloud = false; }
  return {
    name: s.name,
    title: s.title,
    game: s.game,
    enabled: s.enabled,
    state: s.state,
    players: ls.players ?? null,
    session: ls.session ?? null,
    healthy: ls.healthy ?? null,
    cpu: ls.cpu ?? null,
    mem: ls.mem ?? null,
    version: ls.version ?? null,
    image: ls.image ?? null,
    idle_since: s.idle_since,
    next_idle_check: nextIdleCheck,
    // Effective settings (defaults applied) for the card and Settings form.
    idle_timeout_hours: idleTimeoutHours(s),
    update_mode: updateMode(s),
    uptime: uptimeSeconds(s.state, ls.started_at),
    last_run_at: s.last_run_at,
    last_ok_at: s.last_ok_at,
    last_backup_at: ls.last_backup_at ?? null,
    last_backup_kind: ls.last_backup_kind ?? null,
    last_backup_cloud: lastBackupCloud,
    admin_password_set: cfg.admin_password_set === true,
    consecutive_failures: s.consecutive_failures,
    config: redactConfig(cfg),
  };
}

function containerFor(server) {
  return server.config?.container || server.name;
}
function imageFor(server) {
  return server.config?.image || '';
}

// Grace: in-memory map first, then the persisted last_state copy (so a
// process restart does not lose the post-start grace).
function graceUntilFor(server) {
  const mem = graceUntil.get(server.name);
  if (mem) return mem;
  const persisted = server.last_state?.grace_until;
  return persisted ? Date.parse(persisted) : 0;
}
function setGrace(server, seconds = START_GRACE_S) {
  const until = Date.now() + seconds * 1000;
  graceUntil.set(server.name, until);
  store.patchLastState(server.name, { grace_until: new Date(until).toISOString() });
}

function busyResult(server) {
  return { ok: false, error: `${server.title} is busy with a restore or update — try again when it finishes.` };
}

// ---------------------------------------------------------------------------
// Lifecycle core (shared by HTTP handlers, the Discord bot, and the poller)
// ---------------------------------------------------------------------------

// The game updates itself when its container boots, so a start covers any
// scheduled update missed while the server was down. Without this, a server
// back from a pause would be "due" and restart on whoever is just joining.
function skipMissedUpdate(name) {
  store.patchLastState(name, { last_update_at: new Date().toISOString() });
}

async function lifecycleStart(server, actor) {
  if (maintenance.has(server.name)) return busyResult(server);
  const container = containerFor(server);
  const run = await docker.isRunning(container);
  if (!run.ok) return { ok: false, error: run.error };
  if (run.running) {
    if (server.state === 'paused') skipMissedUpdate(server.name);
    store.setServerState(server.name, { state: 'running', idle_since: null });
    return { ok: true, note: 'already running', text: `${server.title} is already running.` };
  }
  const st = await docker.start(container);
  if (!st.ok) {
    store.recordEvent(server.name, 'start', 'failed', `Start failed: ${st.error}`, { error: st.error }, actor);
    return { ok: false, error: st.error };
  }
  setGrace(server);
  skipMissedUpdate(server.name);
  store.setServerState(server.name, { state: 'running', idle_since: null, consecutive_failures: 0 });
  store.recordEvent(server.name, 'start', 'ok', 'Started by ' + actor, { manual: true }, actor);
  await notify('change', { title: server.title, summary: `${server.title} is up — players can join now.`, mention: server.config?.discord_mention || '' });
  return { ok: true, text: `${server.title} started.` };
}

// Best-effort SaveGame snapshot before a stop/restart/update: ask the
// game to write a fresh save, wait 10 s (babysitter behaviour), then let
// the caller proceed. Never throws and never blocks the caller — a failed
// snapshot logs and the operation continues with the current files.
// Only runs when an admin password is set for the server (the snapshot
// needs an Administrator login); without one the server's autosave is
// the safety net.
async function requestSaveSnapshot(server, context) {
  if (!server.config?.admin_password_set) return;
  const adapter = await loadOptional('./lib/games/satisfactory.js');
  if (!adapter || typeof adapter.requestSnapshot !== 'function') return;
  try {
    const snap = await adapter.requestSnapshot(server);
    if (snap.ok) {
      await new Promise((r) => setTimeout(r, 10000));
    } else {
      console.log(`[${context}] ${server.name}: snapshot failed (${snap.error}) — continuing without a fresh save`);
    }
  } catch (e) {
    console.log(`[${context}] ${server.name}: snapshot error (${e.message}) — continuing without a fresh save`);
  }
}

async function lifecycleStop(server, actor, { pause = false } = {}) {
  if (maintenance.has(server.name)) return busyResult(server);
  const container = containerFor(server);
  const run = await docker.isRunning(container);
  if (!run.ok) return { ok: false, error: run.error };
  if (run.running) {
    // Save the world first when we can, so a stop never loses the last
    // minutes of play to the autosave interval.
    await requestSaveSnapshot(server, 'stop');
    const st = await docker.stop(container);
    if (!st.ok) {
      store.recordEvent(server.name, 'stop', 'failed', `Stop failed: ${st.error}`, { error: st.error }, actor);
      return { ok: false, error: st.error };
    }
  }
  const state = pause ? 'paused' : 'stopped';
  store.setServerState(server.name, { state });
  store.recordEvent(
    server.name, pause ? 'pause' : 'stop', 'ok',
    pause ? `Paused by ${actor} — stays down until someone starts it.`
          : `Stopped by ${actor} — the manager will restart it if it stays down.`,
    { manual: true, pause }, actor,
  );
  await notify('change', {
    title: server.title,
    summary: pause ? `${server.title} paused — stays down until someone starts it.`
                   : `${server.title} stopped.`,
    mention: server.config?.discord_mention || '',
  });
  return {
    ok: true,
    text: pause ? `${server.title} paused — stays down until someone starts it.`
                : `${server.title} stopped — the manager will restart it if it stays down.`,
  };
}

async function lifecycleRestart(server, actor) {
  if (maintenance.has(server.name)) return busyResult(server);
  const container = containerFor(server);
  const run = await docker.isRunning(container);
  if (run.ok && run.running) {
    await requestSaveSnapshot(server, 'restart');
  }
  const r = await docker.restart(container);
  if (!r.ok) {
    store.recordEvent(server.name, 'restart', 'failed', `Restart failed: ${r.error}`, { error: r.error }, actor);
    return { ok: false, error: r.error };
  }
  setGrace(server);
  store.setServerState(server.name, { state: 'running', consecutive_failures: 0 });
  store.recordEvent(server.name, 'restart', 'ok', 'Restarted by ' + actor, { manual: true }, actor);
  await notify('change', { title: server.title, summary: `${server.title} restarted.`, mention: server.config?.discord_mention || '' });
  return { ok: true, text: `${server.title} restarted.` };
}

// ---------------------------------------------------------------------------
// Backups / cloud (delegate to the sibling modules when installed)
// ---------------------------------------------------------------------------

// keep: a backup folder that pruning must leave alone.
async function runBackup(server, kind, actor, { keep = null } = {}) {
  const mod = await requireModule('./lib/backup.js', 'backup');
  if (typeof mod.doLocalBackup !== 'function') {
    throw httpError(503, 'backup module does not implement doLocalBackup');
  }
  const res = await mod.doLocalBackup(server, kind, { backupRoot: BACKUP_ROOT, store });
  if (!res.ok) return res;
  // doLocalBackup records the row itself when passed `store`; if it did
  // not, record it here.
  let backupId = null;
  if (!res.id) {
    const rows = store.listBackups(server.name, 1);
    if (rows.length && rows[0].local_path === (res.localPath || res.local_path)) backupId = rows[0].id;
  } else {
    backupId = res.id;
  }
  const at = new Date().toISOString();
  const patch = { last_backup_at: at, last_backup_kind: kind };
  if (kind === 'daily') patch.last_daily_backup_at = at;
  store.patchLastState(server.name, patch);
  try {
    if (typeof mod.pruneLocalBackups === 'function') {
      // Pass the store so pruned folders lose their DB rows too.
      const fresh = store.getServer(server.name) || server;
      const pruned = await mod.pruneLocalBackups(fresh, BACKUP_ROOT, { store, keep });
      if (!pruned.ok) console.log(`[backup] prune failed for ${server.name}: ${pruned.error}`);
    }
  } catch (e) {
    console.log(`[backup] prune failed for ${server.name}: ${e.message}`);
  }
  return { ...res, backupId };
}

async function syncDailyToCloud(server, backupRow) {
  if (!CLOUD_SYNC_ENABLED) return { ok: false, error: 'cloud sync is not configured (CLOUD_SYNC_ENABLED is off)' };
  const mod = await requireModule('./lib/cloud.js', 'cloud sync');
  if (typeof mod.syncBackupToCloud !== 'function') {
    throw httpError(503, 'cloud module does not implement syncBackupToCloud');
  }
  const res = await mod.syncBackupToCloud(backupRow, server);
  if (!res.ok) return res;
  store.setBackupCloud(backupRow.id, res.cloudPath || res.cloud_path);
  try {
    if (typeof mod.pruneCloud === 'function') {
      // Only prune after a successful sync (SPEC §4.2).
      const pruned = await mod.pruneCloud(server, 30, { afterSync: true });
      if (!pruned.ok) console.log(`[cloud] prune failed for ${server.name}: ${pruned.error}`);
    }
  } catch (e) {
    console.log(`[cloud] prune failed for ${server.name}: ${e.message}`);
  }
  return res;
}

// ---------------------------------------------------------------------------
// Update flow (SPEC §3.7): check -> snapshot + pre-update backup -> pull +
// restart -> verify via the poller. Rollback is NOT automatic: on failed
// verification the poller red-pings with the pre-update backup id and a
// human restores from the dashboard. The pre-update backup is mandatory —
// if it fails, the update aborts before anything is pulled.
// ---------------------------------------------------------------------------

async function runUpdate(server, actor, opts = {}) {
  return withMaintenance(server.name, () => runUpdateLocked(server, actor, opts));
}

// Name the old container is kept under during an update, so a failed
// update can be rolled back by hand. Container names max out at 64 chars.
function previousContainerName(container) {
  const suffix = '-pre-update';
  return container.slice(0, 64 - suffix.length) + suffix;
}

// Recreate a manager-deployed container on a new image: same name, port
// bindings, bind mounts, env, restart policy, network and CPU/memory limits
// as the old one.
// The old container is stopped and renamed (not removed) so it can be
// brought back if the new one fails verification; the poller removes it
// once the new container is healthy.
async function recreateContainer(server, inspectData) {
  const container = containerFor(server);
  const previous = previousContainerName(container);
  const existingPrev = await docker.inspect(previous);
  if (!existingPrev.ok) return { ok: false, error: `docker inspect failed: ${existingPrev.error}` };
  if (existingPrev.data) {
    return {
      ok: false,
      error: `container ${previous} from an earlier update still exists — remove it (or roll back to it) before updating again`,
    };
  }

  // Env: the old container's env minus what the old image itself set
  // (PATH, HOME, ...) so the new image's own defaults win. Secrets such as
  // the admin password ride along here in memory only — never stored.
  const oldImage = await docker.imageInspect(inspectData.Image);
  const imageDefaults = new Set(oldImage.ok && oldImage.data ? oldImage.data.Config?.Env || [] : []);
  const env = {};
  for (const entry of inspectData.Config?.Env || []) {
    if (imageDefaults.has(entry)) continue;
    const i = entry.indexOf('=');
    if (i > 0) env[entry.slice(0, i)] = entry.slice(i + 1);
  }
  const ports = parseInspectPorts(inspectData);
  const volumes = (inspectData.Mounts || [])
    .filter((m) => m.Type === 'bind')
    .map((m) => `${m.Source}:${m.Destination}${m.RW === false ? ':ro' : ''}`);
  const policy = inspectData.HostConfig?.RestartPolicy?.Name;
  const restart = policy && policy !== 'no' ? policy : null;
  const netMode = inspectData.HostConfig?.NetworkMode;
  const network = netMode && !['default', 'bridge'].includes(netMode) ? netMode : null;
  // 0 means no limit.
  const cpus = inspectData.HostConfig?.NanoCpus ? String(inspectData.HostConfig.NanoCpus / 1e9) : null;
  const memory = inspectData.HostConfig?.Memory ? `${inspectData.HostConfig.Memory}b` : null;

  if (inspectData.State?.Running) {
    const stopped = await docker.stop(container);
    if (!stopped.ok) return { ok: false, error: `could not stop ${container}: ${stopped.error}` };
  }
  const renamed = await docker.rename(container, previous);
  if (!renamed.ok) return { ok: false, error: `could not rename ${container}: ${renamed.error}` };

  const created = await docker.runCreate({
    container, image: imageFor(server), ports, volumes, env, restart, network, cpus, memory,
  });
  if (!created.ok) {
    // Put the old container back exactly as it was.
    await docker.remove(container).catch(() => {});
    const back = await docker.rename(previous, container);
    if (back.ok) await docker.start(container);
    return { ok: false, error: `docker run on the new image failed: ${created.error} — old container restored` };
  }
  return { ok: true, previous, id: created.id };
}

async function runUpdateLocked(server, actor, { confirm = false, scheduled = false } = {}) {
  const adapter = await loadOptional('./lib/games/satisfactory.js');
  if (!adapter) throw httpError(503, 'adapter not ready — lib/games/satisfactory.js is not installed yet');
  const image = imageFor(server);
  if (!image) throw httpError(400, 'Server has no image configured');

  // Players online? Manual updates need an explicit confirm; scheduled
  // updates never run while a player is online.
  let players = null;
  if (typeof adapter.getPlayerState === 'function') {
    try {
      const p = await adapter.getPlayerState(server);
      if (p.ok) players = p.count;
    } catch {
      // player check failed — treat as unknown, not as empty
    }
  }
  if (players != null && players > 0) {
    if (scheduled) {
      store.recordEvent(server.name, 'update', 'ok', 'Scheduled update skipped — players online.', { players }, 'manager');
      return { ok: true, skipped: true, reason: 'players online', players };
    }
    if (!confirm) {
      const e = httpError(409, 'Players are online — confirm the update to proceed anyway');
      e.players = players;
      throw e;
    }
  }

  // Pre-update snapshot (best effort; babysitter behaviour: warn and continue).
  await requestSaveSnapshot(server, 'update');

  // Mandatory pre-update backup — abort the update if it fails.
  // Except when there are no saves yet: nothing exists to preserve, so
  // the update proceeds with no backup to roll back to (backupId null).
  let backupId = null;
  try {
    const b = await runBackup(server, 'pre_update', actor);
    if (!b.ok && b.code !== 'no_saves') throw new Error(b.error || 'backup failed');
    backupId = b.backupId ?? null;
  } catch (e) {
    const msg = `Pre-update backup failed — update aborted: ${e.message}`;
    store.recordEvent(server.name, 'update', 'failed', msg, { error: e.message }, actor);
    await notify('failure', { title: server.title, summary: msg, mention: server.config?.discord_mention || '' });
    throw httpError(503, msg);
  }

  const before = await docker.inspect(containerFor(server));
  if (!before.ok) throw httpError(502, `docker inspect failed: ${before.error}`);
  if (!before.data) throw httpError(404, `Container not found: ${containerFor(server)}`);
  const imageBefore = before.data.Image || null;
  const pull = await docker.pull(image);
  if (!pull.ok) {
    store.recordEvent(server.name, 'update', 'failed', `Image pull failed: ${pull.error}`, { error: pull.error }, actor);
    throw httpError(502, `Image pull failed: ${pull.error}`);
  }
  const after = await docker.imageId(image);
  const imageAfter = after.ok ? after.id : null;
  const imageChanged = Boolean(imageBefore && imageAfter && imageBefore !== imageAfter);

  // `docker restart` keeps the image a container was created from, so a
  // new image only takes effect when the container is recreated. The game
  // files themselves update on every start either way (both supported
  // images run SteamCMD on boot). Only containers the manager deployed are
  // recreated: an imported Unraid container carries template labels and
  // settings the manager does not own, so for those the new image is
  // pulled and Unraid's Docker page applies it.
  let previousContainer = null;
  let note = '';
  if (imageChanged && server.config?.managed === true) {
    const rc = await recreateContainer(server, before.data);
    if (!rc.ok) {
      store.recordEvent(server.name, 'update', 'failed', `Recreate on new image failed: ${rc.error}`, { error: rc.error }, actor);
      throw httpError(502, `Recreate on new image failed: ${rc.error}`);
    }
    previousContainer = rc.previous;
    note = `Recreated on the new image; old container kept as ${rc.previous} until the new one is healthy.`;
  } else {
    const r = await docker.restart(containerFor(server));
    if (!r.ok) {
      store.recordEvent(server.name, 'update', 'failed', `Restart failed: ${r.error}`, { error: r.error }, actor);
      throw httpError(502, `Restart failed: ${r.error}`);
    }
    note = imageChanged
      ? 'New image pulled, but this container was imported — apply the image update from Unraid\'s Docker page. Game files updated on restart.'
      : 'Image already current — restarted so the game updates itself on boot.';
  }
  setGrace(server);
  store.setServerState(server.name, { state: 'running', consecutive_failures: 0 });
  setPendingUpdate(server.name, {
    backupId, imageBefore, imageAfter, previousContainer, startedAt: new Date().toISOString(),
  });
  store.recordEvent(server.name, 'update', 'ok', `Update applied — verifying health. ${note}`, { backupId, manual: !scheduled, image_changed: imageChanged, previous_container: previousContainer }, actor);
  return {
    ok: true,
    status: previousContainer ? 'recreated' : 'restarted',
    image_changed: imageChanged,
    note,
    backup_id: backupId,
    verify: 'pending — the poller verifies health and reports the result',
  };
}

async function runUpdateCheck(server) {
  const adapter = await loadOptional('./lib/games/satisfactory.js');
  if (!adapter) throw httpError(503, 'adapter not ready — lib/games/satisfactory.js is not installed yet');
  const image = imageFor(server);
  if (!image) throw httpError(400, 'Server has no image configured');
  const before = await docker.inspect(containerFor(server));
  if (!before.ok) throw httpError(502, `docker inspect failed: ${before.error}`);
  // The container's image id never changes after a pull (it is fixed at
  // create time), so compare it with the id the image NAME now points to.
  const runningImage = before.data ? before.data.Image : null;
  const pull = await docker.pull(image);
  if (!pull.ok) throw httpError(502, `Image pull failed: ${pull.error}`);
  const latest = await docker.imageId(image);
  const latestImage = latest.ok ? latest.id : null;
  let updateAvailable = null;
  if (runningImage && latestImage) updateAvailable = runningImage !== latestImage;
  return {
    ok: true,
    update_available: updateAvailable,
    image,
    running_image: runningImage,
    latest_image: latestImage,
    applies_automatically: server.config?.managed === true,
    pull_output: (pull.output || '').split('\n').pop().slice(0, 200),
  };
}

// ---------------------------------------------------------------------------
// Restore flow (SPEC §4.5). Local restore copies the backup dir into the
// save dir (rsync -a --delete semantics: clear, then copy). Cloud restore
// downloads with `rclone copy --checksum` first (cloud.js has no download
// primitive yet, so the rclone call lives here, argv-only). A pre-restore
// backup is mandatory; the server is stopped first and never restored over
// while running. On failure the server is left stopped with the
// pre-restore backup intact — a human decides the next step.
// ---------------------------------------------------------------------------

function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: opts.timeout || 600000, maxBuffer: 10 * 1024 * 1024, env: opts.env || process.env }, (error, stdout, stderr) => {
      if (error) resolve({ ok: false, error: String(stderr || error.message || '').trim().split('\n').pop().slice(0, 500) });
      else resolve({ ok: true, stdout: String(stdout || '') });
    });
  });
}

// Restored files are written by this process (root in the container);
// hand them back to whoever owned the save dir so the game — which runs
// as a non-root user — can keep writing saves.
async function chownTree(dir, uid, gid) {
  await lchown(dir, uid, gid);
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) await chownTree(full, uid, gid);
    else await lchown(full, uid, gid);
  }
}

async function runRestore(server, backup, source, actor) {
  return withMaintenance(server.name, () => runRestoreLocked(server, backup, source, actor));
}

async function runRestoreLocked(server, backup, source, actor) {
  const adapter = await loadOptional('./lib/games/satisfactory.js');
  if (!adapter) throw httpError(503, 'adapter not ready — lib/games/satisfactory.js is not installed yet');
  const backupMod = await requireModule('./lib/backup.js', 'backup');
  if (typeof backupMod.manifestChecksum !== 'function') {
    throw httpError(503, 'backup module does not implement manifestChecksum');
  }
  if (!backup.local_path) throw httpError(400, 'Backup has no local path');
  const saveDir = typeof adapter.saveDirFor === 'function' ? adapter.saveDirFor(server) : '';
  if (!saveDir) throw httpError(400, 'Server has no save dir configured');

  // 1. Mandatory pre-restore backup of the current saves — except when
  // there are no saves yet, in which case there is nothing to preserve.
  // If the server is running, ask it to save first so the backup holds
  // the latest progress (best effort, same as before a stop).
  const runningNow = await docker.isRunning(containerFor(server));
  if (runningNow.ok && runningNow.running) await requestSaveSnapshot(server, 'restore');
  const pre = await runBackup(server, 'pre_restore', actor, { keep: backup.local_path });
  if (!pre.ok && pre.code !== 'no_saves') throw httpError(503, `Pre-restore backup failed — restore aborted: ${pre.error}`);

  // 2. Resolve the source dir.
  let srcDir = backup.local_path;
  let tmpDir = null;
  if (source === 'cloud') {
    if (!backup.cloud_path) throw httpError(400, 'Backup has never been synced to the cloud');
    if (!CLOUD_SYNC_ENABLED) throw httpError(503, 'cloud sync is not configured');
    tmpDir = join(BACKUP_ROOT, '.restore-tmp', `${server.name}-${Date.now()}`);
    const dl = await execFileAsync('rclone', ['copy', backup.cloud_path, tmpDir, '--checksum'], {
      env: { ...process.env, RCLONE_CONFIG },
    });
    if (!dl.ok) {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      throw httpError(502, `Cloud download failed: ${dl.error}`);
    }
    const got = await backupMod.manifestChecksum(tmpDir);
    if (backup.checksum && got.checksum !== backup.checksum) {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      throw httpError(502, 'Cloud download checksum mismatch — current saves untouched');
    }
    srcDir = tmpDir;
  } else {
    const st = await stat(srcDir).catch(() => null);
    if (!st || !st.isDirectory()) throw httpError(404, `Local backup not found: ${srcDir}`);
  }

  // 3. Stop the server first. Never restore over a running server.
  const run = await docker.isRunning(containerFor(server));
  if (!run.ok) throw httpError(502, `docker inspect failed: ${run.error}`);
  if (run.running) {
    const stopped = await docker.stop(containerFor(server));
    if (!stopped.ok) {
      if (tmpDir) await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      throw httpError(502, `Could not stop the server: ${stopped.error}`);
    }
  }

  // 4. Copy into the save dir (clear first — same semantics as rsync --delete).
  // Owner of the existing save dir (or its parent, if there are no saves
  // yet), captured before it is deleted.
  const owner = (await stat(saveDir).catch(() => null)) || (await stat(dirname(saveDir)).catch(() => null));
  try {
    await rm(saveDir, { recursive: true, force: true });
    await cp(srcDir, saveDir, { recursive: true });
    if (owner && typeof process.getuid === 'function' && process.getuid() === 0) {
      await chownTree(saveDir, owner.uid, owner.gid);
    }
  } catch (e) {
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    // Paused, not just stopped: otherwise the poller would auto-start the
    // server on half-copied saves the moment the maintenance lock lifts.
    store.setServerState(server.name, { state: 'paused' });
    store.recordEvent(server.name, 'restore', 'failed', `Restore copy failed: ${e.message} — server left paused, pre-restore backup intact.`, { backup_id: backup.id }, actor);
    await notify('failure', { title: server.title, summary: `Restore failed during copy — server left paused, pre-restore backup intact. ${e.message}`, mention: server.config?.discord_mention || '' });
    throw httpError(502, `Restore copy failed: ${e.message} — server left paused, pre-restore backup intact.`);
  }
  if (tmpDir) await rm(tmpDir, { recursive: true, force: true }).catch(() => {});

  // 5. Verify the restored manifest matches the backup checksum (best effort).
  try {
    const got = await backupMod.manifestChecksum(saveDir);
    if (backup.checksum && got.checksum !== backup.checksum) {
      console.log(`[restore] ${server.name}: restored checksum differs from backup ${backup.id} — continuing, health check decides`);
    }
  } catch (e) {
    console.log(`[restore] ${server.name}: post-restore checksum check failed: ${e.message}`);
  }

  // 6. Start and let the poller verify health.
  setGrace(server);
  const started = await docker.start(containerFor(server));
  if (!started.ok) {
    store.setServerState(server.name, { state: 'paused' });
    store.recordEvent(server.name, 'restore', 'failed', `Restore copied but start failed: ${started.error} — server left paused.`, { backup_id: backup.id }, actor);
    throw httpError(502, `Restore copied but start failed: ${started.error}`);
  }
  store.setServerState(server.name, { state: 'running', consecutive_failures: 0 });
  store.recordEvent(server.name, 'restore', 'ok', `Restored backup #${backup.id} (${backup.kind}, ${source}) — verifying health.`, { backup_id: backup.id, source }, actor);
  return { ok: true, status: 'restored', backup_id: backup.id, verify: 'pending — the poller verifies health and reports the result' };
}

// ---------------------------------------------------------------------------
// Poller — one cycle per enabled server; a paused one is only checked for
// having been started outside the manager (SPEC §3.5/§3.8/§4.1)
// ---------------------------------------------------------------------------

// A paused server that is running was started outside the manager (Unraid's
// Docker page, a host reboot). Someone wants it up, so manage it again:
// otherwise it runs with no backups or health checks and nothing says so
// (happened Dec 18-22, 2026). Never starts or stops anything itself.
async function resumeIfStartedOutside(server) {
  const name = server.name;
  const run = await docker.isRunning(containerFor(server));
  if (!run.ok || !run.running) return false;
  // It may have been paused, resumed or put in maintenance while we asked.
  if (maintenance.has(name) || store.getServer(name)?.state !== 'paused') return false;
  setGrace(server);
  skipMissedUpdate(name);
  store.setServerState(name, { state: 'running', idle_since: null, consecutive_failures: 0 });
  store.recordEvent(name, 'start', 'changed', 'Started outside the manager while paused — backups and health checks are on again.', { outside: true }, 'manager');
  await notify('change', { title: server.title, summary: `${server.title} was started outside the manager — backups and health checks are on again.`, mention: server.config?.discord_mention || '' });
  return true;
}

async function pollServer(server, { once = false } = {}) {
  const name = server.name;
  const cfg = server.config || {};
  const container = containerFor(server);
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const result = { server: name, container };
  if (!server.enabled) {
    result.status = 'disabled';
    return result;
  }
  if (maintenance.has(name)) {
    result.status = 'busy (restore/update in progress)';
    return result;
  }
  if (server.state === 'paused') {
    if (once || !(await resumeIfStartedOutside(server))) {
      result.status = 'paused';
      return result;
    }
    server = store.getServer(name) || server;
  }
  if (pollInFlight.has(name)) {
    result.status = 'busy';
    return result;
  }
  pollInFlight.add(name);
  try {
    const isFirst = !server.last_run_at;
    store.setServerState(name, { last_run_at: nowIso });
    // Read-only snapshot of last_state at poll start. Every WRITE goes
    // through store.patchLastState with only the keys that changed, so a
    // stale copy never overwrites what setGrace / runBackup / runUpdate
    // wrote in the meantime.
    const ls = server.last_state || {};
    const pollPatch = {};

    // 1. Container alive?
    const run = await docker.isRunning(container);
    if (!run.ok) {
      console.log(`[poll] ${name}: docker unavailable (${run.error})`);
      result.status = 'docker-unavailable';
      result.error = run.error;
      return result;
    }
    if (!run.exists) {
      console.log(`[poll] ${name}: container ${container} does not exist`);
      result.status = 'container-missing';
      return result;
    }
    if (!run.running) {
      if (once) {
        result.status = 'down';
        result.action = 'would auto-start (--once never restarts anything)';
        console.log(`[poll] ${name}: container down — would auto-start (--once: no action)`);
        return result;
      }
      const st = await docker.start(container);
      if (st.ok) {
        setGrace(server);
        store.setServerState(name, { state: 'running', consecutive_failures: 0, idle_since: null });
        store.recordEvent(name, 'start', 'changed', 'Container was down — started it.', { auto: true }, 'manager');
        await notify('change', { title: server.title, summary: `${server.title} was down — started it. Give it a few minutes to come up.`, mention: cfg.discord_mention || '' });
        result.status = 'auto-started';
      } else {
        store.recordEvent(name, 'start', 'failed', `Auto-start failed: ${st.error}`, { error: st.error }, 'manager');
        await notify('failure', { title: server.title, summary: `${server.title} is down and docker start failed — needs a human. ${st.error}`, mention: cfg.discord_mention || '' });
        result.status = 'auto-start-failed';
        result.error = st.error;
      }
      return result;
    }

    pollPatch.started_at = run.startedAt;

    // 2. Stats (at most once per poll — the poll itself is 60 s).
    try {
      const s = await docker.stats(container);
      if (s.ok && s.stats) {
        pollPatch.cpu = s.stats.cpu;
        pollPatch.mem = s.stats.mem;
      }
    } catch {
      // stats are display-only; never fail a poll
    }

    // 3. Health via the adapter (if installed).
    const adapter = await loadOptional('./lib/games/satisfactory.js');
    let healthy = null;
    if (adapter && typeof adapter.healthCheck === 'function') {
      try {
        const h = await adapter.healthCheck(server);
        healthy = h.healthy === true ? true : h.healthy === false ? false : null;
        if (h.ok === false) healthy = false;
      } catch (e) {
        console.log(`[poll] ${name}: health error: ${e.message}`);
        healthy = false;
      }
    } else if (!warnedAdapterMissing.has(name)) {
      warnedAdapterMissing.add(name);
      console.log(`[poll] ${name}: adapter not ready — container check only`);
    }
    pollPatch.healthy = healthy;

    const inGrace = graceUntilFor(server) > now;
    let failures = server.consecutive_failures || 0;
    const pending = ls.pending_update || null;
    if (healthy === true) {
      if (failures > 0) console.log(`[poll] ${name}: healthy again — failure counter reset`);
      failures = 0;
      store.setServerState(name, { consecutive_failures: 0, last_ok_at: nowIso });
      // A pending update that just went healthy is verified.
      if (pending) {
        setPendingUpdate(name, null);
        let cleanup = '';
        if (pending.previousContainer) {
          const removed = await docker.remove(pending.previousContainer);
          cleanup = removed.ok || /no such container/i.test(removed.error || '')
            ? ` Old container ${pending.previousContainer} removed.`
            : ` Could not remove old container ${pending.previousContainer}: ${removed.error}`;
        }
        store.recordEvent(name, 'update', 'ok', `Update verified — server healthy.${cleanup}`, {}, 'manager');
        await notify('change', { title: server.title, summary: `${server.title} updated and healthy.`, mention: cfg.discord_mention || '' });
      }
    } else if (healthy === false && !inGrace) {
      failures += 1;
      store.setServerState(name, { consecutive_failures: failures });
      // >=, not ===: if the threshold is reached during the restart
      // cooldown, the counter keeps climbing and the restart must still
      // happen once the cooldown ends.
      if (failures >= FAIL_THRESHOLD) {
        const lastRestart = ls.last_restart_at ? Date.parse(ls.last_restart_at) : 0;
        if (once) {
          result.action = 'would restart (fail threshold reached) — --once never restarts anything';
          console.log(`[poll] ${name}: health failed ${failures}x — would restart (--once: no action)`);
        } else if (now - lastRestart >= RESTART_COOLDOWN_S * 1000) {
          // The cooldown also applies to a failed restart, so a broken
          // docker restart pings once per cooldown, not every poll.
          pollPatch.last_restart_at = nowIso;
          const r = await docker.restart(container);
          if (r.ok) {
            setGrace(server);
            failures = 0;
            store.setServerState(name, { consecutive_failures: 0 });
            store.recordEvent(name, 'restart', 'changed', 'Server stopped responding — restarted it.', { auto: true }, 'manager');
            await notify('failure', { title: server.title, summary: `${server.title} stopped responding — restarted it.`, mention: cfg.discord_mention || '' });
            if (pending) {
              // Update verification failed: do NOT auto-restore. Red-ping
              // with the pre-update backup id; a human restores it.
              setPendingUpdate(name, null);
              const backupNote = pending.backupId
                ? `pre-update backup #${pending.backupId} is available; restore it from the dashboard.`
                : 'no pre-update backup was needed — no saves existed before the update.';
              const containerNote = pending.previousContainer
                ? ` The previous container is kept as ${pending.previousContainer}: to roll back the image, remove ${container} and rename ${pending.previousContainer} back to ${container}.`
                : '';
              await notify('failure', { title: server.title, summary: `${server.title} update verification failed — ${backupNote}${containerNote}`, mention: cfg.discord_mention || '' });
              store.recordEvent(name, 'update', 'failed', `Update verification failed — ${backupNote}${containerNote}`, { backup_id: pending.backupId, previous_container: pending.previousContainer || null }, 'manager');
            }
          } else {
            store.recordEvent(name, 'restart', 'failed', `Auto-restart failed: ${r.error}`, { error: r.error }, 'manager');
            await notify('failure', { title: server.title, summary: `${server.title} stopped responding and docker restart failed — needs a human. ${r.error}`, mention: cfg.discord_mention || '' });
          }
        } else {
          console.log(`[poll] ${name}: unresponsive but restart cooldown active — waiting`);
        }
      }
    }

    // 4. Players via the adapter (count only — never invent names).
    let players = null;
    let session = null;
    if (adapter && typeof adapter.getPlayerState === 'function') {
      try {
        const p = await adapter.getPlayerState(server);
        if (p.ok) {
          players = p.count;
          session = p.session;
        } else {
          console.log(`[poll] ${name}: API login failed — set admin password if a client join password is configured`);
        }
      } catch (e) {
        console.log(`[poll] ${name}: player check error: ${e.message}`);
      }
    }
    if (typeof players === 'number') {
      const prev = typeof ls.players === 'number' ? ls.players : null;
      // First-ever poll establishes the baseline — never pings on first run.
      if (!isFirst && prev !== null) {
        if (prev === 0 && players > 0) {
          await notify('change', { title: server.title, summary: `Someone joined ${server.title} — ${players} online${session ? ` (session '${session}')` : ''}.`, mention: cfg.discord_mention || '' });
        } else if (players > prev) {
          await notify('change', { title: server.title, summary: `Another player joined ${server.title} — ${players} online.`, mention: cfg.discord_mention || '' });
        } else if (players === 0 && prev > 0) {
          await notify('change', { title: server.title, summary: `Last player left — ${server.title} is empty.`, mention: cfg.discord_mention || '' });
        }
      }
      // Idle timer: set when the count first hits 0, cleared on any join.
      let idleSince = server.idle_since;
      if (players === 0 && !idleSince) {
        idleSince = nowIso;
        store.setServerState(name, { idle_since: idleSince });
      } else if (players > 0 && idleSince) {
        idleSince = null;
        store.setServerState(name, { idle_since: null });
      }
      pollPatch.players = players;
      if (session) pollPatch.session = session;
      server = { ...server, idle_since: idleSince };
    }

    const newState = failures >= FAIL_THRESHOLD ? 'failed' : 'running';
    store.setServerState(name, { state: newState });
    store.patchLastState(name, pollPatch);

    // 5. Idle auto-stop (SPEC §3.8): 0 players for the idle timeout.
    const idleHours = idleTimeoutHours(server);
    if (typeof players === 'number' && players === 0 && isIdleDue(server, now)) {
      if (once) {
        result.action = 'would idle-stop (empty for idle timeout) — --once never stops anything';
        console.log(`[poll] ${name}: empty for idle timeout — would stop + pause (--once: no action)`);
      } else {
        await requestSaveSnapshot(server, 'idle-stop');
        const stopped = await docker.stop(container);
        if (stopped.ok) {
          store.setServerState(name, { state: 'paused' });
          store.recordEvent(name, 'stop', 'changed', `Empty for ${idleHours}h — stopped to save resources (paused).`, { auto: true, idle: true }, 'manager');
          await notify('change', { title: server.title, summary: `${server.title} empty for ${idleHours}h — stopping to save resources.`, mention: cfg.discord_mention || '' });
          result.status = 'idle-stopped';
          return result;
        }
        console.log(`[poll] ${name}: idle-stop failed: ${stopped.error}`);
      }
    }

    // 6. Scheduled updates (weekly, only when empty; manual mode disables).
    if (updateMode(server) !== 'manual' && typeof players === 'number') {
      const lastUpdateAt = ls.last_update_at ? Date.parse(ls.last_update_at) : null;
      if (lastUpdateAt == null) {
        // No baseline yet — establish it, never update on first run.
        store.patchLastState(name, { last_update_at: nowIso });
      } else if (isUpdateDue(server, lastUpdateAt, now)) {
        if (once) {
          console.log(`[poll] ${name}: scheduled update due — would update (--once: no action)`);
          result.action = 'would run scheduled update (--once: no action)';
        } else if (players > 0) {
          console.log(`[poll] ${name}: scheduled update due but players online — skipping this run`);
          store.patchLastState(name, { last_update_at: nowIso });
          store.recordEvent(name, 'update', 'ok', 'Scheduled update skipped — players online.', { players }, 'manager');
        } else {
          try {
            const u = await runUpdate(store.getServer(name) || server, 'manager', { scheduled: true, confirm: true });
            if (!u.skipped) store.patchLastState(name, { last_update_at: nowIso });
          } catch (e) {
            console.log(`[poll] ${name}: scheduled update failed: ${e.message}`);
            store.patchLastState(name, { last_update_at: nowIso });
            store.recordEvent(name, 'update', 'failed', `Scheduled update failed: ${e.message}`, { error: e.message }, 'manager');
          }
        }
      }
    }

    // 7. Backups: hourly local + daily at backup_time, cloud sync after
    // daily. A failed or skipped (no saves yet) backup records the attempt
    // and waits BACKUP_RETRY_S before trying again — never every poll.
    const backupMod = await loadOptional('./lib/backup.js');
    if (backupMod) {
      const fresh = store.getServer(name)?.last_state || {};
      const lastBackupAt = fresh.last_backup_at ? Date.parse(fresh.last_backup_at) : null;
      const lastHourlyTry = fresh.hourly_backup_attempt_at ? Date.parse(fresh.hourly_backup_attempt_at) : 0;
      if (lastBackupAt == null) {
        store.patchLastState(name, { last_backup_at: nowIso });
      } else if (now - lastBackupAt >= HOURLY_BACKUP_S * 1000 && now - lastHourlyTry >= BACKUP_RETRY_S * 1000) {
        try {
          const b = await runBackup(server, 'hourly', 'manager');
          if (!b.ok) {
            store.patchLastState(name, { hourly_backup_attempt_at: nowIso });
            if (b.code === 'no_saves') {
              console.log(`[poll] ${name}: hourly backup skipped — no saves yet`);
            } else {
              store.recordEvent(name, 'backup', 'failed', `Hourly backup failed: ${b.error}`, { error: b.error }, 'manager');
              await notify('failure', { title: server.title, summary: `${server.title} hourly backup failed: ${b.error}`, mention: cfg.discord_mention || '' });
            }
          } else {
            store.recordEvent(name, 'backup', 'ok', `Hourly backup complete (${b.localPath || b.local_path}).`, { kind: 'hourly' }, 'manager');
          }
        } catch (e) {
          store.patchLastState(name, { hourly_backup_attempt_at: nowIso });
          console.log(`[poll] ${name}: hourly backup error: ${e.message}`);
        }
      }
      const lastDailyAt = fresh.last_daily_backup_at ? Date.parse(fresh.last_daily_backup_at) : null;
      const lastDailyTry = fresh.daily_backup_attempt_at ? Date.parse(fresh.daily_backup_attempt_at) : 0;
      if (lastDailyAt == null) {
        store.patchLastState(name, { last_daily_backup_at: nowIso });
      } else {
        let dailyDue = false;
        try {
          dailyDue = nextDue(dailyBackupSchedule(server), lastDailyAt) <= now
            && now - lastDailyTry >= BACKUP_RETRY_S * 1000;
        } catch {
          dailyDue = false;
        }
        if (dailyDue) {
          try {
            const b = await runBackup(server, 'daily', 'manager');
            if (!b.ok) {
              store.patchLastState(name, { daily_backup_attempt_at: nowIso });
              if (b.code === 'no_saves') {
                console.log(`[poll] ${name}: daily backup skipped — no saves yet`);
              } else {
                store.recordEvent(name, 'backup', 'failed', `Daily backup failed: ${b.error}`, { error: b.error }, 'manager');
                await notify('failure', { title: server.title, summary: `${server.title} daily backup failed: ${b.error}`, mention: cfg.discord_mention || '' });
              }
            } else {
              store.recordEvent(name, 'backup', 'ok', `Daily backup complete (${b.localPath || b.local_path}).`, { kind: 'daily' }, 'manager');
              // Cloud sync is opt-in: with it off, local backups are the
              // whole job — no attempt, no red ping.
              if (b.backupId && CLOUD_SYNC_ENABLED) {
                const row = store.getBackup(b.backupId);
                if (row) {
                  const synced = await syncDailyToCloud(server, row).catch((e) => ({ ok: false, error: e.message }));
                  if (!synced.ok) {
                    store.recordEvent(name, 'cloud_sync', 'failed', `Cloud sync failed: ${synced.error}`, { error: synced.error }, 'manager');
                    await notify('failure', { title: server.title, summary: `${server.title} cloud sync failed: ${synced.error}`, mention: cfg.discord_mention || '' });
                  } else {
                    store.recordEvent(name, 'cloud_sync', 'ok', `Daily backup synced to cloud (${synced.cloudPath}).`, { cloud_path: synced.cloudPath }, 'manager');
                  }
                }
              }
            }
          } catch (e) {
            store.patchLastState(name, { daily_backup_attempt_at: nowIso });
            console.log(`[poll] ${name}: daily backup error: ${e.message}`);
          }
        }
      }
    }

    result.status = healthy === true ? 'ok' : healthy === false ? `unhealthy (${failures}/${FAIL_THRESHOLD})` : 'ok';
    result.players = players;
    result.healthy = healthy;
    result.state = newState;
    console.log(`[poll] ${name}: ${result.status}${players != null ? `, ${players} players` : ''}`);
    return result;
  } finally {
    pollInFlight.delete(name);
  }
}

function tick() {
  try {
    for (const s of store.listServers()) {
      if (!s.enabled || maintenance.has(s.name)) continue;
      const last = lastPollAt.get(s.name) || 0;
      if (Date.now() - last >= POLL_INTERVAL_S * 1000) {
        lastPollAt.set(s.name, Date.now());
        pollServer(s).catch((e) => console.log(`[tick] ${s.name}: ${e.message}`));
      }
    }
  } catch (e) {
    console.log(`[tick] error: ${e.message}`);
  }
}

// ---------------------------------------------------------------------------
// Discord bot (start/stop/status from a phone). No token or no module =>
// notify-only, web is the only way to start/stop.
// ---------------------------------------------------------------------------

async function maybeStartDiscordBot() {
  if (!DISCORD_BOT_TOKEN) {
    console.log('[discord-bot] no token — notify-only mode');
    return;
  }
  const mod = await loadOptional('./lib/discord-bot.js');
  if (!mod || typeof mod.startBot !== 'function') {
    console.log('[discord-bot] token set but lib/discord-bot.js not installed — notify-only mode');
    return;
  }
  const handlers = {
    onStart: async (serverName, actor) => {
      const s = store.getServer(serverName);
      if (!s) return { ok: false, error: `unknown server: ${serverName}` };
      const actorLabel = `discord:${actor.username} (${actor.id})`;
      return lifecycleStart(s, actorLabel);
    },
    onStop: async (serverName, actor) => {
      const s = store.getServer(serverName);
      if (!s) return { ok: false, error: `unknown server: ${serverName}` };
      const actorLabel = `discord:${actor.username} (${actor.id})`;
      // Pause, not a plain stop: a plain stop leaves babysitting on, so
      // the poller would start the server again within a minute — not
      // what anyone typing !stop on their phone wants.
      return lifecycleStop(s, actorLabel, { pause: true });
    },
    onRestart: async (serverName, actor) => {
      const s = store.getServer(serverName);
      if (!s) return { ok: false, error: `unknown server: ${serverName}` };
      const actorLabel = `discord:${actor.username} (${actor.id})`;
      return lifecycleRestart(s, actorLabel);
    },
    onStatus: async (serverName) => {
      const list = serverName ? [store.getServer(serverName)].filter(Boolean) : store.listServers();
      if (!list.length) return { ok: true, text: 'No servers known.' };
      const lines = list.map((s) => {
        const ls = s.last_state || {};
        const players = typeof ls.players === 'number' ? `${ls.players} players` : 'players ?';
        return `${s.title} (${s.name}): ${s.state}, ${players}`;
      });
      return { ok: true, text: lines.join('\n') };
    },
  };
  try {
    const r = await mod.startBot({
      token: DISCORD_BOT_TOKEN,
      webhookUrl: discordWebhookUrl(),
      dryRun: DISCORD_DRY_RUN,
      handlers,
    });
    if (r?.ok) console.log('[discord-bot] connected');
    else console.log(`[discord-bot] not started: ${r?.error || 'unknown'}`);
  } catch (e) {
    console.log(`[discord-bot] failed to start: ${e.message}`);
  }
}

// ---------------------------------------------------------------------------
// Create / import / deploy (POST /api/servers)
// ---------------------------------------------------------------------------

function parseInspectPorts(inspectData) {
  const ports = [];
  const bindings = inspectData?.HostConfig?.PortBindings || {};
  for (const [key, binds] of Object.entries(bindings)) {
    const containerPort = Number(key.split('/')[0]);
    const proto = key.split('/')[1] || 'tcp';
    const hostPort = binds?.[0]?.HostPort ? Number(binds[0].HostPort) : null;
    if (containerPort && hostPort) ports.push({ host: hostPort, container: containerPort, proto });
  }
  return ports;
}

// Next free host port for a server, scanned upward from the game's
// default (7777) over every port bound by any container on this host
// (running or stopped) plus ports the manager already assigned to its
// own servers. A port counts as taken if bound for either protocol.
// One port carries both the game (UDP) and its HTTPS API (TCP) —
// Satisfactory serves both on the same port number. Returned as both
// game_port and api_port so the shape stays stable; they are equal.
// Also suggests the reliable-messaging port, scanned upward from 8888
// over the same taken set (a stopped container still owns its
// bindings — e.g. the old "Satisfactory" container holds 8888 even
// while stopped, and a new deploy must not take it).
async function suggestFreePorts() {
  const used = await docker.usedHostPorts();
  if (!used.ok) return { error: used.error };
  const taken = new Set(used.used.keys());
  for (const s of store.listServers()) {
    for (const p of s.config?.ports || []) if (p?.host) taken.add(Number(p.host));
    if (s.config?.game_port) taken.add(Number(s.config.game_port));
    if (s.config?.api_port) taken.add(Number(s.config.api_port));
    if (s.config?.reliable_port) taken.add(Number(s.config.reliable_port));
  }
  const port = docker.nextFreePort(taken, 7777);
  if (port == null) return { error: 'No free ports available' };
  taken.add(port);
  const reliablePort = docker.nextFreePort(taken, 8888);
  if (reliablePort == null) return { error: 'No free ports available' };
  return { game_port: port, api_port: port, reliable_port: reliablePort };
}

function parseInspectEnv(inspectData) {
  const env = {};
  for (const entry of inspectData?.Config?.Env || []) {
    const i = entry.indexOf('=');
    if (i > 0) env[entry.slice(0, i)] = entry.slice(i + 1);
  }
  return env;
}

async function handleCreateServer(body, actor) {
  // The manager's server slug is separate from the Docker container name:
  // the slug is lowercase (routes use it), the container may be mixed-case
  // (e.g. an imported server). The dashboard sends container/container_name
  // without a slug, so derive it here if body.name is absent.
  const rawName = String(body.name || body.container_name || body.container || '').trim();
  const name = rawName.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!SERVER_NAME_RE.test(name)) {
    throw httpError(400, 'Invalid server name — use lowercase letters, digits, - and _, max 64 chars');
  }
  if (store.getServer(name)) throw httpError(409, `Server already exists: ${name}`);
  const game = String(body.game || 'satisfactory');
  if (game !== 'satisfactory') throw httpError(400, 'Only game "satisfactory" is supported in v1');
  const title = String(body.title || name);
  const mode = String(body.mode || '');
  if (!['import', 'deploy'].includes(mode)) {
    throw httpError(400, 'mode must be "import" or "deploy"');
  }

  // Both paths need the game adapter (it owns save paths / API ports).
  const adapter = await loadOptional('./lib/games/satisfactory.js');
  if (!adapter) throw httpError(503, 'adapter not ready — lib/games/satisfactory.js is not installed yet');

  if (mode === 'import') {
    const container = String(body.container || name);
    if (!docker.validateContainerName(container)) throw httpError(400, `Invalid container name: ${container}`);
    const insp = await docker.inspect(container);
    if (!insp.ok) throw httpError(502, `docker inspect failed: ${insp.error}`);
    if (!insp.data) throw httpError(404, `Container not found: ${container}`);
    const data = insp.data;
    const image = data.Config?.Image || String(body.image || '');
    const ports = parseInspectPorts(data);
    const env = parseInspectEnv(data);
    const { safe, flags } = splitEnvSecrets(env);
    const mounts = (data.Mounts || []).filter((m) => m.Type === 'bind');
    const configDir = String(body.config_dir || adapter.configDirFromMounts(mounts, image));
    if (!configDir) throw httpError(400, `Could not tell which folder holds ${container}'s game data. Nothing was imported.`);
    const volumes = mounts.map((m) => `${m.Source}:${m.Destination}`);
    // The game and its HTTPS API share one port number (TCP = API, UDP =
    // game). Find a container port mapped for both protocols; that's the
    // server's port. Fall back to the pre-fix separate-port reading for
    // containers deployed before the single-port fix.
    const shared = ports.find((p) => ports.some((q) => q.container === p.container && q.host === p.host && q.proto !== p.proto));
    const gamePort = shared?.host
      || ports.find((p) => p.container === 7779)?.host
      || ports.find((p) => p.container === 7777)?.host
      || ports[0]?.host || null;
    const apiPort = shared ? gamePort : (ports.find((p) => p.container === 7777)?.host || gamePort);
    // Reliable messaging port: the robtme image sets it with the
    // SERVERMESSAGINGPORT env var (the port the server listens on and
    // the one it advertises to joining clients), mapped 1:1. Otherwise
    // it's the TCP mapping whose container port isn't the game port
    // (7777) — e.g. an imported server's 8888:8888. Null when the
    // container doesn't publish one (a server players can't stay
    // joined to — the join drops with ConnectionTimeout once the
    // client tries the reliable channel).
    const envReliable = Number(env.SERVERMESSAGINGPORT);
    const reliableFromEnv = Number.isInteger(envReliable) && envReliable >= 1 && envReliable <= 65535 ? envReliable : null;
    // The game container port is the shared mapping's container port
    // (7777 for the robtme image; the game port itself for ich777's
    // 1:1 mappings). The reliable mapping is the other TCP mapping —
    // not just "any TCP mapping that isn't 7777", because an ich777
    // game mapping (e.g. 7779:7779) is TCP with a container port that
    // isn't 7777 either.
    const gameContainerPort = shared?.container ?? 7777;
    const reliableMapping = ports.find((p) => p.proto === 'tcp' && p.container !== gameContainerPort);
    const reliablePort = reliableFromEnv
      ? (ports.find((p) => p.proto === 'tcp' && p.container === reliableFromEnv)?.host ?? reliableFromEnv)
      : (reliableMapping?.host ?? null);
    const config = {
      container,
      image,
      config_dir: configDir,
      game_port: gamePort,
      api_port: apiPort,
      reliable_port: reliablePort,
      ports,
      volumes,
      env: safe,
      idle_timeout_hours: defaultIdleTimeoutHours(),
      update_mode: 'manual',
      update_day: 'Sun',
      update_time: '03:00',
      backup_time: '03:00',
      ...flags,
    };
    const server = store.upsertServer(name, title, game, true, config);
    store.recordEvent(name, 'import', 'ok', `Imported existing container ${container} (image ${image}). No restart, stop, or update performed on import.`, { container, image }, actor);
    // First backup immediately — a known-good restore point before the
    // manager ever restarts it. Warn (don't fail the import) if the
    // backup module is not installed yet.
    let firstBackup;
    try {
      const b = await runBackup(server, 'manual', actor);
      firstBackup = { ok: b.ok === true, code: b.code || null, error: b.ok ? null : b.error };
      if (!b.ok && b.code === 'no_saves') {
        store.recordEvent(name, 'backup', 'ok', 'First backup after import skipped: no saves yet — create a world in the game first.', { skipped: true }, actor);
      } else if (!b.ok) {
        store.recordEvent(name, 'backup', 'failed', `First backup after import failed: ${b.error}`, { error: b.error }, actor);
      }
    } catch (e) {
      firstBackup = { ok: false, code: null, error: e.message };
      console.log(`[import] ${name}: first backup skipped: ${e.message}`);
      store.recordEvent(name, 'backup', 'failed', `First backup after import skipped: ${e.message}`, { error: e.message }, actor);
    }
    return { server: publicServer(store.getServer(name)), imported: true, config_dir: configDir, first_backup: firstBackup };
  }

  // -- deploy (new server) ---------------------------------------------------
  const container = String(body.container || 'satisfactory-server');
  if (!docker.validateContainerName(container)) throw httpError(400, `Invalid container name: ${container}`);
  const image = String(body.image || 'wolveix/satisfactory-server');
  if (!docker.validateImageName(image)) throw httpError(400, `Invalid image name: ${image}`);
  const configDir = String(body.config_dir || `/mnt/user/appdata/${container}`);
  if (!configDir.startsWith('/')) throw httpError(400, 'config_dir must be an absolute path');
  // Volumes are validated before any Docker call.
  const volumes = [`${configDir}:/config`];
  if (Array.isArray(body.volumes)) {
    for (const v of body.volumes) {
      const spec = typeof v === 'string' ? v : `${v?.host}:${v?.container}`;
      if (!docker.validateVolumeSpec(spec)) {
        throw httpError(400, `Invalid volume mapping: ${JSON.stringify(v)} — use /host/path:/container/path[:ro]`);
      }
      volumes.push(spec);
    }
  }
  if (!docker.validateVolumeSpec(volumes[0])) throw httpError(400, `Invalid config_dir: ${configDir}`);
  // Optional limits: blank or absent means none.
  const limit = (value, parse, message) => {
    if (value == null || String(value).trim() === '') return null;
    const parsed = parse(value);
    if (!parsed) throw httpError(400, message);
    return parsed;
  };
  const cpus = limit(body.cpu_limit, docker.cpuLimit, 'CPU limit must be a number of CPUs, such as 2 or 1.5');
  const memory = limit(body.memory_limit, docker.memoryLimit, 'Memory limit must be a number and a unit, such as 8g or 512m');

  // Validation before create: container free, ports free, image pullable.
  const existing = await docker.inspect(container);
  if (!existing.ok) throw httpError(502, `docker inspect failed: ${existing.error}`);
  if (existing.data) throw httpError(409, `Container already exists: ${container}`);

  let ports = [];
  if (Array.isArray(body.ports)) {
    ports = body.ports.map((p) => (typeof p === 'string'
      ? { host: Number(p.split(':')[0]), container: Number(p.split(':')[1]), proto: p.includes('/udp') ? 'udp' : 'tcp' }
      : { host: Number(p.host), container: Number(p.container), proto: p.proto === 'udp' ? 'udp' : 'tcp' }));
  } else {
    const gamePort = Number(body.game_port || body.api_port || 7777);
    // One host port for game + API: Satisfactory serves the game on UDP
    // and its HTTPS API on TCP, both on the same port number, and the
    // server inside the container listens on its default 7777. Mapping
    // the game to a different container port (the old code used 7779)
    // publishes a port nothing listens on — a server nobody can join.
    const apiPort = gamePort;
    ports = [{ host: gamePort, container: 7777, proto: 'udp' }, { host: gamePort, container: 7777, proto: 'tcp' }];
  }
  for (const p of ports) {
    if (!Number.isInteger(p.host) || !Number.isInteger(p.container) || p.host < 1 || p.host > 65535) {
      throw httpError(400, `Invalid port mapping: ${JSON.stringify(p)}`);
    }
    if (p.proto !== 'tcp' && p.proto !== 'udp') throw httpError(400, `Invalid port protocol: ${JSON.stringify(p)}`);
  }
  // Reliable messaging port (TCP, Satisfactory 1.1+): the server tells
  // joining players to use this port, so the host port and the port the
  // server listens on must be the same number — a 1:1 mapping. The
  // robtme image sets both with SERVERMESSAGINGPORT (its default is
  // 8888). It must differ from the game port: one host TCP port can't
  // be mapped to two container ports. Without this mapping a player
  // joins and then drops with ConnectionTimeout once the client tries
  // the reliable channel (proven Nov 30 on a test server).
  const gameHostPort = ports.find((p) => p.proto === 'udp')?.host ?? ports[0]?.host;
  const reliablePort = Number(body.reliable_port ?? 8888);
  if (!Number.isInteger(reliablePort) || reliablePort < 1 || reliablePort > 65535) {
    throw httpError(400, 'reliable_port must be a number from 1 to 65535');
  }
  if (reliablePort === gameHostPort) {
    throw httpError(400, 'reliable_port must be different from the game port');
  }
  if (!ports.some((p) => p.proto === 'tcp' && p.container === reliablePort)) {
    ports.push({ host: reliablePort, container: reliablePort, proto: 'tcp' });
  }
  // Check against every container on the host, running or stopped — a
  // stopped container still owns its bindings and collides on start.
  // On conflict, name the holder and offer the next free pair, so the user
  // never has to go hunting for a free port themselves. The reliable
  // port is checked the same way: it is just another entry in `ports`.
  const used = await docker.usedHostPorts();
  if (used.ok) {
    for (const p of ports) {
      if (used.used.has(p.host)) {
        const holder = used.used.get(p.host);
        const suggestion = await suggestFreePorts();
        const hint = suggestion.error
          ? 'Pick a different port and try again.'
          : `Next free ${p.host === reliablePort ? 'reliable' : 'game'} port on this host: ${p.host === reliablePort ? suggestion.reliable_port : suggestion.game_port}.`;
        throw httpError(409, `Host port ${p.host} is already in use by container ${holder}. ${hint}`);
      }
    }
  }
  const pull = await docker.pull(image);
  if (!pull.ok) throw httpError(502, `Image pull failed: ${pull.error}`);

  const env = { ...(body.env || {}) };
  // SERVERMESSAGINGPORT is the reliable port the server listens on and
  // advertises to joining clients — set it to the host port so the
  // 1:1 mapping above is what clients are told to use. It is a plain
  // port number (not a secret), so it lands in the stored `safe` env.
  env.SERVERMESSAGINGPORT = String(reliablePort);
  // Admin/join passwords come in the request only: passed to docker run in
  // memory, never persisted — only flags land in the DB.
  const { safe, flags } = splitEnvSecrets(env);
  if (body.admin_password) {
    env.SATISFACTORY_ADMIN_PASSWORD = String(body.admin_password);
    flags.admin_password_set = true;
  }
  if (body.join_password) {
    env.SERVER_JOIN_PASSWORD = String(body.join_password);
    flags.join_password_set = true;
  }
  const created = await docker.runCreate({ container, image, ports, volumes, env, cpus, memory });
  if (!created.ok) throw httpError(502, `docker run failed: ${created.error}`);

  const config = {
    container,
    image,
    config_dir: configDir,
    game_port: ports.find((p) => p.proto === 'udp')?.host || ports[0]?.host || null,
    api_port: ports.find((p) => p.proto === 'tcp' && p.container === 7777)?.host || ports.find((p) => p.proto === 'tcp')?.host || ports[0]?.host || null,
    reliable_port: reliablePort,
    ports,
    volumes,
    env: safe,
    ...(cpus ? { cpu_limit: cpus } : {}),
    ...(memory ? { memory_limit: memory } : {}),
    idle_timeout_hours: Number.isInteger(Number(body.idle_timeout_hours)) && Number(body.idle_timeout_hours) >= 1 ? Number(body.idle_timeout_hours) : defaultIdleTimeoutHours(),
    update_mode: ['scheduled', 'manual'].includes(body.update_mode) ? body.update_mode : 'manual',
    update_day: 'Sun',
    update_time: '03:00',
    backup_time: '03:00',
    // The manager created this container, so it may recreate it on a new
    // image during updates (imported containers are left to Unraid).
    managed: true,
    ...flags,
  };
  const server = store.upsertServer(name, title, game, true, config);
  // Keep the deploy-time admin password for the manager too: it went to
  // the container so the image can claim the server, and it belongs in
  // the per-server secrets file so save-on-stop and snapshots work
  // without a separate trip to Settings. Best effort — a secrets-write
  // failure warns but never fails a deploy that already succeeded.
  if (body.admin_password) {
    try { setServerSecret(name, 'admin_password', String(body.admin_password)); }
    catch (e) { console.log(`[deploy] ${name}: could not store admin password: ${e.message}`); }
  }
  setGrace(server);
  store.setServerState(name, { state: 'running' });
  store.recordEvent(name, 'deploy', 'ok', `Deployed new container ${container} from ${image}.`, { container, image, container_id: created.id }, actor);
  // First backup once the server is up (best effort — the poller retries hourly).
  // No saves yet on a fresh server is a skip, not a failure.
  try {
    const b = await runBackup(server, 'manual', actor);
    if (!b.ok && b.code === 'no_saves') console.log(`[deploy] ${name}: first backup skipped — no saves yet`);
    else if (!b.ok) console.log(`[deploy] ${name}: first backup failed: ${b.error}`);
  } catch (e) {
    console.log(`[deploy] ${name}: first backup skipped: ${e.message}`);
  }
  return { server: publicServer(store.getServer(name)), deployed: true, container_id: created.id };
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

const server = createServer(async (req, res) => {
  const method = req.method;
  const url = new URL(req.url, 'http://x');
  const path = url.pathname;

  try {
    if (method !== 'GET' && method !== 'HEAD' && path.startsWith('/api/')) {
      const rejected = crossSiteRejection(req);
      if (rejected) return err(res, rejected[0], rejected[1]);
    }

    // -- GET /api/servers ----------------------------------------------------
    if (method === 'GET' && path === '/api/servers') {
      if (!requireRead(req, res)) return;
      return json(res, 200, { servers: store.listServers().map(publicServer) });
    }

    // -- GET /api/summary (aggregate only, public — CommandPost pattern) ----
    if (method === 'GET' && path === '/api/summary') {
      const servers = store.listServers();
      return json(res, 200, {
        servers: servers.map((s) => ({
          name: s.name,
          title: s.title,
          game: s.game,
          state: s.state,
          players: s.last_state?.players ?? null,
          healthy: s.last_state?.healthy ?? null,
        })),
        totals: {
          servers: servers.length,
          running: servers.filter((s) => s.state === 'running').length,
          players: servers.reduce((n, s) => n + (s.last_state?.players || 0), 0),
        },
      });
    }

    // -- GET /api/me -----------------------------------------------------------
    if (method === 'GET' && path === '/api/me') {
      const user = authUser(req);
      if (!user) return err(res, 401, 'Not logged in');
      return json(res, 200, { id: user.id, username: user.username, role: user.role, github_id: user.github_id });
    }

    // -- GET /api/oauth/config ---------------------------------------------------
    if (method === 'GET' && path === '/api/oauth/config') {
      return json(res, 200, { enabled: oauthEnabled(), allowlist_configured: ALLOWED_GITHUB_USERS.length > 0 });
    }

    // -- GET /api/config (no secrets — lets the dashboard hide Cloud sync
    //    and Discord-bot buttons when those are not configured) --------------
    if (method === 'GET' && path === '/api/config') {
      return json(res, 200, {
        cloud_configured: CLOUD_SYNC_ENABLED,
        cloud_sync_enabled: CLOUD_SYNC_ENABLED,
        discord_webhook_configured: Boolean(discordWebhookUrl()),
        // 'dashboard' | 'env' | null — never the URL itself.
        discord_webhook_source: discordWebhookSource(),
        discord_bot_configured: Boolean(DISCORD_BOT_TOKEN),
        oauth_enabled: oauthEnabled(),
        password_set: passwordSet(),
      });
    }

    // -- POST /api/admin-password/setup — the first password -----------------
    // Needs the setup code from the log, or an admin already logged in
    // through GitHub. Only works while no password is set.
    if (method === 'POST' && path === '/api/admin-password/setup') {
      if (passwordSet()) return err(res, 409, 'An admin password is already set');
      // GitHub only: a password session left over from before a reset doesn't count.
      const user = authUser(req);
      const isAdmin = user?.role === 'admin' && user.github_id != null;
      const from = req.socket.remoteAddress || '';
      const body = await readJsonBody(req);
      if (!isAdmin) {
        const wait = passwordThrottle.take(from);
        if (wait) return err(res, 429, `Too many attempts. Try again in ${wait} seconds.`);
        if (!matchesSetupCode(body.code, currentSetupCode())) {
          return err(res, 401, 'Wrong setup code. It is printed in the container log.');
        }
      }
      const problem = passwordProblem(body.password);
      if (problem) return err(res, 400, problem);
      const hash = await hashPassword(body.password);
      if (passwordSet()) return err(res, 409, 'An admin password is already set');
      setGlobalSecret(PASSWORD_KEY, hash);
      setupCode = null;
      passwordThrottle.clear(from);
      const admin = localAdmin();
      if (!isAdmin) setSessionCookie(res, admin.id, secureFor(req));
      console.log('[auth] admin password set');
      return json(res, 201, { ok: true });
    }

    // -- POST /api/login — the admin password --------------------------------
    if (method === 'POST' && path === '/api/login') {
      if (!passwordSet()) return err(res, 409, 'No admin password is set yet');
      const from = req.socket.remoteAddress || '';
      const wait = passwordThrottle.take(from);
      if (wait) return err(res, 429, `Too many attempts. Try again in ${wait} seconds.`);
      const body = await readJsonBody(req);
      if (!(await verifyPassword(body.password, getGlobalSecret(PASSWORD_KEY)))) {
        console.log(`[auth] wrong admin password from ${from}`);
        return err(res, 401, 'Wrong password');
      }
      passwordThrottle.clear(from);
      setSessionCookie(res, localAdmin().id, secureFor(req));
      return json(res, 200, { ok: true });
    }

    // -- POST /api/logout — clears this browser's cookie only ----------------
    if (method === 'POST' && path === '/api/logout') {
      res.setHeader('Set-Cookie', `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax${secureFor(req)}; Max-Age=0`);
      return json(res, 200, { ok: true });
    }

    // -- GET /api/ports/suggest — next free host port on this host -----------
    // The deploy form fills its port field from this instead of trusting
    // a hardcoded default: any port can be taken by an unrelated
    // container. When Docker can't be read, falls back to the game's
    // default port so the form still works (the deploy check still runs
    // on submit).
    if (method === 'GET' && path === '/api/ports/suggest') {
      if (!requireRead(req, res)) return;
      const s = await suggestFreePorts();
      if (s.error) return json(res, 200, { game_port: 7777, api_port: 7777, reliable_port: 8888, docker_available: false });
      return json(res, 200, { game_port: s.game_port, api_port: s.api_port, reliable_port: s.reliable_port, docker_available: true });
    }

    // -- GET /api/ports/check — is this exact port free right now? -----------
    // The deploy form calls this as the user types, so a taken port warns
    // immediately instead of failing at submit. ?port=7780 (also accepts
    // ?game= for the old two-field form), and ?reliable=8888 checks the
    // reliable-messaging port the same way — both against every container
    // on the host, running or stopped. Only the ports asked for are
    // returned. When Docker can't be read, the port reports free and
    // docker_available is false — the deploy check is still the backstop.
    if (method === 'GET' && path === '/api/ports/check') {
      if (!requireRead(req, res)) return;
      const portRaw = url.searchParams.get('port') ?? url.searchParams.get('game');
      const reliableRaw = url.searchParams.get('reliable');
      const used = await docker.usedHostPorts();
      const taken = new Map(used.ok ? [...used.used.entries()] : []);
      for (const s of store.listServers()) {
        for (const p of s.config?.ports || []) {
          if (p?.host && !taken.has(Number(p.host))) taken.set(Number(p.host), `server ${s.name}`);
        }
        if (s.config?.game_port && !taken.has(Number(s.config.game_port))) taken.set(Number(s.config.game_port), `server ${s.name}`);
        if (s.config?.api_port && !taken.has(Number(s.config.api_port))) taken.set(Number(s.config.api_port), `server ${s.name}`);
        if (s.config?.reliable_port && !taken.has(Number(s.config.reliable_port))) taken.set(Number(s.config.reliable_port), `server ${s.name}`);
      }
      const check = (p) => {
        if (!Number.isInteger(p) || p < 1 || p > 65535) return { port: p, free: false, reason: 'not a valid port number' };
        if (taken.has(p)) return { port: p, free: false, holder: taken.get(p) };
        return { port: p, free: true };
      };
      const out = { docker_available: used.ok };
      if (portRaw != null) out.port = check(Number(portRaw));
      if (reliableRaw != null) out.reliable = check(Number(reliableRaw));
      return json(res, 200, out);
    }

    // -- GET /api/oauth/start ------------------------------------------------------
    if (method === 'GET' && path === '/api/oauth/start') {
      if (!oauthEnabled()) return err(res, 503, 'GitHub login is not configured on this server');
      const state = makeState();
      res.setHeader(
        'Set-Cookie',
        `${OAUTH_STATE_COOKIE}=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600`,
      );
      const params = new URLSearchParams({
        client_id: GITHUB_CLIENT_ID,
        redirect_uri: OAUTH_CALLBACK_URL,
        scope: 'read:user',
        state,
      });
      res.writeHead(302, { Location: 'https://github.com/login/oauth/authorize?' + params.toString() });
      res.end();
      return;
    }

    // -- GET /api/oauth/callback -----------------------------------------------------
    if (method === 'GET' && path === '/api/oauth/callback') {
      if (!oauthEnabled()) return err(res, 503, 'GitHub login is not configured on this server');
      const fail = (where) => {
        res.writeHead(302, { Location: `/?oauth=${where}` });
        res.end();
      };
      const code = url.searchParams.get('code');
      const state = url.searchParams.get('state');
      const expectedState = getCookie(req, OAUTH_STATE_COOKIE);
      res.setHeader('Set-Cookie', `${OAUTH_STATE_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
      if (!code || !state || !expectedState || state !== expectedState) return fail('error');
      try {
        const tokRes = await fetch('https://github.com/login/oauth/access_token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            client_id: GITHUB_CLIENT_ID,
            client_secret: GITHUB_CLIENT_SECRET,
            code,
            redirect_uri: OAUTH_CALLBACK_URL,
          }),
        });
        const tok = await tokRes.json();
        if (!tok || !tok.access_token) throw new Error('token exchange failed');
        const meRes = await fetch('https://api.github.com/user', {
          headers: { Authorization: 'Bearer ' + tok.access_token, 'User-Agent': 'game-server-manager' },
        });
        const gh = await meRes.json();
        if (!gh || !gh.id || !gh.login) throw new Error('could not read GitHub profile');
        const login = String(gh.login).toLowerCase();

        let user = store.getUserByGithub(gh.id);
        if (!user) {
          // Allowlist: empty => first login becomes admin, later new
          // logins are denied until the admin adds them (via
          // ALLOWED_GITHUB_USERS). Non-empty => only listed logins.
          const isFirstUser = store.listUsers().length === 0;
          const allowed = ALLOWED_GITHUB_USERS.length === 0
            ? isFirstUser
            : ALLOWED_GITHUB_USERS.includes(login);
          if (!allowed) {
            console.log(`[oauth] denied login for GitHub user ${gh.login} (not allowlisted)`);
            return fail('not-allowlisted');
          }
          let username = String(gh.login).slice(0, 24);
          if (!USERNAME_RE.test(username) || store.getUserByUsername(username)) {
            username = (username.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 18) || 'gh')
              + '-' + String(gh.id).slice(-4);
          }
          user = store.createUser({
            username,
            githubId: gh.id,
            role: isFirstUser ? 'admin' : 'viewer',
          });
          console.log(`[oauth] new user ${username} (github ${gh.login}) role=${user.role}`);
        }
        setSessionCookie(res, user.id);
      } catch (e) {
        console.log(`[oauth] ${e.message}`);
        return fail('error');
      }
      res.writeHead(302, { Location: '/' });
      res.end();
      return;
    }

    // -- GET /api/users (Admin) -------------------------------------------------------
    if (method === 'GET' && path === '/api/users') {
      if (!requireAction(req, res, 'users')) return;
      return json(res, 200, {
        users: store.listUsers().map((u) => ({
          id: u.id, username: u.username, github_id: u.github_id,
          discord_id: u.discord_id, role: u.role, created_at: u.created_at,
        })),
      });
    }

    // -- POST /api/users/:id/role (Admin) ------------------------------------------------
    let m = /^\/api\/users\/(\d+)\/role$/.exec(path);
    if (method === 'POST' && m) {
      const admin = requireAction(req, res, 'users');
      if (!admin) return;
      const target = store.getUserById(Number(m[1]));
      if (!target) return err(res, 404, 'Unknown user');
      const body = await readJsonBody(req);
      const role = String(body.role || '');
      if (!['viewer', 'operator', 'admin'].includes(role)) {
        return err(res, 400, 'role must be viewer, operator, or admin');
      }
      if (isLocalAdmin(target) && role !== 'admin') {
        return err(res, 400, 'The local admin account is always an admin');
      }
      if (target.role === 'admin' && role !== 'admin') {
        const admins = store.listUsers().filter((u) => u.role === 'admin');
        if (admins.length <= 1) return err(res, 400, 'Cannot demote the only admin');
      }
      const updated = store.setUserRole(target.id, role);
      return json(res, 200, { ok: true, user: { id: updated.id, username: updated.username, role: updated.role } });
    }

    // -- POST /api/servers (create/import/deploy — Admin) ----------------------------------
    if (method === 'POST' && path === '/api/servers') {
      const user = requireAction(req, res, 'settings');
      if (!user) return;
      try {
        const body = await readJsonBody(req);
        const r = await handleCreateServer(body, user.username);
        return json(res, 201, r);
      } catch (e) {
        return err(res, e.status || 500, e.message || 'Internal error');
      }
    }

    // -- PUT /api/settings/discord-webhook (Admin) -----------------------------
    // Set (non-empty url) or remove (empty url) the Discord webhook from the
    // dashboard. Stored in the 0600 secrets file, never in the DB, never
    // returned by any API and never logged — it is a credential: anyone
    // holding it can post to the channel.
    if (method === 'PUT' && path === '/api/settings/discord-webhook') {
      const user = requireAction(req, res, 'settings');
      if (!user) return;
      const body = await readJsonBody(req);
      if (typeof body.url !== 'string') return err(res, 400, 'url must be a string (empty to remove)');
      const url = body.url.trim();
      const discord = await requireModule('./lib/discord.js', 'discord');
      if (url === '') {
        deleteGlobalSecret(WEBHOOK_SECRET_KEY);
        console.log(`[settings] Discord webhook removed from the dashboard by ${user.username}`);
      } else {
        if (!discord.validateWebhookUrl(url)) {
          return err(res, 400, 'That is not a Discord webhook URL — copy it from Server Settings → Integrations → Webhooks (it starts with https://discord.com/api/webhooks/).');
        }
        setGlobalSecret(WEBHOOK_SECRET_KEY, url);
        console.log(`[settings] Discord webhook set from the dashboard by ${user.username}`);
      }
      return json(res, 200, { ok: true, configured: Boolean(discordWebhookUrl()), source: discordWebhookSource() });
    }

    // -- POST /api/settings/discord-webhook/test (Admin) --------------------------
    if (method === 'POST' && path === '/api/settings/discord-webhook/test') {
      const user = requireAction(req, res, 'settings');
      if (!user) return;
      const webhookUrl = discordWebhookUrl();
      if (!webhookUrl) return err(res, 400, 'No Discord webhook is set yet.');
      const discord = await requireModule('./lib/discord.js', 'discord');
      try {
        await discord.sendInfo({
          webhookUrl,
          dryRun: DISCORD_DRY_RUN,
          title: 'Test message',
          summary: `Game Server Manager notifications are working. Sent by ${user.username} from the dashboard.`,
        });
      } catch (e) {
        return err(res, 502, `Discord rejected the test message: ${e.message}`);
      }
      return json(res, 200, { ok: true, message: DISCORD_DRY_RUN ? 'Dry run: test message logged, not sent (DISCORD_DRY_RUN is on).' : 'Test message sent — check your Discord channel.' });
    }

    // -- GET /api/servers/:name/events ------------------------------------------------------
    m = /^\/api\/servers\/([a-z0-9][a-z0-9_-]{0,63})\/events$/.exec(path);
    if (method === 'GET' && m) {
      if (!requireRead(req, res)) return;
      const s = store.getServer(m[1]);
      if (!s) return err(res, 404, 'Unknown server');
      return json(res, 200, { events: store.listEvents(m[1], Number(url.searchParams.get('limit')) || 25) });
    }

    // -- GET /api/servers/:name/backups -------------------------------------------------------
    m = /^\/api\/servers\/([a-z0-9][a-z0-9_-]{0,63})\/backups$/.exec(path);
    if (method === 'GET' && m) {
      if (!requireRead(req, res)) return;
      const s = store.getServer(m[1]);
      if (!s) return err(res, 404, 'Unknown server');
      // Every backup that is kept, unless asked for fewer: hourly ones would
      // otherwise push the daily and pre-update backups off the Restore list.
      const limit = Number(url.searchParams.get('limit'));
      return json(res, 200, { backups: limit > 0 ? store.listBackups(m[1], limit) : store.listAllBackups(m[1]) });
    }

    // -- GET /api/servers/:name ------------------------------------------------------------------
    m = /^\/api\/servers\/([a-z0-9][a-z0-9_-]{0,63})$/.exec(path);
    if (method === 'GET' && m) {
      if (!requireRead(req, res)) return;
      const s = store.getServer(m[1]);
      if (!s) return err(res, 404, 'Unknown server');
      return json(res, 200, { ...publicServer(s), events: store.listEvents(m[1], 25) });
    }

    // -- POST /api/servers/:name/start|stop|restart|pause|resume ----------------------------------
    m = /^\/api\/servers\/([a-z0-9][a-z0-9_-]{0,63})\/(start|stop|restart|pause|resume)$/.exec(path);
    if (method === 'POST' && m) {
      const action = m[2] === 'resume' ? 'start' : m[2];
      const user = requireAction(req, res, action);
      if (!user) return;
      const s = store.getServer(m[1]);
      if (!s) return err(res, 404, 'Unknown server');
      try {
        let r;
        if (m[2] === 'start' || m[2] === 'resume') r = await lifecycleStart(s, user.username);
        else if (m[2] === 'stop') r = await lifecycleStop(s, user.username, { pause: false });
        else if (m[2] === 'pause') r = await lifecycleStop(s, user.username, { pause: true });
        else r = await lifecycleRestart(s, user.username);
        if (!r.ok) return err(res, 502, r.error);
        return json(res, 200, { ok: true, ...r, server: publicServer(store.getServer(m[1])) });
      } catch (e) {
        return err(res, e.status || 500, e.message);
      }
    }

    // -- POST /api/servers/:name/update/check (Admin) ----------------------------------------------
    m = /^\/api\/servers\/([a-z0-9][a-z0-9_-]{0,63})\/update\/check$/.exec(path);
    if (method === 'POST' && m) {
      const user = requireAction(req, res, 'update');
      if (!user) return;
      const s = store.getServer(m[1]);
      if (!s) return err(res, 404, 'Unknown server');
      try {
        return json(res, 200, await runUpdateCheck(s));
      } catch (e) {
        return err(res, e.status || 500, e.message);
      }
    }

    // -- POST /api/servers/:name/update (Admin) -------------------------------------------------------
    m = /^\/api\/servers\/([a-z0-9][a-z0-9_-]{0,63})\/update$/.exec(path);
    if (method === 'POST' && m) {
      const user = requireAction(req, res, 'update');
      if (!user) return;
      const s = store.getServer(m[1]);
      if (!s) return err(res, 404, 'Unknown server');
      try {
        const body = await readJsonBody(req);
        const r = await runUpdate(s, user.username, { confirm: body.confirm === true });
        if (r.skipped) return json(res, 200, r);
        return json(res, 200, { ...r, server: publicServer(store.getServer(m[1])) });
      } catch (e) {
        if (e.status === 409) return json(res, 409, { error: e.message, players: e.players ?? null });
        return err(res, e.status || 500, e.message);
      }
    }

    // -- POST /api/servers/:name/backup (Operator) ------------------------------------------------------
    m = /^\/api\/servers\/([a-z0-9][a-z0-9_-]{0,63})\/backup$/.exec(path);
    if (method === 'POST' && m) {
      const user = requireAction(req, res, 'backup');
      if (!user) return;
      const s = store.getServer(m[1]);
      if (!s) return err(res, 404, 'Unknown server');
      try {
        const b = await runBackup(s, 'manual', user.username);
        if (!b.ok) {
          if (b.code === 'no_saves') {
            // No world/session created yet, so there is nothing to back
            // up. This is not a failure: answer 200 with the message so
            // the dashboard shows it as info, not a red banner.
            store.recordEvent(m[1], 'backup', 'ok', 'Manual backup skipped: no saves yet — create a world in the game first.', { skipped: true }, user.username);
            return json(res, 200, { ok: true, skipped: true, message: 'No saves yet — create a world in the game first, then back up.' });
          }
          store.recordEvent(m[1], 'backup', 'failed', `Manual backup failed: ${b.error}`, { error: b.error }, user.username);
          return err(res, 502, `Backup failed: ${b.error}`);
        }
        store.recordEvent(m[1], 'backup', 'ok', `Manual backup complete (${b.localPath || b.local_path}).`, { kind: 'manual', backup_id: b.backupId }, user.username);
        return json(res, 200, {
          ok: true,
          backup_id: b.backupId,
          local_path: b.localPath || b.local_path,
          size_bytes: b.sizeBytes ?? b.size_bytes ?? null,
          checksum: b.checksum || null,
        });
      } catch (e) {
        return err(res, e.status || 500, e.message);
      }
    }

    // -- POST /api/servers/:name/cloud-sync (Operator) -----------------------------------------------------
    m = /^\/api\/servers\/([a-z0-9][a-z0-9_-]{0,63})\/cloud-sync$/.exec(path);
    if (method === 'POST' && m) {
      const user = requireAction(req, res, 'cloud_sync');
      if (!user) return;
      const s = store.getServer(m[1]);
      if (!s) return err(res, 404, 'Unknown server');
      try {
        if (!CLOUD_SYNC_ENABLED) return err(res, 503, 'cloud sync is not configured (CLOUD_SYNC_ENABLED is off)');
        const pending = store.listBackups(m[1], 25)
          .filter((b) => ['daily', 'pre_update', 'manual'].includes(b.kind) && !b.cloud_path)
          // A pruned backup has no local folder left to upload.
          .filter((b) => b.local_path && existsSync(b.local_path));
        if (!pending.length) {
          return json(res, 200, { ok: true, synced: 0, note: 'nothing new to sync' });
        }
        const synced = [];
        const failed = [];
        for (const b of pending) {
          const r = await syncDailyToCloud(s, b);
          if (r.ok) synced.push({ id: b.id, cloud_path: r.cloudPath || r.cloud_path });
          else failed.push({ id: b.id, error: r.error });
        }
        store.recordEvent(
          m[1], 'cloud_sync', failed.length ? 'failed' : 'ok',
          failed.length ? `Cloud sync: ${synced.length} synced, ${failed.length} failed.` : `Cloud sync: ${synced.length} backup(s) synced.`,
          { synced, failed }, user.username,
        );
        if (failed.length && !synced.length) return err(res, 502, `Cloud sync failed: ${failed[0].error}`);
        return json(res, 200, { ok: true, synced, failed });
      } catch (e) {
        return err(res, e.status || 500, e.message);
      }
    }

    // -- POST /api/servers/:name/restore (Admin) --------------------------------------------------------------
    m = /^\/api\/servers\/([a-z0-9][a-z0-9_-]{0,63})\/restore$/.exec(path);
    if (method === 'POST' && m) {
      const user = requireAction(req, res, 'restore');
      if (!user) return;
      const s = store.getServer(m[1]);
      if (!s) return err(res, 404, 'Unknown server');
      try {
        const body = await readJsonBody(req);
        const backupId = Number(body.backup_id);
        const source = String(body.source || 'local');
        if (!Number.isInteger(backupId)) return err(res, 400, 'backup_id is required');
        if (!['local', 'cloud'].includes(source)) return err(res, 400, 'source must be "local" or "cloud"');
        const backup = store.getBackup(backupId);
        if (!backup || backup.server_name !== m[1]) return err(res, 404, 'Unknown backup');
        const r = await runRestore(s, backup, source, user.username);
        return json(res, 200, { ...r, server: publicServer(store.getServer(m[1])) });
      } catch (e) {
        return err(res, e.status || 500, e.message);
      }
    }

    // -- POST /api/servers/:name/enabled (Admin — babysitting toggle) ----------------------------------------------
    m = /^\/api\/servers\/([a-z0-9][a-z0-9_-]{0,63})\/enabled$/.exec(path);
    if (method === 'POST' && m) {
      const user = requireAction(req, res, 'settings');
      if (!user) return;
      const s = store.getServer(m[1]);
      if (!s) return err(res, 404, 'Unknown server');
      const body = await readJsonBody(req);
      const enabled = body.enabled !== false;
      store.setServerState(m[1], { enabled });
      store.recordEvent(m[1], 'enabled', 'ok', `Babysitting ${enabled ? 'enabled' : 'disabled'} by ${user.username}.`, { enabled }, user.username);
      return json(res, 200, { ok: true, enabled });
    }

    // -- PATCH /api/servers/:name/settings (Admin) --------------------------------------------------------------------
    m = /^\/api\/servers\/([a-z0-9][a-z0-9_-]{0,63})\/settings$/.exec(path);
    if (method === 'PATCH' && m) {
      const user = requireAction(req, res, 'settings');
      if (!user) return;
      const s = store.getServer(m[1]);
      if (!s) return err(res, 404, 'Unknown server');
      const body = await readJsonBody(req);
      const cfg = { ...(s.config || {}) };
      if (body.idle_timeout_hours !== undefined) {
        const h = Number(body.idle_timeout_hours);
        if (!Number.isFinite(h) || h < 1 || h > 720) return err(res, 400, 'idle_timeout_hours must be 1–720');
        cfg.idle_timeout_hours = h;
      }
      if (body.update_mode !== undefined) {
        if (!['scheduled', 'manual'].includes(body.update_mode)) return err(res, 400, 'update_mode must be scheduled or manual');
        // Turning weekly updates on waits for the next slot. Without this, a
        // slot that passed while they were off would count as missed, and
        // the server would restart within a minute.
        if (body.update_mode === 'scheduled' && updateMode(s) === 'manual') skipMissedUpdate(s.name);
        cfg.update_mode = body.update_mode;
      }
      if (body.update_day !== undefined) {
        if (!/^(Sun|Mon|Tue|Wed|Thu|Fri|Sat)$/i.test(String(body.update_day))) return err(res, 400, 'update_day must be a 3-letter day');
        cfg.update_day = String(body.update_day).slice(0, 1).toUpperCase() + String(body.update_day).slice(1, 3).toLowerCase();
      }
      if (body.update_time !== undefined) {
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(body.update_time))) return err(res, 400, 'update_time must be HH:MM');
        cfg.update_time = body.update_time;
      }
      if (body.backup_time !== undefined) {
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(body.backup_time))) return err(res, 400, 'backup_time must be HH:MM');
        cfg.backup_time = body.backup_time;
      }
      if (body.backup_retention_hourly !== undefined) {
        const n = Number(body.backup_retention_hourly);
        if (!Number.isInteger(n) || n < 1 || n > 1000) return err(res, 400, 'backup_retention_hourly must be a whole number from 1 to 1000');
        cfg.backup_retention_hourly = n;
      }
      if (body.backup_retention_daily !== undefined) {
        const n = Number(body.backup_retention_daily);
        if (!Number.isInteger(n) || n < 1 || n > 1000) return err(res, 400, 'backup_retention_daily must be a whole number from 1 to 1000');
        cfg.backup_retention_daily = n;
      }
      if (body.discord_mention !== undefined) cfg.discord_mention = String(body.discord_mention).slice(0, 100);
      // Admin password: stored per-server in the secrets file, never in
      // the DB (SPEC §5). A non-empty value sets it; an empty string
      // clears it. The value itself is never logged or returned — the
      // settings event below records only the request's keys.
      if (body.admin_password !== undefined) {
        if (typeof body.admin_password !== 'string') return err(res, 400, 'admin_password must be a string');
        if (body.admin_password !== '' && body.admin_password.length > 200) return err(res, 400, 'admin_password must be at most 200 characters');
        if (body.admin_password === '') {
          deleteServerSecret(m[1], 'admin_password');
          cfg.admin_password_set = false;
        } else {
          setServerSecret(m[1], 'admin_password', body.admin_password);
          cfg.admin_password_set = true;
        }
      }
      if (body.title !== undefined) {
        const title = String(body.title).slice(0, 100);
        if (!title) return err(res, 400, 'title must not be empty');
        store.upsertServer(s.name, title, s.game, s.enabled, cfg);
      } else {
        store.setServerState(m[1], { config: cfg });
      }
      store.recordEvent(m[1], 'settings', 'ok', `Settings updated by ${user.username}.`, { keys: Object.keys(body) }, user.username);
      return json(res, 200, { ok: true, server: publicServer(store.getServer(m[1])) });
    }

    // -- DELETE /api/servers/:name (Admin) --------------------------------------------------------------------------------
    m = /^\/api\/servers\/([a-z0-9][a-z0-9_-]{0,63})$/.exec(path);
    if (method === 'DELETE' && m) {
      const user = requireAction(req, res, 'delete');
      if (!user) return;
      const s = store.getServer(m[1]);
      if (!s) return err(res, 404, 'Unknown server');
      const body = await readJsonBody(req).catch(() => ({}));
      const deleteContainer = body.delete_container === true;
      const deleteData = body.delete_data === true;
      if (deleteData && body.confirm_name !== m[1]) {
        return err(res, 400, 'Deleting server data requires confirm_name to match the server name');
      }
      // Check the data dir BEFORE touching anything: an imported server's
      // config_dir can be a broad bind mount (e.g. all of appdata).
      if (deleteData) {
        const reason = unsafeDataDirReason(s.config?.config_dir, {
          otherDirs: store.listServers().filter((o) => o.name !== s.name).map((o) => o.config?.config_dir),
          keepDirs: [BACKUP_ROOT, dirname(DB_PATH), ROOT],
        });
        if (reason) return err(res, 400, `Refusing to delete game data: ${reason}. Delete without data and remove the folder by hand.`);
      }
      if (maintenance.has(m[1])) return err(res, 409, `${m[1]} is busy with a restore or update — try again when it finishes`);
      try {
        // Always stop the container first.
        const run = await docker.isRunning(containerFor(s));
        if (run.ok && run.running) {
          const stopped = await docker.stop(containerFor(s));
          if (!stopped.ok) return err(res, 502, `Could not stop the container: ${stopped.error}`);
        }
        if (deleteContainer) {
          const removed = await docker.remove(containerFor(s), { volumes: deleteData });
          if (!removed.ok && !/no such container/i.test(removed.error || '')) {
            return err(res, 502, `Could not remove the container: ${removed.error}`);
          }
        }
        if (deleteData) {
          const dir = s.config.config_dir;
          console.log(`[delete] ${m[1]}: removing game data dir ${dir}`);
          rmSync(dir, { recursive: true, force: true });
        }
        store.recordEvent(m[1], 'delete', 'ok', `Server deleted by ${user.username} (container: ${deleteContainer}, data: ${deleteData}).`, { delete_container: deleteContainer, delete_data: deleteData }, user.username);
        store.deleteServer(m[1]);
        // Drop the server's secrets too — a deleted server's password
        // must not linger. Best effort: never fail the delete over it.
        try { deleteServerSecrets(m[1]); } catch (e) { console.log(`[delete] ${m[1]}: could not remove secrets: ${e.message}`); }
        return json(res, 200, { ok: true, deleted: m[1] });
      } catch (e) {
        return err(res, e.status || 500, e.message);
      }
    }

    // -- static ---------------------------------------------------------------
    if (method === 'GET') return serveStatic(req, res);
    return err(res, 405, 'Method not allowed');
  } catch (e) {
    console.log(`[http] ${method} ${path}: ${e.message}`);
    // Errors raised with a status (bad JSON, body too large, ...) are the
    // client's; anything else is ours and stays generic.
    if (e.status && e.status < 500) return err(res, e.status, e.message);
    return err(res, 500, 'Internal error');
  }
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function runOnce() {
  const servers = store.listServers().filter((s) => s.enabled);
  console.log(`[once] polling ${servers.length} enabled server(s) — never restarts, stops, or starts anything`);
  if (!servers.length) console.log('[once] no enabled servers');
  for (const s of servers) {
    try {
      const r = await pollServer(s, { once: true });
      console.log(`[once] ${s.name}: ${JSON.stringify(r)}`);
    } catch (e) {
      console.log(`[once] ${s.name}: error: ${e.message}`);
    }
  }
  console.log('[once] done');
  process.exit(0);
}

if (ONCE) {
  runOnce();
} else {
  server.on('error', (e) => {
    console.log(`[http] listen failed: ${e.message}`);
    process.exit(1);
  });
  server.listen(PORT, () => {
    console.log(`game-server-manager listening on :${PORT} (TZ=${TZ}, DB=${DB_PATH})`);
    if (!process.env.GAME_API_HOST && existsSync('/.dockerenv')) {
      console.log('[config] WARNING: GAME_API_HOST is not set — inside a container 127.0.0.1 is the manager itself, so game health checks will fail. Set it to the Unraid host LAN IP.');
    }
    if (!passwordSet()) currentSetupCode();
    tick();
    setInterval(tick, TICK_MS);
    maybeStartDiscordBot();
  });
}
