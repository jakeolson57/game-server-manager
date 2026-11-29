// lib/docker.js — the ONLY place that talks to Docker.
// argv-only execFile, never a shell string, never interpolates user input
// into a shell. Container names are validated against Docker's legal
// charset /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/ (uppercase is legal in
// Docker — e.g. the existing Satisfactory_Jake — so the manager's own
// lowercase server slug is separate from the Docker container name)
// and image names against /^[a-z0-9][a-z0-9\/._:-]+$/; anything else is rejected.
//
// Every function returns { ok: true, ... } or { ok: false, error } and
// NEVER throws — a missing docker binary returns
// { ok: false, error: 'docker not available' }. The exact argv of every
// call is logged (secret-looking `-e KEY=value` values are redacted).

import { execFile } from 'node:child_process';

export const CONTAINER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export const IMAGE_RE = /^[a-z0-9][a-z0-9/._:-]+$/;

const SECRET_KEY_RE = /(password|passwd|secret|token|api[_-]?key|private)/i;

export function validateContainerName(name) {
  return typeof name === 'string' && CONTAINER_RE.test(name);
}

export function validateImageName(image) {
  if (typeof image !== 'string' || !IMAGE_RE.test(image)) return false;
  if (image.length > 255 || image.includes('..')) return false;
  return true;
}

function badContainer(name) {
  return { ok: false, error: `invalid container name: ${String(name)}` };
}

function badImage(image) {
  return { ok: false, error: `invalid image name: ${String(image)}` };
}

// Log the exact argv, with secret-looking -e values redacted. The argv
// itself is never a shell string, so redaction here is display-only.
function logArgv(argv) {
  const shown = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-e' && i + 1 < argv.length) {
      shown.push(a);
      const kv = String(argv[++i]);
      const eq = kv.indexOf('=');
      const key = eq >= 0 ? kv.slice(0, eq) : kv;
      shown.push(SECRET_KEY_RE.test(key) ? `${key}=***` : kv);
    } else {
      shown.push(a);
    }
  }
  console.log(`[docker] docker ${shown.join(' ')}`);
}

function runDocker(args, { timeout = 30000 } = {}) {
  logArgv(args);
  return new Promise((resolve) => {
    try {
      execFile('docker', args, { timeout, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) {
          if (error.code === 'ENOENT') {
            resolve({ ok: false, error: 'docker not available' });
            return;
          }
          const detail = String(stderr || error.message || '').trim();
          resolve({
            ok: false,
            error: detail ? detail.split('\n').pop().slice(0, 500) : error.message,
            code: error.code,
          });
          return;
        }
        resolve({ ok: true, stdout: String(stdout || ''), stderr: String(stderr || '') });
      });
    } catch (e) {
      resolve({ ok: false, error: e.message });
    }
  });
}

function parseJsonLines(stdout) {
  const out = [];
  for (const line of String(stdout || '').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      out.push(JSON.parse(t));
    } catch {
      // ignore unparsable lines
    }
  }
  return out;
}

// -- listing -------------------------------------------------------------------

export async function ps() {
  const r = await runDocker(['ps', '--format', '{{json .}}']);
  if (!r.ok) return r;
  return { ok: true, containers: parseJsonLines(r.stdout) };
}

export async function psAll() {
  const r = await runDocker(['ps', '-a', '--format', '{{json .}}']);
  if (!r.ok) return r;
  return { ok: true, containers: parseJsonLines(r.stdout) };
}

// -- inspect ---------------------------------------------------------------------

export async function inspect(name) {
  if (!validateContainerName(name)) return badContainer(name);
  const r = await runDocker(['inspect', name]);
  if (!r.ok) {
    if (/no such object/i.test(r.error || '')) {
      return { ok: true, data: null, inspect: null, exists: false };
    }
    return r;
  }
  try {
    const parsed = JSON.parse(r.stdout);
    const data = Array.isArray(parsed) ? parsed[0] || null : parsed;
    return { ok: true, data, inspect: data, exists: data != null };
  } catch (e) {
    return { ok: false, error: `docker inspect: unparsable output (${e.message})` };
  }
}

export async function isRunning(name) {
  const r = await inspect(name);
  if (!r.ok) return r;
  return { ok: true, running: Boolean(r.data?.State?.Running), exists: r.exists };
}

// -- lifecycle ---------------------------------------------------------------------

export async function start(name) {
  if (!validateContainerName(name)) return badContainer(name);
  const r = await runDocker(['start', name]);
  if (!r.ok) return r;
  return { ok: true, output: r.stdout.trim() };
}

export async function stop(name) {
  if (!validateContainerName(name)) return badContainer(name);
  const r = await runDocker(['stop', name], { timeout: 60000 });
  if (!r.ok) return r;
  return { ok: true, output: r.stdout.trim() };
}

export async function restart(name) {
  if (!validateContainerName(name)) return badContainer(name);
  const r = await runDocker(['restart', name], { timeout: 60000 });
  if (!r.ok) return r;
  return { ok: true, output: r.stdout.trim() };
}

export async function remove(name, { volumes = false } = {}) {
  if (!validateContainerName(name)) return badContainer(name);
  const args = ['rm'];
  if (volumes) args.push('-v');
  args.push(name);
  const r = await runDocker(args);
  if (!r.ok) return r;
  return { ok: true, output: r.stdout.trim() };
}

// -- images ------------------------------------------------------------------------

export async function pull(image) {
  if (!validateImageName(image)) return badImage(image);
  const r = await runDocker(['pull', image], { timeout: 300000 });
  if (!r.ok) return r;
  return { ok: true, output: r.stdout.trim() };
}

// -- stats ---------------------------------------------------------------------------

// { cpu, mem } strings straight from docker stats, or null when the
// container is not running / not found. Never throws.
export async function stats(name) {
  if (!validateContainerName(name)) return badContainer(name);
  const r = await runDocker(['stats', '--no-stream', '--format', '{{json .}}', name]);
  if (!r.ok) {
    if (/no such object/i.test(r.error || '')) {
      return { ok: true, stats: null, cpu: null, mem: null };
    }
    return r;
  }
  const rows = parseJsonLines(r.stdout);
  const row = rows[0];
  if (!row) return { ok: true, stats: null, cpu: null, mem: null };
  const s = { cpu: row.CPUPerc || null, mem: row.MemUsage || null, memPerc: row.MemPerc || null };
  return { ok: true, stats: s, cpu: s.cpu, mem: s.mem };
}

// -- create ----------------------------------------------------------------------------

// Run `docker run -d --name <container> -p ... -v ... -e ... <image>`.
// ports: [{host, container}] or ["host:container"]; volumes: ["host:container"]
// or [{host, container}]; env: { KEY: value }. Executes the create and
// returns { ok: true, id, argv } (argv logged, secrets redacted).
export async function runCreate({ container, image, ports = [], volumes = [], env = {} } = {}) {
  if (!validateContainerName(container)) return badContainer(container);
  if (!validateImageName(image)) return badImage(image);
  const argv = ['run', '-d', '--name', container];
  for (const p of ports) {
    let spec = '';
    if (typeof p === 'string') spec = p;
    else if (p && typeof p === 'object') spec = `${p.host}:${p.container}`;
    if (!/^\d+:\d+$/.test(spec)) {
      return { ok: false, error: `invalid port mapping: ${JSON.stringify(p)}` };
    }
    argv.push('-p', spec);
  }
  for (const v of volumes) {
    let spec = '';
    if (typeof v === 'string') spec = v;
    else if (v && typeof v === 'object') spec = `${v.host}:${v.container}`;
    if (!spec.includes(':') || spec.startsWith(':') || spec.endsWith(':')) {
      return { ok: false, error: `invalid volume mapping: ${JSON.stringify(v)}` };
    }
    argv.push('-v', spec);
  }
  for (const [key, value] of Object.entries(env || {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      return { ok: false, error: `invalid env key: ${key}` };
    }
    argv.push('-e', `${key}=${value}`);
  }
  argv.push(image);
  const r = await runDocker(argv, { timeout: 120000 });
  if (!r.ok) return { ...r, argv };
  return { ok: true, id: r.stdout.trim(), argv };
}
