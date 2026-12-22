import { createHash } from 'node:crypto';
import { readdirSync, realpathSync } from 'node:fs';
import { basename, join, relative } from 'node:path';

export function discoverProjects(rootPath) {
  const root = realpathSync(rootPath);
  const projects = [];
  // A folder qualifies if it is a repository or contains one.
  function scan(dir) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (dir !== root && ['EACCES', 'EPERM', 'ENOENT'].includes(error.code)) return false;
      throw error;
    }
    if (entries.some(entry => entry.name === '.git' && (entry.isDirectory() || entry.isFile()))) return true;
    let found = false;
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const child = join(dir, entry.name);
      if (scan(child)) {
        projects.push(child);
        found = true;
      }
    }
    return found;
  }
  scan(root);
  return [root, ...projects.sort()].map(cwd => ({
    id: `p_${createHash('sha256').update(cwd).digest('hex').slice(0, 32)}`,
    name: relative(root, cwd) || basename(root) || root, cwd,
  }));
}
