// lib/backup.js — local backups of the save directory only.
// Grounded in babysitter.sh: copy the save dir, remove a partial destination
// on failure, keep hourly 24 / daily 7, fail loudly.
//
// Location (SPEC §4.1, decided Nov 25, 2026): a central folder, NOT under the
// server config dir:
//   <backupRoot>/<server>/<kind>-YYYY-MM-DD_HHMM/
// e.g. /mnt/user/backups/game-servers/satisfactory/daily-2026-11-25_0300/
//
// Copy uses fs.cp (recursive) — no shell, no rsync dependency.
//
// Checksum choice (documented): SHA-256 over the sorted manifest lines
// "relativePath:size\n" for every file in the backup. This is NOT a full-file
// content hash: it is fast on large Satisfactory worlds and detects a missing,
// added, renamed, or size-changed file. It does not detect a same-size
// content change inside a file; cloud verification (rclone check / --checksum
// in lib/cloud.js) is the content-level check. A backup with no successful
// test restore is still "unverified" in the UI even if this checksum matches.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { saveDirFor } from './games/satisfactory.js';

export const BACKUP_KINDS = ['hourly', 'daily', 'pre_update', 'pre_restore', 'manual'];

// Retention tiers (SPEC §4.1): hourly keep 24, daily keep 7.
// pre_update / pre_restore / manual count as the daily tier.
export const RETENTION = { hourly: 24, daily: 7 };

export function defaultBackupRoot() {
  return process.env.BACKUP_ROOT || '/mnt/user/backups/game-servers';
}

function timestampFor(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}_${p(
    date.getHours(),
  )}${p(date.getMinutes())}`;
}

function safeName(name) {
  return String(name || 'server').replace(/[^a-zA-Z0-9._-]/g, '_');
}

async function walkFiles(dir, base = dir, out = []) {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) await walkFiles(full, base, out);
    else if (e.isFile()) out.push(path.relative(base, full));
  }
  return out;
}

// SHA-256 over sorted "relativePath:size\n" lines (see header for the trade-off).
export async function manifestChecksum(dir) {
  const files = (await walkFiles(dir)).sort();
  const hash = crypto.createHash('sha256');
  let totalBytes = 0;
  for (const rel of files) {
    const st = await fsp.stat(path.join(dir, rel));
    totalBytes += st.size;
    hash.update(`${rel}:${st.size}\n`);
  }
  return { checksum: hash.digest('hex'), sizeBytes: totalBytes, fileCount: files.length };
}

export async function doLocalBackup(server, kind, opts = {}) {
  const backupRoot = opts.backupRoot || defaultBackupRoot();
  const store = opts.store || null;
  if (!BACKUP_KINDS.includes(kind)) {
    return { ok: false, error: `unknown backup kind: ${kind}` };
  }
  const saveDir = saveDirFor(server);
  try {
    const st = await fsp.stat(saveDir).catch(() => null);
    if (!st || !st.isDirectory()) {
      // No saves yet — a fresh server with no world/session created.
      // This is a skip, not a failure: callers check `code` and must not
      // treat it as a broken backup (no red banner, no Discord ping, and
      // it must not abort an update or restore — there is nothing to
      // preserve). The message says what to do instead.
      return { ok: false, code: 'no_saves', error: `no saves yet — no save dir at ${saveDir}` };
    }
  } catch (err) {
    return { ok: false, error: `save dir not found: ${saveDir} (${err.message})` };
  }

  const folder = `${kind}-${timestampFor()}`;
  const dest = path.join(backupRoot, safeName(server?.name), folder);
  try {
    // fs.cp recursive, no shell. Copy the save dir CONTENTS into dest
    // (dest itself is the backup folder; no extra nested "saved/" layer).
    await fsp.cp(saveDir, dest, { recursive: true });
    const { checksum, sizeBytes, fileCount } = await manifestChecksum(dest);
    const record = {
      server: server?.name,
      kind,
      localPath: dest,
      local_path: dest,
      size_bytes: sizeBytes,
      sizeBytes,
      checksum,
      fileCount,
      created_at: new Date().toISOString(),
    };
    if (store && typeof store.recordBackup === 'function') {
      try {
        await store.recordBackup(record);
      } catch (err) {
        // A store failure must not turn a good backup into a failed one,
        // but it must be visible to the caller.
        console.error(`[backup] recordBackup failed for ${dest}: ${err.message}`);
        record.storeError = err.message;
      }
    }
    return { ok: true, ...record };
  } catch (err) {
    // Babysitter behaviour: remove the partial destination on copy failure.
    try {
      await fsp.rm(dest, { recursive: true, force: true });
    } catch {
      // best effort; the error below is the one that matters
    }
    return { ok: false, error: `backup copy failed: ${err.message}` };
  }
}

function tierOf(folderName) {
  if (folderName.startsWith('hourly-')) return 'hourly';
  // daily, pre_update, pre_restore, manual all count as the daily tier.
  return 'daily';
}

export async function pruneLocalBackups(server, backupRoot = defaultBackupRoot()) {
  const serverDir = path.join(backupRoot, safeName(server?.name));
  let entries;
  try {
    entries = await fsp.readdir(serverDir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return { ok: true, pruned: [], kept: 0 };
    return { ok: false, error: `prune: cannot list ${serverDir}: ${err.message}` };
  }
  const folders = entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .filter((n) => BACKUP_KINDS.some((k) => n.startsWith(`${k}-`)))
    .sort()
    .reverse(); // newest first (YYYY-MM-DD_HHMM sorts lexicographically)
  const keep = { hourly: 0, daily: 0 };
  const pruned = [];
  const kept = [];
  for (const name of folders) {
    const tier = tierOf(name);
    if (keep[tier] < RETENTION[tier]) {
      keep[tier] += 1;
      kept.push(name);
    } else {
      try {
        await fsp.rm(path.join(serverDir, name), { recursive: true, force: true });
        pruned.push(name);
      } catch (err) {
        return { ok: false, error: `prune: cannot remove ${name}: ${err.message}`, pruned, kept };
      }
    }
  }
  return { ok: true, pruned, kept, keptCount: kept.length };
}

// Sum of file sizes under <backupRoot>/<server>/ (all kinds). Never throws.
export async function backupDiskUsage(server, backupRoot = defaultBackupRoot()) {
  const serverDir = path.join(backupRoot, safeName(server?.name));
  try {
    const files = await walkFiles(serverDir);
    let bytes = 0;
    for (const rel of files) {
      try {
        bytes += (await fsp.stat(path.join(serverDir, rel))).size;
      } catch {
        // file vanished mid-walk; ignore
      }
    }
    return { ok: true, bytes, size_bytes: bytes, sizeBytes: bytes };
  } catch (err) {
    if (err.code === 'ENOENT') return { ok: true, bytes: 0, size_bytes: 0, sizeBytes: 0 };
    return { ok: false, bytes: 0, size_bytes: 0, error: err.message };
  }
}

// Synchronous disk-usage convenience for callers that already have a dir
// listing; kept for parity with backupDiskUsage's shape.
export function diskUsageBytes(bytes) {
  return bytes;
}

export { timestampFor };
