import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { createSessions } from '../src/sessions.mjs';

// A fake Pi RPC process: answers every request, records what it was sent.
function fixture(options = {}) {
  const children = [], calls = [], records = [];
  const spawn = (...args) => {
    calls.push(args);
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.emitRecord = record => child.stdout.write(`${JSON.stringify(record)}\n`);
    child.stdin = new Writable({ write(chunk, _encoding, done) {
      const record = JSON.parse(chunk);
      records.push(record);
      if (record.type !== 'extension_ui_response' && !options.noResponse?.(record)) {
        queueMicrotask(() => child.emitRecord({ type: 'response', id: record.id, success: true,
          data: options.reply?.(record) ?? (record.type === 'get_state' ? { sessionId: 'pi-session', sessionName: 'Saved name' } : record.type === 'get_messages' ? { messages: [] } : {}) }));
      }
      if (options.holdWrite?.(record)) child.releaseWrite = done; // Pi stops reading: later writes queue behind it.
      else done();
    } });
    if (!options.delayExit) child.stdin.on('finish', () => child.emit('exit', 0));
    child.kill = () => child.emit('exit', 1);
    children.push(child);
    return child;
  };
  const { projects = [{ id: 'project', name: 'project', cwd: process.cwd() }], ...rest } = options;
  const sessions = createSessions({ projects, cliPath: '/explicit/pi/dist/cli.js', listSessions: async () => [], spawn, ...rest });
  const start = () => sessions.start({ generation: sessions.generation, projectId: 'project' });
  return { sessions, children, calls, records, start };
}

test('started sessions keep the normal CLI, take commands and reject stale epochs', async () => {
  const f = fixture();
  try {
    const target = await f.start();
    assert.deepEqual(f.calls[0][1], ['/explicit/pi/dist/cli.js', '--mode', 'rpc']);
    assert.equal(f.calls[0][2].cwd, process.cwd());
    assert.equal(f.calls[0][2].env.PI_SESSION_ID, undefined);
    const [snapshot] = f.sessions.snapshots();
    assert.equal(snapshot.name, 'Saved name');
    assert.equal(snapshot.kind, 'started');
    assert.equal(f.sessions.has(target.sessionId), true);
    await f.sessions.command({ id: randomUUID(), ...target, action: 'prompt', text: 'hello', mode: 'followUp' });
    const prompt = f.records.find(r => r.type === 'prompt');
    assert.deepEqual(prompt, { type: 'prompt', message: 'hello', streamingBehavior: 'followUp', id: prompt.id });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.records.at(-1).type, 'get_state', 'a prompt is followed by a session check');
    await assert.rejects(f.sessions.command({ id: randomUUID(), ...target, epoch: randomUUID(), action: 'abort' }), /Stale/);
    await f.sessions.command({ id: randomUUID(), ...target, action: 'rename', name: 'Renamed' });
    assert.equal(f.sessions.snapshots()[0].name, 'Renamed');
    assert.equal(f.records.at(-1).type, 'set_session_name');
    await f.sessions.command({ id: randomUUID(), ...target, action: 'abort' });
    assert.deepEqual(f.records.slice(-2).map(r => r.type), ['clear_queue', 'abort']);
  } finally { f.sessions.close(); }
});

test('generation, unknown projects and the process cap fail closed', async () => {
  const f = fixture({ maxProcesses: 1 });
  try {
    await assert.rejects(f.sessions.start({ generation: randomUUID(), projectId: 'project' }), /restarted/);
    await assert.rejects(f.sessions.start({ generation: f.sessions.generation, projectId: 'other' }), /unavailable/);
    await f.start();
    await assert.rejects(f.start(), /limit/);
  } finally { f.sessions.close(); }
  const refused = fixture({ check: () => { throw new Error('moved'); } });
  await assert.rejects(refused.start(), /unavailable/);
  assert.equal(refused.calls.length, 0);
  refused.sessions.close();
});

test('dialogs check options, the first answer wins and unknown UI requests are cancelled visibly', async () => {
  const f = fixture();
  try {
    const target = await f.start(), child = f.children[0];
    child.emitRecord({ type: 'extension_ui_request', id: 'question', method: 'select', title: 'Pick', options: ['yes', 'no'] });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.sessions.snapshots()[0].waiting, true);
    assert.equal(f.sessions.snapshots()[0].dialogs[0].title, 'Pick');
    const answer = extra => f.sessions.command({ id: randomUUID(), ...target, action: 'answer', dialogId: 'question', ...extra });
    await assert.rejects(answer({ value: 'forged' }), /Invalid/);
    await answer({ value: 'yes' });
    assert.deepEqual(f.records.at(-1), { type: 'extension_ui_response', id: 'question', value: 'yes' });
    await assert.rejects(answer({ value: 'no' }), /already answered/);
    assert.equal(f.sessions.snapshots()[0].waiting, false);
    child.emitRecord({ type: 'extension_ui_request', id: 'custom', method: 'custom' });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.records.at(-1), { type: 'extension_ui_response', id: 'custom', cancelled: true });
    assert.match(f.sessions.snapshots()[0].status, /blocked/);
  } finally { f.sessions.close(); }
});

test('transcript keeps the last 100 messages and summarises tool arguments', async () => {
  const f = fixture();
  try {
    await f.start();
    for (let i = 0; i < 105; i++) f.children[0].emitRecord({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: `m${i}` }, { type: 'toolCall', name: 'bash', arguments: { command: `echo ${i}\nls` } }] } });
    f.children[0].emitRecord({ type: 'message_end', message: { role: 'system', content: 'hidden' } });
    await new Promise(resolve => setImmediate(resolve));
    const { messages } = f.sessions.snapshots()[0];
    assert.equal(messages.length, 100);
    assert.equal(messages.at(-1).text, 'm104\n[Tool: bash] echo 104 ls');
  } finally { f.sessions.close(); }
});

test('empty replies are skipped, and a stopped or failed one shows a fixed note', async () => {
  const history = [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'only reasoning' }], stopReason: 'stop' },
    { role: 'assistant', content: [{ type: 'text', text: 'hello' }], stopReason: 'stop' },
  ];
  const f = fixture({ reply: r => r.type === 'get_messages' ? { messages: history } : undefined });
  try {
    await f.start();
    assert.deepEqual(f.sessions.snapshots()[0].messages, [{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'hello' }]);
    const child = f.children[0];
    child.emitRecord({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'x' }], stopReason: 'toolUse' } });
    child.emitRecord({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'x' }], stopReason: 'aborted' } });
    child.emitRecord({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'failed at /private/path' } });
    child.emitRecord({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'partial' }], stopReason: 'aborted' } });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.sessions.snapshots()[0].messages.map(m => m.text), ['hi', 'hello', '[Stopped]', '[Pi reported an error]', 'partial']);
  } finally { f.sessions.close(); }
});

test('history skips empty replies before keeping the last 100', async () => {
  const history = [];
  for (let i = 0; i < 100; i++) history.push({ role: 'user', content: `m${i}` }, { role: 'assistant', content: [{ type: 'thinking', thinking: 'x' }], stopReason: 'stop' });
  const f = fixture({ reply: r => r.type === 'get_messages' ? { messages: history } : undefined });
  try {
    await f.start();
    const { messages } = f.sessions.snapshots()[0];
    assert.equal(messages.length, 100);
    assert.equal(messages[0].text, 'm0');
    assert.equal(messages.at(-1).text, 'm99');
  } finally { f.sessions.close(); }
});

test('a disconnect leaves the outcome unknown', async () => {
  const f = fixture({ noResponse: r => r.type === 'prompt' });
  const target = await f.start();
  const pending = f.sessions.command({ id: randomUUID(), ...target, action: 'prompt', text: 'hello', mode: 'steer' });
  await new Promise(resolve => setImmediate(resolve));
  f.children[0].emit('exit', 1);
  await assert.rejects(pending, error => error.unknown === true);
  f.sessions.close();
});

const listSessions = async () => [{ id: 'pi-id', path: new URL('../package.json', import.meta.url).pathname,
  cwd: process.cwd(), name: 'History', modified: new Date() }];

test('archives are opaque; resume refuses browser paths and attached sessions', async () => {
  const f = fixture({ listSessions });
  try {
    const [archive] = await f.sessions.listArchives('project');
    assert.equal(archive.path, undefined);
    assert.equal(archive.name, 'History');
    await assert.rejects(f.sessions.start({ generation: f.sessions.generation, projectId: 'project', archiveId: randomUUID() }), /Unknown/);
    await f.sessions.start({ generation: f.sessions.generation, projectId: 'project', archiveId: archive.archiveId });
    assert.equal(f.calls[0][1].at(-2), '--session');
  } finally { f.sessions.close(); }
  const attached = fixture({ listSessions, isAttached: id => id === 'pi-id' });
  const [archive] = await attached.sessions.listArchives('project');
  await assert.rejects(attached.sessions.start({ generation: attached.sessions.generation, projectId: 'project', archiveId: archive.archiveId }), /already running/);
  assert.equal(attached.calls.length, 0);
  attached.sessions.close();
});

test('a stopping session keeps its archive until exit; a broken pipe stops the child', async () => {
  const f = fixture({ listSessions, delayExit: true });
  const [archive] = await f.sessions.listArchives('project');
  const resume = () => f.sessions.start({ generation: f.sessions.generation, projectId: 'project', archiveId: archive.archiveId });
  const target = await resume();
  await f.sessions.command({ id: randomUUID(), ...target, action: 'stop' });
  await assert.rejects(resume(), /already running/);
  f.children[0].emit('exit', 0);
  await resume();
  f.children[1].stdin.emit('error', new Error('broken pipe'));
  assert.equal(f.children[1].stdin.writableEnded, true);
  assert.equal(f.sessions.snapshots().length, 0);
  f.children[1].emit('exit', 0);
  f.sessions.close();
});

test('malformed records stop the worker; oversized records are dropped with a note', async () => {
  const bad = fixture();
  await bad.start();
  bad.children[0].stdout.write('{bad json\n');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(bad.sessions.snapshots().length, 0);
  bad.sessions.close();

  const f = fixture({ maxRecordBytes: 1000 });
  try {
    await f.start();
    f.children[0].stdout.write('x'.repeat(600));
    f.children[0].stdout.write(`${'y'.repeat(600)}\n`);
    f.children[0].emitRecord({ type: 'message_end', message: { role: 'assistant', content: 'after' } });
    await new Promise(resolve => setImmediate(resolve));
    const [snapshot] = f.sessions.snapshots();
    assert.deepEqual(snapshot.messages.map(m => m.text), ['[Some Pi output was too large to show here]', 'after']);
  } finally { f.sessions.close(); }
});

test('an oversized history still opens the conversation, with a note', async () => {
  const f = fixture({ maxRecordBytes: 1000,
    reply: r => r.type === 'get_messages' ? { messages: [{ role: 'user', content: 'z'.repeat(2000) }] } : undefined });
  try {
    await f.start();
    assert.deepEqual(f.sessions.snapshots()[0].messages.map(m => m.text), ['[Earlier messages are too large to show here]']);
  } finally { f.sessions.close(); }
});

test('a session switch inside Pi retires the old epoch', async () => {
  let piSession = 'first';
  const f = fixture({ reply: r => r.type === 'get_state' ? { sessionId: piSession, sessionFile: `/sessions/${piSession}.jsonl` } : undefined });
  try {
    const target = await f.start();
    piSession = 'second';
    f.children[0].emitRecord({ type: 'agent_settled' });
    await new Promise(resolve => setTimeout(resolve, 10));
    const [snapshot] = f.sessions.snapshots();
    assert.notEqual(snapshot.epoch, target.epoch);
    await assert.rejects(f.sessions.command({ id: randomUUID(), ...target, action: 'prompt', text: 'old', mode: 'steer' }), /Stale/);
  } finally { f.sessions.close(); }
});

test('dialogs are shown unchanged or cancelled; an answer succeeds only once written', async () => {
  const f = fixture();
  try {
    const target = await f.start(), child = f.children[0];
    child.emitRecord({ type: 'extension_ui_request', id: 'long', method: 'select', title: 'Pick', options: ['ok', 'o'.repeat(2001)] });
    child.emitRecord({ type: 'extension_ui_request', id: 'prefill', method: 'editor', title: 'Edit', prefill: 'p'.repeat(8001) });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.records.filter(r => r.type === 'extension_ui_response').map(r => [r.id, r.cancelled]), [['long', true], ['prefill', true]]);
    assert.match(f.sessions.snapshots()[0].status, /too large/);
    assert.equal(f.sessions.snapshots()[0].waiting, false);
    child.emitRecord({ type: 'extension_ui_request', id: 'timed', method: 'confirm', title: 'Sure?', timeout: 60000 });
    await new Promise(resolve => setImmediate(resolve));
    let written;
    const write = child.stdin._write;
    child.stdin._write = (chunk, encoding, done) => { written = () => write.call(child.stdin, chunk, encoding, done); };
    let settled = false;
    const answer = f.sessions.command({ id: randomUUID(), ...target, action: 'answer', dialogId: 'timed', confirmed: true })
      .then(() => { settled = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false, 'success waits until the answer is written');
    written();
    await answer;
    assert.equal(settled, true);
  } finally { f.sessions.close(); }
});

test('a prompt that opens a dialog counts as submitted, so the dialog can be answered', async () => {
  const f = fixture({ noResponse: r => r.type === 'prompt' });
  try {
    const target = await f.start(), child = f.children[0];
    const prompt = f.sessions.command({ id: randomUUID(), ...target, action: 'prompt', text: '/deploy', mode: 'steer' });
    await new Promise(resolve => setImmediate(resolve));
    child.emitRecord({ type: 'extension_ui_request', id: 'ask', method: 'input', title: 'Version?', placeholder: 'like 1.2.3' });
    assert.deepEqual(await prompt, { awaitingDialog: true }, 'a dialog does not confirm the prompt');
    await assert.rejects(f.sessions.command({ id: randomUUID(), ...target, action: 'prompt', text: 'other', mode: 'steer' }),
      /previous prompt/, 'a second prompt waits until Pi confirms the first');
    assert.equal(f.sessions.snapshots()[0].dialogs[0].placeholder, 'like 1.2.3');
    await f.sessions.command({ id: randomUUID(), ...target, action: 'answer', dialogId: 'ask', value: '1.0.0' });
    assert.deepEqual(f.records.find(r => r.type === 'extension_ui_response'), { type: 'extension_ui_response', id: 'ask', value: '1.0.0' });
  } finally { f.sessions.close(); }
});

test('the snapshot shows when Pi confirms or rejects a prompt that opened a dialog', async () => {
  const f = fixture({ noResponse: r => r.type === 'prompt' });
  try {
    const target = await f.start(), child = f.children[0];
    assert.equal(f.sessions.snapshots()[0].prompt, null);
    const id = randomUUID();
    const prompt = f.sessions.command({ id, ...target, action: 'prompt', text: '/dialogs', mode: 'steer' });
    await new Promise(resolve => setImmediate(resolve));
    child.emitRecord({ type: 'extension_ui_request', id: 'ask', method: 'confirm', title: 'Sure?' });
    assert.deepEqual(await prompt, { awaitingDialog: true });
    assert.deepEqual(f.sessions.snapshots()[0].prompt, { id, state: 'pending' });
    child.emitRecord({ type: 'response', id: f.records.find(r => r.type === 'prompt').id, success: true });
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(f.sessions.snapshots()[0].prompt, { id, state: 'accepted' });
    const next = randomUUID();
    const rejected = f.sessions.command({ id: next, ...target, action: 'prompt', text: '/broken', mode: 'steer' });
    await new Promise(resolve => setImmediate(resolve));
    child.emitRecord({ type: 'response', id: f.records.findLast(r => r.type === 'prompt').id, success: false, error: 'no' });
    await assert.rejects(rejected, /rejected/);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.sessions.snapshots()[0].prompt, { id: next, state: 'rejected' });
  } finally { f.sessions.close(); }
});

test('an answer Pi surely never got brings the dialog back', async () => {
  const f = fixture();
  try {
    const target = await f.start(), child = f.children[0];
    child.emitRecord({ type: 'extension_ui_request', id: 'ok?', method: 'confirm', title: 'Sure?' });
    await new Promise(resolve => setImmediate(resolve));
    Object.defineProperty(child.stdin, 'writableLength', { value: 2 * 1024 * 1024, configurable: true });
    await assert.rejects(f.sessions.command({ id: randomUUID(), ...target, action: 'answer', dialogId: 'ok?', confirmed: true }),
      error => !error.unknown && /not reading/.test(error.message));
    assert.equal(f.sessions.snapshots()[0].dialogs[0].id, 'ok?');
  } finally { f.sessions.close(); }
});

test('commands wait for a running identity check, and fail closed when it fails', async () => {
  let holdState = false;
  const f = fixture({ noResponse: r => r.type === 'get_state' && holdState });
  try {
    const target = await f.start(), child = f.children[0];
    holdState = true;
    child.emitRecord({ type: 'agent_settled' });
    await new Promise(resolve => setImmediate(resolve));
    const check = f.records.findLast(r => r.type === 'get_state');
    let done = false;
    const rename = f.sessions.command({ id: randomUUID(), ...target, action: 'rename', name: 'New' }).finally(() => { done = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(done, false, 'the rename waits for the check');
    child.emitRecord({ type: 'response', id: check.id, success: false });
    await assert.rejects(rename, /did not confirm/);
    await f.sessions.command({ id: randomUUID(), ...target, action: 'abort' }); // Stop and abort still work.
  } finally { f.sessions.close(); }
});

test('a stop that is only partly applied is unknown; oversized dialogs are cancelled', async () => {
  const f = fixture({ maxRecordBytes: 1000, noResponse: r => r.type === 'abort' });
  try {
    const target = await f.start(), child = f.children[0];
    const stop = f.sessions.command({ id: randomUUID(), ...target, action: 'abort' });
    await new Promise(resolve => setImmediate(resolve));
    // The queue was cleared, but Pi rejected the abort: neither "done" nor "rejected" is true.
    child.emitRecord({ type: 'response', id: f.records.findLast(r => r.type === 'abort').id, success: false });
    await assert.rejects(stop, error => error.unknown === true);
    child.stdout.write(`{"type":"extension_ui_request","id":"big","method":"editor","prefill":"${'p'.repeat(2000)}"}\n`);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.records.findLast(r => r.type === 'extension_ui_response'), { type: 'extension_ui_response', id: 'big', cancelled: true });
    assert.match(f.sessions.snapshots()[0].status, /too large/);
  } finally { f.sessions.close(); }
});

test('a late prompt reply is still matched, then identity and history are checked again', async () => {
  const f = fixture({ timeoutMs: 50, noResponse: r => r.type === 'prompt' });
  try {
    const target = await f.start(), child = f.children[0];
    const prompt = f.sessions.command({ id: randomUUID(), ...target, action: 'prompt', text: '/tree', mode: 'steer' });
    await assert.rejects(prompt, error => error.unknown === true);
    await new Promise(resolve => setTimeout(resolve, 80)); // Past the request deadline.
    const before = f.records.filter(r => r.type === 'get_messages').length;
    child.emitRecord({ type: 'response', id: f.records.find(r => r.type === 'prompt').id, success: true });
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(f.records.filter(r => r.type === 'get_messages').length, before + 1, 'a slash command reloads the transcript');
    await f.sessions.command({ id: randomUUID(), ...target, action: 'rename', name: 'Now allowed' });
  } finally { f.sessions.close(); }
});

test('a prompt whose write stalls keeps prompts and renames waiting until Pi replies', async () => {
  const f = fixture({ timeoutMs: 50, noResponse: r => r.type === 'prompt', holdWrite: r => r.type === 'prompt' });
  try {
    const target = await f.start(), child = f.children[0];
    const prompt = f.sessions.command({ id: randomUUID(), ...target, action: 'prompt', text: '/switch', mode: 'steer' });
    await assert.rejects(prompt, error => error.unknown === true);
    await new Promise(resolve => setTimeout(resolve, 80)); // Past the write deadline.
    child.releaseWrite(); // Pi reads again and could answer a session check while the command runs.
    await new Promise(resolve => setTimeout(resolve, 10));
    await assert.rejects(f.sessions.command({ id: randomUUID(), ...target, action: 'rename', name: 'Too early' }), /previous prompt/);
    child.emitRecord({ type: 'response', id: f.records.find(r => r.type === 'prompt').id, success: true });
    await new Promise(resolve => setTimeout(resolve, 10));
    await f.sessions.command({ id: randomUUID(), ...target, action: 'rename', name: 'Now allowed' });
  } finally { f.sessions.close(); }
});

test('a finished run closes tool dialogs but keeps a slash command dialog', async () => {
  const f = fixture({ noResponse: r => r.type === 'prompt' });
  try {
    const target = await f.start(), child = f.children[0];
    child.emitRecord({ type: 'extension_ui_request', id: 'tool', method: 'confirm', title: 'Run tool?' });
    await new Promise(resolve => setImmediate(resolve));
    void f.sessions.command({ id: randomUUID(), ...target, action: 'prompt', text: '/deploy', mode: 'steer' }).catch(() => {});
    await new Promise(resolve => setImmediate(resolve));
    child.emitRecord({ type: 'extension_ui_request', id: 'command', method: 'editor', title: 'Notes' });
    child.emitRecord({ type: 'agent_settled' });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.sessions.snapshots()[0].dialogs.map(d => d.id), ['command']);
  } finally { f.sessions.close(); }
});

test('a dialog from a slash command that switched sessions appears under the new conversation', async () => {
  let piSession = 'first', failState = false;
  const f = fixture({ noResponse: r => r.type === 'prompt', reply: r => r.type === 'get_state'
    ? (failState ? {} : { sessionId: piSession })
    : r.type === 'get_messages' ? { messages: [{ role: 'user', content: piSession }] } : undefined });
  try {
    const target = await f.start(), child = f.children[0];
    const prompt = f.sessions.command({ id: randomUUID(), ...target, action: 'prompt', text: '/handoff', mode: 'steer' });
    await new Promise(resolve => setImmediate(resolve));
    piSession = 'second'; // Pi has switched, and the new session asks before the command replies.
    child.emitRecord({ type: 'extension_ui_request', id: 'ask', method: 'confirm', title: 'Continue?' });
    assert.deepEqual(await prompt, { awaitingDialog: true });
    const [snapshot] = f.sessions.snapshots();
    assert.notEqual(snapshot.epoch, target.epoch);
    assert.deepEqual(snapshot.messages.map(m => m.text), ['second']);
    assert.deepEqual(snapshot.dialogs.map(d => d.id), ['ask']);
    await assert.rejects(f.sessions.command({ id: randomUUID(), ...target, action: 'answer', dialogId: 'ask', confirmed: true }), /Stale/);
    failState = true; // Without a confirmed identity, the question is cancelled, not shown.
    child.emitRecord({ type: 'extension_ui_request', id: 'unsure', method: 'confirm', title: 'Again?' });
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(f.records.findLast(r => r.type === 'extension_ui_response'), { type: 'extension_ui_response', id: 'unsure', cancelled: true });
    assert.deepEqual(f.sessions.snapshots()[0].dialogs.map(d => d.id), ['ask']);
    assert.match(f.sessions.snapshots()[0].status, /did not confirm/);
  } finally { f.sessions.close(); }
});

test('a dialog that arrives while a switch is being checked survives the switch', async () => {
  let piSession = 'first';
  const f = fixture({ noResponse: r => r.type === 'prompt' || (r.type === 'get_messages' && piSession === 'second'),
    reply: r => r.type === 'get_state' ? { sessionId: piSession } : undefined });
  try {
    const target = await f.start(), child = f.children[0];
    void f.sessions.command({ id: randomUUID(), ...target, action: 'prompt', text: '/handoff', mode: 'steer' }).catch(() => {});
    await new Promise(resolve => setImmediate(resolve));
    piSession = 'second'; // The command switched sessions and replied; the check is loading the new history.
    child.emitRecord({ type: 'response', id: f.records.find(r => r.type === 'prompt').id, success: true });
    await new Promise(resolve => setTimeout(resolve, 10));
    const history = f.records.findLast(r => r.type === 'get_messages');
    child.emitRecord({ type: 'extension_ui_request', id: 'later', method: 'confirm', title: 'Allow?' });
    child.emitRecord({ type: 'response', id: history.id, success: true, data: { messages: [] } });
    await new Promise(resolve => setTimeout(resolve, 10));
    const [snapshot] = f.sessions.snapshots();
    assert.notEqual(snapshot.epoch, target.epoch);
    assert.deepEqual(snapshot.dialogs.map(d => d.id), ['later']);
    assert.equal(f.records.some(r => r.type === 'extension_ui_response'), false);
  } finally { f.sessions.close(); }
});

test('a run that a slash command starts in another session is not added to the old conversation', async () => {
  let piSession = 'first';
  const f = fixture({ noResponse: r => r.type === 'prompt', reply: r => r.type === 'get_state' ? { sessionId: piSession }
    : r.type === 'get_messages' ? { messages: [{ role: 'user', content: piSession }] } : undefined });
  try {
    const target = await f.start(), child = f.children[0];
    void f.sessions.command({ id: randomUUID(), ...target, action: 'prompt', text: '/handoff', mode: 'steer' }).catch(() => {});
    await new Promise(resolve => setImmediate(resolve));
    piSession = 'second'; // The command switched and runs the new session before it replies.
    child.emitRecord({ type: 'agent_start' });
    await new Promise(resolve => setTimeout(resolve, 10));
    child.emitRecord({ type: 'message_end', message: { role: 'assistant', content: 'reply in second' } });
    await new Promise(resolve => setImmediate(resolve));
    const [snapshot] = f.sessions.snapshots();
    assert.notEqual(snapshot.epoch, target.epoch);
    assert.deepEqual(snapshot.messages.map(m => m.text), ['second', 'reply in second']);
  } finally { f.sessions.close(); }
});

test('a Pi that does not report its session is not started', async () => {
  const f = fixture({ reply: r => r.type === 'get_state' ? { sessionName: 'No id' } : undefined });
  await assert.rejects(f.start(), /did not report/);
  f.sessions.close();
});

test('queued steering and follow-up messages are shown until Pi takes them', async () => {
  const f = fixture();
  try {
    await f.start();
    const child = f.children[0];
    assert.deepEqual(f.sessions.snapshots()[0].queued, []);
    assert.equal(f.sessions.snapshots()[0].queuedTotal, 0);
    child.emitRecord({ type: 'queue_update', steering: ['change course', 7], followUp: ['then summarize'] });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.sessions.snapshots()[0].queued,
      [{ mode: 'steer', text: 'change course' }, { mode: 'followUp', text: 'then summarize' }]);
    assert.equal(f.sessions.snapshots()[0].queuedTotal, 2);
    child.emitRecord({ type: 'queue_update', steering: Array(30).fill('x'.repeat(9000)), followUp: 'bad' });
    await new Promise(resolve => setImmediate(resolve));
    let { queued, queuedTotal } = f.sessions.snapshots()[0];
    assert.equal(queued.length, 20);
    assert.equal(queuedTotal, 30);
    assert.equal(queued[0].text.length, 8000);
    // Twenty steering messages fill the list: the follow-up is not shown, but the total counts it.
    child.emitRecord({ type: 'queue_update', steering: Array(20).fill('steer'), followUp: ['later'] });
    await new Promise(resolve => setImmediate(resolve));
    ({ queued, queuedTotal } = f.sessions.snapshots()[0]);
    assert.equal(queued.length, 20);
    assert.ok(queued.every(item => item.mode === 'steer'));
    assert.equal(queuedTotal, 21);
    child.emitRecord({ type: 'queue_update', steering: [], followUp: [] });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.sessions.snapshots()[0].queued, []);
    assert.equal(f.sessions.snapshots()[0].queuedTotal, 0);
  } finally { f.sessions.close(); }
});
