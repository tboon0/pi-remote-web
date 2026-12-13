import { createHash } from 'node:crypto';
import { readdirSync, realpathSync } from 'node:fs';
import { basename, join, relative } from 'node:path';

export function discoverProjects(rootPath) {
  const root = realpathSync(rootPath);
  const repositories = [];
  function scan(dir) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (dir !== root && ['EACCES', 'EPERM', 'ENOENT'].includes(error.code)) return;
      throw error;
    }
    if (entries.some(entry => entry.name === '.git' && (entry.isDirectory() || entry.isFile()))) {
      if (dir !== root) repositories.push(dir);
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith('.')) scan(join(dir, entry.name));
    }
  }
  scan(root);
  return [root, ...repositories.sort()].map(cwd => ({
    id: `p_${createHash('sha256').update(cwd).digest('hex').slice(0, 32)}`,
    name: relative(root, cwd) || basename(root) || root, cwd,
  }));
}
