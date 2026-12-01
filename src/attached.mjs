import { timingSafeEqual } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import { LIMITS, OperationError, isObject, isText, isUuid } from './util.mjs';

const ROLES = ['user', 'assistant', 'toolResult'];
const sameSecret = (a, b) => typeof a === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) &&
  timingSafeEqual(Buffer.from(a), Buffer.from(b));

// A state snapshot from the extension. The server replaces, never appends, its copy.
export function validateState(s) {
  if (!isObject(s) || !isText(s.id, LIMITS.name) || !s.id || !isUuid(s.epoch) || !isText(s.name, 500) ||
      !isText(s.cwd, 2000) || typeof s.busy !== 'boolean' || typeof s.waiting !== 'boolean' ||
      !isText(s.live, LIMITS.messageText) || !Array.isArray(s.messages) || s.messages.length > LIMITS.messages ||
      !s.messages.every(m => isObject(m) && ROLES.includes(m.role) && isText(m.text, LIMITS.messageText))) return null;
  return { id: s.id, epoch: s.epoch, kind: 'attached', name: s.name, cwd: s.cwd, busy: s.busy, waiting: s.waiting,
    messages: s.messages.map(({ role, text }) => ({ role, text })), live: s.live, dialogs: [] };
}

// Terminal sessions that ran `/remote-web attach`. The extension connects out to this
// hub over loopback with the agent token; the browser never sees that token.
export function createAttachedHub({ agentToken, allowedHosts, commandTimeoutMs = 15000 }) {
  const sessions = new Map(), inflight = new Map();
  const wss = new WebSocketServer({ noServer: true, maxPayload: 6 * 1024 * 1024, perMessageDeflate: false });

  function upgrade(req, socket, head) {
    if (req.url !== '/agent' || req.headers.origin !== undefined || !allowedHosts().includes(req.headers.host) ||
        !sameSecret(req.headers.authorization, `Bearer ${agentToken}`) || wss.clients.size >= 32) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws));
  }

  wss.on('connection', ws => {
    let identity, alive = true, frames = 0, window = Date.now();
    const initial = setTimeout(() => { if (!identity) ws.terminate(); }, 10000);
    const heartbeat = setInterval(() => { if (!alive) return ws.terminate(); alive = false; ws.ping(); }, 30000);
    ws.on('error', () => {});
    ws.on('pong', () => { alive = true; });
    ws.on('message', (data, binary) => {
      if (Date.now() - window >= 1000) { window = Date.now(); frames = 0; }
      if (binary || ++frames > 100) return ws.close(1008, 'Invalid frame');
      let message;
      try { message = JSON.parse(data.toString()); } catch { return ws.close(1008, 'Invalid JSON'); }
      if (message?.type === 'state') {
        const state = validateState(message.session);
        if (!state || (identity && (identity.id !== state.id || identity.epoch !== state.epoch)) ||
            (sessions.has(state.id) && sessions.get(state.id).ws !== ws)) return ws.close(1008, 'Invalid session identity or state');
        identity = { id: state.id, epoch: state.epoch };
        clearTimeout(initial);
        sessions.set(state.id, { state, ws });
      } else if (message?.type === 'result' && identity && isUuid(message.id) && typeof message.ok === 'boolean' &&
                 (message.error === undefined || isText(message.error, 2000))) {
        const operation = inflight.get(message.id);
        if (operation?.ws !== ws) return;
        if (message.ok) operation.settle(null, {});
        else operation.settle(new OperationError(message.error || 'Pi rejected the command', { unknown: message.unknown === true }));
      } else ws.close(1008, 'Invalid message');
    });
    ws.on('close', () => {
      clearTimeout(initial); clearInterval(heartbeat);
      if (identity && sessions.get(identity.id)?.ws === ws) sessions.delete(identity.id);
      for (const operation of inflight.values()) {
        if (operation.ws === ws) operation.settle(new OperationError('Terminal session disconnected; outcome unknown', { unknown: true }));
      }
    });
  });

  // Sends one command to its owning extension. The caller's ledger handles retries.
  function send(command) {
    const target = sessions.get(command.sessionId);
    if (!target || target.state.epoch !== command.epoch) return Promise.reject(new OperationError('Stale target'));
    if (target.ws.readyState !== WebSocket.OPEN || target.ws.bufferedAmount > 1024 * 1024) {
      return Promise.reject(new OperationError('Terminal session unavailable'));
    }
    return new Promise((resolve, reject) => {
      const operation = { ws: target.ws };
      operation.settle = (error, value) => {
        if (operation.done) return;
        operation.done = true;
        clearTimeout(operation.timer);
        inflight.delete(command.id);
        error ? reject(error) : resolve(value);
      };
      operation.timer = setTimeout(() => operation.settle(new OperationError('Terminal session timed out; outcome unknown', { unknown: true })), commandTimeoutMs);
      inflight.set(command.id, operation);
      target.ws.send(JSON.stringify({ type: 'command', ...command }), error => {
        if (error) operation.settle(new OperationError('Terminal session disconnected; outcome unknown', { unknown: true }));
      });
    });
  }

  return {
    upgrade,
    send,
    has: id => sessions.has(id),
    snapshots: () => [...sessions.values()].map(({ state }) => structuredClone(state)),
    async close() {
      for (const operation of inflight.values()) operation.settle(new OperationError('Service stopped; outcome unknown', { unknown: true }));
      for (const ws of wss.clients) ws.terminate();
      await new Promise(resolve => wss.close(resolve));
      sessions.clear();
    },
  };
}
