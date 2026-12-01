import { spawn as spawnProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { realpathSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { LIMITS, OperationError, isText, messageText } from './util.mjs';

const ROLES = ['user', 'assistant', 'toolResult'];
const DIALOGS = ['select', 'confirm', 'input', 'editor'];
const PASSIVE_UI = ['notify', 'setStatus', 'setWidget', 'setTitle', 'set_editor_text'];
const MAX_DIALOGS = 16;
const MAX_SCANS = 2; // Listing previous conversations reads every session file of a project.
const unknown = message => new OperationError(message, { unknown: true });
const tooLarge = () => new OperationError('Pi response too large; outcome unknown', { unknown: true, code: 'tooLarge' });
// Pi writes `type` and `id` first in a UI request, then the method, so an oversized
// dialog can still be identified and cancelled from its first bytes.
const UI_REQUEST_START = /^\{"type":"extension_ui_request","id":"([^"\\]{1,200})","method":"([a-z_A-Z]+)"/;

// A dialog the browser can show exactly as Pi sent it, or null. Nothing is shortened:
// a shortened option or prefill would send Pi different text from what it asked about.
function dialogFrom(record) {
  const { id, method } = record;
  const title = record.title ?? '', message = record.message ?? '', prefill = record.prefill ?? '';
  const placeholder = record.placeholder ?? '';
  const options = method === 'select' ? record.options : [];
  if (!isText(id, 200) || !id || !isText(title, 2000) || !isText(message, LIMITS.messageText) ||
      !isText(prefill, LIMITS.dialogValue) || !isText(placeholder, 2000) || !Array.isArray(options) || options.length > 100 ||
      (method === 'select' && !options.length) || !options.every(option => isText(option, 2000))) return null;
  return { id, method, title, message, prefill, placeholder, options: [...options] };
}

// Sessions started from the browser. Each one is a Pi process in RPC mode, spawned with
// the normal CLI so the user's providers, extensions and project trust all apply.
export function createSessions({ projects, check = () => {}, cliPath, listSessions, isAttached = () => false,
  spawn = spawnProcess, maxProcesses = 4, timeoutMs = 15000, maxRecordBytes = 8 * 1024 * 1024 }) {
  if (!isAbsolute(cliPath) || typeof listSessions !== 'function' ||
      !Number.isInteger(maxProcesses) || maxProcesses < 1 || maxProcesses > 32) throw new Error('Invalid session settings');
  const byId = new Map(projects.map(project => [project.id, project]));
  const workers = new Map(), archives = new Map(), processes = new Set(), listings = new Map();
  const generation = randomUUID();
  let closed = false, scans = 0;

  const snapshots = () => [...workers.values()].filter(w => !w.stopping).map(w => structuredClone(w.state));
  const project = id => {
    const found = byId.get(id);
    if (!found) throw new OperationError('Project unavailable');
    try { check(found); } catch { throw new OperationError('Project unavailable'); }
    return found;
  };

  // At most MAX_SCANS listings run at once, each with a time limit.
  async function scan(cwd) {
    if (scans >= MAX_SCANS) throw new OperationError('Busy reading previous conversations; try again');
    scans++;
    try { return await listSessions(cwd, AbortSignal.timeout(30000)); } finally { scans--; }
  }

  function launch(target, path) {
    project(target.id); // Archive lookup is asynchronous; check again right before spawn.
    if (closed) throw new OperationError('Service is stopping');
    if (processes.size >= maxProcesses) throw new OperationError('Session limit reached');
    if (path && [...workers.values()].some(w => w.path === path)) throw new OperationError('Session already running');
    const id = randomUUID();
    const args = [cliPath, '--mode', 'rpc', ...(path ? ['--session', path] : [])];
    const env = { ...process.env };
    delete env.PI_SESSION_ID;
    delete env.PI_SESSION_FILE;
    const child = spawn(process.execPath, args, { cwd: target.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    processes.add(child);
    const w = {
      path, piSessionId: undefined, identityUnknown: false, pending: new Map(), dialogs: new Map(), dialogWaiters: new Set(), stopping: false,
      state: { id, epoch: randomUUID(), kind: 'started', projectId: target.id, name: target.name, cwd: target.cwd,
        busy: false, waiting: false, status: 'starting', messages: [], live: '', dialogs: [] },
    };
    workers.set(id, w);
    child.once('exit', () => { processes.delete(child); workers.delete(id); });
    child.once('error', () => { if (!child.pid) { processes.delete(child); workers.delete(id); } });

    let ended = false;
    function finish() {
      if (ended) return;
      ended = true;
      for (const pending of w.pending.values()) { clearTimeout(pending.timer); pending.reject(unknown('Pi disconnected; outcome unknown')); }
      w.pending.clear(); clearDialogs(w); w.stopping = true;
    }
    // Resolves once the record is handed to the pipe. A failure before that means Pi
    // never got it; a failure after it leaves the outcome unknown.
    function write(record) {
      return new Promise((resolve, reject) => {
        if (ended || child.stdin.destroyed) throw new OperationError('Pi is not running');
        if (child.stdin.writableLength > 1024 * 1024) throw new OperationError('Pi is not reading input; try again later');
        const timer = setTimeout(() => reject(unknown('Pi timed out; outcome unknown')), timeoutMs);
        child.stdin.write(`${JSON.stringify(record)}\n`, error => {
          clearTimeout(timer);
          if (error) reject(unknown('Pi disconnected; outcome unknown')); else resolve();
        });
      });
    }
    w.request = record => new Promise((resolve, reject) => {
      const requestId = randomUUID();
      const timer = setTimeout(() => { w.pending.delete(requestId); reject(unknown('Pi timed out; outcome unknown')); }, timeoutMs);
      w.pending.set(requestId, { resolve, reject, timer });
      write({ ...record, id: requestId }).catch(error => { clearTimeout(timer); w.pending.delete(requestId); reject(error); });
    });
    w.respond = response => write({ type: 'extension_ui_response', ...response });

    // Shows a note in place of output that could not be shown.
    function note(text) {
      w.state.messages = [...w.state.messages, { role: 'assistant', text }].slice(-LIMITS.messages);
    }

    async function readHistory() {
      try {
        const history = await w.request({ type: 'get_messages' });
        return (history?.messages ?? []).filter(m => ROLES.includes(m?.role)).slice(-LIMITS.messages)
          .map(m => ({ role: m.role, text: messageText(m) }));
      } catch (error) {
        if (error?.code !== 'tooLarge') throw error;
        return [{ role: 'assistant', text: '[Earlier messages are too large to show here]' }];
      }
    }

    // Reads which Pi session this process holds. An extension command run by a prompt
    // can switch the process to another session; then the old epoch is retired, so a
    // request aimed at the old conversation cannot reach the new one. Commands wait for
    // a running check (see `command`), and the new epoch, history and name appear together.
    async function sync() {
      const state = await w.request({ type: 'get_state' });
      if (ended) throw unknown('Pi disconnected; outcome unknown');
      const piSessionId = state?.sessionId ?? null;
      const switched = w.piSessionId !== undefined && piSessionId !== w.piSessionId;
      const messages = switched || w.piSessionId === undefined ? await readHistory() : w.state.messages;
      w.piSessionId = piSessionId;
      w.path = state?.sessionFile ?? w.path;
      if (switched) { w.state.epoch = randomUUID(); clearDialogs(w); }
      w.state.messages = messages;
      w.state.name = String(state?.sessionName ?? target.name).slice(0, LIMITS.name);
      w.identityUnknown = false;
    }
    w.resync = () => {
      if (w.syncing) { w.syncAgain = true; return; }
      w.syncing = sync().catch(() => {
        // Fail closed: until a later check succeeds, only stop and abort are accepted.
        w.identityUnknown = true;
      }).finally(() => {
        w.syncing = undefined;
        if (w.syncAgain && !ended) { w.syncAgain = false; w.resync(); }
      });
    };

    // No browser form can show it faithfully. Cancel it visibly instead of hanging.
    function cancel(id, status) {
      w.state.status = `blocked: ${status}`;
      if (isText(id, 200) && id) w.respond({ id, cancelled: true }).catch(() => {});
    }

    function dialog(record) {
      const found = DIALOGS.includes(record.method) ? dialogFrom(record) : null;
      if (!found || w.dialogs.size >= MAX_DIALOGS) {
        cancel(record.id, found ? 'too many open dialogs; one was cancelled'
          : DIALOGS.includes(record.method) ? 'a dialog was too large to show and was cancelled'
            : 'unsupported dialog was cancelled');
        return;
      }
      const entry = { dialog: found };
      if (Number.isFinite(record.timeout) && record.timeout >= 0) {
        entry.timer = setTimeout(() => { entry.expired = true; dropDialog(w, found.id); }, Math.min(record.timeout, 2147483647));
        entry.timer.unref?.();
      }
      w.dialogs.set(found.id, entry);
      syncDialogs(w);
      for (const resolve of w.dialogWaiters) resolve();
      w.dialogWaiters.clear();
    }

    function receive(record) {
      if (record.type === 'response') {
        const pending = w.pending.get(record.id);
        if (!pending) return;
        clearTimeout(pending.timer); w.pending.delete(record.id);
        if (record.success) pending.resolve(record.data);
        else pending.reject(new OperationError('Pi rejected the request'));
      } else if (record.type === 'extension_ui_request') {
        if (!PASSIVE_UI.includes(record.method)) dialog(record);
      } else if (record.type === 'agent_start') {
        w.state.busy = true;
      } else if (record.type === 'agent_settled') {
        w.state.busy = false; w.state.live = ''; clearDialogs(w); w.resync();
      } else if (record.type === 'message_update' && record.assistantMessageEvent?.type === 'text_delta') {
        w.state.live = (w.state.live + String(record.assistantMessageEvent.delta)).slice(-LIMITS.messageText);
      } else if (record.type === 'message_end' && ROLES.includes(record.message?.role)) {
        w.state.messages = [...w.state.messages, { role: record.message.role, text: messageText(record.message) }].slice(-LIMITS.messages);
        w.state.live = '';
      }
    }

    // A record over the size limit is dropped unread. Pi writes `id` first in each
    // response, so a reply to one of this worker's requests is still matched and failed.
    function oversized(prefix) {
      for (const [requestId, pending] of w.pending) {
        if (!prefix.includes(`"id":"${requestId}"`)) continue;
        clearTimeout(pending.timer); w.pending.delete(requestId);
        pending.reject(tooLarge());
        return;
      }
      const ui = UI_REQUEST_START.exec(prefix);
      if (ui) {
        if (!PASSIVE_UI.includes(ui[2])) cancel(ui[1], 'a dialog was too large to show and was cancelled');
        return;
      }
      note('[Some Pi output was too large to show here]');
    }

    const decoder = new StringDecoder('utf8');
    let buffer = '', bytes = 0, skipped = null;
    child.stdout.on('data', chunk => {
      try {
        let text = decoder.write(chunk);
        while (text) {
          const newline = text.indexOf('\n');
          const piece = newline < 0 ? text : text.slice(0, newline);
          text = newline < 0 ? '' : text.slice(newline + 1);
          if (skipped !== null) {
            if (skipped.length < 4096) skipped += piece.slice(0, 4096 - skipped.length);
          } else {
            buffer += piece;
            bytes += Buffer.byteLength(piece);
            if (bytes > maxRecordBytes) { skipped = buffer.slice(0, 4096); buffer = ''; bytes = 0; }
          }
          if (newline < 0) break;
          if (skipped !== null) { const prefix = skipped; skipped = null; oversized(prefix); continue; }
          const line = buffer;
          buffer = ''; bytes = 0;
          receive(JSON.parse(line));
        }
      } catch { w.stop(); }
    });
    child.stderr.on('data', () => {}); // Drain without keeping or logging possible secrets.
    child.stdin.on('error', () => w.stop());
    child.on('error', () => w.stop());
    child.on('exit', finish);
    w.stop = () => {
      if (w.stopping) return;
      finish();
      child.stdin.end();
      const timer = setTimeout(() => child.kill('SIGKILL'), 1000);
      timer.unref?.();
      child.once('exit', () => clearTimeout(timer));
    };

    return sync().then(() => {
      w.state.status = 'ready';
      return { sessionId: id, epoch: w.state.epoch };
    }).catch(error => { w.stop(); throw error; });
  }

  return {
    generation,
    listProjects: () => [...byId.values()].map(({ id, name }) => ({ id, name })),
    snapshots,
    has: id => workers.has(id),

    // Concurrent requests for one project share a single listing.
    async listArchives(projectId) {
      const target = project(projectId);
      let listing = listings.get(target.cwd);
      if (!listing) {
        listing = scan(target.cwd).finally(() => listings.delete(target.cwd));
        listings.set(target.cwd, listing);
      }
      const result = [];
      for (const entry of (await listing).slice(0, 500)) {
        try {
          if (!entry?.cwd || realpathSync(entry.cwd) !== target.cwd || !isAbsolute(entry.path)) continue;
          const path = realpathSync(entry.path);
          let archiveId = [...archives].find(([, a]) => a.projectId === projectId && a.path === path)?.[0];
          if (!archiveId) {
            if (archives.size >= 5000) break;
            archiveId = randomUUID();
            archives.set(archiveId, { projectId, path });
          }
          result.push({ archiveId, name: String(entry.name || 'Untitled session').slice(0, LIMITS.name), modified: entry.modified });
        } catch { /* Skip entries whose files moved. */ }
      }
      return result;
    },

    async start({ generation: supplied, projectId, archiveId }) {
      if (supplied !== generation) throw new OperationError('Service restarted; reload the page');
      const target = project(projectId);
      if (archiveId === undefined) return launch(target);
      const archive = archives.get(archiveId);
      if (!archive || archive.projectId !== projectId) throw new OperationError('Unknown previous conversation');
      const listed = await scan(target.cwd); // A fresh listing, never a shared one: it decides what Pi opens.
      const entry = listed.find(e => e?.path && realpathSync(e.path) === archive.path && e.cwd && realpathSync(e.cwd) === target.cwd);
      if (!entry) throw new OperationError('Previous conversation no longer exists');
      if (isAttached(entry.id) || [...workers.values()].some(w => w.piSessionId === entry.id)) {
        throw new OperationError('Session already running');
      }
      return launch(target, archive.path);
    },

    async command(command) {
      const safe = command.action === 'stop' || command.action === 'abort'; // They never reach the wrong conversation's history.
      while (!safe && workers.get(command.sessionId)?.syncing) await workers.get(command.sessionId).syncing;
      const w = workers.get(command.sessionId);
      if (!w || w.stopping || w.state.epoch !== command.epoch) throw new OperationError('Stale target');
      if (!safe && w.identityUnknown) throw new OperationError('Pi did not confirm which conversation is open; close it and resume');
      switch (command.action) {
        case 'prompt':
          // Pi acknowledges a slash command only once it finishes. A dialog opened meanwhile
          // shows Pi has the prompt, so it counts as submitted and the user can answer it.
          await new Promise((resolve, reject) => {
            w.dialogWaiters.add(resolve);
            w.request({ type: 'prompt', message: command.text, streamingBehavior: command.mode })
              .then(resolve, reject)
              .finally(() => { w.dialogWaiters.delete(resolve); w.resync(); }); // A slash command can switch the session.
          });
          return {};
        case 'abort': {
          const results = await Promise.allSettled([w.request({ type: 'clear_queue' }), w.request({ type: 'abort' })]);
          const failed = results.filter(result => result.status === 'rejected').map(result => result.reason);
          if (!failed.length) return {};
          if (failed.length === results.length && failed.every(error => error instanceof OperationError && !error.unknown)) throw failed[0];
          throw unknown('Stop may be only partly applied; outcome unknown');
        }
        case 'stop':
          w.stop();
          return {};
        case 'rename':
          await w.request({ type: 'set_session_name', name: command.name });
          w.state.name = command.name;
          return {};
        case 'answer': {
          const entry = w.dialogs.get(command.dialogId), dialog = entry?.dialog;
          if (!dialog) throw new OperationError('Dialog already answered or closed');
          const response = { id: dialog.id };
          if (command.cancelled === true) response.cancelled = true;
          else if (dialog.method === 'confirm' && typeof command.confirmed === 'boolean') response.confirmed = command.confirmed;
          else if (dialog.method !== 'confirm' && typeof command.value === 'string' &&
                   (dialog.method !== 'select' || dialog.options.includes(command.value))) response.value = command.value;
          else throw new OperationError('Invalid answer');
          // Claim the dialog before writing, so a second browser cannot answer it too. If Pi
          // surely never got the answer, the dialog comes back so the user can try again.
          w.dialogs.delete(dialog.id); syncDialogs(w);
          try {
            await w.respond(response);
          } catch (error) {
            if (!error.unknown && !entry.expired && !w.stopping && !w.dialogs.has(dialog.id)) {
              w.dialogs.set(dialog.id, entry); syncDialogs(w);
            } else clearTimeout(entry.timer);
            throw error;
          }
          clearTimeout(entry.timer);
          return {};
        }
        default:
          throw new OperationError('Invalid command');
      }
    },

    close() {
      closed = true;
      for (const w of workers.values()) w.stop();
      archives.clear();
    },
  };
}

function syncDialogs(w) {
  w.state.dialogs = [...w.dialogs.values()].map(entry => entry.dialog);
  w.state.waiting = w.dialogs.size > 0;
}

function dropDialog(w, id) {
  const entry = w.dialogs.get(id);
  if (!entry) return;
  clearTimeout(entry.timer);
  w.dialogs.delete(id);
  syncDialogs(w);
}

function clearDialogs(w) {
  for (const entry of w.dialogs.values()) clearTimeout(entry.timer);
  w.dialogs.clear();
  syncDialogs(w);
}
