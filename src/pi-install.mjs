import { readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const PACKAGE = '@earendil-works/pi-coding-agent';

// Finds the Pi CLI and SDK entry points. Order: an explicit directory, the Pi installer's
// current release, then a normally resolvable package.
export function discoverPi({ piDir, env = process.env, home = homedir() } = {}) {
  const candidates = [];
  if (piDir) candidates.push(resolve(piDir));
  else {
    const install = env.PI_MANAGED_INSTALL_ROOT || join(home, '.pi', 'agent', 'install');
    try {
      const version = readFileSync(join(install, 'current-version'), 'utf8').trim();
      if (/^[A-Za-z0-9_+.-]+$/.test(version) && version !== '.' && version !== '..') {
        candidates.push(join(install, 'releases', version, 'node_modules', PACKAGE));
      }
    } catch { /* Try a normally resolvable package next. */ }
    try { candidates.push(resolve(dirname(createRequire(import.meta.url).resolve(PACKAGE)), '..')); } catch { /* Not installed. */ }
  }
  for (const directory of candidates) {
    try {
      const metadata = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
      if (metadata.name !== PACKAGE) continue;
      const cliPath = realpathSync(join(directory, 'dist', 'cli.js'));
      const sdkPath = realpathSync(join(directory, 'dist', 'index.js'));
      if (statSync(cliPath).isFile() && statSync(sdkPath).isFile()) return { cliPath, sdkPath };
    } catch { /* Try the next candidate. */ }
  }
  throw new Error(`Cannot find Pi. Pass --pi-dir /absolute/path/to/${PACKAGE}`);
}
