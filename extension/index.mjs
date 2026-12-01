import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import WebSocket from 'ws';
import { CHALLENGE_HEADER, NONCE_HEADER, PROOF_HEADER, isNonce, newNonce, proof, sameProof } from '../src/agent-auth.mjs';
import { ATTACHED_ACTIONS, validateCommand } from '../src/commands.mjs';
import { loadConfig } from '../src/config.mjs';
import { Ledger } from '../src/ledger.mjs';
import { LIMITS, OperationError, messageText } from '../src/util.mjs';

const STATUS_KEY = 'pi-remote-web';
const USAGE = 'Usage: /remote-web attach | detach | status';

// Shares this terminal session with the local pi-remote-web service, only after an
// explicit `/remote-web attach`. Loading the extension alone shares nothing.
export default function remoteWeb(pi) {
  let attachment, context, live = '', waiting = false, publishTimer;

  function publish() {
    const socket = attachment?.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN || !context) return;
    if (socket.bufferedAmount > 2 * 1024 * 1024) { socket.terminate(); return; }
    try {
      const messages = context.sessionManager.getBranch()
        .filter(entry => entry.type === 'message' && ['user', 'assistant', 'toolResult'].includes(entry.message?.role))
        .slice(-LIMITS.messages)
        .map(entry => ({ role: entry.message.role, text: messageText(entry.message) }));
      socket.send(JSON.stringify({ type: 'state', session: {
        id: attachment.sessionId, epoch: attachment.epoch,
        name: (context.sessionManager.getSessionName() || basename(context.cwd)).slice(0, LIMITS.name),
        cwd: context.cwd.slice(0, 1000), busy: !context.isIdle(), waiting, messages, live,
      } }));
    } catch { /* A replaced runtime is detached by session_shutdown. */ }
  }

  function schedule() {
    if (!attachment || publishTimer) return;
    publishTimer = setTimeout(() => { publishTimer = undefined; publish(); }, 200);
  }

  function detach() {
    const previous = attachment;
    attachment = undefined;
    clearTimeout(publishTimer);
    publishTimer = undefined;
    if (previous) {
      clearTimeout(previous.retry);
      clearInterval(previous.heartbeat);
      previous.socket?.terminate();
    }
    context?.ui.setStatus(STATUS_KEY, undefined);
  }

  async function execute(current, command) {
    if (attachment !== current || context.sessionManager.getSessionId() !== current.sessionId) {
      throw new OperationError('Stale target', { code: 'stale' });
    }
    if (command.action === 'abort') await context.abort();
    else if (command.action === 'rename') pi.setSessionName(command.name);
    else pi.sendUserMessage(command.text, { deliverAs: command.mode, expandPromptTemplates: false });
  }

  function connect(current) {
    if (attachment !== current) return;
    // Whoever listens on the port must prove it knows the token before this side sends
    // its own proof, the transcript or accepts a command.
    const nonce = newNonce();
    const socket = new WebSocket(`ws://127.0.0.1:${current.port}/agent`, {
      headers: { [NONCE_HEADER]: nonce },
      maxPayload: 65536, handshakeTimeout: 5000, perMessageDeflate: false,
    });
    current.socket = socket;
    let alive = true, challenge;
    socket.on('upgrade', res => {
      const offered = res.headers[CHALLENGE_HEADER];
      if (isNonce(offered) && sameProof(res.headers[PROOF_HEADER], proof(current.agentToken, 'service', current.port, nonce))) challenge = offered;
      else socket.terminate();
    });
    socket.on('pong', () => { alive = true; });
    socket.on('open', () => {
      if (attachment !== current || !challenge) { socket.terminate(); return; }
      socket.send(JSON.stringify({ type: 'auth', proof: proof(current.agentToken, 'extension', current.port, challenge, nonce) }));
      current.delay = 1000;
      context.ui.setStatus(STATUS_KEY, 'Remote web attached');
      publish();
      current.heartbeat = setInterval(() => {
        if (!alive) { socket.terminate(); return; }
        alive = false;
        socket.ping();
        publish();
      }, 15000);
    });
    socket.on('message', async raw => {
      let frame;
      try { frame = JSON.parse(raw.toString()); } catch { socket.close(1008); return; }
      const { type, ...rest } = frame ?? {};
      const command = type === 'command' ? validateCommand(rest) : null;
      if (!command || !ATTACHED_ACTIONS.includes(command.action)) { socket.close(1008); return; }
      const reply = result => { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'result', id: command.id, ...result })); };
      if (attachment !== current || command.sessionId !== current.sessionId || command.epoch !== current.epoch) {
        reply({ ok: false, code: 'stale' });
        return;
      }
      // The ledger lives as long as the attachment, so a retry after a reconnect never runs twice.
      const result = await current.ledger.run(command.id, command, () => execute(current, command)).then(
        () => ({ ok: true }),
        error => ({ ok: false, code: error instanceof OperationError && error.code ? error.code : 'rejected' }),
      );
      reply(result);
      schedule();
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      clearInterval(current.heartbeat);
      if (attachment !== current) return;
      context.ui.setStatus(STATUS_KEY, 'Remote web reconnecting');
      current.retry = setTimeout(() => connect(current), current.delay);
      current.delay = Math.min(current.delay * 2, 15000);
    });
  }

  pi.registerCommand('remote-web', {
    description: 'Share this session with pi-remote-web: attach, detach, status',
    handler: async (args, ctx) => {
      context = ctx;
      const action = args.trim();
      if (action === 'detach') { detach(); ctx.ui.notify('Remote web detached', 'info'); return; }
      if (action === 'status') { ctx.ui.notify(attachment ? 'Remote web attached' : 'Remote web detached', 'info'); return; }
      if (action !== 'attach') { ctx.ui.notify(USAGE, 'info'); return; }
      if (attachment) { ctx.ui.notify('Already attached', 'info'); return; }
      let config;
      try { config = loadConfig(); } catch {
        ctx.ui.notify('Cannot attach: run pi-remote-web once in a terminal to set it up, and keep it running', 'error');
        return;
      }
      attachment = {
        port: config.port, agentToken: config.agentToken,
        sessionId: ctx.sessionManager.getSessionId(), epoch: randomUUID(),
        ledger: new Ledger(1000), delay: 1000,
      };
      connect(attachment);
    },
  });

  pi.on('session_start', (_event, ctx) => { context = ctx; live = ''; waiting = false; });
  pi.on('session_shutdown', () => { detach(); context = undefined; });
  pi.on('message_update', (event, ctx) => { context = ctx; live = messageText(event.message); schedule(); });
  pi.on('message_end', (_event, ctx) => { context = ctx; live = ''; schedule(); });
  pi.on('tool_execution_update', (event, ctx) => {
    context = ctx;
    live = `[${event.toolName}]\n${messageText(event.partialResult)}`.slice(0, LIMITS.messageText);
    schedule();
  });
  pi.on('ui_prompt_start', (_event, ctx) => { context = ctx; waiting = true; schedule(); });
  pi.on('ui_prompt_end', (_event, ctx) => { context = ctx; waiting = false; schedule(); });
  for (const event of ['agent_start', 'agent_settled', 'session_tree', 'session_info_changed', 'tool_execution_start', 'tool_execution_end']) {
    pi.on(event, (_event, ctx) => {
      context = ctx;
      if (event === 'agent_settled' || event === 'session_tree') live = '';
      schedule();
    });
  }
}
