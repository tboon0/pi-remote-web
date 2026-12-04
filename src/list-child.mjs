import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Run by listSessionsInChild in its own process, in the project folder:
// node list-child.mjs <sdkPath> <cwd>. Pi returns sessions newest first.
// Only metadata is written, as one JSON line.
const [sdkPath, cwd] = process.argv.slice(2);
const { SessionManager, SettingsManager } = await import(pathToFileURL(sdkPath).href);
// The same session folder the Pi CLI uses without --session-dir: the environment variable,
// then the `sessionDir` setting (relative to the project folder), then Pi's default.
const fromEnv = process.env.PI_CODING_AGENT_SESSION_DIR;
const sessionDir = fromEnv ? fromEnv.replace(/^~(?=$|\/)/, homedir()) : SettingsManager.create(cwd).getSessionDir();
const sessions = await SessionManager.list(cwd, sessionDir);
// The first user prompt labels a conversation without a name: one line, at most 100 characters.
const label = text => {
  const line = String(text ?? '').replace(/\s+/g, ' ').trim();
  return line.length > 100 ? `${line.slice(0, 99)}…` : line;
};
// Pi joins a relative session folder to each file name unchanged; Pi itself reads it from
// the project folder, so resolve it there.
process.stdout.write(JSON.stringify(sessions.slice(0, 500).map(({ path, cwd: sessionCwd, name, firstMessage, modified }) =>
  ({ path: path ? resolve(cwd, String(path)) : '', cwd: String(sessionCwd ?? ''), name: String(name ?? ''),
    firstMessage: label(firstMessage), modified }))));
