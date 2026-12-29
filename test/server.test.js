// Boots server.js on a temp DB and checks the HTTP-level guards.
// Docker is never reached by these requests: every one is refused first.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openStore } from '../lib/store.js';
import { signToken } from '../lib/auth.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsm-server-'));
const DB_PATH = path.join(dir, 'gameserver.db');
// A port the OS says is free: a random one is sometimes taken.
const PORT = await new Promise((resolve, reject) => {
  const s = net.createServer().once('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const BASE = `http://127.0.0.1:${PORT}`;
let child;
// A fixture session secret, written where the server looks for its own.
const SECRET = 'test-only-session-secret';
let cookie; // a logged-in admin

before(async () => {
  // A server whose recorded config dir is all of appdata — the import
  // fallback that made "delete with data" dangerous.
  const store = openStore(DB_PATH);
  store.upsertServer('broad', 'Broad', 'satisfactory', false, { config_dir: '/mnt/user/appdata', container: 'broad' });
  store.upsertServer('shown', 'Shown', 'satisfactory', false, { config_dir: path.join(dir, 'shown'), container: 'shown', update_mode: 'manual' });
  store.setServerState('shown', { state: 'running' });
  store.patchLastState('shown', { started_at: new Date(Date.now() - 3600_000).toISOString() });
  const admin = store.createUser({ username: 'test-admin', githubId: 1001, role: 'admin' });
  cookie = `gsm_session=${signToken(admin.id, Math.floor(Date.now() / 1000) + 3600, SECRET)}`;
  fs.writeFileSync(`${DB_PATH}.secret`, SECRET, { mode: 0o600 });
  store.close();

  child = spawn(process.execPath, ['server.js', '--port', String(PORT)], {
    cwd: ROOT,
    env: {
      ...process.env,
      DB_PATH,
      BACKUP_ROOT: path.join(dir, 'backups'),
      GITHUB_CLIENT_ID: 'test-client-id',
      GITHUB_CLIENT_SECRET: 'test-client-secret',
      DISCORD_BOT_TOKEN: '',
      DISCORD_WEBHOOK_URL: '',
      DISCORD_DRY_RUN: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  // Up to 30 s (a busy CI machine can be slow), but stop at once if it exits.
  for (let i = 0; i < 300 && child.exitCode === null; i++) {
    try {
      const r = await fetch(`${BASE}/api/summary`);
      if (r.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`server did not start (exit code ${child.exitCode}):\n${output.slice(-2000)}`);
});

after(() => {
  child?.kill();
});

const post = (p, { headers = {}, body = '{}', method = 'POST' } = {}) =>
  fetch(BASE + p, { method, headers: { Cookie: cookie, ...headers }, body });
const get = (p) => fetch(BASE + p, { headers: { Cookie: cookie } });

test('cross-site mutation is refused even for a logged-in admin', async () => {
  const r = await post('/api/servers/broad/stop', {
    headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' },
  });
  assert.equal(r.status, 403);
});

test('non-JSON mutation (a "simple" cross-site form/fetch) is refused', async () => {
  const r = await post('/api/servers', { headers: { 'Content-Type': 'text/plain' }, body: '{"mode":"deploy"}' });
  assert.equal(r.status, 415);
});

test('malformed JSON is a 400, not a 500', async () => {
  const r = await post('/api/servers/broad/enabled', {
    headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
    body: '{not json',
  });
  assert.equal(r.status, 400);
});

test('deleting game data refuses a shared folder before touching anything', async () => {
  const r = await post('/api/servers/broad', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ delete_data: true, confirm_name: 'broad' }),
  });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /Refusing to delete game data/);
  const still = await get('/api/servers/broad');
  assert.equal(still.status, 200);
});

test('deploy rejects a volume that is not /host:/container[:ro]', async () => {
  const r = await post('/api/servers', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'deploy', container: 'gsm-test-x', volumes: ['/:/host:rshared'] }),
  });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /Invalid volume mapping/);
});

test('Discord webhook: set from the dashboard, tested, never echoed back, removed', async () => {
  const hook = 'https://discord.com/api/webhooks/123456789/secret-token_value';
  const put = (url) => post('/api/settings/discord-webhook', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }),
  });

  let r = await put('https://192.168.1.10/hook');
  assert.equal(r.status, 400);

  r = await put(hook);
  assert.equal(r.status, 200);
  const setBody = await r.text();
  assert.ok(!setBody.includes('secret-token_value'), 'URL must never be returned');
  assert.equal(JSON.parse(setBody).source, 'dashboard');

  const cfgText = await (await get('/api/config')).text();
  assert.ok(!cfgText.includes('secret-token_value'));
  assert.equal(JSON.parse(cfgText).discord_webhook_source, 'dashboard');

  // The secret is in the secrets file, not the database.
  const secrets = JSON.parse(fs.readFileSync(path.join(dir, 'secrets.json'), 'utf8'));
  assert.equal(secrets.global.discord_webhook_url, hook);
  assert.ok(!fs.readFileSync(DB_PATH).includes(Buffer.from('secret-token_value')));

  r = await post('/api/settings/discord-webhook/test', { headers: { 'Content-Type': 'application/json' } });
  assert.equal(r.status, 200); // DISCORD_DRY_RUN=1: logged, not sent

  r = await put('');
  assert.equal(r.status, 200);
  assert.equal((await r.json()).source, null);
  r = await post('/api/settings/discord-webhook/test', { headers: { 'Content-Type': 'application/json' } });
  assert.equal(r.status, 400);
});

test('server list carries the fields the dashboard cards show', async () => {
  const { servers } = await (await get('/api/servers')).json();
  const shown = servers.find((s) => s.name === 'shown');
  assert.ok(shown.uptime >= 3600 && shown.uptime < 3700);
  assert.equal(shown.update_mode, 'manual');
  assert.equal(shown.idle_timeout_hours, 48);
  const broad = servers.find((s) => s.name === 'broad');
  assert.equal(broad.uptime, null);
  assert.equal(broad.update_mode, 'scheduled');
});

test('only the dashboard files are served, whatever the path says', async () => {
  // http.get, because fetch tidies up a path before sending it.
  const status = (p) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: PORT, path: p }, (r) => { r.resume(); resolve(r.statusCode); }).on('error', reject);
  });
  for (const p of ['/', '/index.html', '/app.js?v=1', '/style.css']) assert.equal(await status(p), 200, p);
  for (const p of ['/../server.js', '/%2e%2e/server.js', '/..%2fserver.js', '/./../lib/auth.js', '//etc/passwd', '/public', '/nope.js']) {
    assert.equal(await status(p), 404, p);
  }
});
