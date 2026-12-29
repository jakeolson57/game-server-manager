// The Unraid template: the rules Community Apps checks
// (https://ca.unraid.net/submit/help/xml-field-reference), and that it installs
// the same thing as the README's compose file.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { readTemplate, TEMPLATE } from '../scripts/unraid_template.js';

const read = (file) => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const xml = read(TEMPLATE);
const { tag, configs } = readTemplate(xml);

test('it has what Community Apps requires', () => {
  assert.match(xml, /<Container version="2">/);
  assert.doesNotMatch(xml, /&(?!amp;|lt;|gt;|quot;|apos;)/, 'a bare & makes the template unreadable');
  assert.match(tag('Name'), /^[A-Za-z0-9][\w.-]*$/);
  for (const name of ['Overview', 'Project', 'Support']) assert.ok(tag(name), name);
  assert.equal(tag('Category'), 'GameServers:');
  assert.equal(tag('Network'), 'bridge');
  assert.equal(tag('Privileged'), 'false');
  assert.match(tag('Icon'), /^https:\/\/raw\.githubusercontent\.com\/jakeolson57\/game-server-manager\/main\/unraid\/icon\.png$/);
  assert.ok(fs.existsSync(new URL('../unraid/icon.png', import.meta.url)));
  // Unraid's Update button follows a moving tag; a pinned one never updates.
  assert.equal(tag('Repository'), 'ghcr.io/jakeolson57/game-server-manager:latest');
});

test('it warns first that a container with the same name is replaced', () => {
  // Happened Dec 28, 2026: the guide said so only after the install steps.
  assert.match(tag('Overview'), /^ALREADY RUNNING IT\? Change the Name/);
  const guide = read('docs/unraid-template.md');
  const warning = guide.indexOf('Stop here');
  assert.ok(warning > 0 && warning < guide.indexOf('wget'));
});

test('every setting has all nine attributes, with values Unraid knows', () => {
  assert.equal(configs.length, xml.match(/<Config /g).length);
  for (const c of configs) {
    for (const a of ['Name', 'Target', 'Default', 'Mode', 'Description', 'Type', 'Display', 'Required', 'Mask']) assert.ok(a in c, `${c.Name}: ${a}`);
    assert.ok(c.Name && c.Target && c.Description, c.Name);
    assert.ok(['Path', 'Port', 'Variable'].includes(c.Type), c.Name);
    assert.ok(['always', 'advanced'].includes(c.Display), c.Name);
    for (const a of ['Required', 'Mask']) assert.ok(['true', 'false'].includes(c[a]), c.Name);
    assert.ok({ Path: ['rw', 'ro'], Port: ['tcp'], Variable: [''] }[c.Type].includes(c.Mode), c.Name);
  }
  assert.equal(new Set(configs.map((c) => c.Target)).size, configs.length, 'two settings share a target');
});

test('a commented-out setting is not read', () => {
  const extra = '<Config Name="x" Target="X" Default="" Type="Variable"/>';
  assert.equal(readTemplate(xml.replace('</Container>', `<!-- ${extra} --></Container>`)).configs.length, configs.length);
  assert.equal(readTemplate(xml.replace('</Container>', `${extra}</Container>`)).configs.length, configs.length + 1);
});

test('the port is the one the app listens on, and the WebUI link uses it', () => {
  const [, port] = /^EXPOSE (\d+)$/m.exec(read('Dockerfile'));
  assert.deepEqual(configs.filter((c) => c.Type === 'Port').map((c) => c.Target), [port]);
  assert.equal(tag('WebUI'), `http://[IP]:[PORT:${port}]`);
});

test('it mounts the same folders as the README', () => {
  const readme = read('README.md').split('\n').filter((l) => /^ +- \/\S+:\/\S+$/.test(l)).map((l) => l.trim().slice(2));
  const paths = configs.filter((c) => c.Type === 'Path' && c.value && c.Target !== '/data').map((c) => `${c.value}:${c.Target}`);
  assert.equal(readme.length, 3);
  assert.deepEqual(paths.sort(), readme.sort());
  // Deleting game data and backing up saves use the host's own paths.
  const games = configs.find((c) => c.Name === 'Game server data');
  assert.equal(games.value, games.Target);
  assert.ok(configs.find((c) => c.Target === '/data').value);
});

test('secrets are hidden and empty, and only the LAN IP must be typed', () => {
  for (const c of configs.filter((x) => /PASSWORD|SECRET|TOKEN/.test(x.Target))) {
    assert.equal(c.Mask, 'true', c.Name);
    assert.equal(c.value, '', c.Name);
  }
  assert.deepEqual(configs.filter((c) => c.Required === 'true' && !c.value).map((c) => c.Target), ['GAME_API_HOST']);
});
