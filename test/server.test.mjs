import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { CHALLENGE_HEADER, NONCE_HEADER, PROOF_HEADER, newNonce, proof, sameProof } from '../src/agent-auth.mjs';
import { createServer } from '../src/server.mjs';
import { validateState } from '../src/attached.mjs';
import { OperationError } from '../src/util.mjs';
import { PASSWORD, pause, testConfig, until } from './helpers.mjs';

async function fixture(t, { config: extra, ...options } = {}) {
  const config = testConfig(extra);
  const app = createServer(config, options);
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(() => app.close());
  const port = app.server.address().port;
  const request = (path, { method = 'GET', data, headers = {}, agent } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path, method, agent, headers: {
      Host: '127.0.0.1:8787',
      ...(method === 'POST' ? { Origin: 'http://127.0.0.1:8787', 'Content-Type': 'application/json' } : {}),
      ...headers,
    } }, res => {
      let raw = '';
      res.on('data', chunk => { raw += chunk; });
      res.on('end', () => {
        let body;
        try { body = JSON.parse(raw); } catch { body = raw; }
        resolve({ status: res.statusCode, headers: res.headers, body });
      });
    });
    req.on('error', reject);
    req.end(data === undefined ? undefined : JSON.stringify(data));
  });
  const login = await request('/api/login', { method: 'POST', data: { username: 'owner', password: PASSWORD } });
  const cookie = login.headers['set-cookie'][0].split(';')[0];
  const auth = (path, opts = {}) => request(path, { ...opts, headers: { Cookie: cookie, ...opts.headers } });
  // Connects like the extension: records whether the service proved the token, then
  // sends its own proof (made with `proveWith`) as the first frame unless `skipProof`.
  const connect = (headers = {}, { proveWith = config.agentToken, provePort = port, skipProof = false, proofText } = {}) => {
    const nonce = newNonce();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/agent`, { headers: { [NONCE_HEADER]: nonce, ...headers } });
    ws.once('upgrade', res => {
      ws.serviceProven = sameProof(res.headers[PROOF_HEADER], proof(config.agentToken, 'service', port, nonce));
      ws.challenge = res.headers[CHALLENGE_HEADER];
    });
    ws.once('open', () => {
      if (!skipProof) ws.send(JSON.stringify({ type: 'auth', proof: proofText ?? proof(proveWith, 'extension', provePort, ws.challenge, nonce) }));
    });
    return ws;
  };
  async function agent(id = 'session', epoch = randomUUID()) {
    const ws = connect();
    await once(ws, 'open');
    const state = { id, epoch, name: 'Session', cwd: '/tmp', busy: false, waiting: false, messages: [], live: '' };
    ws.send(JSON.stringify({ type: 'state', session: state }));
    for (let i = 0; i < 100; i++) {
      if ((await auth('/api/state')).body.sessions.some(s => s.id === id)) break;
      await new Promise(r => setTimeout(r, 5));
    }
    return { ws, state };
  }
  const command = (state, extra = {}) => ({ id: randomUUID(), sessionId: state.id, epoch: state.epoch, action: 'prompt', text: 'hello', ...extra });
  const send = data => auth('/api/command', { method: 'POST', data });
  return { app, port, cookie, config, request, auth, connect, agent, command, send, login };
}

test('sign-in, exact Host and Origin, logout, security headers and body limits', async t => {
  const f = await fixture(t);
  assert.equal((await f.request('/api/state')).status, 401);
  assert.equal((await f.auth('/api/state')).status, 200);
  assert.equal((await f.auth('/api/state', { headers: { Host: 'evil.example' } })).status, 403);
  assert.equal((await f.auth('/api/state', { headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await f.request('/api/login', { method: 'POST', data: {}, headers: { Origin: '' } })).status, 403);
  for (const data of [{ username: 'owner', password: 'wrong password' }, { username: 'other', password: PASSWORD },
    { username: 'owner', password: 'x'.repeat(1025) }, { username: 'owner', password: {} }, { token: 'b'.repeat(43) }]) {
    const response = await f.request('/api/login', { method: 'POST', data });
    assert.equal(response.status, 401);
    assert.equal(response.body.error, 'Invalid credentials');
  }
  assert.match(f.login.headers['set-cookie'][0], /HttpOnly; SameSite=Strict/);
  assert.doesNotMatch(f.login.headers['set-cookie'][0], /Secure/);
  assert.match(f.login.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal(f.login.headers['cache-control'], 'no-store');
  assert.equal((await f.request('/')).status, 200);
  assert.equal((await f.request('/api/auth')).status, 401);
  assert.equal((await f.send({ text: 'x'.repeat(70000) })).status, 400);
  assert.equal((await f.auth('/api/logout', { method: 'POST' })).status, 200);
  assert.equal((await f.auth('/api/state')).status, 401);
});

test('local and remote origins have separate cookies and cannot cross-authorize', async t => {
  const remote = 'https://mac.tailnet.ts.net';
  const f = await fixture(t, { config: { remoteOrigin: remote } });
  const headers = { Host: 'mac.tailnet.ts.net', Origin: remote };
  const login = await f.request('/api/login', { method: 'POST', headers, data: { username: 'owner', password: PASSWORD } });
  assert.equal(login.status, 200);
  assert.match(login.headers['set-cookie'][0], /; Secure/);
  const cookie = login.headers['set-cookie'][0].split(';')[0];
  assert.equal((await f.request('/api/state', { headers: { ...headers, Cookie: cookie } })).status, 200);
  assert.equal((await f.request('/api/state', { headers: { Cookie: cookie } })).status, 401);
  assert.equal((await f.auth('/api/state', { headers })).status, 401);
  for (const mixed of [{ Host: '127.0.0.1:8787', Origin: remote }, { Host: headers.Host, Origin: 'http://127.0.0.1:8787' }]) {
    assert.equal((await f.request('/api/login', { method: 'POST', headers: mixed, data: { username: 'owner', password: PASSWORD } })).status, 403);
  }
  assert.equal((await f.request('/api/state', { headers: { Host: '100.64.0.1:8787' } })).status, 403);
  assert.equal((await f.auth('/api/logout', { method: 'POST', data: {} })).status, 200);
  assert.equal((await f.request('/api/state', { headers: { ...headers, Cookie: cookie } })).status, 200);
  // Signing in again from a browser revokes the sign-in it sent along.
  const again = await f.request('/api/login', { method: 'POST', headers: { ...headers, Cookie: cookie }, data: { username: 'owner', password: PASSWORD } });
  assert.equal(again.status, 200);
  assert.equal((await f.request('/api/state', { headers: { ...headers, Cookie: cookie } })).status, 401);
});

test('sign-in attempts are bounded and cookies expire', async t => {
  const f = await fixture(t, { cookieTtlMs: 10 });
  await new Promise(r => setTimeout(r, 20));
  assert.equal((await f.auth('/api/state')).status, 401);
  for (let i = 0; i < 9; i++) await f.request('/api/login', { method: 'POST', data: {} });
  assert.equal((await f.request('/api/login', { method: 'POST', data: { username: 'owner', password: PASSWORD } })).status, 429);
});

test('state accepts tool results but not system messages', () => {
  const state = { id: 's', epoch: randomUUID(), name: '', cwd: '', busy: false, waiting: false, live: '', messages: [{ role: 'toolResult', text: 'output' }] };
  assert.equal(validateState(state).kind, 'attached');
  assert.equal(validateState({ ...state, messages: [{ role: 'system', text: 'private prompt' }] }), null);
});

test('agent socket: mutual token proof, loopback Host, no Origin, no bearer token', async t => {
  const f = await fixture(t);
  for (const headers of [{ [NONCE_HEADER]: 'short' }, { Authorization: `Bearer ${f.config.agentToken}` },
    { Origin: 'http://127.0.0.1:8787' }, { Host: 'evil.example' }]) {
    const ws = f.connect(headers);
    const error = await new Promise(resolve => ws.once('error', resolve));
    assert.match(error.message, /401/);
  }
  const good = f.connect();
  await once(good, 'open');
  assert.equal(good.serviceProven, true, 'the service proves the token before the extension shares anything');
  good.close();
  const wrong = f.connect({}, { proveWith: 'not the token' });
  assert.equal((await once(wrong, 'close'))[0], 1008);
  // A handshake relayed from another port does not verify: both proofs name the port.
  const relayed = f.connect({}, { provePort: 1 });
  assert.equal((await once(relayed, 'close'))[0], 1008);
  // Malformed proofs, including non-ASCII ones of the right length, never crash the service.
  for (const proofText of ['é'.repeat(43), 'x', 42]) {
    const odd = f.connect({}, { proofText });
    assert.equal((await once(odd, 'close'))[0], 1008);
  }
  assert.equal(sameProof('é'.repeat(43), proof('token', 'x')), false);
  const unproven = f.connect({}, { skipProof: true });
  await once(unproven, 'open');
  unproven.send(JSON.stringify({ type: 'state', session: { id: 's', epoch: randomUUID(), name: '', cwd: '/', busy: false, waiting: false, messages: [], live: '' } }));
  assert.equal((await once(unproven, 'close'))[0], 1008);
  assert.deepEqual((await f.auth('/api/state')).body.sessions, []);
});

test('commands go to the owning agent once; retries share the result; stale targets fail', async t => {
  const f = await fixture(t);
  const a = await f.agent(), b = await f.agent('other');
  const c = f.command(a.state);
  let forwards = 0;
  a.ws.on('message', () => { forwards++; });
  const received = once(a.ws, 'message');
  const response = f.send(c);
  assert.deepEqual(JSON.parse((await received)[0]), { type: 'command', ...c, mode: 'steer' });
  b.ws.send(JSON.stringify({ type: 'result', id: c.id, ok: true })); // Not the owner: ignored.
  const retry = f.send(c);
  a.ws.send(JSON.stringify({ type: 'result', id: c.id, ok: false, code: 'conflict' }));
  assert.equal((await response).body.error, 'Operation ID conflict');
  assert.equal((await retry).body.error, 'Operation ID conflict');
  assert.equal(forwards, 1);
  assert.equal((await f.send({ ...c, text: 'changed' })).status, 409);
  assert.equal((await f.send(f.command(a.state, { epoch: randomUUID() }))).body.error, 'Stale target');
  assert.equal((await f.send(f.command(a.state, { sessionId: 'absent' }))).status, 409);
  assert.equal((await f.send(f.command(a.state, { action: 'stop', text: undefined }))).body.error, 'Not available for terminal sessions');
  // A result code that is not a string closes only that socket; the service keeps running.
  const odd = f.command(a.state), oddForwarded = once(a.ws, 'message');
  const oddSent = f.send(odd);
  await oddForwarded;
  a.ws.send(JSON.stringify({ type: 'result', id: odd.id, ok: false, code: { toString: 1 } }));
  assert.equal((await oddSent).body.unknown, true);
  assert.equal((await f.auth('/api/state')).status, 200);
  // Text from the extension never reaches the browser: a free-text error closes the socket.
  const leak = f.command(b.state), forwarded = once(b.ws, 'message');
  const leaked = f.send(leak);
  await forwarded;
  b.ws.send(JSON.stringify({ type: 'result', id: leak.id, ok: false, error: '/Users/someone/secret' }));
  const body = (await leaked).body;
  assert.equal(body.unknown, true);
  assert.doesNotMatch(JSON.stringify(body), /secret/);
});

test('agent disconnect and timeout leave the outcome unknown, even after a late success', async t => {
  const f = await fixture(t, { commandTimeoutMs: 50 });
  const a = await f.agent();
  const c = f.command(a.state);
  const received = once(a.ws, 'message');
  const response = f.send(c);
  await received;
  a.ws.close();
  await once(a.ws, 'close');
  assert.equal((await response).body.unknown, true);
  assert.deepEqual((await f.auth('/api/state')).body.sessions, []);
  assert.equal((await f.send(c)).body.unknown, true);
  const b = await f.agent('slow'), late = f.command(b.state);
  assert.equal((await f.send(late)).status, 504);
  b.ws.send(JSON.stringify({ type: 'result', id: late.id, ok: true }));
  assert.equal((await f.send(late)).body.unknown, true);
});

test('malformed, oversized and duplicate agent snapshots close the socket', async t => {
  const f = await fixture(t);
  const a = await f.agent();
  const duplicate = f.connect();
  await once(duplicate, 'open');
  duplicate.send(JSON.stringify({ type: 'state', session: a.state }));
  assert.equal((await once(duplicate, 'close'))[0], 1008);
  a.ws.send(JSON.stringify({ type: 'state', session: { ...a.state, epoch: randomUUID() } }));
  assert.equal((await once(a.ws, 'close'))[0], 1008);
  for (const patch of [{ live: 'x'.repeat(8001) }, { messages: Array(101).fill({ role: 'user', text: '' }) }, { waiting: 'yes' }]) {
    const ws = f.connect();
    await once(ws, 'open');
    ws.send(JSON.stringify({ type: 'state', session: { ...a.state, ...patch } }));
    assert.equal((await once(ws, 'close'))[0], 1008);
  }
  for (const [payload, code] of [['{', 1008], ['x'.repeat(6 * 1024 * 1024 + 1), 1009]]) {
    const ws = f.connect();
    await once(ws, 'open');
    ws.send(payload);
    assert.equal((await once(ws, 'close'))[0], code);
  }
});

test('session start and archives use opaque IDs, dedupe and sanitize errors', async t => {
  const generation = randomUUID(), sessionId = randomUUID(), epoch = randomUUID();
  const calls = [];
  let error;
  const sessions = {
    generation, listProjects: () => [{ id: 'p_work', name: 'work' }], snapshots: () => [], has: () => false,
    listArchives: async projectId => [{ archiveId: generation, name: projectId }],
    start: async input => { calls.push(input); if (error) throw error; return { sessionId, epoch }; },
    close() {},
  };
  const f = await fixture(t, { sessions });
  const state = (await f.auth('/api/state')).body;
  assert.equal(state.generation, generation);
  assert.deepEqual(state.projects, [{ id: 'p_work', name: 'work' }]);
  assert.equal((await f.auth('/api/archives?projectId=p_work')).body.archives[0].name, 'p_work');
  for (const query of ['', '?projectId=a&projectId=b', '?projectId=../x', '?projectId=a&cwd=/tmp']) {
    assert.equal((await f.auth(`/api/archives${query}`)).status, 400, query);
  }
  const start = { id: randomUUID(), generation, projectId: 'p_work' };
  const post = data => f.auth('/api/sessions', { method: 'POST', data });
  assert.deepEqual((await post(start)).body, { ok: true, sessionId, epoch });
  assert.deepEqual((await post(start)).body, { ok: true, sessionId, epoch });
  assert.equal(calls.length, 1);
  for (const bad of [{ ...start, cwd: '/tmp' }, { ...start, generation: 'old' }, { ...start, projectId: '../tmp' },
    { ...start, archiveId: '/tmp/session.jsonl' }, null]) {
    assert.equal((await post(bad)).status, 400);
  }
  for (const [thrown, status, unknown] of [
    [new OperationError('Session limit reached'), 409, undefined],
    [new OperationError('Pi timed out; outcome unknown', { unknown: true }), 504, true],
    [new OperationError('Pi disconnected; outcome unknown', { unknown: true }), 502, true],
    [new Error('EACCES /private/secret'), 503, undefined],
  ]) {
    error = thrown;
    const result = await post({ ...start, id: randomUUID() });
    assert.equal(result.status, status);
    assert.equal(result.body.unknown, unknown);
    assert.ok(!JSON.stringify(result.body).includes('/private/secret'));
  }
});

test('close finishes with busy keep-alive clients and serves nothing new while stopping', async t => {
  const f = await fixture(t);
  const keepAlive = new http.Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => keepAlive.destroy());
  // Polls like an open phone page behind a proxy that reuses one connection.
  let polling = true, closeStarted = false;
  const polls = [];
  const poller = (async () => {
    while (polling) {
      const result = await f.auth('/api/state', { agent: keepAlive }).catch(() => ({ status: 'error' }));
      polls.push({ status: result.status, afterClose: closeStarted });
      await pause(200);
    }
  })();
  await until(() => polls.filter(p => p.status === 200).length >= 2);
  // Raw connections caught mid-request when close starts: a sign-in whose body is still
  // arriving, and a request whose headers are not finished.
  const raw = first => {
    const socket = net.connect(f.port, '127.0.0.1');
    let text = '';
    socket.on('data', chunk => { text += chunk; });
    socket.write(first);
    return { socket, response: once(socket, 'close').then(() => text) };
  };
  const credentials = JSON.stringify({ username: 'owner', password: PASSWORD });
  const signIn = raw(`POST /api/login HTTP/1.1\r\nHost: 127.0.0.1:8787\r\nOrigin: http://127.0.0.1:8787\r\n` +
    `Content-Type: application/json\r\nContent-Length: ${credentials.length}\r\n\r\n${credentials.slice(0, 5)}`);
  const state = raw('GET /api/state HTTP/1.1\r\nHost: 127.0.0.1:8787\r\n');
  await pause(50);
  closeStarted = true;
  const closed = f.app.close().then(() => 'closed');
  await pause(20);
  signIn.socket.write(credentials.slice(5));
  state.socket.write(`Cookie: ${f.cookie}\r\n\r\n`);
  for (const response of [await signIn.response, await state.response]) {
    assert.match(response, /^HTTP\/1\.1 503 /);
    assert.match(response, /\r\nConnection: close\r\n/i);
    assert.doesNotMatch(response, /Set-Cookie/i);
  }
  assert.equal(await Promise.race([closed, pause(3000).then(() => 'still open')]), 'closed');
  await pause(300);
  polling = false;
  await poller;
  assert.ok(polls.some(p => p.afterClose), 'the client kept polling while the service stopped');
  assert.ok(polls.every(p => !p.afterClose || p.status !== 200), 'no poll was served normally after close started');
});
