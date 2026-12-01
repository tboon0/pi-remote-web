import { hashCredentials } from '../src/config.mjs';

export const PASSWORD = 'a private password';
const credentials = hashCredentials('owner', PASSWORD);

export function testConfig(extra = {}) {
  return {
    port: 8787, credentials, agentToken: 'a'.repeat(43), root: '/tmp',
    pi: { cliPath: '/pi/dist/cli.js', sdkPath: '/pi/dist/index.js' }, maxProcesses: 4, ...extra,
  };
}

export const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function until(fn) {
  for (let n = 0; n < 100; n++) {
    const value = await fn();
    if (value) return value;
    await pause(20);
  }
  throw new Error('Timed out waiting for test state');
}
