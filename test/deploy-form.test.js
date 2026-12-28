// The dashboard's deploy form, run against a minimal stand-in for the page.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const DEFAULTS = {
  '#deployTemplate': 'satisfactory', '#deployGamePort': '7777', '#deployReliablePort': '8888',
  '#deployUpdateMode': 'scheduled', '#deployIdleTimeout': '48',
};

function page() {
  const elements = new Map();
  function element(selector) {
    if (elements.has(selector)) return elements.get(selector);
    const classes = new Set(['hidden']);
    const listeners = {};
    const node = {
      value: DEFAULTS[selector] ?? '', textContent: '', disabled: false, listeners,
      get className() { return [...classes].join(' '); },
      set className(v) { classes.clear(); v.split(' ').forEach((c) => classes.add(c)); },
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        contains: (c) => classes.has(c),
        toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
      },
      addEventListener: (type, fn) => {
        const earlier = listeners[type];
        listeners[type] = earlier ? (e) => { earlier(e); return fn(e); } : fn;
      },
      setAttribute: () => {},
      appendChild: () => {},
      querySelector: (s) => element(`${selector} ${s}`),
      reset: () => {
        for (const [key, other] of elements) {
          if (typeof key === 'string' && key.startsWith('#deploy') && key !== selector && !key.includes(' ')) other.value = DEFAULTS[key] ?? '';
        }
      },
    };
    elements.set(selector, node);
    return node;
  }
  return element;
}

// A host where `taken` ports are in use; a deploy takes the ones it asks for.
function host() {
  const taken = new Set([7777, 8888]);
  const nextFree = (from) => { let p = from; while (taken.has(p)) p++; return p; };
  return async (url, opts = {}) => {
    const { pathname, searchParams } = new URL(url, 'http://manager.test');
    let body = {};
    if (pathname === '/api/ports/suggest') {
      body = { docker_available: true, game_port: nextFree(7777), reliable_port: nextFree(8888) };
    } else if (pathname === '/api/ports/check') {
      const check = (p) => (taken.has(p) ? { port: p, free: false, holder: 'new-server' } : { port: p, free: true });
      body = { docker_available: true, port: check(Number(searchParams.get('port'))), reliable: check(Number(searchParams.get('reliable'))) };
    } else if (pathname === '/api/servers' && opts.method === 'POST') {
      const sent = JSON.parse(opts.body);
      taken.add(sent.game_port).add(sent.reliable_port);
    } else if (pathname === '/api/servers') {
      body = { servers: [] };
    }
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => body, text: async () => JSON.stringify(body) };
  };
}

const settle = () => new Promise((r) => setTimeout(r, 20));

async function open($) {
  vm.runInNewContext(fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8'), {
    document: { querySelector: $, querySelectorAll: () => [], createElement: () => $(Symbol()), activeElement: null },
    location: { search: '' }, window: {}, fetch: host(), console,
    URL, URLSearchParams, setTimeout, clearTimeout, setInterval: () => 0,
  });
  await settle();
}

const type = ($, selector, text) => {
  $(selector).value = text;
  $(selector).listeners.input();
};

test('a successful deploy clears the form instead of reporting its own ports as taken', async () => {
  const $ = page();
  await open($);

  $('#deployTitle').value = 'gsm-test';
  $('#deployContainer').value = 'gsm-satisfactory-test';
  $('#deployConfigDir').value = '/mnt/user/appdata/gsm-satisfactory-test';
  $('#deployGamePort').value = '7778';
  $('#deployReliablePort').value = '8889';
  const submit = $('#deployForm button[type="submit"]');
  await $('#deployForm').listeners.submit({ preventDefault() {}, target: $('#deployForm') });
  await settle();

  assert.equal($('#deployError').textContent, '');
  assert.equal($('#addServerNote').textContent, 'Deployed gsm-test.');
  assert.doesNotMatch($('#deployPortNote').textContent, /already in use/);
  assert.equal(submit.disabled, false);
  assert.equal($('#deployTitle').value, '');
  assert.equal($('#deployContainer').value, '');
  assert.equal($('#deployGamePort').value, 7779);
  assert.equal($('#deployReliablePort').value, 8890);
});

test('the container name follows the server title until it is typed by hand', async () => {
  const $ = page();
  await open($);

  type($, '#deployTitle', 'gsm-test');
  assert.equal($('#deployContainer').value, 'gsm-test');
  assert.equal($('#deployConfigDir').value, '/mnt/user/appdata/gsm-test');

  type($, '#deployTitle', "  (Friends' World) ");
  assert.equal($('#deployContainer').value, 'Friends-World');

  type($, '#deployContainer', 'my-own-name');
  type($, '#deployTitle', 'Renamed');
  assert.equal($('#deployContainer').value, 'my-own-name');

  type($, '#deployContainer', '');
  type($, '#deployTitle', 'Renamed again');
  assert.equal($('#deployContainer').value, 'Renamed-again');
});
