import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';
import remoteWeb from '../extension/index.mjs';
import { CHALLENGE_HEADER, NONCE_HEADER, PROOF_HEADER, newNonce, proof } from '../src/agent-auth.mjs';
import { createConfig } from '../src/config.mjs';
import { createServer } from '../src/server.mjs';
import { messageText, transcript } from '../src/util.mjs';
import { PASSWORD, pause, until } from './helpers.mjs';

const pi = { cliPath: '/pi/dist/cli.js', sdkPath: '/pi/dist/index.js' };

// Points the extension at a fresh config, and restores the environment afterwards.
function useConfig(t, port) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-remote-web-ext-'));
  const path = join(dir, 'config.json');
  const config = createConfig(path, { username: 'owner', password: PASSWORD, root: '/tmp', pi, port });
  const previous = process.env.PI_REMOTE_WEB_CONFIG;
  process.env.PI_REMOTE_WEB_CONFIG = path;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_REMOTE_WEB_CONFIG; else process.env.PI_REMOTE_WEB_CONFIG = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  return config;
}

function fakePi(sessionId = 'session-one') {
  const events = new Map(), commands = new Map(), sent = [];
  const counters = { aborts: 0, renames: [] };
  const ctx = {
    cwd: '/tmp/project', isIdle: () => true, abort: async () => { counters.aborts++; },
    sessionManager: {
      getSessionId: () => sessionId, getSessionName: () => 'Test session',
      getBranch: () => [
        { type: 'message', message: { role: 'toolResult', content: [{ type: 'text', text: 'tool output' }] } },
        { type: 'message', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hidden' }], stopReason: 'toolUse' } },
        { type: 'message', message: { role: 'assistant', content: [], stopReason: 'aborted' } },
      ],
    },
    ui: { setStatus() {}, notify() {} },
  };
  remoteWeb({
    on: (event, handler) => events.set(event, handler),
    registerCommand: (name, definition) => commands.set(name, definition.handler),
    sendUserMessage: (...args) => sent.push(args),
    setSessionName: name => counters.renames.push(name),
  });
  events.get('session_start')({}, ctx);
  return { events, run: args => commands.get('remote-web')(args, ctx), sent, counters, ctx };
}

test('text projection drops reasoning and image data and keeps one line per tool call', () => {
  assert.equal(messageText({ content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: 'visible' },
    { type: 'image', data: 'secret' }, { type: 'toolCall', name: 'read', arguments: { path: 'src/a.js', offset: 3 } }] }), 'visible\n[Image omitted]\n[Tool: read] src/a.js');
  assert.equal(messageText({ content: 'x'.repeat(9000) }).length, 8000);
});

test('transcript skips empty replies and notes stopped or failed ones without Pi\'s error text', () => {
  const thinking = [{ type: 'thinking', thinking: 'hidden' }];
  assert.deepEqual(transcript([
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: thinking, stopReason: 'stop' },
    { role: 'assistant', content: thinking, stopReason: 'aborted' },
    { role: 'assistant', content: [], stopReason: 'error', errorMessage: '/private/path failed' },
    { role: 'assistant', content: [{ type: 'text', text: 'done' }], stopReason: 'stop' },
  ]), [
    { role: 'user', text: 'hi' }, { role: 'assistant', text: '[Stopped]' },
    { role: 'assistant', text: '[Pi reported an error]' }, { role: 'assistant', text: 'done' },
  ]);
  const many = Array.from({ length: 150 }, (_, i) => ({ role: 'user', content: `m${i}` }));
  many.push({ role: 'assistant', content: thinking, stopReason: 'stop' });
  const kept = transcript(many);
  assert.equal(kept.length, 100);
  assert.deepEqual([kept[0].text, kept.at(-1).text], ['m50', 'm149']);
});

test('tool call summary picks the main field, collapses lines and caps its length', () => {
  const call = (name, args) => messageText({ content: [{ type: 'toolCall', name, arguments: args }] });
  assert.equal(call('bash', { command: 'npm test\n\t&& npm run   check', timeout: 5 }), '[Tool: bash] npm test && npm run check');
  assert.equal(call('write', { path: 'out.txt', content: 'x'.repeat(10000) }), '[Tool: write] out.txt');
  assert.equal(call('edit', { path: 'a.js', edits: [] }), '[Tool: edit] a.js');
  assert.equal(call('grep', { pattern: 'a\nb  c', limit: 2, flags: [true, null] }), '[Tool: grep] {"pattern":"a\\nb c","limit":2,"flags":[true,null]}');
  assert.equal(call('bash', { command: 42 }), '[Tool: bash] {"command":42}');
  assert.equal(call('ls', {}), '[Tool: ls]');
  assert.equal(call('ls', undefined), '[Tool: ls]');
  assert.equal(call('odd', 'one\ntwo'), '[Tool: odd] one two');
  assert.equal(call('odd\nname', 7), '[Tool: odd name] 7');
  const cyclic = {}; cyclic.self = cyclic;
  assert.equal(call('odd', cyclic), '[Tool: odd]');
  assert.equal(call('odd', { big: 10n }), '[Tool: odd]');
  const long = call('bash', { command: 'y'.repeat(5000) });
  assert.equal(long, `[Tool: bash] ${'y'.repeat(299)}…`);
  assert.equal(messageText({ content: [{ type: 'text', text: 'note' }, { type: 'toolCall', name: 'read', arguments: { path: 'a' } },
    { type: 'toolCall', name: 'bash', arguments: { command: 'ls' } }] }), 'note\n[Tool: read] a\n[Tool: bash] ls');
});

// A stand-in for the service's side of the handshake. `token` is what it claims to know.
function fakeService(t, token) {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  const challenges = new WeakMap();
  server.on('headers', (headers, req) => {
    challenges.set(req, newNonce());
    headers.push(`${PROOF_HEADER}: ${proof(token(), 'service', server.address().port, req.headers[NONCE_HEADER])}`,
      `${CHALLENGE_HEADER}: ${challenges.get(req)}`);
  });
  const expected = req => proof(token(), 'extension', server.address().port, challenges.get(req), req.headers[NONCE_HEADER]);
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { server, expected };
}

test('an impostor on the port gets no proof, no transcript and cannot send commands', async t => {
  const { server } = fakeService(t, () => 'a guessed token');
  await once(server, 'listening');
  useConfig(t, server.address().port);
  const p = fakePi();
  const frames = [];
  let connections = 0;
  server.on('connection', ws => { connections++; ws.on('message', raw => frames.push(raw.toString())); });
  t.after(() => p.events.get('session_shutdown')());
  await p.run('attach');
  await until(() => connections >= 1);
  await pause(100);
  assert.deepEqual(frames, []);
  assert.equal(p.sent.length, 0);
});

test('explicit attach, mutual proof, dedupe across reconnects, stale epochs and detach', async t => {
  let config;
  const { server, expected } = fakeService(t, () => config.agentToken);
  await once(server, 'listening');
  config = useConfig(t, server.address().port);
  const p = fakePi();
  let socket, connections = 0;
  const frames = [];
  t.after(async () => { p.events.get('session_shutdown')(); socket?.terminate(); });
  server.on('connection', (ws, req) => {
    connections++;
    socket = ws;
    assert.equal(req.headers.authorization, undefined, 'the token never crosses the wire');
    let first = true;
    ws.on('message', raw => {
      const frame = JSON.parse(raw);
      if (first) assert.deepEqual(frame, { type: 'auth', proof: expected(req) });
      first = false;
      frames.push(frame);
    });
  });
  await pause(30);
  assert.equal(connections, 0, 'loading the extension shares nothing');
  await p.run('attach');
  const state = await until(() => frames.find(f => f.type === 'state'));
  assert.deepEqual(state.session.messages, [{ role: 'toolResult', text: 'tool output' }, { role: 'assistant', text: '[Stopped]' }]);
  const command = { type: 'command', id: randomUUID(), sessionId: state.session.id, epoch: state.session.epoch, action: 'prompt', text: 'from phone', mode: 'followUp' };
  socket.send(JSON.stringify(command));
  socket.send(JSON.stringify(command));
  await until(() => frames.filter(f => f.type === 'result' && f.id === command.id).length === 2);
  assert.equal(p.sent.length, 1);
  assert.deepEqual(p.sent[0], ['from phone', { deliverAs: 'followUp', expandPromptTemplates: false }]);
  const stale = { ...command, id: randomUUID(), epoch: randomUUID() };
  socket.send(JSON.stringify(stale));
  assert.equal((await until(() => frames.find(f => f.id === stale.id))).ok, false);
  const abort = { type: 'command', id: randomUUID(), sessionId: state.session.id, epoch: state.session.epoch, action: 'abort' };
  socket.send(JSON.stringify(abort));
  await until(() => frames.find(f => f.id === abort.id));
  assert.equal(p.counters.aborts, 1);
  const rename = { type: 'command', id: randomUUID(), sessionId: state.session.id, epoch: state.session.epoch, action: 'rename', name: 'New' };
  socket.send(JSON.stringify(rename));
  await until(() => frames.find(f => f.id === rename.id));
  assert.deepEqual(p.counters.renames, ['New']);
  socket.terminate();
  await until(() => connections === 2 && socket.readyState === 1);
  const before = frames.filter(f => f.id === command.id).length;
  socket.send(JSON.stringify(command));
  await until(() => frames.filter(f => f.id === command.id).length > before);
  assert.equal(p.sent.length, 1, 'a retry after a reconnect does not run again');
  p.events.get('ui_prompt_start')({}, p.ctx);
  await until(() => frames.some(f => f.session?.waiting));
  const closed = once(socket, 'close');
  socket.send(JSON.stringify({ ...command, id: randomUUID(), action: 'stop', text: undefined, mode: undefined }));
  await closed; // Actions the terminal does not support close the socket.
  await until(() => connections === 3 && socket.readyState === 1);
  await p.run('detach');
  await pause(100);
  assert.equal(socket.readyState, 3);
});

test('end to end: browser → server → extension → fake Pi', async t => {
  const free = http.createServer().listen(0, '127.0.0.1'); // Find a free port for the config.
  await once(free, 'listening');
  const port = free.address().port;
  await new Promise(resolve => free.close(resolve));
  const config = useConfig(t, port);
  const app = createServer(config);
  app.server.listen(port, '127.0.0.1');
  await once(app.server, 'listening');
  const p = fakePi('integration');
  t.after(async () => { p.events.get('session_shutdown')(); await app.close(); });
  let cookie;
  const request = (path, data) => new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path, method: data ? 'POST' : 'GET', headers: {
      Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}),
    } }, res => {
      let raw = '';
      res.on('data', chunk => { raw += chunk; });
      res.on('end', () => {
        if (res.headers['set-cookie']) cookie = res.headers['set-cookie'][0].split(';')[0];
        resolve({ status: res.statusCode, body: JSON.parse(raw) });
      });
    });
    req.on('error', reject);
    req.end(data ? JSON.stringify(data) : undefined);
  });
  assert.equal((await request('/api/login', { username: 'owner', password: PASSWORD })).status, 200);
  await p.run('attach');
  const state = await until(async () => (await request('/api/state')).body.sessions[0]);
  assert.equal(state.kind, 'attached');
  const command = { id: randomUUID(), sessionId: state.id, epoch: state.epoch, action: 'prompt', text: 'hello' };
  assert.equal((await request('/api/command', command)).body.ok, true);
  assert.equal((await request('/api/command', command)).body.ok, true);
  assert.equal(p.sent.length, 1);
  await p.run('detach');
  await until(async () => (await request('/api/state')).body.sessions.length === 0);
  assert.equal((await request('/api/command', { ...command, id: randomUUID() })).status, 409);
});
