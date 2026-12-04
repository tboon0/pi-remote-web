import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promptLabel } from './util.mjs';

// Run by listInChild in its own process, in the project folder:
// node list-child.mjs <sdkPath> <cwd> sessions|models. Only metadata is written, as the
// last line of output, after anything an extension printed.
const [sdkPath, cwd, mode] = process.argv.slice(2);
const sdk = await import(pathToFileURL(sdkPath).href);
const write = value => process.stdout.write(`\n${JSON.stringify(value)}`, () => process.exit(0));

// The thinking levels Pi offers for a model (docs/models.md, "Map thinking levels"): none
// without reasoning; `null` in thinkingLevelMap hides a level; xhigh and max need a string.
const LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const levels = model => model.reasoning ? LEVELS.filter(level => {
  const mapped = model.thinkingLevelMap?.[level];
  return mapped !== null && (!['xhigh', 'max'].includes(level) || mapped !== undefined);
}) : [];

if (mode === 'models') {
  // Models with usable auth, as in Pi's /model picker. A session loads the extensions,
  // which can add providers. Defaults come from Pi's settings for this folder.
  const modelRuntime = await sdk.ModelRuntime.create();
  const { session } = await sdk.createAgentSession({ cwd, modelRuntime, sessionManager: sdk.SessionManager.inMemory() });
  const available = await modelRuntime.getAvailable();
  session.dispose();
  await modelRuntime.settleCredentialWrites();
  const settings = sdk.SettingsManager.create(cwd);
  const models = available.slice(0, 500).map(m => ({ provider: String(m.provider), id: String(m.id),
    name: String(m.name || m.id), levels: levels(m) }))
    .sort((a, b) => a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name));
  write({ models, defaults: { provider: settings.getDefaultProvider() ?? '', id: settings.getDefaultModel() ?? '',
    thinking: settings.getDefaultThinkingLevel() ?? 'medium' } });
} else {
  // The same session folder the Pi CLI uses without --session-dir: the environment variable,
  // then the `sessionDir` setting (relative to the project folder), then Pi's default.
  const fromEnv = process.env.PI_CODING_AGENT_SESSION_DIR;
  const sessionDir = fromEnv ? fromEnv.replace(/^~(?=$|\/)/, homedir()) : sdk.SettingsManager.create(cwd).getSessionDir();
  // Pi returns sessions newest first.
  const sessions = await sdk.SessionManager.list(cwd, sessionDir);
  // Pi joins a relative session folder to each file name unchanged; Pi itself reads it from
  // the project folder, so resolve it there.
  write(sessions.slice(0, 500).map(({ path, cwd: sessionCwd, name, firstMessage, modified }) =>
    ({ path: path ? resolve(cwd, String(path)) : '', cwd: String(sessionCwd ?? ''), name: String(name ?? ''),
      firstMessage: promptLabel(firstMessage), modified })));
}
