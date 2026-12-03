// lib/paths.js — path safety checks for destructive operations.
// Pure functions, no I/O, so they can be unit tested.

import path from 'node:path';

// Folders that hold many things besides one server's data. Deleting one of
// them (or anything above them) would take other apps' data with it.
const PROTECTED = [
  '/', '/mnt', '/mnt/user', '/mnt/cache', '/mnt/disks', '/mnt/remotes',
  '/mnt/user/appdata', '/mnt/cache/appdata', '/mnt/user/backups',
  '/mnt/user/system', '/mnt/user/domains', '/mnt/user/isos',
  '/boot', '/config', '/data', '/app', '/etc', '/root', '/home', '/var', '/usr', '/tmp',
];

function isSameOrInside(child, parent) {
  if (child === parent) return true;
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// Why deleting `dir` as a server's game data would be unsafe, or null when
// it is safe. `otherDirs` are other servers' config dirs; `keepDirs` are
// paths that must survive (backup root, DB dir) — `dir` must not be one of
// them or contain one.
export function unsafeDataDirReason(dir, { otherDirs = [], keepDirs = [] } = {}) {
  if (typeof dir !== 'string' || !dir) return 'no config dir is recorded for this server';
  if (!path.isAbsolute(dir)) return `config dir is not an absolute path: ${dir}`;
  if (dir.split('/').includes('..')) return `config dir contains "..": ${dir}`;
  const norm = path.resolve(dir);
  const depth = norm.split('/').filter(Boolean).length;
  if (depth < 3) return `config dir ${norm} is too close to the filesystem root to delete safely`;
  if (PROTECTED.includes(norm)) return `config dir ${norm} is a shared folder, not one server's data`;
  for (const keep of keepDirs.filter(Boolean)) {
    if (isSameOrInside(path.resolve(keep), norm)) {
      return `config dir ${norm} contains ${keep}, which must not be deleted`;
    }
  }
  for (const other of otherDirs.filter(Boolean)) {
    const o = path.resolve(other);
    if (isSameOrInside(o, norm) || isSameOrInside(norm, o)) {
      return `config dir ${norm} overlaps another server's data (${o})`;
    }
  }
  return null;
}
