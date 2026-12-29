#!/usr/bin/env node
// Release guardrails: things that must never come back, or never be published.
//
//   node scripts/guardrails.js        check the repo, exit 1 on any problem
//
// scripts/check_all.sh, checks.yml (every push and PR) and release.yml all run
// this one script. It needs only Node: no Docker, network or npm packages.
//
//   removed-flag    a removed flag, or a login-bypass setting under a new name
//   open-mutation   a route that changes something without a login and role
//                   check, or one written in a way this script can't read
//   personal-detail a private IP address, tailnet, container name or folder
//                   that is not one of the examples below
//   secret          something shaped like a real credential
//   stale-docs      docs that mention a setting or option the code doesn't have
//
// This repo is public, so real addresses and names are never listed here, not
// even to ban them. Anything that isn't a known example fails instead. If the
// docs need a new example, add it to the lists below.

import { execFileSync } from 'node:child_process';
import { readFileSync, lstatSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// -- examples that are fine to publish ---------------------------------------

const EXAMPLE_IPS = new Set(['192.168.1.50', '192.168.1.5', '192.168.1.10', '10.0.0.2']);
const EXAMPLE_TAILNETS = new Set(['tailnet', 'example']);
const EXAMPLE_NAMES = new Set([
  'game-server-manager', 'game-server-manager-tailscale',
  'satisfactory', 'satisfactory-server', 'satisfactory-test', 'gsm-template-test',
]);
// Ordinary phrases that look like a container name.
const PHRASES = new Set(['satisfactory-first', 'satisfactory-only', 'satisfactory-specific']);
const SHARES = new Set(['appdata', 'backups', 'system', 'domains', 'isos']);

// -- names the docs may use that the app itself does not read -----------------

const OTHER_SETTINGS = new Set([
  'SERVERMESSAGINGPORT', 'SKIPUPDATE', // the game server image
  'TS_AUTHKEY', 'TS_HOSTNAME', 'TS_STATE_DIR', 'TS_SERVE_CONFIG', // the Tailscale image
  'NET_ADMIN', 'SYS_MODULE', // Linux capabilities
  'MESSAGE_CONTENT', // a Discord intent
]);

// Joined here so that this file passes its own check.
const REMOVED = [['ALLOW', 'LOCAL', 'MUTATIONS'].join('_'), ['local', 'bypass'].join('_')];

// The only routes that change something without a session. Each has its own
// gate: the setup code, the password, and a logout that clears only the
// caller's cookie.
export const PUBLIC_ROUTES = [
  ['POST', '/api/admin-password/setup'],
  ['POST', '/api/login'],
  ['POST', '/api/logout'],
];

// -- helpers -------------------------------------------------------------------

const isDoc = (f) => /\.md$/.test(f) || /\.ya?ml$/.test(f) || /\.(sh|xml)$/.test(f) || f === '.env.example';
const isApp = (f) => f === 'server.js' || /^(lib|public)\//.test(f);
const isConfig = (f) => f === 'Dockerfile' || f === '.env.example' || /(^|\/)docker-compose\.ya?ml$/.test(f);
const stripComment = (line) => line.replace(/(^|\s)\/\/.*$/, '$1');
const SECRET_NAME = /(PASSWORD|SECRET|TOKEN|AUTHKEY|API_?KEY|WEBHOOK_URL)$/;

// -- routes ----------------------------------------------------------------------

const ROUTE = /^ {4}if \(method === '([A-Z]+)' && (?:path === '([^']+)'|m)\) \{$/;
const PATTERN = /^ {4}(?:let )?m = (\/\^.*\$\/)\.exec\(path\);$/;
const GUARD = /^const (\w+) = requireAction\(req, res, (?:'\w+'|action)\);$/;
// Lines outside a route header that may look at the request's method or path.
const OTHER_REQUEST_LINES = [
  'const method = req.method;',
  "const url = new URL(req.url, 'http://x');",
  'const path = url.pathname;',
  "if (method !== 'GET' && method !== 'HEAD' && path.startsWith('/api/')) {",
  "if (method === 'GET') return serveStatic(req, res);",
  'console.log(`[http] ${method} ${path}: ${e.message}`);',
];
// Calls that change something: Docker, the database, secrets or files.
const CHANGES = /\b(lifecycle\w+|run(Update|Restore|Backup)\w*|handleCreateServer|syncDailyToCloud|(set|delete)\w*Secrets?|rmSync|docker\.(start|stop|restart|remove|rename|pull|runCreate)|store\.(?!get|list)\w+)\s*\(/;

// Every route in server.js, with the first problem found in it (or null).
export function readRoutes(source) {
  const lines = source.split('\n');
  const start = lines.findIndex((l) => l.startsWith('const server = createServer('));
  const end = lines.findIndex((l, i) => i > start && l === '});');
  if (start < 0 || end < 0) return { routes: [], problems: [{ line: 1, message: 'could not find the request handler' }] };

  const routes = [];
  const problems = [];
  let pattern = null;
  let i = start + 1;
  while (i < end) {
    const line = stripComment(lines[i]).trimEnd();
    const route = ROUTE.exec(line);
    if (route) {
      let close = i + 1;
      while (close < end && lines[close] !== '    }') close += 1;
      const body = lines.slice(i + 1, close).map((l) => stripComment(l).trim()).filter(Boolean);
      const path = route[2] || pattern;
      routes.push({ method: route[1], path, line: i + 1, problem: routeProblem(route[1], path, body) });
      // A nested check on the method or path would hide a second route.
      for (let n = i + 1; n < close; n += 1) {
        if (/(?<![\w.])(method|path)\s*[!=]==?|req\.(method|url)\b|\burl\.pathname\b/.test(stripComment(lines[n]))) {
          problems.push({ line: n + 1, message: 'a route inside another route cannot be checked; give it its own block' });
        }
      }
      i = close + 1;
      continue;
    }
    const m = PATTERN.exec(line);
    if (m) pattern = m[1];
    else if (/(?<![\w.])(method|path)\b|req\.(method|url)\b/.test(line) && !OTHER_REQUEST_LINES.includes(line.trim())) {
      problems.push({ line: i + 1, message: "cannot read this route, so cannot prove it needs a login; write it like the others: if (method === 'POST' && path === '/api/...') {" });
    }
    i += 1;
  }
  if (!routes.some((r) => r.method !== 'GET')) problems.push({ line: start + 1, message: 'found no routes that change anything, so this check has stopped working' });
  return { routes, problems };
}

function routeProblem(method, path, body) {
  // A path constant such as `const action = m[2] === ...` may come first.
  const first = body.findIndex((l) => !/^const \w+ = m\[\d\][^()]*;$/.test(l));
  const guard = GUARD.exec(body[first] || '');
  const guarded = (guard && body[first + 1] === `if (!${guard[1]}) return;`)
    || /^if \(!requireAction\(req, res, '\w+'\)\) return;$/.test(body[first] || '');
  if (guarded) return null;
  if (method !== 'GET') {
    if (PUBLIC_ROUTES.some(([m, p]) => m === method && p === path)) return null;
    return `${method} ${path} does not start with requireAction(...), so anyone could use it`;
  }
  // GitHub's callback creates the account that is logging in.
  const allowed = path === '/api/oauth/callback' ? ['store.createUser('] : [];
  const change = body.map((l) => CHANGES.exec(l)?.[0]).find((c) => c && !allowed.includes(c));
  return change ? `GET ${path} calls ${change}...) without requireAction` : null;
}

// The login gate itself may only hand back the session's own user. The old
// bypass returned a built-in admin from here when a flag was set.
const GATES = {
  authUser: { returns: ['null', 'store.getUserById(uid)'], user: null },
  requireAction: { returns: ['null', 'user'], user: 'authUser(req)' },
};
function gateProblems(source) {
  const problems = [];
  for (const [name, gate] of Object.entries(GATES)) {
    const m = new RegExp(`^function ${name}\\([^)]*\\) \\{\\n([\\s\\S]*?)\\n\\}`, 'm').exec(source);
    if (!m) { problems.push({ line: 1, message: `could not find ${name}()` }); continue; }
    const line = source.slice(0, m.index).split('\n').length;
    const body = m[1].split('\n').map(stripComment).join('\n');
    const returns = [...body.matchAll(/\breturn\b\s*([^;]*);/g)].map((r) => r[1].trim());
    const other = returns.find((r) => !gate.returns.includes(r));
    if (other !== undefined) problems.push({ line, message: `${name}() can return "${other}", which is not the logged-in user` });
    const users = [...body.matchAll(/\buser\s*=(?!=)\s*([^;]*);/g)].map((u) => u[1].trim());
    if (gate.user && (users.length !== 1 || users[0] !== gate.user)) problems.push({ line, message: `${name}() must take its user only from ${gate.user}` });
    if (/process\.env/.test(body)) problems.push({ line, message: `${name}() must not depend on a setting` });
  }
  return problems;
}

// -- rules on text ---------------------------------------------------------------

const AUTH_WORD = /^(AUTH|OAUTH|LOGIN|MUTATIONS?|WRITES?|PASSWORD|SESSIONS?)$/;
const OFF_WORD = /^(ALLOW|SKIP|DISABLED?|NO|WITHOUT|INSECURE|ANON|ANONYMOUS|UNSAFE|OPEN)$/;
function looksLikeBypass(name) {
  const words = name.split('_');
  return words.includes('BYPASS') || (words.some((w) => AUTH_WORD.test(w)) && words.some((w) => OFF_WORD.test(w)));
}

const PRIVATE_IP = /(?<![\d.])(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.\d{1,3}\.\d{1,3}(?![\d.]*\d)/g;
const CREDENTIALS = [
  ['a GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/],
  ['a Discord webhook URL', /discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\d{15,}\/[\w-]{40,}/],
  ['a Discord bot token', /\b[MNO][\w-]{22,27}\.[\w-]{6}\.[\w-]{27,}/],
  ['a Tailscale key', /\btskey-[a-z]+-[A-Za-z0-9]{8,}/],
  ['a private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
];

function checkLine(file, line, report) {
  for (const flag of REMOVED) if (line.includes(flag)) report('removed-flag', `${flag} was removed and must not come back`);

  if (isApp(file) || isConfig(file)) {
    for (const [name] of line.matchAll(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g)) {
      if (!REMOVED.includes(name) && looksLikeBypass(name)) report('removed-flag', `${name} looks like a setting that turns the login off`);
    }
  }

  for (const [ip] of line.matchAll(PRIVATE_IP)) {
    if (!EXAMPLE_IPS.has(ip)) report('personal-detail', `${ip} is a private address; use 192.168.1.50 in examples`);
  }
  for (const [host, tailnet] of line.matchAll(/([a-z0-9-]+)\.ts\.net\b/gi)) {
    if (!EXAMPLE_TAILNETS.has(tailnet.toLowerCase())) report('personal-detail', `${host} looks like a real tailnet; use <your-tailnet>.ts.net`);
  }

  // Credentials: never print the match, CI logs are public.
  for (const [what, re] of CREDENTIALS) if (re.test(line)) report('secret', `this looks like ${what}`);

  if (!isDoc(file)) return;
  for (const [, name, value] of line.matchAll(/\b([A-Z][A-Z0-9_]*)=([^\s'"`\\]*)/g)) {
    if (SECRET_NAME.test(name) && value && !/^[<$]/.test(value)) report('secret', `${name} has a value; leave it empty or use a <placeholder>`);
  }
  // Suffixed game container names, e.g. a server named after its owner.
  for (const [name] of line.matchAll(/(?<![\w/-])satisfactory[-_]\w[\w-]*/gi)) {
    if (name === name.toUpperCase()) continue; // a setting
    if (!EXAMPLE_NAMES.has(name) && !PHRASES.has(name.toLowerCase())) report('personal-detail', `${name} looks like someone's container; use satisfactory-test`);
  }
  for (const [, name] of line.matchAll(/\b(?:docker (?:logs|exec|stop|start|restart|inspect|rm)(?: -\w+)* |container_name: *)([\w.-]+)/g)) {
    if (!EXAMPLE_NAMES.has(name) && !name.startsWith('-') && !/^(gsm|test)\b/.test(name)) report('personal-detail', `${name} is not an example container name`);
  }
  for (const [, share, folder] of line.matchAll(/\/mnt\/(?:user|cache|disk\d+)\/([\w.-]+)(?:\/([\w.-]+))?/g)) {
    if (!SHARES.has(share)) report('personal-detail', `/mnt/.../${share} is not a standard Unraid share`);
    else if (share === 'appdata' && folder && !EXAMPLE_NAMES.has(folder)) report('personal-detail', `appdata/${folder} is not an example folder`);
  }
}

// -- docs against the code --------------------------------------------------------

function checkDocs(files, report) {
  const code = Object.entries(files).filter(([f]) => isApp(f)).map(([, t]) => t).join('\n');
  const settings = new Set([...code.matchAll(/process\.env\.([A-Z][A-Z0-9_]*)/g)].map((m) => m[1]));
  const options = new Set([...code.matchAll(/ARGS\.includes\('(--[a-z-]+)'\)/g)].map((m) => m[1]));
  const known = (name) => settings.has(name) || OTHER_SETTINGS.has(name);

  for (const [file, text] of Object.entries(files)) {
    // The workflows and scripts have variables of their own.
    if (!/\.(md|xml)$/.test(file) && !isConfig(file)) continue;
    text.split('\n').forEach((line, i) => {
      const names = new Set();
      if (/\.md$/.test(file)) {
        // YYYY-MM-DD_HHMMSS is a date format, not a setting.
        for (const [name] of line.matchAll(/(?<![\w-])[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g)) names.add(name);
      }
      for (const [, name] of line.matchAll(/(?:^\s*(?:- )?|`)([A-Z][A-Z0-9_]*)=/g)) names.add(name);
      for (const [, name] of line.matchAll(/\$\{([A-Z][A-Z0-9_]*)/g)) names.add(name);
      // The Unraid template: Target is a folder, a port or a setting.
      if (/\.xml$/.test(file)) for (const [, name] of line.matchAll(/ Target="([A-Z][A-Z0-9_]*)"/g)) names.add(name);
      for (const name of names) {
        if (!REMOVED.includes(name) && !known(name)) report(file, i + 1, 'stale-docs', `the app does not read ${name}`);
      }
      for (const [, args] of line.matchAll(/server\.js((?: +--?[a-z-]+| +\d+)+)/g)) {
        for (const [option] of args.matchAll(/--[a-z-]+/g)) {
          if (!options.has(option)) report(file, i + 1, 'stale-docs', `server.js has no ${option} option`);
        }
      }
    });
  }
}

// -- run ---------------------------------------------------------------------------

// files: { 'path/from/repo/root': text }. Returns [{ file, line, rule, message }].
export function check(files) {
  const problems = [];
  const report = (file, line, rule, message) => problems.push({ file, line, rule, message });

  const source = files['server.js'];
  if (source === undefined) report('server.js', 1, 'open-mutation', 'server.js is missing');
  else {
    const { routes, problems: unread } = readRoutes(source);
    for (const p of [...unread, ...gateProblems(source)]) report('server.js', p.line, 'open-mutation', p.message);
    for (const r of routes) if (r.problem) report('server.js', r.line, 'open-mutation', r.problem);
  }
  // A second web server would sit outside every check above.
  for (const [file, text] of Object.entries(files)) {
    if (file !== 'server.js' && !file.startsWith('lib/')) continue;
    let allowed = file === 'server.js' ? 1 : 0;
    text.split('\n').forEach((line, i) => {
      if (/\bcreateServer\s*\(/.test(stripComment(line)) && --allowed < 0) report(file, i + 1, 'open-mutation', 'a second web server is not covered by the login check');
    });
  }

  for (const [file, text] of Object.entries(files)) {
    text.split('\n').forEach((line, i) => checkLine(file, line, (rule, message) => report(file, i + 1, rule, message)));
  }
  checkDocs(files, report);
  return problems;
}

// Every text file git tracks or would add.
export function readRepo(root) {
  const files = {};
  const names = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8' });
  for (const name of names.split('\0').filter(Boolean)) {
    const full = join(root, name);
    if (!lstatSync(full, { throwIfNoEntry: false })?.isFile()) continue;
    const data = readFileSync(full);
    if (!data.includes(0)) files[name] = data.toString('utf8');
  }
  return files;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = readRepo(dirname(dirname(fileURLToPath(import.meta.url))));
  const problems = check(files);
  for (const p of problems) {
    console.log(`${p.file}:${p.line}: [${p.rule}] ${p.message}`);
    if (process.env.GITHUB_ACTIONS) console.log(`::error file=${p.file},line=${p.line},title=Guardrail ${p.rule}::${p.message.replace(/%/g, '%25')}`);
  }
  const { routes } = readRoutes(files['server.js'] || '');
  console.log(problems.length
    ? `${problems.length} guardrail problem(s)`
    : `Guardrails OK: ${Object.keys(files).length} files, ${routes.filter((r) => r.method !== 'GET').length} routes that change something`);
  process.exit(problems.length ? 1 : 0);
}
