import { spawn as spawnProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { realpathSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { LIMITS, OperationError, messageText } from './util.mjs';

const ROLES = ['user', 'assistant', 'toolResult'];
const DIALOGS = ['select', 'confirm', 'input', 'editor'];
const PASSIVE_UI = ['notify', 'setStatus', 'setWidget', 'setTitle', 'set_editor_text'];
const unknown = message => new OperationError(message, { unknown: true });

// Sessions started from the browser. Each one is a Pi process in RPC mode, spawned with
// the normal CLI so the user's providers, extensions and project trust all apply.
export function createSessions({ projects, check = () => {}, cliPath, listSessions, isAttached = () => false,
  spawn = spawnProcess, maxProcesses = 4, timeoutMs = 15000, maxRecordBytes = 8 * 1024 * 1024 }) {
  if (!isAbsolute(cliPath) || typeof listSessions !== 'function' ||
      !Number.isInteger(maxProcesses) || maxProcesses < 1 || maxProcesses > 32) throw new Error('Invalid session settings');
  const byId = new Map(projects.map(project => [project.id, project]));
  const workers = new Map(), archives = new Map(), processes = new Set();
  const generation = randomUUID();
  let closed = false;

  const snapshots = () => [...workers.values()].filter(w => !w.stopping).map(w => structuredClone(w.state));
  const project = id => {
    const found = byId.get(id);
    if (!found) throw new OperationError('Project unavailable');
    try { check(found); } catch { throw new OperationError('Project unavailable'); }
    return found;
  };

  function launch(target, path) {
    project(target.id); // Archive lookup is asynchronous; check again right before spawn.
    if (closed) throw new OperationError('Service is stopping');
    if (processes.size >= maxProcesses) throw new OperationError('Session limit reached');
    if (path && [...workers.values()].some(w => w.path === path)) throw new OperationError('Session already running');
    const id = randomUUID(), epoch = randomUUID();
    const args = [cliPath, '--mode', 'rpc', ...(path ? ['--session', path] : [])];
    const env = { ...process.env };
    delete env.PI_SESSION_ID;
    delete env.PI_SESSION_FILE;
    const child = spawn(process.execPath, args, { cwd: target.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    processes.add(child);
    const w = {
      path, pending: new Map(), dialogs: new Map(), stopping: false,
      state: { id, epoch, kind: 'started', projectId: target.id, name: target.name, cwd: target.cwd,
        busy: false, waiting: false, status: 'starting', messages: [], live: '', dialogs: [] },
    };
    workers.set(id, w);
    child.once('exit', () => { processes.delete(child); workers.delete(id); });
    child.once('error', () => { if (!child.pid) { processes.delete(child); workers.delete(id); } });

    let ended = false, buffer = '';
    const decoder = new StringDecoder('utf8');
    function finish() {
      if (ended) return;
      ended = true;
      for (const pending of w.pending.values()) { clearTimeout(pending.timer); pending.reject(unknown('Pi disconnected; outcome unknown')); }
      w.pending.clear(); w.dialogs.clear(); w.stopping = true;
    }
    function write(record, done) {
      if (ended || child.stdin.destroyed || child.stdin.writableLength > 1024 * 1024) throw unknown('Pi unavailable; outcome unknown');
      child.stdin.write(`${JSON.stringify(record)}\n`, done);
    }
    w.request = record => new Promise((resolve, reject) => {
      const requestId = randomUUID();
      const timer = setTimeout(() => { w.pending.delete(requestId); reject(unknown('Pi timed out; outcome unknown')); }, timeoutMs);
      w.pending.set(requestId, { resolve, reject, timer });
      try { write({ ...record, id: requestId }); } catch (error) { clearTimeout(timer); w.pending.delete(requestId); reject(error); }
    });
    w.respond = response => write({ type: 'extension_ui_response', ...response });

    function receive(record) {
      if (record.type === 'response') {
        const pending = w.pending.get(record.id);
        if (!pending) return;
        clearTimeout(pending.timer); w.pending.delete(record.id);
        if (record.success) pending.resolve(record.data);
        else pending.reject(new OperationError('Pi rejected the request'));
      } else if (record.type === 'extension_ui_request') {
        if (DIALOGS.includes(record.method) && typeof record.id === 'string' && record.id && record.id.length <= 200 && w.dialogs.size < 16) {
          w.dialogs.set(record.id, {
            id: record.id, method: record.method,
            title: String(record.title ?? '').slice(0, 2000), message: String(record.message ?? '').slice(0, LIMITS.messageText),
            prefill: String(record.prefill ?? '').slice(0, LIMITS.dialogValue),
            options: Array.isArray(record.options) ? record.options.slice(0, 100).map(v => String(v).slice(0, 2000)) : [],
          });
          if (Number.isFinite(record.timeout) && record.timeout >= 0) {
            setTimeout(() => { w.dialogs.delete(record.id); syncDialogs(w); }, Math.min(record.timeout, 2147483647)).unref?.();
          }
          syncDialogs(w);
        } else if (!PASSIVE_UI.includes(record.method)) {
          // Custom terminal UI has no browser form. Cancel it visibly instead of hanging.
          w.state.status = 'blocked: unsupported dialog was cancelled';
          if (typeof record.id === 'string') w.respond({ id: record.id, cancelled: true });
        }
      } else if (record.type === 'agent_start') {
        w.state.busy = true;
      } else if (record.type === 'agent_settled') {
        w.state.busy = false; w.state.live = ''; w.dialogs.clear(); syncDialogs(w);
      } else if (record.type === 'message_update' && record.assistantMessageEvent?.type === 'text_delta') {
        w.state.live = (w.state.live + String(record.assistantMessageEvent.delta)).slice(-LIMITS.messageText);
      } else if (record.type === 'message_end' && ROLES.includes(record.message?.role)) {
        w.state.messages = [...w.state.messages, { role: record.message.role, text: messageText(record.message) }].slice(-LIMITS.messages);
        w.state.live = '';
      }
    }

    child.stdout.on('data', chunk => {
      try {
        buffer += decoder.write(chunk);
        let newline;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (Buffer.byteLength(line) > maxRecordBytes) throw new Error('Oversized record');
          receive(JSON.parse(line));
        }
        if (Buffer.byteLength(buffer) > maxRecordBytes) throw new Error('Oversized record');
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

    return w.request({ type: 'get_state' }).then(async state => {
      if (ended) throw unknown('Pi disconnected; outcome unknown');
      w.path = state?.sessionFile ?? path;
      const history = await w.request({ type: 'get_messages' });
      w.state.messages = (history?.messages ?? []).filter(m => ROLES.includes(m?.role)).slice(-LIMITS.messages)
        .map(m => ({ role: m.role, text: messageText(m) }));
      w.state.name = String(state?.sessionName ?? target.name).slice(0, LIMITS.name);
      w.state.status = 'ready';
      return { sessionId: id, epoch };
    }).catch(error => { w.stop(); throw error; });
  }

  return {
    generation,
    listProjects: () => [...byId.values()].map(({ id, name }) => ({ id, name })),
    snapshots,
    has: id => workers.has(id),

    async listArchives(projectId) {
      const target = project(projectId);
      const result = [];
      for (const entry of (await listSessions(target.cwd)).slice(0, 500)) {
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
      const listed = await listSessions(target.cwd);
      const entry = listed.find(e => e?.path && realpathSync(e.path) === archive.path && e.cwd && realpathSync(e.cwd) === target.cwd);
      if (!entry) throw new OperationError('Previous conversation no longer exists');
      if (isAttached(entry.id)) throw new OperationError('Session already running');
      return launch(target, archive.path);
    },

    async command(command) {
      const w = workers.get(command.sessionId);
      if (!w || w.stopping || w.state.epoch !== command.epoch) throw new OperationError('Stale target');
      switch (command.action) {
        case 'prompt':
          await w.request({ type: 'prompt', message: command.text, streamingBehavior: command.mode });
          return {};
        case 'abort':
          await Promise.all([w.request({ type: 'clear_queue' }), w.request({ type: 'abort' })]);
          return {};
        case 'stop':
          w.stop();
          return {};
        case 'rename':
          await w.request({ type: 'set_session_name', name: command.name });
          w.state.name = command.name;
          return {};
        case 'answer': {
          const dialog = w.dialogs.get(command.dialogId);
          if (!dialog) throw new OperationError('Dialog already answered or closed');
          const response = { id: dialog.id };
          if (command.cancelled === true) response.cancelled = true;
          else if (dialog.method === 'confirm' && typeof command.confirmed === 'boolean') response.confirmed = command.confirmed;
          else if (dialog.method !== 'confirm' && typeof command.value === 'string' &&
                   (dialog.method !== 'select' || dialog.options.includes(command.value))) response.value = command.value;
          else throw new OperationError('Invalid answer');
          // Claim the dialog before writing, so a second browser cannot answer it too.
          w.dialogs.delete(dialog.id); syncDialogs(w);
          w.respond(response);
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
  w.state.dialogs = [...w.dialogs.values()];
  w.state.waiting = w.dialogs.size > 0;
}
