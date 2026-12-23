// A paused server that is running was started outside the manager. Real case
// (Dec 2026): idle-stopped, then started from Unraid, then five days with no
// backups. Uses a stand-in `docker`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { openStore } from '../lib/store.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const OLD = '2026-01-01T00:00:00.000Z'; // every scheduled update since is "missed"

async function runManager({ running, until }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsm-paused-'));
  const game = path.join(dir, 'game');
  const saves = path.join(game, '.config/Epic/FactoryGame/Saved/SaveGames/server');
  fs.mkdirSync(saves, { recursive: true });
  fs.writeFileSync(path.join(saves, 'world.sav'), 'save');
  const DB_PATH = path.join(dir, 'g.db');
  const store = openStore(DB_PATH);
  store.upsertServer('sf', 'SF', 'satisfactory', true, {
    container: 'SF', image: 'ghcr.io/ich777/steamcmd:satisfactory', config_dir: game, game_port: 1, api_port: 1,
  });
  store.setServerState('sf', { state: 'paused' });
  store.patchLastState('sf', { last_backup_at: OLD, last_daily_backup_at: OLD, last_update_at: OLD });

  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const inspect = [{ Name: '/SF', Id: 'a', Image: 'sha256:1', Config: { Env: [] }, HostConfig: {}, Mounts: [],
    State: { Running: running, Status: running ? 'running' : 'exited', StartedAt: OLD } }];
  fs.writeFileSync(path.join(bin, 'inspect.json'), JSON.stringify(inspect));
  fs.writeFileSync(path.join(bin, 'docker'), `#!/usr/bin/env node
const fs = require('fs');
const a = process.argv.slice(2);
fs.appendFileSync(__dirname + '/calls', a.join(' ') + '\\n');
if (!a.includes('inspect')) process.exit(1);
const s = JSON.parse(fs.readFileSync(__dirname + '/inspect.json', 'utf8'));
const f = a.find((x) => x.includes('{{'));
process.stdout.write(f ? String(f.includes('Running') ? s[0].State.Running : s[0].State.StartedAt) : JSON.stringify(s));
`, { mode: 0o755 });
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  const child = spawn(process.execPath, ['server.js', '--port', String(port)], {
    cwd: ROOT, stdio: 'ignore',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, DB_PATH, BACKUP_ROOT: path.join(dir, 'backups'), GAME_API_HOST: '127.0.0.1',
      GITHUB_CLIENT_ID: '', GITHUB_CLIENT_SECRET: '', DISCORD_BOT_TOKEN: '', DISCORD_WEBHOOK_URL: '', DISCORD_DRY_RUN: '1' },
  });
  const exited = once(child, 'exit');
  const calls = () => { try { return fs.readFileSync(path.join(bin, 'calls'), 'utf8'); } catch { return ''; } };
  const backups = () => { try { return fs.readdirSync(path.join(dir, 'backups', 'sf')); } catch { return []; } };
  try {
    const end = Date.now() + 60_000;
    while (Date.now() < end && child.exitCode === null && !until({ calls: calls(), backups: backups() })) {
      await new Promise((r) => setTimeout(r, 200));
    }
    await new Promise((r) => setTimeout(r, 1000)); // anything it would do next
    const s = store.getServer('sf');
    return { state: s.state, last: s.last_state, calls: calls(), backups: backups(), events: store.listEvents?.('sf') };
  } finally {
    child.kill();
    await exited;
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const TOUCHES = /^(start|stop|restart|rm|pull|run|create)\b/m;

test('paused but running: managed again, backed up, and not restarted', async () => {
  const r = await runManager({ running: true, until: (x) => x.backups.length > 0 });
  assert.equal(r.state, 'running');
  assert.ok(r.backups.length > 0, 'a backup was taken');
  assert.notEqual(r.last.last_update_at, OLD, 'the missed update is skipped, not run now');
  assert.doesNotMatch(r.calls, TOUCHES);
});

test('paused and stopped: stays paused and is not started', async () => {
  const r = await runManager({ running: false, until: (x) => x.calls.includes('inspect') });
  assert.equal(r.state, 'paused');
  assert.equal(r.backups.length, 0);
  assert.doesNotMatch(r.calls, TOUCHES);
});
