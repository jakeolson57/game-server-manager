// Deploying a server end to end with a stand-in `docker`: the CPU and memory
// limits reach the container and survive an update, and weekly updates are
// off unless asked for.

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
import { cpuLimit, memoryLimit } from '../lib/docker.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const OLD_IMAGE = `sha256:${'a'.repeat(64)}`;
const NEW_IMAGE = `sha256:${'b'.repeat(64)}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsm-deploy-'));
const bin = path.join(dir, 'bin');
const dbPath = path.join(dir, 'g.db');
let base;
let child;
let cookie;

before(async () => {
  // Containers exist once "run"; the image name always points at a newer image.
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'docker'), `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
const at = (n) => __dirname + '/c-' + n;
const arg = (flag) => { const i = args.indexOf(flag); return i < 0 ? null : args[i + 1]; };
const none = () => { process.stderr.write('Error: No such object'); process.exit(1); };
fs.appendFileSync(__dirname + '/calls', args.join(' ') + '\\n');
if (args[0] === 'run') {
  if (arg('--cpus') === '999') {
    process.stderr.write("docker: Error response from daemon: range of CPUs is from 0.01 to 8.00, as there are only 8 CPUs available\\n\\nRun 'docker run --help' for more information\\n");
    process.exit(125);
  }
  const cpus = arg('--cpus');
  const memory = arg('--memory');
  const bytes = !memory ? 0 : parseFloat(memory) * { b: 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[memory.slice(-1)];
  fs.writeFileSync(at(arg('--name')), JSON.stringify([{
    Name: '/' + arg('--name'), Image: '${OLD_IMAGE}', Config: { Env: [] }, State: { Running: true }, Mounts: [],
    HostConfig: { PortBindings: {}, NanoCpus: cpus ? Number(cpus) * 1e9 : 0, Memory: bytes },
  }]));
  process.stdout.write('new-id');
} else if (args[0] === 'image') process.stdout.write(JSON.stringify([{ Id: '${NEW_IMAGE}', Config: { Env: [] } }]));
else if (args[0] === 'inspect') { try { process.stdout.write(fs.readFileSync(at(args[1]))); } catch { none(); } }
else if (args[0] === 'rename') fs.renameSync(at(args[1]), at(args[2]));
`, { mode: 0o755 });
  const secret = 'test-only-session-secret';
  fs.writeFileSync(`${dbPath}.secret`, secret, { mode: 0o600 });
  const store = openStore(dbPath);
  const admin = store.createUser({ username: 'test-admin', githubId: 1001, role: 'admin' });
  store.close();
  cookie = `gsm_session=${signToken(admin.id, Math.floor(Date.now() / 1000) + 3600, secret)}`;

  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ['server.js', '--port', String(port)], {
    cwd: ROOT, stdio: 'ignore',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, DB_PATH: dbPath, BACKUP_ROOT: path.join(dir, 'backups'),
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

const calls = () => (fs.existsSync(path.join(bin, 'calls')) ? fs.readFileSync(path.join(bin, 'calls'), 'utf8') : '');
const runs = (name) => calls().split('\n').filter((l) => l.startsWith(`run -d --name ${name} `));
const send = async (method, route, body) => {
  const r = await fetch(base + route, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
let nextPort = 7777;
const deploy = (container, extra = {}) => {
  nextPort += 2;
  return send('POST', '/api/servers', {
    mode: 'deploy', container, config_dir: path.join(dir, container), game_port: nextPort, reliable_port: nextPort + 1000, ...extra,
  });
};

test('limits from the form reach the container', async () => {
  const r = await deploy('limited', { cpu_limit: ' 2 ', memory_limit: '8 GB' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.match(runs('limited')[0], / --cpus 2 --memory 8g /);
  assert.equal(r.body.server.config.cpu_limit, '2');
  assert.equal(r.body.server.config.memory_limit, '8g');
});

test('no limits unless asked for', async () => {
  const r = await deploy('unlimited', { cpu_limit: '', memory_limit: ' ' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.doesNotMatch(runs('unlimited')[0], /--cpus|--memory/);
});

test('a limit that makes no sense is refused before Docker is touched', async () => {
  const earlier = calls();
  for (const bad of [{ cpu_limit: 'two' }, { cpu_limit: '0' }, { cpu_limit: '-1' }, { memory_limit: '8' }, { memory_limit: '0g' }, { memory_limit: '8g --privileged' }]) {
    const r = await deploy('refused', bad);
    assert.equal(r.status, 400, JSON.stringify(bad));
    assert.match(r.body.error, /limit must be/);
  }
  assert.equal(calls(), earlier);
});

test('a limit Docker refuses says why, and adds no server', async () => {
  const r = await deploy('too-many', { cpu_limit: '999' });
  assert.equal(r.status, 502);
  assert.match(r.body.error, /only 8 CPUs available/);
  const list = await fetch(`${base}/api/servers`, { headers: { Cookie: cookie } });
  assert.ok(!(await list.json()).servers.some((s) => s.name === 'too-many'));
});

test('an update that recreates the container keeps its limits', async () => {
  const r = await send('POST', '/api/servers/limited/update', {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.status, 'recreated');
  assert.equal(runs('limited').length, 2);
  assert.match(runs('limited')[1], / --cpus 2 --memory 8589934592b /);

  assert.equal((await send('POST', '/api/servers/unlimited/update', {})).body.status, 'recreated');
  assert.doesNotMatch(runs('unlimited')[1], /--cpus|--memory/);
});

test('weekly updates are off unless asked for', async () => {
  assert.equal((await deploy('default-mode')).body.server.update_mode, 'manual');
  assert.equal((await deploy('weekly', { update_mode: 'scheduled' })).body.server.update_mode, 'scheduled');
  // The form starts on the same choice.
  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  assert.match(html, /<option value="manual" selected>/);
  assert.doesNotMatch(html, /<option value="scheduled" selected>/);
});

test('turning weekly updates on waits for the next slot', async () => {
  const lastUpdate = () => { const s = openStore(dbPath); try { return Date.parse(s.getServer('default-mode').last_state.last_update_at); } finally { s.close(); } };
  const s = openStore(dbPath);
  s.patchLastState('default-mode', { last_update_at: '2026-01-01T00:00:00.000Z' });
  s.close();
  assert.equal((await send('PATCH', '/api/servers/default-mode/settings', { update_mode: 'scheduled' })).status, 200);
  const turnedOn = lastUpdate();
  assert.ok(Date.now() - turnedOn < 60_000);
  // Saving the form again must not push the schedule back.
  assert.equal((await send('PATCH', '/api/servers/default-mode/settings', { update_mode: 'scheduled' })).status, 200);
  assert.equal(lastUpdate(), turnedOn);
});

test('limit formats', () => {
  for (const [given, want] of [['2', '2'], ['1.5', '1.5'], [4, '4'], ['0', null], ['', null], ['2 cpus', null], ['1e3', null]]) assert.equal(cpuLimit(given), want, String(given));
  for (const [given, want] of [['8g', '8g'], ['8GB', '8g'], ['8 GiB', '8g'], ['512M', '512m'], ['1.5g', '1.5g'], ['8', null], ['g', null], ['8t', null], ['0m', null]]) assert.equal(memoryLimit(given), want, given);
});
