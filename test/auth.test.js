// Every mutation needs a logged-in user with the right role. Boots server.js
// twice, with GitHub OAuth configured and without, on temp DBs with a
// stand-in `docker` that records every call.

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
import { readRoutes, PUBLIC_ROUTES } from '../scripts/guardrails.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SECRET = 'test-only-session-secret';

// Every mutating route, with the lowest role allowed to use it.
const ROUTES = [
  ['POST', '/api/users/1/role', 'admin'],
  ['POST', '/api/servers', 'admin'],
  ['PUT', '/api/settings/discord-webhook', 'admin'],
  ['POST', '/api/settings/discord-webhook/test', 'admin'],
  ['POST', '/api/servers/target/start', 'operator'],
  ['POST', '/api/servers/target/stop', 'operator'],
  ['POST', '/api/servers/target/restart', 'operator'],
  ['POST', '/api/servers/target/pause', 'operator'],
  ['POST', '/api/servers/target/resume', 'operator'],
  ['POST', '/api/servers/target/backup', 'operator'],
  ['POST', '/api/servers/target/cloud-sync', 'operator'],
  ['POST', '/api/servers/target/update/check', 'admin'],
  ['POST', '/api/servers/target/update', 'admin'],
  ['POST', '/api/servers/target/restore', 'admin'],
  ['POST', '/api/servers/target/enabled', 'admin'],
  ['PATCH', '/api/servers/target/settings', 'admin'],
  ['DELETE', '/api/servers/target', 'admin'],
];
// The removed test bypass. Set on every run, to show that it does nothing.
const OLD_BYPASS = ['ALLOW', 'LOCAL', 'MUTATIONS'].join('_');
const RANK = { viewer: 1, operator: 2, admin: 3 };

const session = (uid, secret = SECRET) => `gsm_session=${signToken(uid, Math.floor(Date.now() / 1000) + 3600, secret)}`;

async function boot(oauth) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsm-auth-'));
  const dbPath = path.join(dir, 'g.db');
  fs.writeFileSync(`${dbPath}.secret`, SECRET, { mode: 0o600 });

  const store = openStore(dbPath);
  // Not enabled, so the poller leaves it alone and every docker call comes from a request.
  store.upsertServer('target', 'Target', 'satisfactory', false, { config_dir: path.join(dir, 'target'), container: 'target' });
  store.setServerState('target', { state: 'running' });
  const users = {};
  for (const [i, role] of ['admin', 'operator', 'viewer'].entries()) {
    users[role] = store.createUser({ username: `test-${role}`, githubId: 1001 + i, role });
  }
  store.close();

  const bin = path.join(dir, 'bin');
  const calls = path.join(bin, 'calls');
  fs.mkdirSync(bin);
  fs.writeFileSync(calls, '');
  fs.writeFileSync(path.join(bin, 'docker'), `#!/usr/bin/env node
const fs = require('fs');
fs.appendFileSync(__dirname + '/calls', process.argv.slice(2).join(' ') + '\\n');
if (process.argv.includes('inspect')) process.stdout.write('[{"State":{"Running":true}}]');
`, { mode: 0o755 });

  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server.js', '--port', String(port)], {
    cwd: ROOT, stdio: 'ignore',
    env: {
      ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, DB_PATH: dbPath, BACKUP_ROOT: path.join(dir, 'backups'),
      GITHUB_CLIENT_ID: oauth ? 'test-client-id' : '', GITHUB_CLIENT_SECRET: oauth ? 'test-client-secret' : '',
      DISCORD_BOT_TOKEN: '', DISCORD_WEBHOOK_URL: '', DISCORD_DRY_RUN: '1',
      [OLD_BYPASS]: '1',
    },
  });
  const exited = once(child, 'exit');
  let up = false;
  for (let i = 0; i < 300 && !up && child.exitCode === null; i++) {
    try { up = (await fetch(`${base}/api/summary`)).ok; } catch { /* not up yet */ }
    if (!up) await new Promise((r) => setTimeout(r, 100));
  }
  if (!up) { child.kill(); throw new Error('server did not start'); }

  const send = (method, route, { cookie, body = {} } = {}) => fetch(base + route, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body),
  });
  return {
    base, send, users,
    dockerCalls: () => fs.readFileSync(calls, 'utf8'),
    read: (fn) => { const s = openStore(dbPath); try { return fn(s); } finally { s.close(); } },
    async close() {
      child.kill();
      await exited;
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

let withLogin;
let withoutLogin;
before(async () => { withLogin = await boot(true); withoutLogin = await boot(false); });
after(async () => { await withLogin?.close(); await withoutLogin?.close(); });

const assertUntouched = (app) => {
  assert.equal(app.dockerCalls(), '');
  app.read((s) => {
    assert.equal(s.getServer('target').state, 'running');
    assert.equal(s.listEvents('target', 5).length, 0);
    assert.equal(s.listServers().length, 1);
  });
};

test('every route in server.js that changes something is tested here', () => {
  const { routes } = readRoutes(fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8'));
  const covered = ({ method, path: route }) => [...ROUTES, ...PUBLIC_ROUTES].some(([m, r]) => m === method
    && (route.startsWith('/^') ? new RegExp(route.slice(1, -1)).test(r) : r === route));
  const missing = routes.filter((r) => r.method !== 'GET' && !covered(r)).map((r) => `${r.method} ${r.path}`);
  assert.deepEqual(missing, []);
});

for (const [label, app] of [['configured', () => withLogin], ['not configured', () => withoutLogin]]) {
  test(`OAuth ${label}: every mutation without a valid session is a 401 and changes nothing`, async () => {
    const forged = session(app().users.admin.id, 'some-other-secret');
    for (const [method, route] of ROUTES) {
      for (const cookie of [undefined, forged]) {
        const r = await app().send(method, route, { cookie });
        assert.equal(r.status, 401, `${method} ${route}${cookie ? ' (forged cookie)' : ''}`);
      }
    }
    assertUntouched(app());
  });
}

test('a session below the required role is a 403 and changes nothing', async () => {
  for (const [method, route, needed] of ROUTES) {
    for (const role of ['viewer', 'operator'].filter((r) => RANK[r] < RANK[needed])) {
      const r = await withLogin.send(method, route, { cookie: session(withLogin.users[role].id) });
      assert.equal(r.status, 403, `${method} ${route} as ${role}`);
    }
  }
  assertUntouched(withLogin);
});

test('a viewer session can read', async () => {
  const r = await fetch(`${withLogin.base}/api/servers`, { headers: { Cookie: session(withLogin.users.viewer.id) } });
  assert.equal(r.status, 200);
});

test('pause: refused without a session, succeeds for an operator and records who did it', async () => {
  const route = '/api/servers/target/pause';
  assert.equal((await withLogin.send('POST', route)).status, 401);
  assert.equal(withLogin.dockerCalls(), '');

  const r = await withLogin.send('POST', route, { cookie: session(withLogin.users.operator.id) });
  assert.equal(r.status, 200);
  assert.match(withLogin.dockerCalls(), /^stop -t 60 target$/m);
  withLogin.read((s) => {
    assert.equal(s.getServer('target').state, 'paused');
    assert.match(s.listEvents('target', 1)[0].summary, /Paused by test-operator/);
  });
});

test('settings: refused without a session, succeeds for an admin', async () => {
  const route = '/api/servers/target/settings';
  const body = { idle_timeout_hours: 12 };
  const hours = () => withLogin.read((s) => s.getServer('target').config.idle_timeout_hours);

  assert.equal((await withLogin.send('PATCH', route, { body })).status, 401);
  assert.equal(hours(), undefined);

  const r = await withLogin.send('PATCH', route, { body, cookie: session(withLogin.users.admin.id) });
  assert.equal(r.status, 200);
  assert.equal(hours(), 12);
});
