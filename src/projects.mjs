import { createHash } from 'node:crypto';
import { readdirSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';

export function discoverProjects(rootPath) {
  const root = realpathSync(rootPath);
  const folders = readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
    .map(entry => join(root, entry.name)).sort();
  return [root, ...folders].map(cwd => ({
    id: `p_${createHash('sha256').update(cwd).digest('hex').slice(0, 32)}`,
    name: basename(cwd) || cwd, cwd,
  }));
}
