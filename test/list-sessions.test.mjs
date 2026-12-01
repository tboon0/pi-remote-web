import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listSessionsInChild } from '../src/list-sessions.mjs';
import { OperationError } from '../src/util.mjs';

// A fake Pi SDK whose listing behaves as `body` says.
function fakeSdk(t, body) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-remote-web-sdk-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'index.mjs');
  writeFileSync(path, `export const SessionManager = { async list(cwd) { ${body} } };`);
  return path;
}

test('listing runs in a child and returns only bounded metadata', async t => {
  const sdk = fakeSdk(t, `return Array.from({ length: 3 }, (_, i) => ({ id: 's' + i, path: '/p/' + i, cwd, name: 'n' + i,
    modified: new Date(0), allMessagesText: 'private transcript' }));`);
  const list = await listSessionsInChild(sdk, '/project', undefined, { maxEntries: 2 });
  assert.deepEqual(list, [0, 1].map(i => ({ id: `s${i}`, path: `/p/${i}`, cwd: '/project', name: `n${i}`, modified: new Date(0).toISOString() })));
});

test('a listing that runs out of memory, fails or hangs fails only itself', async t => {
  const hog = fakeSdk(t, 'const keep = []; for (;;) keep.push(new Array(1e6).fill(1));');
  await assert.rejects(listSessionsInChild(hog, '/project', AbortSignal.timeout(20000), { heapMb: 32 }), /Could not read/);
  await assert.rejects(listSessionsInChild(fakeSdk(t, 'throw new Error("secret path")'), '/project'),
    error => error instanceof OperationError && error.message === 'Could not read previous conversations'); // No SDK text.
  await assert.rejects(listSessionsInChild(fakeSdk(t, 'await new Promise(() => setInterval(() => {}, 1000));'), '/project',
    AbortSignal.timeout(300)), /took too long/);
});
