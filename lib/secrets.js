// lib/secrets.js — per-server secrets, stored in a file, never in the DB.
// The DB must never hold plaintext passwords (SPEC §5). Secrets live in a
// JSON file next to the DB (SECRETS_PATH, default <db-dir>/secrets.json),
// mode 0600, written atomically (tmp file + rename). Values are never
// logged and never returned by any API — only set:true/false flags leave
// the server (see redactConfig / publicServer in server.js).
//
// Shape: { version: 1, servers: { <server-name>: { admin_password: "..." } },
//          global: { discord_webhook_url: "..." } }
// Only this process writes the file, so a small in-memory cache (validated
// against the file's mtime) is enough; external edits are not supported.

import fs from 'node:fs';
import path from 'node:path';

function secretsPath() {
  if (process.env.SECRETS_PATH) return process.env.SECRETS_PATH;
  const dbPath = process.env.DB_PATH || '/data/gameserver.db';
  return path.join(path.dirname(dbPath), 'secrets.json');
}

let cache = null;
let cacheMtimeMs = 0;

function readAll() {
  const p = secretsPath();
  try {
    const st = fs.statSync(p);
    if (cache && st.mtimeMs === cacheMtimeMs) return cache;
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    cache = data && typeof data === 'object' ? data : { version: 1, servers: {} };
    if (!cache.servers || typeof cache.servers !== 'object') cache.servers = {};
    cacheMtimeMs = st.mtimeMs;
    return cache;
  } catch {
    // Missing or unreadable file: behave as empty (writes recreate it).
    return { version: 1, servers: {} };
  }
}

function writeAll(data) {
  const p = secretsPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, p);
  fs.chmodSync(p, 0o600);
  cache = data;
  try {
    cacheMtimeMs = fs.statSync(p).mtimeMs;
  } catch {
    cacheMtimeMs = 0;
  }
}

export function getServerSecret(serverName, key) {
  const entry = readAll().servers?.[String(serverName)];
  const v = entry?.[key];
  return typeof v === 'string' && v !== '' ? v : '';
}

export function hasServerSecret(serverName, key) {
  return getServerSecret(serverName, key) !== '';
}

export function setServerSecret(serverName, key, value) {
  const all = readAll();
  const name = String(serverName);
  if (!all.servers[name]) all.servers[name] = {};
  all.servers[name][key] = String(value);
  writeAll(all);
}

export function deleteServerSecret(serverName, key) {
  const all = readAll();
  const entry = all.servers?.[String(serverName)];
  if (!entry || !(key in entry)) return;
  delete entry[key];
  if (!Object.keys(entry).length) delete all.servers[String(serverName)];
  writeAll(all);
}

// -- manager-wide secrets (not tied to one server) ---------------------------

export function getGlobalSecret(key) {
  const v = readAll().global?.[key];
  return typeof v === 'string' && v !== '' ? v : '';
}

export function setGlobalSecret(key, value) {
  const all = readAll();
  if (!all.global || typeof all.global !== 'object') all.global = {};
  all.global[key] = String(value);
  writeAll(all);
}

export function deleteGlobalSecret(key) {
  const all = readAll();
  if (!all.global || !(key in all.global)) return;
  delete all.global[key];
  writeAll(all);
}

export function deleteServerSecrets(serverName) {
  const all = readAll();
  if (!all.servers?.[String(serverName)]) return;
  delete all.servers[String(serverName)];
  writeAll(all);
}
