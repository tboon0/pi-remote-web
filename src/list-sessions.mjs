import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { OperationError } from './util.mjs';

const HELPER = fileURLToPath(new URL('./list-child.mjs', import.meta.url));

// Pi's session listing reads the text of every session in a project. It runs in a child
// process with its own heap limit, is killed at the deadline, and sends back only the
// newest 500 entries' metadata, so a large project cannot exhaust the service.
export function listSessionsInChild(sdkPath, cwd, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--max-old-space-size=256', HELPER, sdkPath, cwd],
      { cwd, stdio: ['ignore', 'pipe', 'ignore'] });
    let output = '', done = false;
    const finish = (error, value) => {
      if (done) return;
      done = true;
      signal?.removeEventListener('abort', timeout);
      if (child.exitCode === null) child.kill('SIGKILL');
      error ? reject(new OperationError(error)) : resolve(value);
    };
    const timeout = () => finish('Reading previous conversations took too long');
    if (signal?.aborted) return timeout();
    signal?.addEventListener('abort', timeout, { once: true });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => { output += chunk; });
    child.on('error', () => finish('Could not read previous conversations'));
    child.on('close', code => {
      if (code !== 0) return finish('Could not read previous conversations');
      try {
        const list = JSON.parse(output);
        finish(null, Array.isArray(list) ? list : []);
      } catch { finish('Could not read previous conversations'); }
    });
  });
}
