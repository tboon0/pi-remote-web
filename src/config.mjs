import { createHash, randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { hasOnly, isObject } from './util.mjs';

export const DEFAULT_PORT = 8787;
export const MIN_PASSWORD_LENGTH = 12;

const scryptAsync = promisify(scrypt);
const scryptOptions = { N: 16384, r: 8, p: 1, maxmem: 32 * 1024 * 1024 };
const CONFIG_KEYS = ['port', 'remoteOrigin', 'credentials', 'agentToken', 'root', 'pi', 'maxProcesses'];

const validUsername = value => typeof value === 'string' && /^[A-Za-z0-9_.@-]{1,64}$/.test(value);
const validPassword = value => typeof value === 'string' && Buffer.byteLength(value) <= 1024 &&
  [...value].length >= MIN_PASSWORD_LENGTH;
const absolutePath = value => typeof value === 'string' && !value.includes('\0') && isAbsolute(value);
const scriptPath = value => absolutePath(value) && /\.(?:mjs|cjs|js)$/.test(value);

export function configPath() {
  return process.env.PI_REMOTE_WEB_CONFIG || join(homedir(), '.config', 'pi-remote-web', 'config.json');
}

// Browsers leave out the default port, so port 80 has no `:80` in Host or Origin.
export const localOrigin = port => new URL(`http://127.0.0.1:${port}`).origin;

export function hashCredentials(username, password) {
  if (!validUsername(username)) throw new Error('Username must be 1–64 ASCII letters, digits, _, ., @ or -');
  if (!validPassword(password)) {
    throw new Error(`Password must contain at least ${MIN_PASSWORD_LENGTH} characters and be at most 1024 UTF-8 bytes`);
  }
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(password, Buffer.from(salt, 'hex'), 32, scryptOptions).toString('hex');
  return { username, algorithm: 'scrypt', salt, hash };
}

export async function verifyCredentials(credentials, username, password) {
  if (!validUsername(username) || !validPassword(password)) return false;
  const hash = await scryptAsync(password, Buffer.from(credentials.salt, 'hex'), 32, scryptOptions);
  const digest = value => createHash('sha256').update(value).digest();
  const usernameMatches = timingSafeEqual(digest(username), digest(credentials.username));
  const passwordMatches = timingSafeEqual(hash, Buffer.from(credentials.hash, 'hex'));
  return usernameMatches && passwordMatches;
}

// The remote origin must be an exact HTTPS origin, such as a Tailscale Serve address.
export function validateRemoteOrigin(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('Remote origin must be a URL such as https://machine.tailnet.ts.net'); }
  if (url.protocol !== 'https:' || url.origin !== value || url.username || url.password) {
    throw new Error('Remote origin must be an exact HTTPS origin with no path or trailing slash');
  }
  if (/^\d+(?:\.\d+){3}$/.test(url.hostname) || url.hostname.startsWith('[')) {
    throw new Error('Remote origin must use a host name, not an IP address');
  }
  return value;
}

export function validateConfig(config) {
  if (!hasOnly(config, CONFIG_KEYS)) throw new Error('Unknown config field');
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) throw new Error('Invalid port');
  if (config.remoteOrigin !== undefined) validateRemoteOrigin(config.remoteOrigin);
  const c = config.credentials;
  if (!hasOnly(c, ['username', 'algorithm', 'salt', 'hash']) || !validUsername(c.username) || c.algorithm !== 'scrypt' ||
      !/^[a-f0-9]{32}$/.test(c.salt ?? '') || !/^[a-f0-9]{64}$/.test(c.hash ?? '')) throw new Error('Invalid credentials');
  if (typeof config.agentToken !== 'string' || !/^[A-Za-z0-9_-]{43,128}$/.test(config.agentToken)) throw new Error('Invalid agentToken');
  if (!absolutePath(config.root)) throw new Error('Project root must be an absolute path');
  if (!isObject(config.pi) || !hasOnly(config.pi, ['cliPath', 'sdkPath']) ||
      !scriptPath(config.pi.cliPath) || !scriptPath(config.pi.sdkPath)) throw new Error('Invalid Pi install paths');
  if (!Number.isInteger(config.maxProcesses) || config.maxProcesses < 1 || config.maxProcesses > 32) {
    throw new Error('maxProcesses must be 1–32');
  }
  return config;
}

export function loadConfig(path = configPath()) {
  if (process.platform !== 'win32' && (statSync(path).mode & 0o077) !== 0) throw new Error('Config file permissions must be 0600');
  return validateConfig(JSON.parse(readFileSync(path, 'utf8')));
}

export function createConfig(path, { username, password, root, pi, port = DEFAULT_PORT, remoteOrigin, maxProcesses = 4 }) {
  const config = validateConfig({
    port, ...(remoteOrigin ? { remoteOrigin } : {}),
    credentials: hashCredentials(username, password),
    agentToken: randomBytes(32).toString('base64url'),
    root, pi, maxProcesses,
  });
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  return config;
}

// Validates first, then replaces the file atomically, so a bad change leaves it untouched.
export function saveConfig(path, config) {
  validateConfig(config);
  const temporary = `${path}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    try { unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return config;
}
