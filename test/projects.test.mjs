import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { discoverProjects } from '../src/projects.mjs';

test('discovery lists the root and stops at each repository or worktree', t => {
  const root = mkdtempSync(join(tmpdir(), 'projects-'));
  t.after(() => rmSync(root, { recursive: true }));
  for (const path of ['api/.git', 'api/child/.git', 'team/tools/api/.git', '.hidden/api/.git', 'team/work']) {
    mkdirSync(join(root, path), { recursive: true });
  }
  writeFileSync(join(root, 'team/work/.git'), 'gitdir: ../../api/.git/worktrees/work');
  symlinkSync(join(root, 'team'), join(root, 'alias'), 'dir');
  const projects = discoverProjects(root);
  assert.deepEqual(projects.map(p => p.name), [basename(root), 'api', 'team/tools/api', 'team/work']);
  mkdirSync(join(root, '.git'));
  assert.deepEqual(discoverProjects(root), [projects[0]]);
});
