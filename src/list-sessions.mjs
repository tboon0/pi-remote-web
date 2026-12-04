import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { OperationError } from './util.mjs';

const HELPER = fileURLToPath(new URL('./list-child.mjs', import.meta.url));
const WHAT = { sessions: 'previous conversations', models: 'models' };

// Pi's session listing reads the text of every session in a project, and its model listing
// loads the user's extensions. Each runs in a child process with its own heap limit, is
// killed at the deadline, and sends back only metadata, so a project cannot exhaust the service.
export function listInChild(mode, sdkPath, cwd, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--max-old-space-size=256', HELPER, sdkPath, cwd, mode],
      { cwd, stdio: ['ignore', 'pipe', 'ignore'] });
    let output = '', done = false;
    const finish = (error, value) => {
      if (done) return;
      done = true;
      signal?.removeEventListener('abort', timeout);
      if (child.exitCode === null) child.kill('SIGKILL');
      error ? reject(new OperationError(error)) : resolve(value);
    };
    const failed = () => finish(`Could not read ${WHAT[mode]}`);
    const timeout = () => finish(`Reading ${WHAT[mode]} took too long`);
    if (signal?.aborted) return timeout();
    signal?.addEventListener('abort', timeout, { once: true });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => { output += chunk; });
    child.on('error', failed);
    child.on('close', code => {
      if (code !== 0) return failed();
      try { finish(null, JSON.parse(output.slice(output.lastIndexOf('\n') + 1))); } catch { failed(); }
    });
  });
}
