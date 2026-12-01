import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { discoverProjects } from '../src/projects.mjs';
import { createSessions } from '../src/sessions.mjs';

function fixture(t) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'pi-remote-web-root-')));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, 'root'), outside = join(temp, 'outside');
  mkdirSync(root);
  mkdirSync(outside);
  mkdirSync(join(root, 'project'));
  return { root, outside };
}

function sessionsFor(root, options = {}) {
  const { projects, check } = discoverProjects(root);
  let spawns = 0;
  const sessions = createSessions({ projects, check, cliPath: '/pi/cli.js', listSessions: async () => [],
    spawn: () => { spawns++; throw new Error('unexpected spawn'); }, ...options });
  return { sessions, spawns: () => spawns };
}

test('root and direct folders get stable opaque IDs; files, hidden folders and symlinks are skipped', t => {
  const { root, outside } = fixture(t);
  mkdirSync(join(root, 'project', 'nested'));
  mkdirSync(join(root, '.git'));
  writeFileSync(join(root, 'file'), '');
  symlinkSync(outside, join(root, 'escape'));
  symlinkSync(join(root, 'project'), join(root, 'alias'));
  const first = discoverProjects(root), second = discoverProjects(root);
  assert.deepEqual(first.projects, second.projects);
  assert.deepEqual(first.projects.map(p => p.cwd), [root, join(root, 'project')]);
  for (const project of first.projects) assert.match(project.id, /^p_[a-f0-9]{32}$/);
});

test('a project swapped for an escaping symlink is refused before spawn', async t => {
  const { root, outside } = fixture(t);
  const { sessions, spawns } = sessionsFor(root);
  t.after(() => sessions.close());
  const project = sessions.listProjects().find(p => p.name === 'project');
  rmSync(join(root, 'project'), { recursive: true });
  symlinkSync(outside, join(root, 'project'));
  await assert.rejects(sessions.start({ generation: sessions.generation, projectId: project.id }), /unavailable/);
  assert.equal(spawns(), 0);
});

for (const symlink of [false, true]) {
  test(`a replaced root is refused (${symlink ? 'symlink' : 'directory'})`, async t => {
    const { root, outside } = fixture(t);
    const { sessions } = sessionsFor(root);
    t.after(() => sessions.close());
    const project = sessions.listProjects().find(p => p.name === 'root');
    renameSync(root, `${root}-old`);
    if (symlink) symlinkSync(outside, root); else mkdirSync(root);
    await assert.rejects(sessions.listArchives(project.id), /unavailable/);
    await assert.rejects(sessions.start({ generation: sessions.generation, projectId: project.id }), /unavailable/);
  });
}

test('resume checks the root again after the asynchronous archive lookup', async t => {
  const { root } = fixture(t);
  const archive = join(root, 'session.jsonl');
  writeFileSync(archive, '');
  let calls = 0;
  const { sessions, spawns } = sessionsFor(root, { listSessions: async cwd => {
    if (++calls === 2) { renameSync(root, `${root}-old`); mkdirSync(root); writeFileSync(archive, ''); }
    return [{ id: 'session', cwd, path: archive }];
  } });
  t.after(() => sessions.close());
  const projectId = sessions.listProjects().find(p => p.name === 'root').id;
  const [{ archiveId }] = await sessions.listArchives(projectId);
  await assert.rejects(sessions.start({ generation: sessions.generation, projectId, archiveId }));
  assert.equal(spawns(), 0);
});
