import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { discoverProjects } from '../src/projects.mjs';

test('discovery includes parent folders once and stops at each repository or worktree', t => {
  const root = mkdtempSync(join(tmpdir(), 'projects-'));
  t.after(() => rmSync(root, { recursive: true }));
  for (const path of ['api/.git', 'api/child/.git', 'team/tools/api/.git', '.hidden/api/.git', 'team/work', 'team/empty', 'notes']) {
    mkdirSync(join(root, path), { recursive: true });
  }
  writeFileSync(join(root, 'team/work/.git'), 'gitdir: ../../api/.git/worktrees/work');
  symlinkSync(join(root, 'team'), join(root, 'alias'), 'dir');
  const projects = discoverProjects(root);
  assert.deepEqual(projects.map(p => p.name), [basename(root), 'api', 'team', 'team/tools', 'team/tools/api', 'team/work']);
  assert.equal(projects[3].cwd, join(projects[0].cwd, 'team/tools'));
  mkdirSync(join(root, '.git'));
  assert.deepEqual(discoverProjects(root), [projects[0]]);
});
