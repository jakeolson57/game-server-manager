// Unit tests for the pure / filesystem-only library code.
// Run: npm test   (node --test, no dependencies)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { signToken, verifyToken, canPerform } from '../lib/auth.js';
import { idleTimeoutHours, isIdleDue, isUpdateDue, nextDue } from '../lib/scheduler.js';
import { validateVolumeSpec, runCreate, nextFreePort, stop } from '../lib/docker.js';
import { apiBaseFor } from '../lib/games/satisfactory.js';
import { unsafeDataDirReason } from '../lib/paths.js';
import { buildRoleMap } from '../lib/discord-bot.js';
import { validateWebhookUrl } from '../lib/discord.js';
import {
  doLocalBackup, pruneLocalBackups, retentionFor, timestampFor,
} from '../lib/backup.js';
import { openStore } from '../lib/store.js';

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), `gsm-${prefix}-`));

// -- auth ---------------------------------------------------------------------

test('session tokens verify, expire, and reject tampering', () => {
  const secret = 'x'.repeat(32);
  const exp = Math.floor(Date.now() / 1000) + 60;
  const tok = signToken(7, exp, secret);
  assert.equal(verifyToken(tok, secret), 7);
  assert.equal(verifyToken(tok, 'other-secret'), null);
  const [a, , c] = tok.split('.');
  assert.equal(verifyToken(`${a}.${Buffer.from(String(exp + 999)).toString('base64url')}.${c}`, secret), null);
  assert.equal(verifyToken(signToken(7, Math.floor(Date.now() / 1000) - 1, secret), secret), null);
});

test('roles gate actions', () => {
  assert.equal(canPerform('viewer', 'start'), false);
  assert.equal(canPerform('operator', 'start'), true);
  assert.equal(canPerform('operator', 'restore'), false);
  assert.equal(canPerform('admin', 'delete'), true);
  assert.equal(canPerform('admin', 'no-such-action'), false);
});

// -- scheduler ------------------------------------------------------------------

test('idle timeout: per-server config wins, then IDLE_TIMEOUT_HOURS, then 48', () => {
  const saved = process.env.IDLE_TIMEOUT_HOURS;
  try {
    delete process.env.IDLE_TIMEOUT_HOURS;
    assert.equal(idleTimeoutHours({ config: {} }), 48);
    process.env.IDLE_TIMEOUT_HOURS = '';
    assert.equal(idleTimeoutHours({ config: {} }), 48);
    process.env.IDLE_TIMEOUT_HOURS = '12';
    assert.equal(idleTimeoutHours({ config: {} }), 12);
    assert.equal(idleTimeoutHours({ config: { idle_timeout_hours: 3 } }), 3);
  } finally {
    if (saved === undefined) delete process.env.IDLE_TIMEOUT_HOURS;
    else process.env.IDLE_TIMEOUT_HOURS = saved;
  }
});

test('isIdleDue only after the full timeout', () => {
  const now = Date.parse('2026-12-01T12:00:00Z');
  const server = { config: { idle_timeout_hours: 2 }, idle_since: '2026-12-01T10:30:00Z' };
  assert.equal(isIdleDue(server, now), false);
  assert.equal(isIdleDue({ ...server, idle_since: '2026-12-01T10:00:00Z' }, now), true);
});

test('scheduled update: never due without a baseline or in manual mode', () => {
  const now = Date.now();
  assert.equal(isUpdateDue({ config: {} }, null, now), false);
  assert.equal(isUpdateDue({ config: { update_mode: 'manual' } }, now - 30 * 864e5, now), false);
  assert.equal(isUpdateDue({ config: {} }, now - 30 * 864e5, now), true);
});

test('daily nextDue is strictly after the last run', () => {
  const from = Date.parse('2026-12-01T12:00:00Z');
  const due = nextDue({ kind: 'daily', time: '03:00' }, from);
  assert.ok(due > from);
  assert.ok(due - from <= 24 * 3600 * 1000);
});

// -- docker validation (no docker call is made for invalid input) --------------

test('volume specs: absolute paths only, ro/rw only', () => {
  assert.equal(validateVolumeSpec('/mnt/user/appdata/x:/config'), true);
  assert.equal(validateVolumeSpec('/a:/b:ro'), true);
  assert.equal(validateVolumeSpec('relative:/config'), false);
  assert.equal(validateVolumeSpec('/a/../etc:/config'), false);
  assert.equal(validateVolumeSpec('/a:/b:z'), false);
  assert.equal(validateVolumeSpec('/a:/b:ro:extra'), false);
  assert.equal(validateVolumeSpec('/a'), false);
});

test('runCreate rejects bad volumes and restart policies before running docker', async () => {
  const bad = await runCreate({ container: 'c1', image: 'img', volumes: ['etc:/etc'] });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /invalid volume/);
  const badRestart = await runCreate({ container: 'c1', image: 'img', restart: 'sometimes' });
  assert.equal(badRestart.ok, false);
  assert.match(badRestart.error, /restart policy/);
});

test('nextFreePort skips taken ports', () => {
  assert.equal(nextFreePort(new Set([7777, 7778]), 7777), 7779);
});

test('stop passes -t 60 before the container name', async () => {
  const bin = tmp('docker-stop');
  const argvFile = path.join(bin, 'argv.json');
  fs.writeFileSync(path.join(bin, 'docker'), `#!/usr/bin/env node
const fs = require('fs');
fs.writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));
process.stdout.write(process.argv[process.argv.length - 1] + '\\n');
`, { mode: 0o755 });
  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}:${savedPath || ''}`;
  try {
    const r = await stop('satisfactory-test');
    assert.equal(r.ok, true);
    assert.equal(r.output, 'satisfactory-test');
    assert.deepEqual(JSON.parse(fs.readFileSync(argvFile, 'utf8')), ['stop', '-t', '60', 'satisfactory-test']);
  } finally {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
    fs.rmSync(bin, { recursive: true, force: true });
  }
});

// -- satisfactory adapter ------------------------------------------------------

test('empty GAME_API_HOST (as docker compose passes it) falls back, never yields an empty host', () => {
  const saved = process.env.GAME_API_HOST;
  try {
    process.env.GAME_API_HOST = '';
    assert.equal(apiBaseFor({ config: { api_port: 7777 } }), 'https://127.0.0.1:7777/api/v1');
    process.env.GAME_API_HOST = '192.168.1.50';
    assert.equal(apiBaseFor({ config: { api_port: 7780 } }), 'https://192.168.1.50:7780/api/v1');
    assert.equal(apiBaseFor({ config: { api_port: 7780, api_host: '10.0.0.2' } }), 'https://10.0.0.2:7780/api/v1');
  } finally {
    if (saved === undefined) delete process.env.GAME_API_HOST;
    else process.env.GAME_API_HOST = saved;
  }
});

// -- delete-path safety ----------------------------------------------------------

test('game data delete refuses shared, shallow, or overlapping folders', () => {
  assert.equal(unsafeDataDirReason('/mnt/user/appdata/satisfactory-test'), null);
  assert.ok(unsafeDataDirReason('/mnt/user/appdata'));
  assert.ok(unsafeDataDirReason('/mnt/cache/appdata/'));
  assert.ok(unsafeDataDirReason('/mnt/user'));
  assert.ok(unsafeDataDirReason('/'));
  assert.ok(unsafeDataDirReason(''));
  assert.ok(unsafeDataDirReason('relative/path/here'));
  assert.ok(unsafeDataDirReason('/mnt/user/appdata/a/../b'));
  assert.ok(unsafeDataDirReason('/mnt/user/appdata/games', { otherDirs: ['/mnt/user/appdata/games/other'] }));
  assert.ok(unsafeDataDirReason('/mnt/user/appdata/games/x', { otherDirs: ['/mnt/user/appdata/games'] }));
  assert.ok(unsafeDataDirReason('/mnt/user/backups/game-servers', { keepDirs: ['/mnt/user/backups/game-servers'] }));
  assert.equal(unsafeDataDirReason('/mnt/user/appdata/a', { otherDirs: ['/mnt/user/appdata/ab'] }), null);
});

// -- discord bot ---------------------------------------------------------------------

test('Discord role map: env admins/operators, caller overrides', () => {
  const saved = [process.env.DISCORD_ADMINS, process.env.DISCORD_OPERATORS];
  try {
    process.env.DISCORD_ADMINS = '1';
    process.env.DISCORD_OPERATORS = '1,2';
    const map = buildRoleMap({ 3: 'operator', 4: 'superuser' });
    assert.deepEqual(map, { 1: 'admin', 2: 'operator', 3: 'operator' });
  } finally {
    process.env.DISCORD_ADMINS = saved[0] ?? '';
    process.env.DISCORD_OPERATORS = saved[1] ?? '';
  }
});

// -- store ------------------------------------------------------------------------------

test('patchLastState merges keys instead of overwriting the whole object', () => {
  const dir = tmp('store');
  const store = openStore(path.join(dir, 'db.sqlite'));
  try {
    store.upsertServer('s1', 'S1', 'satisfactory', true, {});
    store.patchLastState('s1', { grace_until: 'g', players: 1 });
    store.patchLastState('s1', { players: 2, last_backup_at: 'b' });
    store.patchLastState('s1', { grace_until: undefined });
    assert.deepEqual(store.getServer('s1').last_state, { players: 2, last_backup_at: 'b' });
  } finally {
    store.close();
  }
});

// -- backups ----------------------------------------------------------------------------

function makeServer(root, extra = {}) {
  const configDir = path.join(root, 'config');
  return {
    name: 'srv',
    config: { config_dir: configDir, image: 'wolveix/satisfactory-server', ...extra },
    saveDir: path.join(configDir, 'saved', 'server'),
  };
}

test('backup with no save dir is a no_saves skip, not a failure', async () => {
  const root = tmp('nosave');
  const server = makeServer(root);
  const r = await doLocalBackup(server, 'manual', { backupRoot: path.join(root, 'backups') });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'no_saves');
});

test('two backups of the same kind never share a folder', async () => {
  const root = tmp('collide');
  const server = makeServer(root);
  fs.mkdirSync(server.saveDir, { recursive: true });
  fs.writeFileSync(path.join(server.saveDir, 'world.sav'), 'abc');
  const backupRoot = path.join(root, 'backups');
  const a = await doLocalBackup(server, 'manual', { backupRoot });
  const b = await doLocalBackup(server, 'manual', { backupRoot });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.notEqual(a.localPath, b.localPath);
  assert.match(path.basename(a.localPath), /^manual-\d{4}-\d{2}-\d{2}_\d{6}$/);
});

test('retention: per-kind tiers, per-server overrides, minimum 1', () => {
  assert.deepEqual(retentionFor({ config: {} }), { hourly: 24, daily: 7, manual: 7, pre_update: 3, pre_restore: 3 });
  const r = retentionFor({ config: { backup_retention_hourly: 5, backup_retention_daily: 0 } });
  assert.equal(r.hourly, 5);
  assert.equal(r.daily, 7);
});

test('prune: manual backups never push out daily ones; pruned and missing rows leave the DB', async () => {
  const root = tmp('prune');
  const backupRoot = path.join(root, 'backups');
  const serverDir = path.join(backupRoot, 'srv');
  const mk = (name) => {
    fs.mkdirSync(path.join(serverDir, name), { recursive: true });
    return path.join(serverDir, name);
  };
  // 3 daily (old naming) + 10 manual (new naming) + 4 pre_update.
  const dailies = ['daily-2026-11-01_0300', 'daily-2026-11-02_0300', 'daily-2026-11-03_0300'].map(mk);
  const manuals = Array.from({ length: 10 }, (_, i) => mk(`manual-2026-11-10_12${String(i).padStart(2, '0')}00`));
  const preUpdates = Array.from({ length: 4 }, (_, i) => mk(`pre_update-2026-11-0${i + 1}_030000`));

  const rows = [...dailies, ...manuals, ...preUpdates, path.join(serverDir, 'hourly-2026-01-01_0000-gone')];
  const deleted = [];
  const store = {
    listAllBackups: () => rows.map((p) => ({ local_path: p })),
    deleteBackupsByLocalPath: (server, p) => deleted.push(p),
  };
  const r = await pruneLocalBackups({ name: 'srv', config: {} }, backupRoot, { store });
  assert.equal(r.ok, true);
  for (const d of dailies) assert.ok(fs.existsSync(d), `${d} kept`);
  assert.equal(manuals.filter((m) => fs.existsSync(m)).length, 7);
  assert.ok(!fs.existsSync(manuals[0]) && fs.existsSync(manuals[9]), 'oldest manual pruned, newest kept');
  assert.equal(preUpdates.filter((m) => fs.existsSync(m)).length, 3);
  // DB rows dropped: the stale row whose folder never existed + every pruned folder.
  assert.ok(deleted.includes(path.join(serverDir, 'hourly-2026-01-01_0000-gone')));
  assert.ok(deleted.includes(manuals[0]));
  assert.ok(deleted.includes(preUpdates[0]));
  assert.equal(deleted.length, 1 + 3 + 1);
});

test('backup timestamps include seconds', () => {
  assert.match(timestampFor(new Date(2026, 11, 3, 4, 5, 6)), /^2026-12-03_040506$/);
});

// -- Discord webhook URL ----------------------------------------------------------

test('only real Discord webhook URLs are accepted', () => {
  assert.equal(validateWebhookUrl('https://discord.com/api/webhooks/123456/abc_DEF-ghi'), true);
  assert.equal(validateWebhookUrl('https://discordapp.com/api/v10/webhooks/1/x'), true);
  assert.equal(validateWebhookUrl('https://canary.discord.com/api/webhooks/1/x'), true);
  assert.equal(validateWebhookUrl('http://discord.com/api/webhooks/1/x'), false);
  assert.equal(validateWebhookUrl('https://discord.com.evil.example/api/webhooks/1/x'), false);
  assert.equal(validateWebhookUrl('https://192.168.1.5/api/webhooks/1/x'), false);
  assert.equal(validateWebhookUrl('https://discord.com/api/webhooks/1/x/../../y'), false);
  assert.equal(validateWebhookUrl(''), false);
  assert.equal(validateWebhookUrl(null), false);
});

test('global secrets live in the 0600 secrets file, separate from server secrets', async () => {
  const dir = tmp('secrets');
  const saved = process.env.SECRETS_PATH;
  process.env.SECRETS_PATH = path.join(dir, 'secrets.json');
  try {
    const sec = await import('../lib/secrets.js');
    sec.setServerSecret('s1', 'admin_password', 'pw');
    sec.setGlobalSecret('discord_webhook_url', 'https://discord.com/api/webhooks/1/x');
    assert.equal(sec.getGlobalSecret('discord_webhook_url'), 'https://discord.com/api/webhooks/1/x');
    assert.equal(sec.getServerSecret('s1', 'admin_password'), 'pw');
    assert.equal(fs.statSync(process.env.SECRETS_PATH).mode & 0o777, 0o600);
    sec.deleteGlobalSecret('discord_webhook_url');
    assert.equal(sec.getGlobalSecret('discord_webhook_url'), '');
    assert.equal(sec.getServerSecret('s1', 'admin_password'), 'pw');
  } finally {
    if (saved === undefined) delete process.env.SECRETS_PATH;
    else process.env.SECRETS_PATH = saved;
  }
});
