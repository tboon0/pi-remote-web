import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { createSessions } from '../src/sessions.mjs';

function fakeChild(info) {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  const emit = record => child.stdout.write(JSON.stringify(record) + '\n');
  const sent = [];
  child.stdin.on('data', chunk => {
    const r = JSON.parse(chunk); sent.push(r);
    if (r.type === 'abort') return queueMicrotask(() => child.emit('exit', 1));
    if (r.type !== 'extension_ui_response') emit({ type: 'response', id: r.id, success: true, data: r.type === 'get_state' ? info : { messages: info.messages ?? [] } });
  });
  child.stdin.on('finish', () => child.emit('exit', 0));
  return { child, sent, emit };
}

async function fakePi(t, { cwd = process.cwd(), sessionFile, listSessions, spawn } = {}) {
  const { child, sent, emit } = fakeChild({ sessionFile });
  const sessions = createSessions({ projects: [{ id: 'p', name: 'Project', cwd }], listSessions, spawn: spawn ?? (() => child) });
  t.after(() => sessions.close());
  const target = await sessions.start({ projectId: 'p' });
  return { sent, emit, command: c => sessions.command({ ...target, ...c }), sessions };
}

test('a relative session file cannot be resumed while running', async t => {
  const cwd = resolve('project'), sessionFile = 'sessions/chat.jsonl';
  const { sessions } = await fakePi(t, { cwd, sessionFile, listSessions: () => [{ cwd, path: resolve(cwd, sessionFile) }] });
  const [{ archiveId }] = await sessions.listArchives('p');
  await assert.rejects(sessions.start({ projectId: 'p', archiveId }), { message: 'Session already running' });
});

test('switching to an open conversation stops only the worker that switched', async t => {
  const info = { sessionFile: 'a.jsonl' }, switching = fakeChild(info);
  const owner = fakeChild({ sessionFile: resolve('b.jsonl') });
  const children = [switching.child, owner.child];
  const { sessions } = await fakePi(t, { spawn: () => children.shift() });
  const { sessionId } = await sessions.start({ projectId: 'p' });
  const [first] = sessions.snapshots();
  info.sessionFile = './b.jsonl';
  switching.emit({ type: 'agent_settled' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(switching.child.stdin.writableEnded, true);
  assert.equal(first.status, 'Stopped: this conversation is already open');
  assert.deepEqual(sessions.snapshots().map(s => s.id), [sessionId]);
});

test('Pi exit rejects a pending request', async t => {
  const f = await fakePi(t);
  await assert.rejects(f.command({ action: 'abort' }), /Pi disconnected/);
  assert.deepEqual(f.sessions.snapshots(), []);
});

test('a dialog with timeout zero stays open for an answer', async t => {
  const f = await fakePi(t);
  f.emit({ type: 'extension_ui_request', id: 'q', method: 'confirm', timeout: 0 });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(f.sessions.snapshots()[0].dialogs.map(d => d.id), ['q']);
  await f.command({ action: 'answer', dialogId: 'q', confirmed: true });
  assert.deepEqual(f.sent.at(-1), { type: 'extension_ui_response', id: 'q', confirmed: true });
});

test('dialog answers are written once and only while the dialog exists', async t => {
  const f = await fakePi(t);
  for (const [method, fields] of [['select', { value: 'one' }], ['confirm', { confirmed: false }],
    ['input', { value: '' }], ['editor', { cancelled: true }]]) {
    f.emit({ type: 'extension_ui_request', id: 'q', method, options: ['one'] });
    const answer = extra => f.command({ action: 'answer', dialogId: 'q', ...extra });
    if (method === 'select') await assert.rejects(answer({ value: 'other' }), /Invalid answer/);
    await answer(fields);
    assert.deepEqual(f.sent.at(-1), { type: 'extension_ui_response', id: 'q', ...fields });
    await assert.rejects(answer(fields), /already answered or closed/);
  }
});

test('a failed reply shows only when Pi will not retry it', async t => {
  const f = await fakePi(t);
  const messages = () => f.sessions.snapshots()[0].messages.map(m => m.text);
  const reply = (stopReason, text = '') => f.emit({ type: 'message_end', message: { role: 'assistant', stopReason, content: text ? [{ type: 'text', text }] : [] } });
  const tick = () => new Promise(resolve => setImmediate(resolve));
  reply('error'); f.emit({ type: 'agent_end', willRetry: true });
  f.emit({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 0, errorMessage: '502' });
  await tick();
  assert.deepEqual(messages(), []);
  reply('stop', 'Done'); f.emit({ type: 'agent_end', willRetry: false });
  f.emit({ type: 'auto_retry_end', success: true, attempt: 1 });
  await tick();
  assert.deepEqual(messages(), ['Done']);
  reply('error'); f.emit({ type: 'agent_end', willRetry: false });
  await tick();
  assert.deepEqual(messages(), ['Done', '[Pi reported an error]']);
});

test('a conversation is named by Pi, else by its first prompt', async t => {
  const info = { messages: [] }, { child, emit } = fakeChild(info);
  const f = await fakePi(t, { spawn: () => child });
  const [state] = f.sessions.snapshots(), settle = () => new Promise(resolve => setImmediate(resolve));
  assert.equal(state.name, 'New conversation');
  info.messages = [{ role: 'user', content: `  Fix the\nlogin ${'x'.repeat(200)}` }, { role: 'user', content: 'Later' }];
  emit({ type: 'agent_settled' }); await settle();
  assert.equal(state.name, `Fix the login ${'x'.repeat(85)}…`);
  info.sessionName = 'Login fix';
  emit({ type: 'agent_settled' }); await settle();
  assert.equal(state.name, 'Login fix');
});

test('a new conversation starts only with a listed model and thinking level', async t => {
  const models = [{ provider: 'acme', id: 'smart', name: 'Smart', levels: ['off', 'high'] },
    { provider: 'acme', id: 'plain', name: 'Plain', levels: [] }];
  const spawned = [];
  const sessions = createSessions({ projects: [{ id: 'p', name: 'Project', cwd: process.cwd() }], listModels: async () => ({ models }),
    spawn: (_, args) => { spawned.push(args.slice(3)); return fakeChild({ model: { name: 'Smart', reasoning: true }, thinkingLevel: 'high' }).child; } });
  t.after(() => sessions.close());
  const smart = { projectId: 'p', provider: 'acme', model: 'smart', thinking: 'high' };
  await assert.rejects(sessions.start(smart), { status: 400 });
  await sessions.listModels('p');
  for (const choice of [{ model: 'other' }, { thinking: 'medium' }, { thinking: undefined }, { provider: 'other' },
    { model: 'plain', thinking: 'off' }, { provider: undefined, model: undefined }]) {
    await assert.rejects(sessions.start({ ...smart, ...choice }), { status: 400 });
  }
  assert.deepEqual(spawned, []);
  await sessions.start(smart);
  await sessions.start({ projectId: 'p', provider: 'acme', model: 'plain' });
  assert.deepEqual(spawned, [['--provider', 'acme', '--model', 'smart', '--thinking', 'high'], ['--provider', 'acme', '--model', 'plain']]);
  assert.equal(sessions.snapshots()[0].model, 'Smart · Thinking: high');
});
