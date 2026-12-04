import { spawn as spawnProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { LIMITS, OperationError, messageText, promptLabel, transcript, transcriptEntry } from './util.mjs';

const MAX_PROCESSES = 4;
const MAX_LINE = 8 * 1024 * 1024;
const TIMEOUT = 15000;
const roles = ['user', 'assistant', 'toolResult'];
const disconnected = () => new OperationError('Pi disconnected');

function sessionPath(cwd, file) {
  const path = resolve(cwd, file);
  try { return realpathSync(path); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return path;
  }
}

// Frame bytes before decoding so a partial line cannot grow past the cap.
function readLines(stream, receive, oversized) {
  let parts = [], size = 0;
  stream.on('data', chunk => {
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      size += end - start;
      if (size <= MAX_LINE) parts.push(chunk.subarray(start, end));
      else parts = [];
      if (newline < 0) break;
      if (size > MAX_LINE) oversized();
      else receive(Buffer.concat(parts, size).toString('utf8'));
      parts = []; size = 0; start = end + 1;
    }
  });
}

function worker(child, project, path, isOpen, onExit) {
  const state = { id: randomUUID(), projectId: project.id, name: 'New conversation', model: '', busy: false, status: 'starting',
    messages: [], live: '', dialogs: [], queued: [] };
  const pending = new Map(), dialogTimers = new Map();
  let stopping = false, failed = null, firstPrompt = '';
  const append = entry => { state.messages = [...state.messages, entry].slice(-LIMITS.messages); };
  function write(record) {
    return new Promise((resolve, reject) => {
      if (stopping) return reject(disconnected());
      child.stdin.write(`${JSON.stringify(record)}\n`, error => error ? reject(disconnected()) : resolve());
    });
  }
  function request(type) {
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const finish = (error, data) => {
        clearTimeout(timer); pending.delete(id);
        if (error) reject(error); else resolve(data);
      };
      const timer = setTimeout(() => finish(new OperationError('Pi timed out', 504)), TIMEOUT);
      pending.set(id, finish);
      write({ type, id }).catch(finish);
    });
  }
  async function refresh() {
    const info = await request('get_state');
    const m = info.model;
    state.model = m ? promptLabel(`${m.name || m.id}${m.reasoning ? ` · Thinking: ${info.thinkingLevel}` : ''}`) : '';
    if (info.sessionFile) {
      const next = sessionPath(project.cwd, info.sessionFile);
      if (path !== next) {
        if (isOpen(next)) {
          state.status = 'Stopped: this conversation is already open';
          stop();
          throw new OperationError(state.status);
        }
        state.messages = []; firstPrompt = '';
        path = next;
      }
    }
    try {
      const history = await request('get_messages');
      const messages = history.messages.filter(m => roles.includes(m?.role));
      state.messages = transcript(messages);
      firstPrompt = promptLabel(messageText(messages.find(m => m.role === 'user')));
    } catch (error) {
      if (error.status !== 504) throw error;
      // Oversized replies are dropped. Keep message_end events, including newer ones.
      if (!state.messages.some(m => m.text === 'Earlier history unavailable')) {
        append({ role: 'assistant', text: 'Earlier history unavailable' });
      }
    } finally {
      state.name = info.sessionName || firstPrompt || 'New conversation';
    }
  }
  function update() { refresh().catch(() => { if (!stopping) state.status = 'Could not read conversation'; }); }
  function dropDialog(id) {
    clearTimeout(dialogTimers.get(id)); dialogTimers.delete(id);
    state.dialogs = state.dialogs.filter(d => d.id !== id);
  }
  function receive(r) {
    if (stopping) return;
    switch (r.type) {
      case 'response':
        if (r.command === 'prompt') {
          state.status = r.success ? 'ready' : 'Pi rejected the prompt';
          update();
        } else pending.get(r.id)?.(r.success ? null : new OperationError('Pi rejected the request'), r.data);
        break;
      case 'agent_start': state.busy = true; break;
      // A failed reply waits for agent_end: Pi drops it from history when it retries.
      case 'agent_end':
        if (failed && !r.willRetry) append(failed);
        failed = null; break;
      case 'agent_settled': state.busy = false; state.live = ''; update(); break;
      case 'queue_update':
        state.queued = ['steer', 'followUp'].flatMap(mode => (r[mode === 'steer' ? 'steering' : mode] ?? [])
          .map(text => ({ mode, text })));
        break;
      case 'message_update':
        if (r.assistantMessageEvent?.type === 'text_delta') state.live = (state.live + r.assistantMessageEvent.delta).slice(-LIMITS.messageText);
        break;
      case 'message_end': {
        if (!roles.includes(r.message?.role)) break;
        const entry = transcriptEntry(r.message);
        if (r.message.role === 'assistant' && r.message.stopReason === 'error') failed = entry;
        else if (entry) append(entry);
        state.live = ''; break;
      }
      case 'extension_ui_request': {
        const { id, method, options, title, message, placeholder, prefill } = r;
        if (!['select', 'confirm', 'input', 'editor'].includes(method)) break;
        if (typeof id !== 'string' || (method === 'select' && !Array.isArray(options))) break;
        state.dialogs.push({ id, method, options, title, message, placeholder, prefill });
        if (Number.isFinite(r.timeout) && r.timeout > 0) {
           dialogTimers.set(id, setTimeout(() => dropDialog(id), Math.min(r.timeout, 2147483647)));
         }
        break;
      }
    }
  }
  function finish() {
    stopping = true;
    for (const fail of pending.values()) fail(disconnected());
    for (const timer of dialogTimers.values()) clearTimeout(timer);
  }
  function stop() {
    if (stopping) return;
    finish(); child.stdin.end();
    const timer = setTimeout(() => child.kill('SIGKILL'), 1000);
    timer.unref(); child.once('exit', () => clearTimeout(timer));
  }
  readLines(child.stdout, line => { try { receive(JSON.parse(line)); } catch { stop(); } },
    () => append({ role: 'assistant', text: 'Some Pi output was too large to show' }));
  child.stderr.resume();
  child.stdin.on('error', stop);
  child.once('error', () => { finish(); onExit(state.id); });
  child.once('exit', () => { finish(); onExit(state.id); });

  async function command(c) {
    if (c.action === 'stop') return stop();
    if (c.action === 'abort') { await request('clear_queue'); await request('abort'); return; }
    if (c.action === 'prompt') return write({ type: 'prompt', id: randomUUID(), message: c.text, streamingBehavior: c.mode });
    const dialog = state.dialogs.find(d => d.id === c.dialogId);
    if (!dialog) throw new OperationError('Dialog already answered or closed');
    const response = { type: 'extension_ui_response', id: dialog.id };
    if (c.cancelled) response.cancelled = true;
    else if (dialog.method === 'confirm' && typeof c.confirmed === 'boolean') response.confirmed = c.confirmed;
    else if (dialog.method !== 'confirm' && typeof c.value === 'string' &&
      (dialog.method !== 'select' || dialog.options.includes(c.value))) response.value = c.value;
    else throw new OperationError('Invalid answer');
    let timer;
    try {
      await Promise.race([write(response), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new OperationError('Pi timed out', 504)), TIMEOUT);
      })]);
      dropDialog(dialog.id);
    } finally { clearTimeout(timer); }
  }
  return { state, command, stop, refresh, get path() { return path; }, get stopping() { return stopping; } };
}

export function createSessions({ projects, cliPath, listSessions, listModels, spawn = spawnProcess }) {
  const workers = new Map(), archives = new Map(), catalogs = new Map();
  const isOpen = path => [...workers.values()].some(w => w.path === path);
  function project(id) {
    const found = projects.find(p => p.id === id);
    if (!found) throw new OperationError('Project unavailable');
    return found;
  }
  return {
    listProjects: () => projects.map(({ id, name }) => ({ id, name })),
    snapshots: () => [...workers.values()].filter(w => !w.stopping).map(w => w.state),
    async listArchives(projectId) {
      const cwd = project(projectId).cwd;
      const listed = await listSessions(cwd, AbortSignal.timeout(30000));
      const entries = Array.isArray(listed) ? listed : [];
      const previous = archives.get(projectId) ?? new Map();
      const paths = new Map();
      archives.set(projectId, paths);
      return entries.filter(e => e.cwd === cwd && e.path).map(e => {
        const archiveId = [...previous].find(([, path]) => path === e.path)?.[0] ?? randomUUID();
        paths.set(archiveId, e.path);
        return { archiveId, name: e.name || '', firstMessage: e.firstMessage || '', modified: e.modified };
      });
    },
    // The last listing per project is the only set a new conversation may choose from.
    async listModels(projectId) {
      const list = await listModels(project(projectId).cwd, AbortSignal.timeout(30000));
      catalogs.set(projectId, Array.isArray(list?.models) ? list.models : []);
      return list;
    },
    async start({ projectId, archiveId, provider, model, thinking }) {
      const target = project(projectId);
      const chosen = catalogs.get(projectId)?.find(m => m.provider === provider && m.id === model);
      const levelOk = chosen && (chosen.levels.length ? chosen.levels.includes(thinking) : thinking === undefined);
      if ((provider ?? model ?? thinking) !== undefined && !levelOk) throw new OperationError('Unknown model or thinking level', 400);
      if (workers.size >= MAX_PROCESSES) throw new OperationError('Session limit reached');
      const file = archives.get(projectId)?.get(archiveId);
      if (archiveId && !file) throw new OperationError('Unknown previous conversation');
      const path = file && sessionPath(target.cwd, file);
      if (path && isOpen(path)) throw new OperationError('Session already running');
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PI_SESSION_')));
      const args = [cliPath, '--mode', 'rpc', ...(path ? ['--session', path] : []),
        ...(chosen ? ['--provider', chosen.provider, '--model', chosen.id, ...(thinking ? ['--thinking', thinking] : [])] : [])];
      const child = spawn(process.execPath, args, { cwd: target.cwd, env, stdio: 'pipe' });
      const w = worker(child, target, path, isOpen, id => workers.delete(id));
      workers.set(w.state.id, w);
      try { await w.refresh(); } catch (error) { w.stop(); throw error; }
      w.state.status = 'ready';
      return { sessionId: w.state.id };
    },
    command(c) {
      const w = workers.get(c.sessionId);
      if (!w || w.stopping) throw new OperationError('Unknown session');
      return w.command(c);
    },
    close() { for (const w of workers.values()) w.stop(); },
  };
}
