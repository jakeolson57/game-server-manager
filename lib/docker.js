// lib/docker.js — the ONLY place that talks to Docker.
// argv-only execFile, never a shell string, never interpolates user input
// into a shell. Container names are validated against Docker's legal
// charset /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/ (uppercase is legal in
// Docker — e.g. an existing server — so the manager's own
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
          // The last line says what went wrong, except that `docker run` ends
          // with a pointer to its own help.
          const lines = String(stderr || error.message || '').split('\n').map((l) => l.trim())
            .filter((l) => l && !/^(Run|See) 'docker .*--help'/.test(l));
          resolve({
            ok: false,
            error: lines.length ? lines.pop().slice(0, 500) : error.message,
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

// -- host ports in use ---------------------------------------------------------
// Every host port bound by ANY container on this host — running or stopped —
// plus the name of the container holding it. `docker ps` alone is not
// enough: its Ports column is empty for stopped containers, but a stopped
// container still owns its PortBindings and will collide when it starts.
// Reads HostConfig.PortBindings via one `docker inspect` over all ids, so
// the answer covers the whole host, not just what the manager knows about.
// Returns { ok, used: Map<hostPort, containerName> }.
export async function usedHostPorts() {
  const ids = await runDocker(['ps', '-aq']);
  if (!ids.ok) return ids;
  const list = String(ids.stdout || '').split('\n').map((s) => s.trim()).filter(Boolean);
  if (!list.length) return { ok: true, used: new Map() };
  const r = await runDocker(['inspect', ...list]);
  if (!r.ok) return r;
  let parsed;
  try {
    parsed = JSON.parse(r.stdout);
  } catch (e) {
    return { ok: false, error: `docker inspect: unparsable output (${e.message})` };
  }
  const used = new Map();
  for (const c of Array.isArray(parsed) ? parsed : []) {
    const name = String(c?.Name || '').replace(/^\//, '') || String(c?.Id || '').slice(0, 12) || 'unknown';
    const bindings = c?.HostConfig?.PortBindings || {};
    for (const binds of Object.values(bindings)) {
      for (const b of Array.isArray(binds) ? binds : []) {
        const hp = Number(b?.HostPort);
        if (hp && !used.has(hp)) used.set(hp, name);
      }
    }
  }
  return { ok: true, used };
}

// First free host port at or above `from`, skipping anything in `used`
// (a Set or Map of taken ports). Null when none is free below 65535.
export function nextFreePort(used, from) {
  let p = Number(from) || 1;
  if (!Number.isInteger(p) || p < 1) p = 1;
  while (p <= 65535 && used.has(p)) p++;
  return p <= 65535 ? p : null;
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
  return { ok: true, running: Boolean(r.data?.State?.Running), exists: r.exists, startedAt: r.data?.State?.StartedAt || null };
}

// -- lifecycle ---------------------------------------------------------------------

export async function start(name) {
  if (!validateContainerName(name)) return badContainer(name);
  const r = await runDocker(['start', name]);
  if (!r.ok) return r;
  return { ok: true, output: r.stdout.trim() };
}

export const STOP_GRACE_SECONDS = 60;
const STOP_EXEC_TIMEOUT_MS = 90000;

export async function stop(name) {
  if (!validateContainerName(name)) return badContainer(name);
  const r = await runDocker(['stop', '-t', String(STOP_GRACE_SECONDS), name], { timeout: STOP_EXEC_TIMEOUT_MS });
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

// Inspect an image (by name or id). { ok, data } with data null when the
// image is not present locally.
export async function imageInspect(ref) {
  const isId = typeof ref === 'string' && /^sha256:[a-f0-9]{64}$/.test(ref);
  if (!isId && !validateImageName(ref)) return badImage(ref);
  const r = await runDocker(['image', 'inspect', ref]);
  if (!r.ok) {
    if (/no such (image|object)/i.test(r.error || '')) return { ok: true, data: null };
    return r;
  }
  try {
    const parsed = JSON.parse(r.stdout);
    return { ok: true, data: Array.isArray(parsed) ? parsed[0] || null : parsed };
  } catch (e) {
    return { ok: false, error: `docker image inspect: unparsable output (${e.message})` };
  }
}

// Local image id (sha256:...) for an image name, or null when not pulled.
export async function imageId(image) {
  const r = await imageInspect(image);
  if (!r.ok) return r;
  return { ok: true, id: r.data?.Id || null };
}

export async function rename(from, to) {
  if (!validateContainerName(from)) return badContainer(from);
  if (!validateContainerName(to)) return badContainer(to);
  const r = await runDocker(['rename', from, to]);
  if (!r.ok) return r;
  return { ok: true };
}

// A bind mount spec: /host/path:/container/path[:ro|:rw]. Both paths must
// be absolute and free of '..'; no other mount options are accepted.
export function validateVolumeSpec(spec) {
  if (typeof spec !== 'string') return false;
  const parts = spec.split(':');
  if (parts.length < 2 || parts.length > 3) return false;
  const [host, container, mode] = parts;
  for (const p of [host, container]) {
    if (!p.startsWith('/') || p.split('/').includes('..') || /[\0\n]/.test(p)) return false;
  }
  if (parts.length === 3 && mode !== 'ro' && mode !== 'rw') return false;
  return true;
}

// -- limits ---------------------------------------------------------------------------

// CPU limit as `docker run --cpus` takes it ("2", "1.5"), or null if invalid.
export function cpuLimit(value) {
  const v = String(value).trim();
  return /^\d{1,4}(\.\d{1,9})?$/.test(v) && Number(v) > 0 ? v : null;
}

// Memory limit as `docker run --memory` takes it ("8g", "512m"), or null if
// invalid. A unit is required: Docker would read a bare "8" as 8 bytes.
export function memoryLimit(value) {
  const v = String(value).trim().toLowerCase().replace(/^([\d.]+) *([kmg])i?b?$/, '$1$2');
  return /^\d{1,15}(\.\d{1,3})?[bkmg]$/.test(v) && parseFloat(v) > 0 ? v : null;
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
// ports: [{host, container, proto}] or ["host:container"]; volumes: ["host:container"]
// or [{host, container}]; env: { KEY: value }. Executes the create and
// returns { ok: true, id, argv } (argv logged, secrets redacted).
// proto is 'tcp' (default) or 'udp' — the game port MUST be udp, or no
// player can ever connect to the server.
export async function runCreate({
  container, image, ports = [], volumes = [], env = {}, restart = null, network = null,
  cpus = null, memory = null,
} = {}) {
  if (!validateContainerName(container)) return badContainer(container);
  if (!validateImageName(image) && !/^sha256:[a-f0-9]{64}$/.test(String(image))) return badImage(image);
  const argv = ['run', '-d', '--name', container];
  if (restart) {
    if (!/^(no|always|unless-stopped|on-failure(:\d{1,3})?)$/.test(String(restart))) {
      return { ok: false, error: `invalid restart policy: ${restart}` };
    }
    argv.push('--restart', String(restart));
  }
  if (network) {
    if (!CONTAINER_RE.test(String(network))) return { ok: false, error: `invalid network: ${network}` };
    argv.push('--network', String(network));
  }
  if (cpus != null) {
    if (!cpuLimit(cpus)) return { ok: false, error: `invalid CPU limit: ${cpus}` };
    argv.push('--cpus', cpuLimit(cpus));
  }
  if (memory != null) {
    if (!memoryLimit(memory)) return { ok: false, error: `invalid memory limit: ${memory}` };
    argv.push('--memory', memoryLimit(memory));
  }
  for (const p of ports) {
    let spec = '';
    let proto = 'tcp';
    if (typeof p === 'string') {
      if (!/^\d+:\d+(\/(tcp|udp))?$/.test(p)) {
        return { ok: false, error: `invalid port mapping: ${JSON.stringify(p)}` };
      }
      spec = p;
      if (p.includes('/')) {
        proto = p.split('/')[1];
        spec = p.split('/')[0];
      }
    } else if (p && typeof p === 'object') {
      spec = `${p.host}:${p.container}`;
      if (p.proto === 'udp' || p.proto === 'tcp') proto = p.proto;
      if (!/^\d+:\d+$/.test(spec)) {
        return { ok: false, error: `invalid port mapping: ${JSON.stringify(p)}` };
      }
    } else {
      return { ok: false, error: `invalid port mapping: ${JSON.stringify(p)}` };
    }
    argv.push('-p', `${spec}/${proto}`);
  }
  for (const v of volumes) {
    let spec = '';
    if (typeof v === 'string') spec = v;
    else if (v && typeof v === 'object') spec = `${v.host}:${v.container}`;
    if (!validateVolumeSpec(spec)) {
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
