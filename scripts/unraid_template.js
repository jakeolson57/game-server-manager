#!/usr/bin/env node
// Reads the Unraid template the way Unraid does.
//
//   node scripts/unraid_template.js    print the compose file that installs the
//                                      same container (for smoke_install.sh)

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const TEMPLATE = 'unraid/game-server-manager.xml';

const unescape = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

export function readTemplate(xml) {
  const tag = (name) => {
    const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml);
    return m ? unescape(m[1]) : null;
  };
  // Comments match first, so a commented-out setting is skipped.
  const found = [...xml.matchAll(/<!--[\s\S]*?-->|<Config\s([^>]*?)(?:\/>|>([^<]*)<\/Config>)/g)].filter((m) => m[1]);
  const configs = found.map(([, attrs, value]) => {
    const c = {};
    for (const [, name, v] of attrs.matchAll(/(\w+)="([^"]*)"/g)) c[name] = unescape(v);
    c.value = unescape(value || '') || c.Default || '';
    return c;
  });
  return { tag, configs };
}

export function composeFor(xml) {
  const { tag, configs } = readTemplate(xml);
  const of = (type) => configs.filter((c) => c.Type === type);
  return [
    `name: ${tag('Name')}`,
    'services:',
    `  ${tag('Name')}:`,
    `    image: ${tag('Repository')}`,
    `    container_name: ${tag('Name')}`,
    `    network_mode: ${tag('Network')}`,
    '    ports:',
    ...of('Port').map((c) => `      - "${c.value}:${c.Target}"`),
    '    environment:',
    // Unraid passes every variable, even an empty one, and its form won't
    // submit while a required one is empty.
    ...of('Variable').map((c) => (c.Required === 'true' && !c.value
      ? `      - ${c.Target}=\${${c.Target}:?add ${c.Target}}`
      : `      - ${c.Target}=${c.value}`)),
    '    volumes:',
    // It leaves out a path with no value.
    ...of('Path').filter((c) => c.value).map((c) => `      - ${c.value}:${c.Target}:${c.Mode}`),
    '',
  ].join('\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  process.stdout.write(composeFor(readFileSync(join(root, TEMPLATE), 'utf8')));
}
