// lib/auth.js — session secret + HMAC-signed session tokens + roles.
// Same shape as watch-manager: the secret is persisted next to the DB
// (DB_PATH + '.secret', mode 0600) so deploys don't log everyone out.
// No plaintext passwords are stored anywhere; login is the admin password
// (lib/password.js) or GitHub OAuth.

import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const SESSION_MAX_AGE = 30 * 24 * 60 * 60; // 30 days, seconds

let SECRET = null;

// Load the persisted secret for dbPath, creating it (mode 0600) if missing.
// Call once at boot; signToken/verifyToken use it afterwards.
export function loadSecret(dbPath) {
  if (SECRET) return SECRET;
  const secretPath = dbPath + '.secret';
  try {
    SECRET = readFileSync(secretPath, 'utf8').trim();
    if (!SECRET) throw new Error('empty secret file');
  } catch {
    SECRET = randomBytes(48).toString('hex');
    mkdirSync(dirname(secretPath), { recursive: true });
    writeFileSync(secretPath, SECRET, { mode: 0o600 });
  }
  return SECRET;
}

export function getSecret() {
  return SECRET;
}

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const unb64u = (s) => Buffer.from(s, 'base64url').toString('utf8');

export function signToken(uid, exp, secret = SECRET) {
  if (!secret) throw new Error('session secret not loaded — call loadSecret(dbPath) first');
  const a = b64u(String(uid));
  const b = b64u(String(exp));
  const sig = createHmac('sha256', secret).update(`${a}.${b}`).digest('base64url');
  return `${a}.${b}.${sig}`;
}

export function verifyToken(token, secret = SECRET) {
  if (!secret || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  let uid, exp;
  try {
    uid = Number(unb64u(parts[0]));
    exp = Number(unb64u(parts[1]));
  } catch {
    return null;
  }
  if (!Number.isInteger(uid) || uid <= 0 || !Number.isInteger(exp)) return null;
  if (exp <= Math.floor(Date.now() / 1000)) return null;
  const expected = createHmac('sha256', secret).update(`${parts[0]}.${parts[1]}`).digest();
  let sig;
  try {
    sig = Buffer.from(parts[2], 'base64url');
  } catch {
    return null;
  }
  if (sig.length !== expected.length || !timingSafeEqual(sig, expected)) return null;
  return uid;
}

// One-off random state string for the OAuth flow.
export function makeState() {
  return randomBytes(16).toString('hex');
}

// Roles (SPEC §2, decided Nov 25, 2026): viewer=1, operator=2, admin=3.
export function roleRank(role) {
  return { viewer: 1, operator: 2, admin: 3 }[role] || 0;
}

const MIN_RANK = {
  view: 1,
  status: 1,
  start: 2,
  stop: 2,
  pause: 2,
  restart: 2,
  backup: 2,
  cloud_sync: 2,
  update: 3,
  restore: 3,
  delete: 3,
  settings: 3,
  users: 3,
};

// canPerform(role, action):
//   view/status: viewer+; start/stop/pause/restart/backup/cloud_sync:
//   operator+; update/restore/delete/settings/users: admin only.
// Unknown actions are denied.
export function canPerform(role, action) {
  const min = MIN_RANK[action];
  if (min == null) return false;
  return roleRank(role) >= min;
}
