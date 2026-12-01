import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { validateCommand } from '../src/commands.mjs';
import { Ledger } from '../src/ledger.mjs';

const base = { id: randomUUID(), sessionId: 'session', epoch: randomUUID() };

test('command whitelist accepts exact shapes and fills the prompt mode', () => {
  for (const command of [{ action: 'abort' }, { action: 'stop' }, { action: 'prompt', text: 'hi', mode: 'followUp' },
    { action: 'rename', name: ' Title ' }, { action: 'answer', dialogId: 'q', value: '' },
    { action: 'answer', dialogId: 'q', confirmed: false }, { action: 'answer', dialogId: 'q', cancelled: true }]) {
    assert.ok(validateCommand({ ...base, ...command }), JSON.stringify(command));
  }
  assert.equal(validateCommand({ ...base, action: 'prompt', text: 'hi' }).mode, 'steer');
  assert.equal(validateCommand({ ...base, action: 'rename', name: ' Title ' }).name, 'Title');
});

test('command whitelist refuses extra fields, blanks, oversize and unknown actions', () => {
  for (const command of [{ action: 'bash', command: 'whoami' }, { action: 'abort', path: '/tmp' },
    { action: 'prompt', text: ' ' }, { action: 'prompt', text: 'x'.repeat(16001) }, { action: 'prompt', text: 'hi', mode: 'shell' },
    { action: 'rename', name: 'x'.repeat(201) }, { action: 'answer', dialogId: 'q', cancelled: false },
    { action: 'answer', dialogId: 'q', confirmed: true, value: 'yes' }, { action: 'answer', dialogId: '', value: 'yes' },
    { action: 'abort', id: 'not-a-uuid' }, { action: 'abort', epoch: 'old' }, { action: 'abort', sessionId: '' }]) {
    assert.equal(validateCommand({ ...base, ...command }), null, JSON.stringify(command));
  }
  assert.equal(validateCommand(null), null);
});

test('ledger runs once per ID, shares results, refuses changed payloads and never evicts', async () => {
  const ledger = new Ledger(1);
  let calls = 0;
  const effect = async () => { calls++; await new Promise(resolve => setTimeout(resolve, 5)); return { n: calls }; };
  const [a, b] = await Promise.all([ledger.run('x', [1], effect), ledger.run('x', [1], effect)]);
  assert.deepEqual([a, b], [{ n: 1 }, { n: 1 }]);
  await assert.rejects(ledger.run('x', [2], effect), /conflict/);
  await assert.rejects(ledger.run('y', [1], effect), /limit/);
  assert.deepEqual(await ledger.run('x', [1], effect), { n: 1 });
  assert.equal(calls, 1);
  const ordered = new Ledger(2);
  assert.deepEqual(await ordered.run('k', { a: 1, b: 'two' }, () => 'first'), 'first');
  assert.deepEqual(await ordered.run('k', { b: 'two', a: 1 }, () => 'again'), 'first', 'key order does not matter');
  const failing = new Ledger(5);
  let failures = 0;
  const fail = () => { failures++; throw new Error('secret'); };
  await assert.rejects(failing.run('z', [], fail));
  await assert.rejects(failing.run('z', [], fail));
  assert.equal(failures, 1);
});
