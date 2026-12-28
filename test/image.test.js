// The published image and the install instructions that use it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (file) => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const installSnippet = (file) => {
  const block = [...read(file).matchAll(/```yaml\n([\s\S]*?)```/g)]
    .map((m) => m[1].replace(/^ {3}/gm, ''))
    .find((b) => /^\s*image: ghcr\.io\//m.test(b));
  assert.ok(block, `${file} has no compose snippet for the published image`);
  return block;
};

test('the image keeps its database on /data by default', () => {
  assert.match(read('Dockerfile'), /^ENV DB_PATH=\/data\/gameserver\.db$/m);
});

test('README and UNRAID.md give the same install snippet', () => {
  assert.equal(installSnippet('UNRAID.md'), installSnippet('README.md'));
});

test('the install snippet is pinned and needs no local files', () => {
  const snippet = installSnippet('README.md');
  assert.match(snippet, /image: ghcr\.io\/jakeolson57\/game-server-manager:\d+\.\d+\.\d+\n/);
  assert.doesNotMatch(snippet, /^\s*build:/m);
  assert.doesNotMatch(snippet, /^\s*- .*rclone\.conf/m, 'the rclone mount must stay commented out');
  assert.match(snippet, /DB_PATH=\/data\/gameserver\.db/);
});
