import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, loadConfig, saveConfig, validateConfig, validateRemoteOrigin, verifyCredentials, localOrigin } from '../src/config.mjs';
import { PASSWORD, testConfig } from './helpers.mjs';

const pi = { cliPath: '/pi/dist/cli.js', sdkPath: '/pi/dist/index.js' };
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-remote-web-config-'));
  t.after(() => rmSync(dir, { recursive: true }));
  return join(dir, 'nested', 'config.json');
}

test('new config is private, salted, never stores the password and refuses overwrite', async t => {
  const path = fixture(t);
  const config = createConfig(path, { username: 'owner', password: PASSWORD, root: '/tmp', pi });
  const second = createConfig(`${path}.2`, { username: 'owner', password: PASSWORD, root: '/tmp', pi });
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.notEqual(config.credentials.salt, second.credentials.salt);
  assert.notEqual(config.agentToken, second.agentToken);
  assert.ok(!readFileSync(path, 'utf8').includes(PASSWORD));
  assert.deepEqual(loadConfig(path), config);
  assert.equal(await verifyCredentials(config.credentials, 'owner', PASSWORD), true);
  assert.equal(await verifyCredentials(config.credentials, 'other', PASSWORD), false);
  assert.equal(await verifyCredentials(config.credentials, 'owner', 'wrong password!'), false);
  assert.equal(await verifyCredentials(config.credentials, 'owner', 'é'.repeat(513)), false);
  assert.throws(() => createConfig(path, { username: 'owner', password: PASSWORD, root: '/tmp', pi }), { code: 'EEXIST' });
});

test('password minimum is 12 characters, counted as characters not bytes', t => {
  const path = fixture(t);
  for (const password of ['short', 'ééééééééééé', '😀'.repeat(11)]) {
    assert.throws(() => createConfig(path, { username: 'owner', password, root: '/tmp', pi }), /at least 12 characters/);
  }
  assert.doesNotThrow(() => createConfig(path, { username: 'owner', password: '😀'.repeat(12), root: '/tmp', pi }));
});

test('the local origin matches what browsers send, also on port 80', () => {
  assert.equal(localOrigin(8787), 'http://127.0.0.1:8787');
  assert.equal(localOrigin(80), 'http://127.0.0.1');
});

test('remote origin must be an exact HTTPS host name', () => {
  assert.equal(validateRemoteOrigin('https://mac.tailnet.ts.net'), 'https://mac.tailnet.ts.net');
  for (const bad of ['http://mac.tailnet.ts.net', 'https://mac.tailnet.ts.net/', 'https://mac.tailnet.ts.net/path',
    'https://user:pw@mac.tailnet.ts.net', 'https://100.64.0.1', 'https://[::1]', 'mac.tailnet.ts.net']) {
    assert.throws(() => validateRemoteOrigin(bad), bad);
  }
});

test('config validation refuses unknown fields and bad values', () => {
  assert.doesNotThrow(() => validateConfig(testConfig()));
  for (const patch of [{ browserToken: 'x'.repeat(43) }, { port: 0 }, { root: 'relative' }, { maxProcesses: 33 },
    { pi: { cliPath: 'pi', sdkPath: '/pi/index.js' } }, { agentToken: 'short' }, { remoteOrigin: 'http://x.example' },
    { credentials: { ...testConfig().credentials, algorithm: 'plain' } }]) {
    assert.throws(() => validateConfig(testConfig(patch)), JSON.stringify(patch));
  }
});

test('an invalid save leaves the file unchanged', t => {
  const path = fixture(t);
  const config = createConfig(path, { username: 'owner', password: PASSWORD, root: '/tmp', pi });
  const before = readFileSync(path, 'utf8');
  assert.throws(() => saveConfig(path, { ...config, port: -1 }));
  assert.equal(readFileSync(path, 'utf8'), before);
  saveConfig(path, { ...config, port: 9000 });
  assert.equal(loadConfig(path).port, 9000);
  assert.equal(statSync(path).mode & 0o777, 0o600);
});
