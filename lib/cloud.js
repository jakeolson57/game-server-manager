// lib/cloud.js — cloud sync of finished local backups via rclone.
// Reuses Jake's existing offsite pattern (SPEC §4.2): rclone copy to the
// crypt remote, config mounted read-only, never written, never logged.
//
// Rules, verbatim from the spec:
//  - Daily backups only, plus pre_update backups. Hourly stays local-only.
//    (Enforced by the caller/scheduler; this module syncs whatever backup
//    object it is handed, and refuses a non-configured setup.)
//  - `rclone copy ... --checksum`. NEVER `rclone sync --delete` against the
//    cloud, so a local prune never deletes the cloud copy.
//  - Record cloud_path only after rclone exits 0. Cloud failure never
//    deletes or blocks a local backup.
//  - Retention 30 days: prune by listing the remote and deleting folders
//    older than retention, ONLY after a successful new cloud sync. Never
//    prune the cloud on a failed sync. Log every cloud delete.
//  - If not configured, return { ok: false, error: 'cloud not configured' }
//    — never crash, and the manager must boot/run fully with no cloud.

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function envTruthy(v) {
  return ['1', 'true', 'yes', 'on'].includes(String(v || '').trim().toLowerCase());
}

function rcloneConfigPath() {
  return process.env.RCLONE_CONFIG || '/config/rclone/rclone.conf';
}
function rcloneRemote() {
  return process.env.RCLONE_REMOTE || 'gdrive-crypt';
}
function rcloneCloudPath() {
  return process.env.RCLONE_CLOUD_PATH || 'game-server-backups';
}

let cachedConfigured = null;
let cachedAt = 0;
const CONFIG_CACHE_MS = 60_000;

// isConfigured(): CLOUD_SYNC_ENABLED truthy AND RCLONE_CONFIG file exists
// AND the rclone binary is present (execFile 'rclone version', timeout).
// Result is cached for 60 s so a poll loop does not shell out every cycle.
export async function isConfigured() {
  const now = Date.now();
  if (cachedConfigured !== null && now - cachedAt < CONFIG_CACHE_MS) {
    return cachedConfigured;
  }
  let result = false;
  try {
    if (envTruthy(process.env.CLOUD_SYNC_ENABLED) && fs.existsSync(rcloneConfigPath())) {
      await execFileAsync('rclone', ['version'], { timeout: 10_000 });
      result = true;
    }
  } catch {
    result = false;
  }
  cachedConfigured = result;
  cachedAt = now;
  return result;
}

// Test-only / re-check helper: drop the isConfigured cache.
export function _resetConfiguredCache() {
  cachedConfigured = null;
  cachedAt = 0;
}

function lastLine(text, maxLen = 200) {
  const lines = String(text || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  return (lines[lines.length - 1] || '').slice(0, maxLen);
}

async function runRclone(args, { timeout = 3_600_000 } = {}) {
  // argv only — never a shell string. RCLONE_CONFIG is passed via env so
  // rclone reads the mounted config, not a default location.
  return execFileAsync('rclone', args, {
    timeout,
    maxBuffer: 10 * 1024 * 1024,
    env: { ...process.env, RCLONE_CONFIG: rcloneConfigPath() },
  });
}

function backupLocalPath(backup) {
  return backup?.localPath || backup?.local_path || backup?.path || '';
}
function backupKind(backup) {
  return backup?.kind || 'daily';
}
function cloudPathFor(backup, server) {
  const folder = path.basename(backupLocalPath(backup));
  const kind = backupKind(backup);
  return `${rcloneRemote()}:${rcloneCloudPath()}/${server?.name}/${kind}/${folder}`;
}
function remotePrefixFor(server, kind) {
  return `${rcloneRemote()}:${rcloneCloudPath()}/${server?.name}/${kind}`;
}

// Sync one finished local backup to the cloud.
// Returns { ok: true, cloudPath } or { ok: false, error } (last stderr line).
export async function syncBackupToCloud(backup, server) {
  try {
    if (!(await isConfigured())) {
      return { ok: false, error: 'cloud not configured' };
    }
    const localPath = backupLocalPath(backup);
    if (!localPath) return { ok: false, error: 'backup has no local path' };
    if (!fs.existsSync(localPath)) {
      return { ok: false, error: `local backup not found: ${localPath}` };
    }
    const cloudPath = cloudPathFor(backup, server);
    await runRclone(['copy', localPath, cloudPath, '--checksum']);
    return { ok: true, cloudPath, cloud_path: cloudPath };
  } catch (err) {
    const detail = lastLine(err.stderr || err.stdout || err.message);
    return { ok: false, error: `rclone copy failed: ${detail || err.message}` };
  }
}

// Verify a cloud copy matches the local backup (rclone check).
// Returns { ok: true, verified: true } or { ok: false, error }.
export async function verifyCloud(backup, server) {
  try {
    if (!(await isConfigured())) {
      return { ok: false, error: 'cloud not configured' };
    }
    const localPath = backupLocalPath(backup);
    if (!localPath) return { ok: false, error: 'backup has no local path' };
    const cloudPath =
      backup?.cloudPath || backup?.cloud_path || cloudPathFor(backup, server);
    await runRclone(['check', localPath, cloudPath, '--checksum'], { timeout: 600_000 });
    return { ok: true, verified: true, cloudPath };
  } catch (err) {
    const detail = lastLine(err.stderr || err.stdout || err.message);
    return { ok: false, error: `rclone check failed: ${detail || err.message}` };
  }
}

function parseFolderDate(folderName) {
  // <kind>-YYYY-MM-DD_HHMM[SS] — e.g. daily-2026-11-25_0300 (older
  // backups) or daily-2026-11-25_030012 (seconds added to avoid two
  // backups in the same minute sharing a folder).
  const m = folderName.match(/(\d{4})-(\d{2})-(\d{2})_(\d{2})(\d{2})(\d{2})?$/);
  if (!m) return null;
  const d = new Date(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
  );
  return Number.isNaN(d.getTime()) ? null : d;
}

async function listRemoteFolders(remotePath) {
  // One folder name per line. A missing remote dir is "no folders", not an error.
  try {
    const { stdout } = await runRclone(['lsf', remotePath], { timeout: 60_000 });
    return String(stdout || '')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((n) => n.replace(/\/$/, ''));
  } catch (err) {
    const msg = String(err.stderr || err.message || '');
    if (/directory not found|not found|doesn't exist|no such/i.test(msg)) return [];
    throw err;
  }
}

// Prune cloud folders older than `days` (default 30) per server.
// Only runs when opts.afterSync === true — i.e. only after a successful
// new cloud sync. Never prune the cloud on a failed sync, and never prune
// on a bare call. Logs every delete. Returns { ok: true, deleted: [...] }.
export async function pruneCloud(server, days = 30, opts = {}) {
  try {
    if (opts.afterSync !== true) {
      return { ok: false, error: 'cloud prune refused: no successful sync this run' };
    }
    if (!(await isConfigured())) {
      return { ok: false, error: 'cloud not configured' };
    }
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    const deleted = [];
    // Cloud layout is <base>/<server>/<kind>/<folder>; prune each kind dir.
    const kinds = ['daily', 'pre_update', 'pre_restore', 'manual'];
    for (const kind of kinds) {
      const prefix = remotePrefixFor(server, kind);
      let folders;
      try {
        folders = await listRemoteFolders(prefix);
      } catch (err) {
        return { ok: false, error: `cloud prune list failed (${kind}): ${lastLine(err.stderr || err.message)}`, deleted };
      }
      for (const folder of folders) {
        const date = parseFolderDate(folder);
        if (!date) continue; // unrecognised name — never delete what we cannot date
        if (date.getTime() < cutoff) {
          const target = `${prefix}/${folder}`;
          try {
            await runRclone(['purge', target], { timeout: 600_000 });
            console.log(`[cloud] pruned ${target}`);
            deleted.push(target);
          } catch (err) {
            return {
              ok: false,
              error: `cloud prune delete failed (${target}): ${lastLine(err.stderr || err.message)}`,
              deleted,
            };
          }
        }
      }
    }
    return { ok: true, deleted, pruned: deleted };
  } catch (err) {
    return { ok: false, error: `cloud prune failed: ${err.message}` };
  }
}
