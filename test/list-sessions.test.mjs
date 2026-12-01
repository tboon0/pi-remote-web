import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listSessionsInChild } from '../src/list-sessions.mjs';
import { OperationError } from '../src/util.mjs';

const project = mkdtempSync(join(tmpdir(), 'pi-remote-web-project-'));
test.after(() => rmSync(project, { recursive: true, force: true }));

// A fake Pi SDK whose listing behaves as `body` says.
function fakeSdk(t, body) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-remote-web-sdk-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'index.mjs');
  writeFileSync(path, `export const SessionManager = { async list(cwd, sessionDir) { ${body} } };
    export const SettingsManager = { create: cwd => ({ getSessionDir: () => cwd + '/from-settings' }) };`);
  return path;
}

test('listing runs in a child and returns only bounded metadata', async t => {
  const sdk = fakeSdk(t, `return Array.from({ length: 3 }, (_, i) => ({ id: 's' + i, path: '/p/' + i, cwd, name: 'n' + i,
    modified: new Date(0), allMessagesText: 'private transcript' }));`);
  const list = await listSessionsInChild(sdk, project, undefined, { maxEntries: 2 });
  assert.deepEqual(list, [0, 1].map(i => ({ id: `s${i}`, path: `/p/${i}`, cwd: project, name: `n${i}`, modified: new Date(0).toISOString() })));
});

test('a listing that runs out of memory, fails or hangs fails only itself', async t => {
  const hog = fakeSdk(t, 'const keep = []; for (;;) keep.push(new Array(1e6).fill(1));');
  await assert.rejects(listSessionsInChild(hog, project, AbortSignal.timeout(20000), { heapMb: 32 }), /Could not read/);
  await assert.rejects(listSessionsInChild(fakeSdk(t, 'throw new Error("secret path")'), project),
    error => error instanceof OperationError && error.message === 'Could not read previous conversations'); // No SDK text.
  await assert.rejects(listSessionsInChild(fakeSdk(t, 'await new Promise(() => setInterval(() => {}, 1000));'), project,
    AbortSignal.timeout(300)), /took too long/);
});

test('listing uses the session folder the Pi CLI uses', async t => {
  const sdk = fakeSdk(t, `return [{ id: 'x', path: '/p', cwd, name: String(sessionDir), modified: new Date(0) }];`);
  assert.equal((await listSessionsInChild(sdk, project))[0].name, `${project}/from-settings`);
  const previous = process.env.PI_CODING_AGENT_SESSION_DIR;
  process.env.PI_CODING_AGENT_SESSION_DIR = '/custom/sessions';
  t.after(() => { if (previous === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR; else process.env.PI_CODING_AGENT_SESSION_DIR = previous; });
  assert.equal((await listSessionsInChild(sdk, project))[0].name, '/custom/sessions');
});

test('a relative session folder yields paths inside the project folder', async t => {
  const sdk = fakeSdk(t, `return [{ id: 'x', path: '.sessions/a.jsonl', cwd, name: 'n', modified: new Date(0) }];`);
  assert.equal((await listSessionsInChild(sdk, project))[0].path, join(project, '.sessions/a.jsonl'));
});
