import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { hashCredentials } from '../src/config.mjs';
import { createServer } from '../src/server.mjs';
import { createSessions } from '../src/sessions.mjs';

const credentials = { username: 'owner', password: randomBytes(24).toString('hex') };
const local = 'http://127.0.0.1:8787', remote = 'https://phone.example';
const config = { port: 8787, remoteOrigin: remote, root: process.cwd(), pi: { cliPath: '/pi/cli.js', sdkPath: '/pi/sdk.js' },
  credentials: hashCredentials(credentials.username, credentials.password) };
async function fixture(t) {
  const app = createServer(config, { sessions: createSessions({ projects: [] }) });
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  t.after(() => app.close());
  let cookie;
  return (path, body, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: app.server.address().port, path, method: body === undefined ? 'GET' : 'POST',
      headers: { Host: new URL(local).host, Origin: local, 'Content-Type': 'application/json', Cookie: cookie || '', ...headers } }, res => {
      const set = res.headers['set-cookie']?.[0];
      if (set) cookie = set.split(';')[0];
      let text = ''; res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, set, ...JSON.parse(text) }));
    });
    req.on('error', reject); req.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
}

test('sign-in cookie is private, origin-bound and revoked at logout', async t => {
  const send = await fixture(t);
  const headers = { Host: new URL(remote).host, Origin: remote };
  assert.equal((await send('/api/state')).status, 401);
  assert.equal((await send('/api/login', { ...credentials, password: 'wrong password' })).status, 401);
  const login = await send('/api/login', credentials, headers);
  assert.match(login.set, /HttpOnly; SameSite=Strict; Max-Age=28800; Secure/);
  assert.equal((await send('/api/state')).status, 401);
  assert.equal((await send('/api/state', undefined, headers)).status, 200);
  await send('/api/logout', {}, headers);
  assert.equal((await send('/api/state', undefined, { ...headers, Cookie: login.set.split(';')[0] })).status, 401);
});

test('requests require the exact Host and POST Origin', async t => {
  const send = await fixture(t);
  for (const headers of [{ Host: 'other.example' }, { Origin: '' }, { Origin: remote }]) {
    assert.equal((await send('/api/login', credentials, headers)).status, 403);
  }
});

test('sign-in attempts are limited across origins', async t => {
  const send = await fixture(t);
  for (let i = 0; i < 10; i++) assert.equal((await send('/api/login', {})).status, 401);
  assert.equal((await send('/api/login', credentials, { Host: new URL(remote).host, Origin: remote })).status, 429);
});

test('unknown sessions and malformed input are refused', async t => {
  const send = await fixture(t);
  await send('/api/login', credentials);
  assert.equal((await send('/api/command', { sessionId: 'missing', action: 'stop' })).error, 'Unknown session');
  for (const body of ['{', {}, 'x'.repeat(65537), { sessionId: 's', action: 'prompt', mode: 'steer', text: 'x'.repeat(16001) }]) {
    assert.equal((await send('/api/command', body)).status, 400);
  }
  const archiveId = '00000000-0000-4000-8000-000000000000';
  for (const body of [{ projectId: 'p', path: 'file' }, { projectId: 'p', archiveId, provider: 'acme', model: 'smart' },
    { projectId: 'p', provider: 'acme', model: 7 }, { projectId: 'p', provider: 'acme', model: 'x'.repeat(201) }]) {
    assert.equal((await send('/api/sessions', body)).status, 400);
  }
  assert.equal((await send('/api/models?projectId=p&x=1')).status, 400);
});
