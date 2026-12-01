import { existsSync, realpathSync, statSync } from 'node:fs';
import net from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_PORT, MIN_PASSWORD_LENGTH, configPath, createConfig, hashCredentials, loadConfig, localOrigin, saveConfig,
  validateRemoteOrigin,
} from './config.mjs';
import { listSessionsInChild } from './list-sessions.mjs';
import { discoverPi } from './pi-install.mjs';
import { discoverProjects } from './projects.mjs';
import { createServer } from './server.mjs';
import { createSessions } from './sessions.mjs';

const USAGE = `Usage: pi-remote-web [options]

Starts a private web app on 127.0.0.1 for your Pi sessions. The first run asks for a
project root and a username and password.

Options:
  --root <dir>            Use this folder and its direct subfolders as projects
  --remote-origin <url>   Allow this exact HTTPS address, e.g. https://mac.tailnet.ts.net
  --local-only            Remove the remote address
  --port <n>              Listen on this port (default ${DEFAULT_PORT})
  --change-password       Replace the username and password
  --pi-dir <dir>          Use this Pi install (the @earendil-works/pi-coding-agent folder)
  --help                  Show this help

Remote prompts run with all of Pi's tool permissions. This is not a sandbox.`;

const VALUE_OPTIONS = { '--root': 'root', '--remote-origin': 'remoteOrigin', '--port': 'port', '--pi-dir': 'piDir' };
const FLAG_OPTIONS = { '--local-only': 'localOnly', '--change-password': 'changePassword', '--help': 'help' };

export function parseArgs(args) {
  const options = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (FLAG_OPTIONS[arg]) options[FLAG_OPTIONS[arg]] = true;
    else if (VALUE_OPTIONS[arg]) {
      const key = VALUE_OPTIONS[arg];
      if (options[key] !== undefined || args[i + 1] === undefined || args[i + 1].startsWith('--')) throw new Error(`Expected one value for ${arg}`);
      options[key] = args[++i];
    } else throw new Error(`Unknown option: ${arg}. Run with --help.`);
  }
  if (options.port !== undefined) {
    const port = Number(options.port);
    if (!/^\d+$/.test(options.port) || port < 1 || port > 65535) throw new Error('--port must be 1–65535');
    options.port = port;
  }
  if (options.remoteOrigin !== undefined) validateRemoteOrigin(options.remoteOrigin);
  if (options.remoteOrigin !== undefined && options.localOnly) throw new Error('Use --remote-origin or --local-only, not both');
  return options;
}

export function expandDirectory(value, home = homedir()) {
  const expanded = value === '~' ? home : value.startsWith('~/') ? join(home, value.slice(2)) : resolve(value);
  const path = realpathSync(expanded);
  if (!statSync(path).isDirectory()) throw new Error('Project root must be a directory');
  return path;
}

// Creates or updates the config. Every change is explicit; a failure leaves the file unchanged.
export async function prepare(options, { path = configPath(), prompts, home = homedir(), cwd = process.cwd(), discover = discoverPi } = {}) {
  if (!existsSync(path)) {
    const root = expandDirectory(options.root ?? await prompts.root(cwd), home);
    const pi = discover({ piDir: options.piDir, home });
    const { username, password } = await prompts.credentials();
    return createConfig(path, { username, password, root, pi, port: options.port, remoteOrigin: options.remoteOrigin });
  }
  const existing = loadConfig(path);
  const next = { ...existing };
  if (options.root) next.root = expandDirectory(options.root, home);
  if (options.piDir || !existsSync(existing.pi.cliPath) || !existsSync(existing.pi.sdkPath)) {
    next.pi = discover({ piDir: options.piDir, home });
  }
  if (options.port) next.port = options.port;
  if (options.remoteOrigin) next.remoteOrigin = options.remoteOrigin;
  if (options.localOnly) delete next.remoteOrigin;
  if (options.changePassword) {
    const { username, password } = await prompts.credentials();
    next.credentials = hashCredentials(username, password);
  }
  return JSON.stringify(next) === JSON.stringify(existing) ? existing : saveConfig(path, next);
}

async function ask(rl, question, options) {
  let onClose;
  const closed = new Promise((_, reject) => {
    onClose = () => reject(new Error('Input closed before setup finished. Run again in an interactive terminal.'));
    rl.once('close', onClose);
  });
  try { return await Promise.race([rl.question(question, options), closed]); } finally { rl.removeListener('close', onClose); }
}

function requireTerminal() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Setup needs an interactive terminal');
}

const terminalPrompts = {
  async root(defaultRoot) {
    requireTerminal();
    const rl = createInterface({ input: process.stdin, output: process.stdout, historySize: 0 });
    try { return (await ask(rl, `Project root [${defaultRoot}]: `)).trim() || defaultRoot; } finally { rl.close(); }
  },
  // Passwords are never accepted as arguments, so they stay out of shell history.
  async credentials() {
    requireTerminal();
    let hidden = false;
    const output = new Writable({ write(chunk, encoding, done) { if (!hidden) process.stdout.write(chunk, encoding); done(); } });
    const rl = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
    const abort = new AbortController();
    rl.on('SIGINT', () => abort.abort());
    try {
      const username = await ask(rl, 'Username: ', { signal: abort.signal });
      process.stdout.write(`Password (hidden, at least ${MIN_PASSWORD_LENGTH} characters): `);
      hidden = true;
      const password = await ask(rl, '', { signal: abort.signal });
      process.stdout.write('\nConfirm password: ');
      const confirmation = await ask(rl, '', { signal: abort.signal });
      if (password !== confirmation) throw new Error('Passwords do not match');
      return { username, password };
    } finally { rl.close(); process.stdout.write('\n'); }
  },
};

function portInUse(port) {
  return new Promise(resolvePort => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.once('connect', () => { socket.destroy(); resolvePort(true); });
    socket.once('error', () => { socket.destroy(); resolvePort(false); });
    socket.setTimeout(1000, () => { socket.destroy(); resolvePort(true); });
  });
}

export async function start(config) {
  const { SessionManager } = await import(pathToFileURL(config.pi.sdkPath).href);
  if (typeof SessionManager?.list !== 'function') throw new Error('This Pi version has no SessionManager.list API');
  const { projects, check } = discoverProjects(config.root);
  let app;
  const sessions = createSessions({
    projects, check, cliPath: config.pi.cliPath, maxProcesses: config.maxProcesses,
    listSessions: (cwd, signal) => listSessionsInChild(config.pi.sdkPath, cwd, signal),
    isAttached: id => app?.isAttached(id) ?? false,
  });
  app = createServer(config, { sessions });
  await new Promise((resolveListen, reject) => {
    app.server.once('error', reject);
    app.server.listen(config.port, '127.0.0.1', resolveListen);
  });
  return { app, projects };
}

// A running service holds the saved port. On the first run only the chosen port matters.
export const portsToCheck = (savedPort, chosenPort) =>
  [...new Set([savedPort, chosenPort ?? savedPort ?? DEFAULT_PORT].filter(Boolean))];

export async function main(args = process.argv.slice(2)) {
  const options = parseArgs(args);
  if (options.help) { console.log(USAGE); return; }
  const path = configPath();
  const savedPort = existsSync(path) ? loadConfig(path).port : undefined;
  for (const port of portsToCheck(savedPort, options.port)) {
    if (await portInUse(port)) throw new Error(`Port ${port} is in use. Stop the running service before you start or change settings.`);
  }
  const config = await prepare(options, { path, prompts: terminalPrompts });
  const { app, projects } = await start(config);
  console.log(`pi-remote-web is running. Remote prompts have all of Pi's tool permissions.`);
  console.log(`  This computer: ${localOrigin(config.port)}`);
  if (config.remoteOrigin) {
    console.log(`  Remote:        ${config.remoteOrigin}`);
    console.log('  Keep the remote address private: use Tailscale Serve, never Funnel or a public tunnel.');
    if (!new URL(config.remoteOrigin).hostname.endsWith('.ts.net')) {
      console.log('  Warning: this is not a Tailscale address. Make sure only your own devices can reach it.');
    }
  } else {
    console.log('  Remote:        off (see --remote-origin)');
  }
  console.log(`  Projects:      ${projects.length} under ${config.root} (restart to see new folders)`);
  console.log('Press Ctrl+C to stop. This also stops conversations started from the browser.');
  const stop = () => { app.close().catch(() => { process.exitCode = 1; }); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  return app;
}
