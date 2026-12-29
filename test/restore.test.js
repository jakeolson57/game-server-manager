// The Restore list and a restore, end to end with a stand-in `docker`.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { openStore } from '../lib/store.js';
import { signToken } from '../lib/auth.js';
import { manifestChecksum } from '../lib/backup.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsm-restore-'));
const dbPath = path.join(dir, 'g.db');
const backups = path.join(dir, 'backups');
const world = path.join(dir, 'game', 'saved', 'server', 'world.sav');
const ids = {};
let base;
let cookie;
let child;

const get = (route) => fetch(base + route, { headers: { Cookie: cookie } }).then((r) => r.json());

before(async () => {
  fs.mkdirSync(path.dirname(world), { recursive: true });
  fs.writeFileSync(world, 'current world');
  const store = openStore(dbPath);
  // Not enabled, so the poller leaves it alone.
  store.upsertServer('target', 'Target', 'satisfactory', false, {
    container: 'target', image: 'wolveix/satisfactory-server', config_dir: path.join(dir, 'game'),
  });
  // A server that has run for a week: everything the retention limits keep.
  const add = async (kind, stamp) => {
    const folder = path.join(backups, 'target', `${kind}-${stamp}`);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'world.sav'), `${kind} ${stamp}`);
    const { checksum, sizeBytes } = await manifestChecksum(folder);
    ids[`${kind} ${stamp}`] = store.recordBackup({ server: 'target', kind, local_path: folder, size_bytes: sizeBytes, checksum });
  };
  for (const d of ['01', '02', '03']) await add('pre_restore', `2026-12-${d}_120000`);
  for (const d of ['04', '05', '06']) await add('pre_update', `2026-12-${d}_120000`);
  for (let d = 10; d < 17; d++) await add('daily', `2026-12-${d}_030000`);
  for (let h = 0; h < 24; h++) await add('hourly', `2026-12-17_${String(h).padStart(2, '0')}0000`);
  const admin = store.createUser({ username: 'test-admin', githubId: 1001, role: 'admin' });
  store.close();
  const secret = 'test-only-session-secret';
  fs.writeFileSync(`${dbPath}.secret`, secret, { mode: 0o600 });
  cookie = `gsm_session=${signToken(admin.id, Math.floor(Date.now() / 1000) + 3600, secret)}`;

  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'docker'), `#!/usr/bin/env node
if (process.argv[2] === 'inspect') process.stdout.write('[{"State":{"Running":true}}]');
`, { mode: 0o755 });
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ['server.js', '--port', String(port)], {
    cwd: ROOT, stdio: 'ignore',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, DB_PATH: dbPath, BACKUP_ROOT: backups,
      GITHUB_CLIENT_ID: '', GITHUB_CLIENT_SECRET: '', DISCORD_BOT_TOKEN: '', DISCORD_WEBHOOK_URL: '', DISCORD_DRY_RUN: '1' },
  });
  for (let i = 0; i < 300 && child.exitCode === null; i++) {
    try { if ((await fetch(`${base}/api/summary`)).ok) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
});

after(async () => {
  const exited = once(child, 'exit');
  child.kill();
  await exited;
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the list has every backup that is kept, newest first', async () => {
  const { backups: all } = await get('/api/servers/target/backups');
  const count = (kind) => all.filter((b) => b.kind === kind).length;
  assert.deepEqual(['hourly', 'daily', 'pre_update', 'pre_restore'].map(count), [24, 7, 3, 3]);
  assert.deepEqual(all.map((b) => b.id), all.map((b) => b.id).toSorted((a, b) => b - a));
  assert.equal((await get('/api/servers/target/backups?limit=5')).backups.length, 5);
  // The dashboard asks for all of them.
  assert.match(fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8'), /\+ '\/backups'\)/);
});

test('restoring the oldest backup of a full tier does not delete it first', async () => {
  const oldest = 'pre_restore 2026-12-01_120000';
  const r = await fetch(`${base}/api/servers/target/restore`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ backup_id: ids[oldest], source: 'local' }),
  });
  assert.equal(r.status, 200, await r.text());
  assert.equal(fs.readFileSync(world, 'utf8'), oldest);
  // The world it replaced was backed up.
  const { backups: all } = await get('/api/servers/target/backups');
  const newest = all.find((b) => b.kind === 'pre_restore');
  assert.equal(fs.readFileSync(path.join(newest.local_path, 'world.sav'), 'utf8'), 'current world');
});
