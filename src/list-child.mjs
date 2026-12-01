import { pathToFileURL } from 'node:url';

// Run by listSessionsInChild in its own process: node list-child.mjs <sdkPath> <cwd> <max>.
// Pi returns sessions newest first. Only metadata is written, as one JSON line.
const [sdkPath, cwd, max] = process.argv.slice(2);
const { SessionManager } = await import(pathToFileURL(sdkPath).href);
const sessions = await SessionManager.list(cwd);
process.stdout.write(JSON.stringify(sessions.slice(0, Number(max)).map(({ id, path, cwd: sessionCwd, name, modified }) =>
  ({ id: String(id ?? ''), path: String(path ?? ''), cwd: String(sessionCwd ?? ''), name: String(name ?? ''), modified }))));
