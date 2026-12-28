// lib/password.js — the local admin password: scrypt hash, one-time setup
// code, and a throttle on guesses. The password is stored only as a hash.

import { scrypt, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 200;

const derive = promisify(scrypt);
const COST = { N: 32768, r: 8, p: 1 };
const KEY_LENGTH = 64;
// scrypt needs 128 * N * r bytes (32 MB here), just over Node's default limit.
const MAX_MEM = 64 * 1024 * 1024;

export function passwordProblem(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    return `Password must be at least ${MIN_PASSWORD_LENGTH} characters`;
  }
  if (password.length > MAX_PASSWORD_LENGTH) return `Password must be at most ${MAX_PASSWORD_LENGTH} characters`;
  return null;
}

// Stored as scrypt:N:r:p:salt:hash, so the cost can be raised later.
export async function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = await derive(password, salt, KEY_LENGTH, { ...COST, maxmem: MAX_MEM });
  return ['scrypt', COST.N, COST.r, COST.p, salt.toString('base64url'), hash.toString('base64url')].join(':');
}

export async function verifyPassword(password, stored) {
  if (typeof password !== 'string' || password.length > MAX_PASSWORD_LENGTH) return false;
  const [scheme, N, r, p, salt, hash] = String(stored || '').split(':');
  if (scheme !== 'scrypt' || !hash) return false;
  const expected = Buffer.from(hash, 'base64url');
  if (expected.length !== KEY_LENGTH) return false;
  try {
    const actual = await derive(password, Buffer.from(salt, 'base64url'), KEY_LENGTH,
      { N: Number(N), r: Number(r), p: Number(p), maxmem: MAX_MEM });
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

// Printed to the container log, so only someone who can read the log (who
// controls the host) can set the first password.
export function makeSetupCode() {
  return randomBytes(6).toString('hex').match(/.{4}/g).join('-');
}

export function matchesSetupCode(given, code) {
  const clean = (s) => Buffer.from(String(s || '').toLowerCase().replace(/[^0-9a-f]/g, ''));
  const a = clean(given);
  const b = clean(code);
  return a.length === b.length && timingSafeEqual(a, b);
}

// At most `max` attempts per key in each window. take() counts the attempt
// and returns 0 to go ahead, or the seconds left to wait.
export function createThrottle({ max = 5, windowMs = 60_000, now = Date.now } = {}) {
  const windows = new Map();
  return {
    take(key) {
      const t = now();
      let w = windows.get(key);
      if (!w || t >= w.until) windows.set(key, w = { count: 0, until: t + windowMs });
      if (w.count >= max) return Math.ceil((w.until - t) / 1000);
      w.count += 1;
      return 0;
    },
    clear(key) {
      windows.delete(key);
    },
  };
}
