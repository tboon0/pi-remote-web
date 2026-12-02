import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { createAttachedHub } from './attached.mjs';
import { ATTACHED_ACTIONS, validateCommand } from './commands.mjs';
import { localOrigin, validateConfig, verifyCredentials } from './config.mjs';
import { Ledger } from './ledger.mjs';
import { OperationError, hasOnly, isUuid } from './util.mjs';

const COOKIE = 'pi_remote_web';
const PROJECT_ID = /^[A-Za-z0-9_-]{1,100}$/;
const ASSETS = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/manifest.webmanifest', ['manifest.webmanifest', 'application/manifest+json']],
  ['/icon.svg', ['icon.svg', 'image/svg+xml']],
]);
const HEADERS = {
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; " +
    "manifest-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
};

// Maps an error to a response. Only OperationError messages reach the browser; anything
// else may hold local paths or transcript text, so it becomes a generic failure.
function failure(error) {
  if (error instanceof OperationError) {
    if (error.unknown) return [/timed out/i.test(error.message) ? 504 : 502, { ok: false, unknown: true, error: error.message }];
    return [409, { ok: false, error: error.message }];
  }
  return [503, { ok: false, error: 'Request failed' }];
}

// `sessions` is the browser-started session manager, or null to serve attached sessions only.
export function createServer(config, { sessions = null, commandTimeoutMs = 15000, cookieTtlMs = 8 * 60 * 60 * 1000 } = {}) {
  validateConfig(config);
  const local = localOrigin(config.port);
  const originByHost = new Map([[new URL(local).host, local]]);
  if (config.remoteOrigin) {
    const remote = new URL(config.remoteOrigin);
    if (originByHost.has(remote.host)) throw new Error('Remote origin must use a different host');
    originByHost.set(remote.host, remote.origin);
  }
  const cookies = new Map();
  const ledger = new Ledger(10000);
  const attached = createAttachedHub({
    agentToken: config.agentToken, commandTimeoutMs,
    // The configured port, and the bound one when a test listens on port 0.
    allowedHosts: () => [config.port, server.address()?.port].filter(Boolean).map(port => new URL(localOrigin(port)).host),
    port: () => server.address().port, // The port this service really listens on.
  });
  let loginWindow = 0, loginAttempts = 0, activeLogins = 0, closing = null;

  // While stopping, every response closes its connection so keep-alive clients cannot hold the service open.
  const headers = extra => ({ ...HEADERS, ...extra, ...(closing ? { Connection: 'close' } : {}) });
  const reply = (res, status, data, extra = {}) => {
    if (!res.destroyed) res.writeHead(status, headers({ 'Content-Type': 'application/json', ...extra })).end(JSON.stringify(data));
  };
  const fail = (res, status, error) => reply(res, status, { ok: false, error });
  const stopping = res => fail(res, 503, 'Service is stopping');
  const cookieId = req => (req.headers.cookie ?? '').split(';').map(v => v.trim()).find(v => v.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  const cookieHeader = (value, age, origin) =>
    `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${origin.startsWith('https:') ? '; Secure' : ''}`;

  // A login cookie works only on the origin where it was issued.
  function signedIn(req, origin) {
    const id = cookieId(req), entry = cookies.get(id);
    if (!entry || entry.expires <= Date.now()) { cookies.delete(id); return false; }
    return entry.origin === origin;
  }

  async function body(req) {
    if (!/^application\/json(?:\s*;.*)?$/i.test(req.headers['content-type'] ?? '')) throw new Error('Expected JSON');
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 65536) throw new Error('Body too large');
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }

  // Global limits: this is a one-user service, and forwarded client addresses are spoofable.
  async function login(req, res, origin) {
    if (Date.now() - loginWindow >= 60000) { loginWindow = Date.now(); loginAttempts = 0; }
    if (++loginAttempts > 10 || activeLogins >= 2) return fail(res, 429, 'Too many sign-in attempts; wait a minute');
    activeLogins++;
    let valid;
    try {
      const input = await body(req);
      valid = await verifyCredentials(config.credentials, input?.username, input?.password);
    } finally { activeLogins--; }
    if (closing) return stopping(res);
    if (!valid) return fail(res, 401, 'Invalid credentials');
    cookies.delete(cookieId(req)); // A new sign-in revokes the one this browser had.
    for (const [id, entry] of cookies) if (entry.expires <= Date.now()) cookies.delete(id);
    if (cookies.size >= 32) return fail(res, 429, 'Too many browser sessions');
    const id = randomBytes(32).toString('base64url');
    cookies.set(id, { expires: Date.now() + cookieTtlMs, origin });
    return reply(res, 200, { ok: true }, { 'Set-Cookie': cookieHeader(id, Math.ceil(cookieTtlMs / 1000), origin) });
  }

  function dispatch(command) {
    if (sessions?.has(command.sessionId)) return sessions.command(command);
    if (attached.has(command.sessionId) && !ATTACHED_ACTIONS.includes(command.action)) {
      throw new OperationError('Not available for terminal sessions');
    }
    return attached.send(command);
  }

  async function run(res, id, payload, effect) {
    try {
      const result = await ledger.run(id, payload, effect);
      return reply(res, 200, { ok: true, ...result });
    } catch (error) {
      return reply(res, ...failure(error));
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (closing) return stopping(res);
      const origin = originByHost.get(req.headers.host);
      if (!origin) return fail(res, 403, 'Invalid Host');
      if ((req.headers.origin !== undefined && req.headers.origin !== origin) ||
          (req.method !== 'GET' && req.headers.origin !== origin)) return fail(res, 403, 'Invalid Origin');
      const url = new URL(req.url, origin);

      if (req.method === 'GET' && ASSETS.has(req.url)) {
        const [file, type] = ASSETS.get(req.url);
        const data = await readFile(new URL(`../public/${file}`, import.meta.url));
        return res.writeHead(200, headers({ 'Content-Type': type })).end(data);
      }
      if (req.method === 'POST' && req.url === '/api/login') return await login(req, res, origin);
      if (!signedIn(req, origin)) return fail(res, 401, 'Sign in required');

      if (req.method === 'POST' && req.url === '/api/logout') {
        cookies.delete(cookieId(req));
        return reply(res, 200, { ok: true }, { 'Set-Cookie': cookieHeader('', 0, origin) });
      }
      if (req.method === 'GET' && req.url === '/api/state') {
        return reply(res, 200, {
          generation: sessions?.generation ?? null,
          projects: sessions?.listProjects() ?? [],
          sessions: [...attached.snapshots(), ...(sessions?.snapshots() ?? [])],
        });
      }
      if (req.method === 'GET' && url.pathname === '/api/archives') {
        const ids = url.searchParams.getAll('projectId');
        if ([...url.searchParams.keys()].some(key => key !== 'projectId') || ids.length !== 1 || !PROJECT_ID.test(ids[0])) {
          return fail(res, 400, 'Invalid request');
        }
        if (!sessions) return fail(res, 404, 'Not found');
        try { return reply(res, 200, { archives: await sessions.listArchives(ids[0]) }); } catch (error) { return reply(res, ...failure(error)); }
      }
      if (req.method === 'POST' && req.url === '/api/sessions') {
        const input = await body(req);
        if (!hasOnly(input, ['id', 'generation', 'projectId', 'archiveId']) || !isUuid(input.id) || !isUuid(input.generation) ||
            typeof input.projectId !== 'string' || !PROJECT_ID.test(input.projectId) ||
            (input.archiveId !== undefined && !isUuid(input.archiveId))) return fail(res, 400, 'Invalid request');
        if (!sessions) return fail(res, 404, 'Not found');
        const { id, ...start } = input;
        return await run(res, id, ['start', start], () => sessions.start(start));
      }
      if (req.method === 'POST' && req.url === '/api/command') {
        const command = validateCommand(await body(req));
        if (!command) return fail(res, 400, 'Invalid command');
        return await run(res, command.id, command, () => dispatch(command));
      }
      return fail(res, 404, 'Not found');
    } catch {
      return fail(res, 400, 'Invalid request');
    }
  });
  server.requestTimeout = 10000;
  server.headersTimeout = 10000;
  server.timeout = 90000; // Longer than the browser's 75-second wait for a start or command.
  server.keepAliveTimeout = 5000;
  server.on('upgrade', (req, socket, head) => closing ? socket.destroy() : attached.upgrade(req, socket, head));

  return {
    server,
    isAttached: id => attached.has(id),
    // Finishes promptly even when a browser or proxy keeps a busy keep-alive connection open:
    // new requests get 503 and close their connection, and connections still open after a short
    // grace (a stalled upload, say) are cut.
    close() {
      closing ??= (async () => {
        const stopped = new Promise(resolve => server.close(resolve)); // Also closes idle connections.
        const force = setTimeout(() => server.closeAllConnections(), 1000);
        sessions?.close();
        await attached.close();
        await stopped;
        clearTimeout(force);
        cookies.clear();
      })();
      return closing;
    },
  };
}
