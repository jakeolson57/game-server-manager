// The release guardrails: the repo passes, and each thing they exist to stop
// is caught. Bad values are made up and put together here, so that this file
// passes the guardrails too.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, readRepo, readRoutes } from '../scripts/guardrails.js';

const repo = readRepo(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const found = (files) => check({ ...repo, ...files }).map((p) => `${p.file} ${p.rule}`);
const add = (file, text) => ({ [file]: `${repo[file]}\n${text}\n` });
const swap = (file, from, to) => {
  assert.ok(repo[file].includes(from), `${file} no longer contains: ${from}`);
  return { [file]: repo[file].replace(from, () => to) };
};
const caught = (files, expected) => assert.ok(found(files).includes(expected), `expected "${expected}", got ${JSON.stringify(found(files))}`);

test('the repo passes', () => {
  assert.deepEqual(check(repo), []);
});

test('it reads every route that changes something', () => {
  const { routes } = readRoutes(repo['server.js']);
  const changing = routes.filter((r) => r.method !== 'GET');
  // Counted separately, so a route it cannot read would show up here.
  const inSource = repo['server.js'].match(/if \(method === '(POST|PUT|PATCH|DELETE)'/g).length;
  assert.equal(changing.length, inSource);
});

test('the removed bypass, under its old name or a new one', () => {
  const old = ['ALLOW', 'LOCAL', 'MUTATIONS'].join('_');
  for (const file of ['server.js', 'docker-compose.yml', 'README.md', '.github/workflows/checks.yml', 'test/server.test.js']) {
    caught(add(file, `# ${old}=1`), `${file} removed-flag`);
  }
  for (const name of [['SKIP', 'AUTH'], ['DISABLE', 'LOGIN'], ['AUTH', 'BYPASS'], ['ALLOW', 'ANON', 'WRITES']]) {
    caught(add('server.js', `const x = process.env.${name.join('_')};`), 'server.js removed-flag');
  }
});

const ROUTE_BEFORE = '    // -- static ---';
const withRoute = (route) => swap('server.js', ROUTE_BEFORE, `${route}\n${ROUTE_BEFORE}`);

test('a route that changes something without a login', () => {
  const bad = {
    'no check': "    if (method === 'POST' && path === '/api/stop-all') {\n      return json(res, 200, {});\n    }",
    'checked too late': "    if (method === 'POST' && path === '/api/stop-all') {\n      await docker.stop('x');\n      const user = requireAction(req, res, 'stop');\n      if (!user) return;\n    }",
    'result ignored': "    if (method === 'POST' && path === '/api/stop-all') {\n      const user = requireAction(req, res, 'stop');\n      return json(res, 200, {});\n    }",
    'read check only': "    if (method === 'POST' && path === '/api/stop-all') {\n      if (!requireRead(req, res)) return;\n    }",
    'a GET that changes something': "    if (method === 'GET' && path === '/api/stop-all') {\n      await lifecycleStop(s, 'x');\n    }",
    'any method': "    if (path === '/api/stop-all') {\n      await docker.stop('x');\n    }",
    'method list': "    if (['POST', 'PUT'].includes(method) && path === '/api/stop-all') {\n      await docker.stop('x');\n    }",
  };
  for (const [what, route] of Object.entries(bad)) {
    assert.ok(found(withRoute(route)).includes('server.js open-mutation'), what);
  }
  const good = "    if (method === 'POST' && path === '/api/stop-all') {\n      const user = requireAction(req, res, 'stop');\n      if (!user) return;\n      await docker.stop('x');\n    }";
  assert.deepEqual(found(withRoute(good)), []);
});

test('the login check removed from a real route, or hollowed out', () => {
  caught(swap('server.js', "const user = requireAction(req, res, 'restore');", "const user = { username: 'x' };"), 'server.js open-mutation');
  // What the old bypass did: hand back a built-in admin.
  const gate = 'function requireAction(req, res, action) {\n';
  caught(swap('server.js', gate, `${gate}  if (LOCAL) return { role: 'admin' };\n`), 'server.js open-mutation');
  const user = 'function requireAction(req, res, action) {\n  const user = authUser(req);';
  caught(swap('server.js', user, `${user.slice(0, -1)} || localAdmin();`), 'server.js open-mutation');
  const session = 'function authUser(req) {\n';
  caught(swap('server.js', session, `${session}  if (LOCAL) return localAdmin();\n`), 'server.js open-mutation');
  for (const file of ['server.js', 'lib/discord.js']) caught(add(file, 'createServer(() => {}).listen(9);'), `${file} open-mutation`);
});

test('personal details in public docs', () => {
  const bad = [
    `Open http://${['192', '168', '77', '12'].join('.')}:8478`,
    `Open http://${['10', '44', '0', '9'].join('.')}:8478`,
    `ssh root@${['100', '101', '7', '7'].join('.')}`,
    `https://game-server-manager.${'tail12ab'}.ts.net:8450`,
    ['The', ['Satisfactory', 'Sam'].join('_'), 'container'].join(' '),
    `docker logs ${'SamsFactory'}`,
    `/mnt/user/appdata/${'sams-factory'}/saved`,
    `/mnt/user/${'samstuff'}/world`,
  ];
  for (const line of bad) {
    for (const file of ['README.md', 'docs/releases/v1.0.0.md', '.env.example', 'unraid/game-server-manager.xml']) caught(add(file, line), `${file} personal-detail`);
  }
  assert.deepEqual(found(add('README.md', 'http://192.168.1.50:8478 https://x.<your-tailnet>.ts.net /mnt/user/appdata/satisfactory-test docker logs game-server-manager')), []);
});

test('credentials, without repeating them in the output', () => {
  const bad = [
    `ghp_${'a1'.repeat(18)}`,
    `https://discord.com/api/webhooks/${'1'.repeat(18)}/${'x'.repeat(60)}`,
    `tskey-auth-${'k'.repeat(16)}`,
    `-----BEGIN ${'OPENSSH'} PRIVATE KEY-----`,
    `DISCORD_BOT_TOKEN=${'abc123'}`,
  ];
  for (const line of bad) {
    const problems = check({ ...repo, ...add('README.md', line) });
    assert.ok(problems.some((p) => p.rule === 'secret'), line);
    assert.ok(!JSON.stringify(problems).includes(line));
  }
  assert.deepEqual(found(add('README.md', 'TS_AUTHKEY=<key> DISCORD_BOT_TOKEN=${DISCORD_BOT_TOKEN:-} GITHUB_CLIENT_SECRET=')), []);
});

test('docs that mention a setting or option the app does not have', () => {
  caught(add('README.md', 'Set `OLD_SETTING=1` first.'), 'README.md stale-docs');
  caught(add('UNRAID.md', 'Turn off OLD_SETTING.'), 'UNRAID.md stale-docs');
  caught(add('.env.example', 'OLDSETTING='), '.env.example stale-docs');
  caught(add('docker-compose.yml', '      - X=${OLD_SETTING:-}'), 'docker-compose.yml stale-docs');
  caught(add('unraid/game-server-manager.xml', '<Config Target="OLD_SETTING"/>'), 'unraid/game-server-manager.xml stale-docs');
  caught(add('README.md', 'Run `node server.js --unsafe-mode`.'), 'README.md stale-docs');
  assert.deepEqual(found(add('README.md', 'Run `node server.js --reset-admin-password`; files are named YYYY-MM-DD_HHMMSS.')), []);
  // Removing a setting from the code makes the docs that mention it fail.
  caught(swap('server.js', "process.env.OAUTH_CALLBACK_URL || ", ''), 'UNRAID.md stale-docs');
});
