// The local admin password: first-visit setup with the code from the log,
// login, logout, the guess throttle and the reset command.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { openStore } from '../lib/store.js';
import { signToken } from '../lib/auth.js';
import { hashPassword, verifyPassword, createThrottle } from '../lib/password.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PASSWORD = 'correct horse battery';

// A server on its own temp dir. `dir` can be reused to restart one.
async function boot({ dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsm-pw-')), oauth = false } = {}) {
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  const base = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env, DB_PATH: path.join(dir, 'g.db'), BACKUP_ROOT: path.join(dir, 'backups'),
    GITHUB_CLIENT_ID: oauth ? 'test-client-id' : '', GITHUB_CLIENT_SECRET: oauth ? 'test-client-secret' : '',
    DISCORD_BOT_TOKEN: '', DISCORD_WEBHOOK_URL: '', DISCORD_DRY_RUN: '1',
  };
  const child = spawn(process.execPath, ['server.js', '--port', String(port)], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  let up = false;
  for (let i = 0; i < 300 && !up && child.exitCode === null; i++) {
    try { up = (await fetch(`${base}/api/summary`)).ok; } catch { /* not up yet */ }
    if (!up) await new Promise((r) => setTimeout(r, 100));
  }
  if (!up) { child.kill(); throw new Error(`server did not start:\n${log}`); }
  const send = (method, route, { cookie, body, headers = {} } = {}) => fetch(base + route, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: method === 'GET' ? undefined : JSON.stringify(body || {}),
  });
  return {
    dir, env, send,
    code: () => /Setup code: ([0-9a-f-]+)/.exec(log)?.[1],
    async stop() { child.kill(); await exited; },
  };
}
const cookieOf = (r) => r.headers.get('set-cookie')?.split(';')[0];

let app;
before(async () => { app = await boot(); });
after(async () => {
  await app.stop();
  fs.rmSync(app.dir, { recursive: true, force: true });
});

test('a fresh install prints a setup code and cannot be changed or logged into', async () => {
  assert.match(app.code(), /^[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}$/);
  assert.equal((await app.send('POST', '/api/servers')).status, 401);
  assert.equal((await app.send('POST', '/api/login', { body: { password: PASSWORD } })).status, 409);
});

test('setup needs the code from the log and a long enough password', async () => {
  const setup = (body) => app.send('POST', '/api/admin-password/setup', { body });
  assert.equal((await setup({ password: PASSWORD })).status, 401);
  assert.equal((await setup({ password: PASSWORD, code: '0000-0000-0000' })).status, 401);
  assert.equal((await setup({ password: 'short', code: app.code() })).status, 400);

  const r = await setup({ password: PASSWORD, code: app.code() });
  assert.equal(r.status, 201);
  // Plain HTTP on the LAN: a Secure cookie would be dropped by the browser.
  assert.doesNotMatch(r.headers.get('set-cookie'), /Secure/);
  assert.equal((await app.send('GET', '/api/me', { cookie: cookieOf(r) })).status, 200);

  // Only the hash is kept.
  for (const f of fs.readdirSync(app.dir).filter((n) => fs.statSync(path.join(app.dir, n)).isFile())) {
    assert.ok(!fs.readFileSync(path.join(app.dir, f)).includes(PASSWORD), f);
  }
  const secrets = JSON.parse(fs.readFileSync(path.join(app.dir, 'secrets.json'), 'utf8'));
  assert.match(secrets.global.admin_password_hash, /^scrypt:/);

  // It cannot be set a second time.
  assert.equal((await setup({ password: 'another password', code: app.code() })).status, 409);
});

test('once a password is set, a logged-out visitor cannot read the server list', async () => {
  assert.equal((await app.send('GET', '/api/servers')).status, 401);
  assert.equal((await app.send('GET', '/api/summary')).status, 200);
});

test('login: wrong password refused; the right one gives an admin session', async () => {
  const login = (password, headers) => app.send('POST', '/api/login', { body: { password }, headers });
  const bad = await login('wrong password');
  assert.equal(bad.status, 401);
  assert.equal(bad.headers.get('set-cookie'), null);
  assert.equal((await login(PASSWORD, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);

  const r = await login(PASSWORD);
  assert.equal(r.status, 200);
  const me = await (await app.send('GET', '/api/me', { cookie: cookieOf(r) })).json();
  assert.equal(me.role, 'admin');
  const put = await app.send('PUT', '/api/settings/discord-webhook', { cookie: cookieOf(r), body: { url: '' } });
  assert.equal(put.status, 200);
  // The account cannot be demoted, which would lock the password out of admin.
  const demote = await app.send('POST', `/api/users/${me.id}/role`, { cookie: cookieOf(r), body: { role: 'viewer' } });
  assert.equal(demote.status, 400);

  assert.match((await login(PASSWORD, { 'X-Forwarded-Proto': 'https' })).headers.get('set-cookie'), /; Secure/);
});

test('logout clears the cookie', async () => {
  const r = await app.send('POST', '/api/logout');
  assert.match(r.headers.get('set-cookie'), /^gsm_session=;.*Max-Age=0/);
});

test('five wrong guesses lock out even the right password for a while', async () => {
  const login = (password) => app.send('POST', '/api/login', { body: { password } });
  for (let i = 0; i < 5; i++) assert.equal((await login('wrong password')).status, 401);
  assert.equal((await login(PASSWORD)).status, 429);
});

test('the reset command removes the password and signs everyone out after a restart', async () => {
  await app.stop();
  app = await boot({ dir: app.dir });
  const old = cookieOf(await app.send('POST', '/api/login', { body: { password: PASSWORD } }));
  await app.stop();

  execFileSync(process.execPath, ['server.js', '--reset-admin-password'], { cwd: ROOT, env: app.env, stdio: 'pipe' });
  app = await boot({ dir: app.dir });
  assert.equal((await app.send('GET', '/api/me', { cookie: old })).status, 401);
  assert.equal((await (await app.send('GET', '/api/config')).json()).password_set, false);
  assert.ok(app.code());
});

test('an existing GitHub install: only a logged-in GitHub admin may skip the setup code', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsm-pw-gh-'));
  const secret = 'test-only-session-secret';
  fs.writeFileSync(path.join(dir, 'g.db.secret'), secret, { mode: 0o600 });
  const store = openStore(path.join(dir, 'g.db'));
  const session = (user) => `gsm_session=${signToken(user.id, Math.floor(Date.now() / 1000) + 3600, secret)}`;
  const admin = session(store.createUser({ username: 'test-admin', githubId: 1001, role: 'admin' }));
  const operator = session(store.createUser({ username: 'test-operator', githubId: 1002, role: 'operator' }));
  store.close();

  const gh = await boot({ dir, oauth: true });
  try {
    const setup = (cookie) => gh.send('POST', '/api/admin-password/setup', { cookie, body: { password: PASSWORD } });
    assert.equal((await setup(undefined)).status, 401);
    assert.equal((await setup(operator)).status, 401);
    assert.equal((await setup(admin)).status, 201);
  } finally {
    await gh.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('password hashes verify only the right password', async () => {
  const hash = await hashPassword(PASSWORD);
  assert.equal(await verifyPassword(PASSWORD, hash), true);
  assert.equal(await verifyPassword('wrong password', hash), false);
  for (const bad of ['', 'plain', 'scrypt:1:1:1:aa:bb']) assert.equal(await verifyPassword(PASSWORD, bad), false);
});

test('the throttle opens again after its window', () => {
  let t = 0;
  const throttle = createThrottle({ max: 2, windowMs: 1000, now: () => t });
  assert.deepEqual([throttle.take('a'), throttle.take('a'), throttle.take('a')], [0, 0, 1]);
  assert.equal(throttle.take('b'), 0);
  t = 1000;
  assert.equal(throttle.take('a'), 0);
});
