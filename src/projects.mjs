import { createHash } from 'node:crypto';
import { readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, sep } from 'node:path';

// The root and its direct, non-symlink subfolders become projects with opaque IDs.
// This limits which folders the browser can pick. It is not a sandbox for Pi tools and
// it does not grant Pi project trust.
export function discoverProjects(rootPath) {
  const root = realpathSync(rootPath);
  const identity = statSync(root);
  if (!identity.isDirectory()) throw new Error('Project root must be a directory');
  const inside = path => {
    const rel = relative(root, path);
    return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
  };
  const paths = [root];
  for (const entry of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue; // Skips symlinks and hidden folders.
    const path = realpathSync(join(root, entry.name));
    if (inside(path)) paths.push(path);
  }
  const projects = paths.map(cwd => ({
    id: `p_${createHash('sha256').update(cwd).digest('hex').slice(0, 32)}`,
    name: basename(cwd) || cwd,
    cwd,
  }));
  // Revalidate right before each use: the root or a project may have been swapped out.
  const check = project => {
    const current = statSync(rootPath);
    if (realpathSync(rootPath) !== root || current.dev !== identity.dev || current.ino !== identity.ino ||
        !current.isDirectory() || realpathSync(project.cwd) !== project.cwd || !statSync(project.cwd).isDirectory() ||
        !inside(project.cwd)) throw new Error('Project unavailable');
  };
  return { projects, check };
}
