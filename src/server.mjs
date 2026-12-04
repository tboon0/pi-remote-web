import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { validCommand } from './commands.mjs';
import { localOrigin, validateConfig, verifyCredentials } from './config.mjs';
import { OperationError, hasOnly, isText, isUuid } from './util.mjs';

const COOKIE = 'pi_remote_web';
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
const invalid = () => new OperationError('Invalid request', 400);
async function body(req) {
  if (!/^application\/json(?:\s*;.*)?$/i.test(req.headers['content-type'] ?? '')) throw invalid();
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 65536) throw invalid();
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks)); } catch { throw invalid(); }
}

export function createServer(config, { sessions }) {
  validateConfig(config);
  const origins = new Map([localOrigin(config.port), config.remoteOrigin].filter(Boolean).map(o => [new URL(o).host, o]));
  const cookies = new Map();
  let attempts = [];
  const server = http.createServer(async (req, res) => {
    const reply = (data, status = 200) => res.writeHead(status, { ...HEADERS, 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    try {
      const origin = origins.get(req.headers.host);
      if (!origin) throw new OperationError('Invalid Host', 403);
      if ((req.method !== 'GET' || req.headers.origin !== undefined) && req.headers.origin !== origin) throw new OperationError('Invalid Origin', 403);
      if (req.method === 'GET' && ASSETS.has(req.url)) {
        const [file, type] = ASSETS.get(req.url);
        const content = await readFile(new URL(`../public/${file}`, import.meta.url));
        return res.writeHead(200, { ...HEADERS, 'Content-Type': type }).end(content);
      }
      const id = (req.headers.cookie ?? '').split(';').map(c => c.trim()).find(c => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
      const setCookie = (value, age) => res.setHeader('Set-Cookie', `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${origin.startsWith('https:') ? '; Secure' : ''}`);
      const route = `${req.method} ${req.url}`;
      if (route === 'POST /api/login') {
        const now = Date.now();
        attempts = attempts.filter(t => now - t < 60000);
        if (attempts.length >= 10) throw new OperationError('Too many sign-in attempts; wait a minute', 429);
        attempts.push(now);
        const input = await body(req);
        if (!await verifyCredentials(config.credentials, input?.username, input?.password)) throw new OperationError('Invalid credentials', 401);
        for (const [key, entry] of cookies) if (entry.expires <= now) cookies.delete(key);
        const token = randomBytes(32).toString('base64url');
        cookies.set(token, { origin, expires: now + 8 * 3600000 });
        setCookie(token, 8 * 3600);
        return reply({});
      }
      const cookie = cookies.get(id);
      if (cookie?.origin !== origin || cookie.expires <= Date.now()) throw new OperationError('Sign in required', 401);
      if (route === 'POST /api/logout') {
        if (req.headers['content-length'] !== '0' && (req.headers['content-length'] || req.headers['transfer-encoding'])) await body(req);
        cookies.delete(id); setCookie('', 0); return reply({});
      }
      if (route === 'GET /api/state') return reply({ projects: sessions.listProjects(), sessions: sessions.snapshots() });
      const url = new URL(req.url, origin);
      if (req.method === 'GET' && ['/api/archives', '/api/models'].includes(url.pathname)) {
        if ([...url.searchParams.keys()].join() !== 'projectId') throw invalid();
        const projectId = url.searchParams.get('projectId');
        return reply(url.pathname === '/api/models' ? await sessions.listModels(projectId) : { archives: await sessions.listArchives(projectId) });
      }
      if (route === 'POST /api/sessions') {
        // Start: {projectId, provider?, model?, thinking?}. Resume: {projectId, archiveId} keeps its own model.
        const input = await body(req);
        const choice = ['provider', 'model', 'thinking'];
        if (!hasOnly(input, ['projectId', 'archiveId', ...choice]) || typeof input.projectId !== 'string' ||
            choice.some(key => input[key] !== undefined && (!isText(input[key], 200) || input.archiveId !== undefined)) ||
            (input.archiveId !== undefined && !isUuid(input.archiveId))) throw invalid();
        return reply(await sessions.start(input));
      }
      if (route === 'POST /api/command') {
        const c = await body(req);
        if (!validCommand(c)) throw invalid();
        await sessions.command(c); return reply({});
      }
      throw new OperationError('Not found', 404);
    } catch (error) {
      if (error instanceof OperationError) return reply({ error: error.message }, error.status);
      return reply({ error: 'Request failed' }, 500);
    }
  });
  return { server, close() {
    sessions.close();
    const stopped = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    return stopped;
  } };
}
