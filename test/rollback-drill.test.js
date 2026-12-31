// The rollback drill breaks an update on purpose, so what matters most is what
// it refuses. Runs it against a stand-in `docker` that records every call.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'scripts/rollback_drill.sh');

// containers: { name: { running, unraid, network } }. Returns what the script
// said and the calls that would have changed something.
function drill(args, containers = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsm-drill-'));
  try {
    fs.writeFileSync(path.join(dir, 'docker'), `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
const containers = ${JSON.stringify(containers)};
if (args[0] === 'info') process.exit(0);
if (args[0] === 'inspect') {
  const c = containers[args[args.length - 1]];
  if (!c) process.exit(1);
  const f = args[args.indexOf('--format') + 1];
  if (f.includes('State.Running')) console.log(c.running !== false);
  else if (f.includes('net.unraid')) console.log(c.unraid ? 'dockerman' : '');
  else if (f.includes('NetworkMode')) console.log(c.network || 'bridge');
  process.exit(0);
}
fs.appendFileSync(__dirname + '/changes', args.join(' ') + '\\n');
process.exit(1);
`, { mode: 0o755 });
    const r = spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
    const changes = path.join(dir, 'changes');
    return { code: r.status, said: r.stderr, changes: fs.existsSync(changes) ? fs.readFileSync(changes, 'utf8') : '' };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('it refuses anything but a test server the dashboard deployed', () => {
  const ok = { running: true };
  const cases = [
    [[], {}, /say which container/],
    [['satisfactory'], { satisfactory: ok }, /does not have "test"/],
    [['latest-world'], { 'latest-world': ok }, /does not have "test"/],
    [['contest'], { contest: ok }, /does not have "test"/],
    [['satisfactory-test'], {}, /no container called/],
    [['satisfactory-test'], { 'satisfactory-test': { running: false } }, /is not running/],
    [['satisfactory-test'], { 'satisfactory-test': { unraid: true } }, /added in Unraid/],
    [['satisfactory-test'], { 'satisfactory-test': { network: 'host' } }, /host network/],
    [['satisfactory-test'], { 'satisfactory-test': ok, 'satisfactory-test-pre-update': ok }, /already exists/],
  ];
  for (const [args, containers, why] of cases) {
    const r = drill(args, containers);
    assert.equal(r.code, 1, String(why));
    assert.match(r.said, why);
    assert.equal(r.changes, '', `${why}: changed something`);
  }
});

test('if the copy cannot be made, the server is not touched', () => {
  for (const name of ['satisfactory-test', 'satisfactory-test-3', 'test_server']) {
    const r = drill([name], { [name]: {} });
    assert.equal(r.code, 1);
    assert.doesNotMatch(r.changes, /^(stop|rename|run|rm|network)/m);
  }
});
