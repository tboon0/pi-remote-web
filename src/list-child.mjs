import { homedir } from 'node:os';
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
process.stdout.write(JSON.stringify(sessions.slice(0, Number(max)).map(({ id, path, cwd: sessionCwd, name, modified }) =>
  ({ id: String(id ?? ''), path: String(path ?? ''), cwd: String(sessionCwd ?? ''), name: String(name ?? ''), modified }))));
