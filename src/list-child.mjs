import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Run by listSessionsInChild in its own process, in the project folder:
// node list-child.mjs <sdkPath> <cwd> <max>. Pi returns sessions newest first.
// Only metadata is written, as one JSON line.
const [sdkPath, cwd, max] = process.argv.slice(2);
const { SessionManager, SettingsManager } = await import(pathToFileURL(sdkPath).href);
// The same session folder the Pi CLI uses without --session-dir: the environment variable,
// then the `sessionDir` setting (relative to the project folder), then Pi's default.
const fromEnv = process.env.PI_CODING_AGENT_SESSION_DIR;
const sessionDir = fromEnv ? fromEnv.replace(/^~(?=$|\/)/, homedir()) : SettingsManager.create(cwd).getSessionDir();
const sessions = await SessionManager.list(cwd, sessionDir);
// Pi joins a relative session folder to each file name unchanged; Pi itself reads it from
// the project folder, so resolve it there.
process.stdout.write(JSON.stringify(sessions.slice(0, Number(max)).map(({ id, path, cwd: sessionCwd, name, modified }) =>
  ({ id: String(id ?? ''), path: path ? resolve(cwd, String(path)) : '', cwd: String(sessionCwd ?? ''), name: String(name ?? ''), modified }))));
