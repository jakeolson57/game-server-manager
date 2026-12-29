// Importing an existing container, end to end with a stand-in `docker`.
// Real case (Dec 22, 2026): an ich777 container binds both its game folder
// and a shared steamcmd folder, and docker lists them in any order.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { configDirFromMounts } from '../lib/games/satisfactory.js';
import { openStore } from '../lib/store.js';
import { signToken } from '../lib/auth.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const IMAGE = 'ghcr.io/ich777/steamcmd:satisfactory';
const SAVES = '.config/Epic/FactoryGame/Saved/SaveGames';
const bind = (Source, Destination) => ({ Type: 'bind', Source, Destination });

test('configDirFromMounts: never steamcmd, whatever the order', () => {
  const steam = bind('/a/steamcmd', '/serverdata/steamcmd');
  const game = bind('/a/satisfactory', '/serverdata/serverfiles');
  const none = () => false;
  assert.equal(configDirFromMounts([steam, game], IMAGE, none), '/a/satisfactory');
  assert.equal(configDirFromMounts([game, steam], IMAGE, none), '/a/satisfactory');
  assert.equal(configDirFromMounts([steam], IMAGE, none), '');
  assert.equal(configDirFromMounts([steam, bind('/a/w', '/config')], 'wolveix/satisfactory-server', none), '/a/w');
  // A folder that has saves wins over the usual container path.
  assert.equal(configDirFromMounts([game, bind('/a/other', '/elsewhere')], IMAGE, (p) => p === `/a/other/${SAVES}`), '/a/other');
});

async function importOnce({ withSaves }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsm-import-'));
  const game = path.join(dir, 'satisfactory');
  const steam = path.join(dir, 'steamcmd');
  fs.mkdirSync(steam);
  fs.mkdirSync(withSaves ? path.join(game, SAVES, 'server') : game, { recursive: true });
  if (withSaves) fs.writeFileSync(path.join(game, SAVES, 'server', 'world.sav'), 'save');
  const inspect = [{
    Name: '/Satisfactory', Id: 'abc', Image: 'sha256:1', Config: { Image: IMAGE, Env: [] }, State: { Running: true, Status: 'running' },
    HostConfig: { PortBindings: { '7777/tcp': [{ HostPort: '7777' }], '7777/udp': [{ HostPort: '7777' }], '8888/tcp': [{ HostPort: '8888' }] } },
    Mounts: [bind(steam, '/serverdata/steamcmd'), bind(game, '/serverdata/serverfiles')],
  }];
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'inspect.json'), JSON.stringify(inspect));
  // Logs every call; only `inspect` answers.
  fs.writeFileSync(path.join(bin, 'docker'), `#!/usr/bin/env node
const fs = require('fs');
fs.appendFileSync(__dirname + '/calls', process.argv.slice(2).join(' ') + '\\n');
if (process.argv.includes('inspect')) process.stdout.write(fs.readFileSync(__dirname + '/inspect.json'));
else process.exit(1);
`, { mode: 0o755 });
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  // Log in as an admin: a test user, and a session signed with a fixture secret.
  const dbPath = path.join(dir, 'g.db');
  const secret = 'test-only-session-secret';
  fs.writeFileSync(`${dbPath}.secret`, secret, { mode: 0o600 });
  const store = openStore(dbPath);
  const admin = store.createUser({ username: 'test-admin', githubId: 1001, role: 'admin' });
  store.close();
  const cookie = `gsm_session=${signToken(admin.id, Math.floor(Date.now() / 1000) + 3600, secret)}`;
  const child = spawn(process.execPath, ['server.js', '--port', String(port)], {
    cwd: ROOT, stdio: 'ignore',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, DB_PATH: dbPath, BACKUP_ROOT: path.join(dir, 'backups'),
      GITHUB_CLIENT_ID: 'test-client-id', GITHUB_CLIENT_SECRET: 'test-client-secret', DISCORD_BOT_TOKEN: '', DISCORD_WEBHOOK_URL: '', DISCORD_DRY_RUN: '1' },
  });
  const exited = once(child, 'exit');
  try {
    for (let i = 0; i < 300 && child.exitCode === null; i++) {
      try { if ((await fetch(`http://127.0.0.1:${port}/api/summary`)).ok) break; } catch { /* not up yet */ }
      await new Promise((r) => setTimeout(r, 100));
    }
    const res = await fetch(`http://127.0.0.1:${port}/api/servers`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ mode: 'import', name: 'satisfactory', container: 'Satisfactory' }),
    });
    const body = await res.json();
    const calls = fs.readFileSync(path.join(bin, 'calls'), 'utf8');
    const root = path.join(dir, 'backups', 'satisfactory');
    const copies = fs.existsSync(root) ? fs.readdirSync(root).filter((d) => fs.existsSync(path.join(root, d, 'server/world.sav'))) : [];
    return { status: res.status, body, calls, copies, game };
  } finally {
    child.kill();
    await exited;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('import backs up the real saves and leaves the container alone', async () => {
  const r = await importOnce({ withSaves: true });
  assert.ok(r.status < 300, JSON.stringify(r.body));
  assert.equal(r.body.config_dir, r.game);
  assert.equal(r.body.first_backup.ok, true, JSON.stringify(r.body.first_backup));
  assert.equal(r.copies.length, 1);
  // Weekly updates are opt-in: importing must not schedule a restart.
  assert.equal(r.body.server.update_mode, 'manual');
  assert.doesNotMatch(r.calls, /^(stop|start|restart|rm|pull|create|run)\b/m);
});

test('import says so when no first backup was possible', async () => {
  const r = await importOnce({ withSaves: false });
  assert.ok(r.status < 300, JSON.stringify(r.body));
  assert.equal(r.body.first_backup.ok, false);
  assert.equal(r.body.first_backup.code, 'no_saves');
});
