import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expandDirectory, parseArgs, portsToCheck, prepare } from '../src/cli.mjs';
import { loadConfig, verifyCredentials } from '../src/config.mjs';
import { discoverPi } from '../src/pi-install.mjs';
import { PASSWORD } from './helpers.mjs';

function fakePi(directory) {
  mkdirSync(join(directory, 'dist'), { recursive: true });
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent' }));
  writeFileSync(join(directory, 'dist', 'cli.js'), '');
  writeFileSync(join(directory, 'dist', 'index.js'), '');
}

function fixture(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'pi-remote-web-cli-')));
  t.after(() => rmSync(home, { recursive: true }));
  const cwd = join(home, 'work');
  mkdirSync(cwd);
  const pi = join(home, 'pi');
  fakePi(pi);
  const fail = () => assert.fail('unexpected prompt');
  return {
    home, cwd, pi, path: join(home, 'config', 'config.json'),
    discover: () => discoverPi({ piDir: pi }),
    prompts: { root: async value => value, credentials: async () => ({ username: 'owner', password: PASSWORD }) },
    silent: { root: fail, credentials: fail },
  };
}

test('options are explicit; passwords are never accepted as arguments', () => {
  assert.deepEqual(parseArgs(['--root', '~/code', '--port', '9000', '--change-password']), { root: '~/code', port: 9000, changePassword: true });
  assert.deepEqual(parseArgs(['--remote-origin', 'https://mac.tailnet.ts.net']), { remoteOrigin: 'https://mac.tailnet.ts.net' });
  for (const args of [['--password', 'secret'], ['--root'], ['--root', 'a', '--root', 'b'], ['--port', '0'], ['--port', 'x'],
    ['--remote-origin', 'http://mac.tailnet.ts.net'], ['--remote-origin', 'https://a.ts.net', '--local-only']]) {
    assert.throws(() => parseArgs(args), JSON.stringify(args));
  }
});

test('the first run checks only the chosen port; later runs also check the saved one', () => {
  assert.deepEqual(portsToCheck(undefined, 9000), [9000]);
  assert.deepEqual(portsToCheck(undefined, undefined), [8787]);
  assert.deepEqual(portsToCheck(8787, 9000), [8787, 9000]);
  assert.deepEqual(portsToCheck(9000, undefined), [9000]);
});

test('first run defaults the root to the current folder and stores only a hash', async t => {
  const f = fixture(t);
  assert.equal(expandDirectory('~/work', f.home), f.cwd);
  const config = await prepare({}, f);
  assert.equal(config.root, f.cwd);
  assert.equal(config.pi.cliPath, join(f.pi, 'dist', 'cli.js'));
  assert.equal(await verifyCredentials(config.credentials, 'owner', PASSWORD), true);
  assert.ok(!readFileSync(f.path, 'utf8').includes(PASSWORD));
  const before = readFileSync(f.path, 'utf8');
  await prepare({}, { ...f, prompts: f.silent, discover: () => assert.fail() });
  assert.equal(readFileSync(f.path, 'utf8'), before);
});

test('later runs change only what the options name', async t => {
  const f = fixture(t);
  const original = await prepare({}, f);
  mkdirSync(join(f.home, 'other'));
  await prepare({ root: join(f.home, 'other'), port: 9000, remoteOrigin: 'https://mac.tailnet.ts.net' }, { ...f, prompts: f.silent });
  let config = loadConfig(f.path);
  assert.equal(config.root, join(f.home, 'other'));
  assert.equal(config.port, 9000);
  assert.equal(config.remoteOrigin, 'https://mac.tailnet.ts.net');
  assert.equal(config.agentToken, original.agentToken);
  await prepare({ localOnly: true, changePassword: true }, f);
  config = loadConfig(f.path);
  assert.equal(config.remoteOrigin, undefined);
  assert.notEqual(config.credentials.hash, original.credentials.hash);
  const before = readFileSync(f.path, 'utf8');
  await assert.rejects(prepare({ root: join(f.home, 'missing') }, f));
  assert.equal(readFileSync(f.path, 'utf8'), before);
});

test('a moved Pi install is found again; a failed search changes nothing', async t => {
  const f = fixture(t);
  await prepare({}, f);
  rmSync(join(f.pi, 'dist', 'index.js'));
  const before = readFileSync(f.path, 'utf8');
  await assert.rejects(prepare({}, { ...f, prompts: f.silent, discover: () => { throw new Error('Cannot find Pi'); } }), /Cannot find Pi/);
  assert.equal(readFileSync(f.path, 'utf8'), before);
  const install = join(f.home, '.pi', 'agent', 'install');
  const next = join(install, 'releases', '2.0.0', 'node_modules', '@earendil-works', 'pi-coding-agent');
  fakePi(next);
  writeFileSync(join(install, 'current-version'), '2.0.0');
  const repaired = await prepare({}, { ...f, prompts: f.silent, discover: ({ home }) => discoverPi({ home, env: {} }) });
  assert.deepEqual(repaired.pi, { cliPath: join(next, 'dist', 'cli.js'), sdkPath: join(next, 'dist', 'index.js') });
  assert.deepEqual(loadConfig(f.path), repaired);
});
