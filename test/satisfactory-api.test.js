// The game API's response handling, against a local HTTPS stand-in.
// Needs openssl to make a throwaway self-signed cert; skipped without it.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { apiCall, requestSnapshot, healthCheck } from '../lib/games/satisfactory.js';

let server;
let port;
let haveOpenssl = true;
const replies = {}; // function name -> { status, body }

before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsm-api-'));
  try {
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
      '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem'),
    ], { stdio: 'ignore' });
  } catch {
    haveOpenssl = false;
    return;
  }
  server = https.createServer({
    key: fs.readFileSync(path.join(dir, 'key.pem')),
    cert: fs.readFileSync(path.join(dir, 'cert.pem')),
  }, (req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const fn = JSON.parse(body).function;
      const r = replies[fn] || { status: 404, body: JSON.stringify({ errorCode: 'unknown_function' }) };
      res.writeHead(r.status, r.body ? { 'Content-Type': 'application/json' } : {});
      res.end(r.body || undefined);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
});

after(() => server?.close());

const srv = (extra = {}) => ({ name: 'api-test', config: { api_host: '127.0.0.1', api_port: port, ...extra } });

test('204 No Content is success (SaveGame answers this way)', async (t) => {
  if (!haveOpenssl) return t.skip('no openssl');
  replies.SaveGame = { status: 204 };
  const r = await apiCall(srv(), 'SaveGame', { SaveName: 'x' }, 'tok');
  assert.equal(r.ok, true);
  assert.equal(r.statusCode, 204);
});

test('an error status with a JSON body is a failure, not ok', async (t) => {
  if (!haveOpenssl) return t.skip('no openssl');
  replies.SaveGame = { status: 403, body: JSON.stringify({ errorCode: 'insufficient_scope', errorMessage: 'nope' }) };
  const r = await apiCall(srv(), 'SaveGame', {}, 'tok');
  assert.equal(r.ok, false);
  assert.match(r.error, /HTTP 403.*nope/);
});

test('snapshot succeeds end to end when SaveGame answers 204', async (t) => {
  if (!haveOpenssl) return t.skip('no openssl');
  process.env.SATISFACTORY_ADMIN_PASSWORD = 'pw';
  try {
    replies.PasswordLogin = { status: 200, body: JSON.stringify({ data: { authenticationToken: 'tok' } }) };
    replies.SaveGame = { status: 204 };
    const r = await requestSnapshot(srv({ admin_password_set: true }));
    assert.deepEqual(r, { ok: true });
  } finally {
    delete process.env.SATISFACTORY_ADMIN_PASSWORD;
  }
});

test('health check still reads a normal JSON reply', async (t) => {
  if (!haveOpenssl) return t.skip('no openssl');
  replies.HealthCheck = { status: 200, body: JSON.stringify({ data: { health: 'healthy' } }) };
  const r = await healthCheck(srv());
  assert.equal(r.healthy, true);
});
