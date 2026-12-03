// lib/store.js — SQLite persistence for game servers, events, backups, users.
// Zero dependencies; uses node:sqlite (node 22.5+).
// No plaintext passwords are stored here: server configs keep only flags
// (e.g. admin_password_set), the values live in env at runtime.

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const VALID_ROLES = ['viewer', 'operator', 'admin'];

export function openStore(dbPath) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS servers(
      name TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      game TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      config TEXT NOT NULL DEFAULT '{}',
      state TEXT NOT NULL DEFAULT 'stopped',
      idle_since TEXT,
      last_run_at TEXT,
      last_ok_at TEXT,
      last_state TEXT,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS events(
      id INTEGER PRIMARY KEY,
      server_name TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      summary TEXT,
      detail TEXT,
      actor TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_events_server ON events(server_name, id DESC);
    CREATE TABLE IF NOT EXISTS backups(
      id INTEGER PRIMARY KEY,
      server_name TEXT NOT NULL,
      kind TEXT NOT NULL,
      local_path TEXT,
      size_bytes INTEGER,
      checksum TEXT,
      cloud_path TEXT,
      cloud_synced_at TEXT,
      verified_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_backups_server ON backups(server_name, id DESC);
    CREATE TABLE IF NOT EXISTS users(
      id INTEGER PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      github_id INTEGER UNIQUE,
      discord_id TEXT,
      role TEXT NOT NULL DEFAULT 'viewer',
      created_at TEXT NOT NULL
    );
  `);

  function parseJson(text, fallback) {
    if (text == null) return fallback;
    try {
      return JSON.parse(text);
    } catch {
      return fallback;
    }
  }

  function serverRow(r) {
    if (!r) return null;
    return {
      name: r.name,
      title: r.title,
      game: r.game,
      enabled: r.enabled === 1,
      config: parseJson(r.config, {}),
      state: r.state,
      idle_since: r.idle_since,
      last_run_at: r.last_run_at,
      last_ok_at: r.last_ok_at,
      last_state: parseJson(r.last_state, null),
      consecutive_failures: r.consecutive_failures,
      created_at: r.created_at,
    };
  }

  function eventRow(r) {
    if (!r) return null;
    return {
      id: r.id,
      server_name: r.server_name,
      kind: r.kind,
      status: r.status,
      summary: r.summary,
      detail: parseJson(r.detail, null),
      actor: r.actor,
      created_at: r.created_at,
    };
  }

  function backupRow(r) {
    if (!r) return null;
    return {
      id: r.id,
      server_name: r.server_name,
      kind: r.kind,
      local_path: r.local_path,
      size_bytes: r.size_bytes,
      checksum: r.checksum,
      cloud_path: r.cloud_path,
      cloud_synced_at: r.cloud_synced_at,
      verified_at: r.verified_at,
      created_at: r.created_at,
    };
  }

  function userRow(r) {
    if (!r) return null;
    return {
      id: r.id,
      username: r.username,
      github_id: r.github_id,
      discord_id: r.discord_id,
      role: r.role,
      created_at: r.created_at,
    };
  }

  const q = {
    serverByName: db.prepare('SELECT * FROM servers WHERE name = ?'),
    allServers: db.prepare('SELECT * FROM servers ORDER BY name'),
    userByGithub: db.prepare('SELECT * FROM users WHERE github_id = ?'),
    userByUsername: db.prepare('SELECT * FROM users WHERE username = ?'),
    userById: db.prepare('SELECT * FROM users WHERE id = ?'),
    allUsers: db.prepare('SELECT * FROM users ORDER BY username'),
    backupById: db.prepare('SELECT * FROM backups WHERE id = ?'),
  };

  return {
    db,

    close() {
      db.close();
    },

    // -- servers ------------------------------------------------------------
    listServers() {
      return q.allServers.all().map(serverRow);
    },

    getServer(name) {
      return serverRow(q.serverByName.get(name));
    },

    // Upsert: config/title/game/enabled are replaced; runtime fields
    // (state, idle_since, failures, last run/state) are never clobbered.
    upsertServer(name, title, game, enabled, config) {
      const now = new Date().toISOString();
      const cfg = JSON.stringify(config || {});
      db.prepare(
        `INSERT INTO servers (name, title, game, enabled, config, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           title = excluded.title,
           game = excluded.game,
           enabled = excluded.enabled,
           config = excluded.config`,
      ).run(name, title, game, enabled ? 1 : 0, cfg, now);
      return this.getServer(name);
    },

    // Patch runtime/config fields. Allowed keys only; objects are stored
    // as JSON, null clears the column. Unknown keys are ignored.
    setServerState(name, patch) {
      const allowed = new Set([
        'title', 'game', 'enabled', 'config', 'state', 'idle_since',
        'last_run_at', 'last_ok_at', 'last_state', 'consecutive_failures',
      ]);
      const sets = [];
      const values = [];
      for (const [key, value] of Object.entries(patch || {})) {
        if (!allowed.has(key)) continue;
        let v = value;
        if (key === 'config' || key === 'last_state') {
          v = value == null ? null : JSON.stringify(value);
        } else if (key === 'enabled') {
          v = value ? 1 : 0;
        }
        sets.push(`${key} = ?`);
        values.push(v);
      }
      if (!sets.length) return this.getServer(name);
      values.push(name);
      db.prepare(`UPDATE servers SET ${sets.join(', ')} WHERE name = ?`).run(...values);
      return this.getServer(name);
    },

    // Merge `patch` into last_state in one synchronous read-modify-write,
    // so writers never clobber each other's keys with a stale copy.
    // A key set to undefined is removed.
    patchLastState(name, patch) {
      const cur = this.getServer(name);
      if (!cur) return null;
      const ls = { ...(cur.last_state || {}) };
      for (const [k, v] of Object.entries(patch || {})) {
        if (v === undefined) delete ls[k];
        else ls[k] = v;
      }
      return this.setServerState(name, { last_state: ls });
    },

    deleteServer(name) {
      db.prepare('DELETE FROM servers WHERE name = ?').run(name);
    },

    // -- events ---------------------------------------------------------------
    recordEvent(server, kind, status, summary, detail, actor) {
      const now = new Date().toISOString();
      const r = db.prepare(
        'INSERT INTO events (server_name, kind, status, summary, detail, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(
        server, kind, status, summary || null,
        detail ? JSON.stringify(detail) : null,
        actor || null, now,
      );
      // Keep history bounded per server.
      db.prepare(
        'DELETE FROM events WHERE server_name = ? AND id NOT IN (SELECT id FROM events WHERE server_name = ? ORDER BY id DESC LIMIT 200)',
      ).run(server, server);
      return Number(r.lastInsertRowid);
    },

    listEvents(server, limit = 25) {
      const rows = db.prepare(
        'SELECT * FROM events WHERE server_name = ? ORDER BY id DESC LIMIT ?',
      ).all(server, Math.min(Math.max(limit, 1), 200));
      return rows.map(eventRow);
    },

    // -- backups --------------------------------------------------------------
    // Contract form: recordBackup(server, kind, localPath, size, checksum).
    // Also accepts a single record object (as lib/backup.js calls it):
    // recordBackup({ server, kind, localPath, size_bytes, checksum }).
    recordBackup(server, kind, localPath, size, checksum) {
      if (server && typeof server === 'object') {
        const rec = server;
        server = rec.server || rec.server_name;
        kind = rec.kind;
        localPath = rec.localPath || rec.local_path || null;
        size = rec.size_bytes ?? rec.sizeBytes ?? rec.size ?? null;
        checksum = rec.checksum || null;
      }
      const now = new Date().toISOString();
      const r = db.prepare(
        'INSERT INTO backups (server_name, kind, local_path, size_bytes, checksum, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(server, kind, localPath || null, size ?? null, checksum || null, now);
      return Number(r.lastInsertRowid);
    },

    listBackups(server, limit = 25) {
      const rows = db.prepare(
        'SELECT * FROM backups WHERE server_name = ? ORDER BY id DESC LIMIT ?',
      ).all(server, Math.min(Math.max(limit, 1), 200));
      return rows.map(backupRow);
    },

    listAllBackups(server) {
      return db.prepare('SELECT * FROM backups WHERE server_name = ? ORDER BY id DESC')
        .all(server).map(backupRow);
    },

    deleteBackupsByLocalPath(server, localPath) {
      db.prepare('DELETE FROM backups WHERE server_name = ? AND local_path = ?').run(server, localPath);
    },

    getBackup(id) {
      return backupRow(q.backupById.get(id));
    },

    setBackupCloud(id, cloudPath) {
      const now = new Date().toISOString();
      db.prepare(
        'UPDATE backups SET cloud_path = ?, cloud_synced_at = ? WHERE id = ?',
      ).run(cloudPath, now, id);
      return this.getBackup(id);
    },

    markBackupVerified(id) {
      const now = new Date().toISOString();
      db.prepare('UPDATE backups SET verified_at = ? WHERE id = ?').run(now, id);
      return this.getBackup(id);
    },

    // -- users ------------------------------------------------------------------
    getUserByGithub(githubId) {
      return userRow(q.userByGithub.get(githubId));
    },

    getUserByUsername(username) {
      return userRow(q.userByUsername.get(username));
    },

    getUserById(id) {
      return userRow(q.userById.get(id));
    },

    createUser({ username, githubId, role = 'viewer', discordId = null }) {
      if (!VALID_ROLES.includes(role)) throw new Error(`invalid role: ${role}`);
      const now = new Date().toISOString();
      const r = db.prepare(
        'INSERT INTO users (username, github_id, discord_id, role, created_at) VALUES (?, ?, ?, ?, ?)',
      ).run(username, githubId ?? null, discordId, role, now);
      return this.getUserById(Number(r.lastInsertRowid));
    },

    listUsers() {
      return q.allUsers.all().map(userRow);
    },

    setUserRole(id, role) {
      if (!VALID_ROLES.includes(role)) throw new Error(`invalid role: ${role}`);
      db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, id);
      return this.getUserById(id);
    },
  };
}
