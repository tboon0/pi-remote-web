'use strict';

const $ = (id) => document.getElementById(id);
let authenticated = false;
let ready = false;
let sessions = [];
let service = { generation: null, projects: [] };
let mutating = false; // One change at a time.
let uncertain = ''; // A change that may have reached Pi. Blocks every new change until the user checks.
let renameKey = ''; // The conversation the title field was filled for.
const SIGN_IN_ENDED = 'Your sign-in ended, for example because the service restarted or the 8-hour limit passed. Sign in again.';
const UNCERTAIN_SIGNED_OUT = 'A change you sent earlier may have reached Pi. Check before you change anything else. Nothing was retried.';
// Survives a reload of this tab, so the lock does too. It is only a flag: no IDs or text.
const PENDING_FLAG = 'pi-remote-web:change-pending';
const SENT_NOTICE_MS = 15000; // A run that starts and ends between polls is never seen busy.
// Also kept in memory, so the flag holds on this page even if the browser refuses storage.
function tabFlag(name) {
  let memory = false;
  return {
    set() { memory = true; try { sessionStorage.setItem(name, '1'); } catch { /* Storage may be off. */ } },
    clear() { memory = false; try { sessionStorage.removeItem(name); } catch { /* Storage may be off. */ } },
    get() { if (memory) return true; try { return sessionStorage.getItem(name) === '1'; } catch { return false; } },
  };
}
const pendingFlag = tabFlag(PENDING_FLAG);
// Set while the server has not confirmed a sign-out. The page then shows nothing private,
// even after a reload, until a retry is confirmed or the user signs in again.
const logoutFlag = tabFlag('pi-remote-web:logout-unconfirmed');
// Without tab storage this page cannot tell what an earlier load left unconfirmed, so it
// assumes both a change and a sign-out were.
const storageWorks = (() => {
  try { sessionStorage.setItem('pi-remote-web:probe', '1'); sessionStorage.removeItem('pi-remote-web:probe'); return true; } catch { return false; }
})();
if (!storageWorks) {
  pendingFlag.set();
  logoutFlag.set();
  uncertain = 'This browser blocks tab storage, so the page cannot tell whether a change sent before it loaded reached Pi. Check before you change anything else. Nothing was retried.';
} else if (pendingFlag.get()) uncertain = 'A change sent before this page reloaded may have reached Pi. Check before you change anything else. Nothing was retried.';
let archives = { projectId: '', list: [], state: 'idle' };
let archiveLoad = 0;
let resumeChoice = null;
let awaitingSession = '';
let route = { view: 'home', depth: 0 };
let selected = '';
let stickToBottom = true;
let fresh = false;
let generation = 0;
let pollTimer;
let polling = false;
let operation = null;
let awaitingPrompt = null; // A prompt Pi had not confirmed when it opened a dialog. Settled from polls.
let loggingOut = false;
let signingIn = false; // Sign-in and sign-out never overlap, so the last one the user chose wins.
let paused = false;
const drafts = new Map();
const views = { login: 'login-panel', home: 'home-view', project: 'project-view', chat: 'chat-view', settings: 'settings-view' };

function error(message = '') {
  $('error').textContent = message;
  $('error').hidden = !message;
}

// Changes wait longer than reads: starting or resuming Pi can take most of a minute.
async function request(path, body, timeoutMs = 25000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(path, {
      method: body === undefined ? 'GET' : 'POST',
      credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.json();
    return { response, data };
  } finally {
    clearTimeout(timeout);
  }
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function target() {
  return sessions.find((session) => session.id === selected);
}

function key(session) {
  return session ? JSON.stringify([session.id, session.epoch]) : '';
}

function saveDraft() {
  if (target()) drafts.set(key(target()), $('draft').value);
}

function setDraft(text) {
  $('draft').value = text;
  fitDraft();
}

function fitDraft() {
  const draft = $('draft');
  draft.style.height = 'auto';
  if (draft.scrollHeight) draft.style.height = `${draft.scrollHeight + 2}px`;
}

function folder(path) {
  return path?.split('/').filter(Boolean).at(-1) || '';
}

function statusText(session) {
  if (session.status?.startsWith('blocked:')) return session.status;
  if (session.waiting) return session.dialogs?.length ? 'Needs your answer' : 'Needs terminal input';
  return session.busy ? 'Working' : 'Idle';
}

// A new conversation is named after its folder until it gets a title of its own.
function ownTitle(session) {
  return session?.name && session.name !== folder(session.cwd) ? session.name : '';
}

function sessionTitle(session) {
  if (!session) return 'Conversation';
  const firstPrompt = session.messages?.find((message) => message.role === 'user')?.text.replace(/\s+/g, ' ').trim();
  const title = ownTitle(session) || firstPrompt || session.name || 'Untitled session';
  return title.length > 90 ? `${title.slice(0, 87)}…` : title;
}

// Navigation: each page is a browser history entry, so Android back and the app bar back button agree.
// Only view names and opaque IDs go into history state; the URL never changes.
function go(next, { replace = false } = {}) {
  const depth = history.state?.depth || 0;
  const state = { ...next, depth: replace ? depth : depth + 1 };
  if (!replace && JSON.stringify({ ...route, depth: 0 }) === JSON.stringify({ ...state, depth: 0 })) return;
  history[replace ? 'replaceState' : 'pushState'](state, '', location.pathname);
  show(state);
}

function parentOf(state) {
  return state.view === 'settings' ? { view: 'chat', sessionId: state.sessionId } : { view: 'home' };
}

function show(state) {
  saveDraft();
  const previousKey = key(target());
  route = views[state?.view] && state.view !== 'login' ? state : { view: 'home', depth: 0 };
  selected = route.view === 'chat' || route.view === 'settings' ? route.sessionId : '';
  if (previousKey !== key(target())) setDraft(drafts.get(key(target())) || '');
  if (operation?.sent && operation.key !== key(target())) clearOperation(); // It was about the conversation left.
  if (route.view === 'chat') stickToBottom = true;
  if (route.view === 'project') {
    resumeChoice = null;
    $('manager-status').textContent = '';
    archives = { projectId: route.projectId, list: archives.projectId === route.projectId ? archives.list : [], state: 'idle' };
  }
  if (route.view === 'settings') fillSettings();
  render();
  if (route.view === 'chat') fitDraft();
  if (route.view === 'project') void loadArchives();
}

window.addEventListener('popstate', (event) => show(event.state));
$('back').addEventListener('click', () => {
  if ((history.state?.depth || 0) > 0) history.back();
  else go(parentOf(route), { replace: true });
});
$('open-settings').addEventListener('click', () => go({ view: 'settings', sessionId: route.sessionId }));

function controls() {
  const session = target();
  const locked = !authenticated || !fresh || !navigator.onLine || loggingOut || mutating || Boolean(uncertain);
  // Until a poll shows Pi's reply to a prompt that opened a dialog, the kept draft must not be
  // sent again: once Pi has replied, the server would take it as a new prompt.
  const confirming = Boolean(session && awaitingPrompt?.sessionId === session.id);
  $('send').disabled = locked || !session || confirming || !$('draft').value.trim();
  $('abort').disabled = locked || !session?.busy;
  $('draft').disabled = !authenticated || !session || loggingOut;
  $('mode').disabled = !authenticated || !session || loggingOut;
  $('logout').disabled = loggingOut || signingIn;
  $('logout-retry').hidden = !logoutFlag.get();
  $('logout-retry').disabled = loggingOut || signingIn;
  const connection = !navigator.onLine ? 'Offline' : !authenticated ? 'Signed out' : fresh ? 'Connected' : 'Not updating';
  $('connection').textContent = connection;
  $('connection').classList.toggle('bad', connection !== 'Connected');
  const project = service.projects.find((item) => item.id === route.projectId);
  $('new-session').disabled = locked || !project;
  $('resume-session').disabled = locked || !project || !resumeChoice || !$('resume-exclusive').checked;
  $('load-archives').disabled = !fresh || archives.state === 'loading';
  $('close-card').hidden = !started(session);
  $('close-session').disabled = locked || !started(session);
  $('rename-save').disabled = locked || !session;
  for (const form of $('dialogs').children) {
    for (const button of form.querySelectorAll('button')) button.disabled = locked || form.dataset.sent === 'true';
  }
  $('uncertain').hidden = !uncertain;
  $('uncertain-text').textContent = uncertain;
}

function listCard({ title, meta, badge, pressed, disabled, onClick }) {
  const item = element('li');
  const button = element('button', 'list-card');
  button.type = 'button';
  const text = element('span', 'list-card-text');
  text.append(element('span', 'list-card-title', title));
  if (meta) text.append(element('span', 'list-card-meta', meta));
  button.append(text);
  if (badge) button.append(element('span', `badge ${badge[1]}`, badge[0]));
  if (pressed === undefined) button.append(element('span', 'chevron', '›'));
  else button.setAttribute('aria-pressed', String(pressed));
  button.disabled = Boolean(disabled);
  button.addEventListener('click', onClick);
  item.append(button);
  return item;
}

// Rebuild a list only when what it shows changes, so a poll never swaps a card out from under a tap.
function renderList(list, signature, build) {
  if (list.dataset.signature === signature) return;
  list.dataset.signature = signature;
  list.replaceChildren(...build());
}

function started(session) {
  return session?.kind === 'started';
}

function badgeFor(session) {
  return session.waiting ? ['Needs input', 'waiting'] : session.busy ? ['Working', 'working'] : ['Idle', ''];
}

function renderSessions(list, items) {
  const signature = JSON.stringify(items.map((session) => [session.id, sessionTitle(session), session.cwd, session.kind, badgeFor(session)]));
  renderList(list, signature, () => items.map((session) => listCard({
    title: sessionTitle(session),
    meta: [folder(session.cwd), started(session) ? 'started here' : 'terminal'].filter(Boolean).join(' · '),
    badge: badgeFor(session),
    onClick: () => go({ view: 'chat', sessionId: session.id }),
  })));
}

// The title field belongs to one conversation and epoch. When Pi switches the
// conversation, a half-typed title must not rename the new one.
function fillSettings() {
  renameKey = key(target());
  $('rename').value = ownTitle(target());
  $('session-action-status').textContent = '';
}

function render() {
  if (route.view === 'settings' && renameKey !== key(target())) fillSettings();
  const view = !ready ? '' : authenticated ? route.view : 'login';
  for (const [name, id] of Object.entries(views)) $(id).hidden = view !== name;
  const session = target();
  renderAppBar(view, session);
  if (view === 'home') renderHome();
  if (view === 'project') renderProject();
  if (view === 'chat') renderChat(session);
  controls();
}

function renderAppBar(view, session) {
  const project = service.projects.find((item) => item.id === route.projectId);
  const [title, subtitle] = {
    project: [project?.name || 'Project', 'New or previous conversation'],
    chat: [sessionTitle(session), session ? [folder(session.cwd), statusText(session)].filter(Boolean).join(' · ') : ''],
    settings: ['Conversation settings', session ? sessionTitle(session) : ''],
  }[view] || ['Pi Remote', ''];
  $('view-title').textContent = title;
  $('view-subtitle').textContent = subtitle;
  $('back').hidden = !['project', 'chat', 'settings'].includes(view);
  $('open-settings').hidden = view !== 'chat' || !session;
  $('logout').hidden = view !== 'home';
}

function renderHome() {
  renderSessions($('session-list'), sessions);
  $('session-empty').hidden = sessions.length > 0 || !fresh;
  $('project-section').hidden = !service.projects.length;
  const projects = service.projects;
  const live = sessions.filter(started).map((session) => session.projectId);
  renderList($('project-list'), JSON.stringify([projects, live]), () => projects.map((project) => {
    const count = live.filter((id) => id === project.id).length;
    return listCard({
      title: project.name,
      meta: count ? `${count} live` : '',
      onClick: () => go({ view: 'project', projectId: project.id }),
    });
  }));
}

function renderProject() {
  const live = sessions.filter((session) => started(session) && session.projectId === route.projectId);
  $('project-live-section').hidden = !live.length;
  renderSessions($('project-live-list'), live);
  const list = archives.projectId === route.projectId ? archives.list : [];
  renderList($('archive-list'), JSON.stringify([route.projectId, list, resumeChoice?.archiveId]), () => list.map((archive) => listCard({
    title: archive.name,
    meta: archive.modified ? new Date(archive.modified).toLocaleString() : '',
    pressed: resumeChoice?.archiveId === archive.archiveId,
    onClick: () => { resumeChoice = archive; $('resume-exclusive').checked = false; render(); },
  })));
  const empty = {
    idle: 'Waiting for connection…', loading: 'Loading previous conversations…',
    loaded: 'No previous conversations in this project.', failed: 'Could not load previous conversations. Tap Refresh to try again.',
  }[archives.state];
  $('archive-empty').textContent = empty;
  $('archive-empty').hidden = list.length > 0 && archives.state !== 'failed';
  $('resume-panel').hidden = !resumeChoice;
  $('resume-name').textContent = resumeChoice?.name || '';
}

function nearBottom(scroller) {
  return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
}

function renderChat(session) {
  const scroller = $('chat-scroll');
  if (session && awaitingSession === session.id) awaitingSession = '';
  $('chat-missing').hidden = Boolean(session) || (!fresh && awaitingSession !== route.sessionId);
  $('chat-missing').textContent = awaitingSession === route.sessionId
    ? 'Starting conversation…'
    : 'This conversation is no longer attached. Go back to choose another one.';
  $('waiting').hidden = !session?.waiting || Boolean(session?.dialogs?.length);
  const messages = $('messages');
  const signature = JSON.stringify([key(session), session?.messages || []]);
  if (messages.dataset.signature !== signature) {
    const expanded = new Set([...messages.querySelectorAll('details[open]')].map((item) => item.dataset.content));
    messages.replaceChildren();
    for (const message of session?.messages || []) {
      // An assistant message made only of tool calls, one `[Tool: name] summary` line each.
      const calls = message.role === 'assistant' ? message.text.split('\n').map((line) => /^\[Tool: ([^\]\n]+)\](?: (.+))?$/.exec(line)) : [];
      const isTool = message.role === 'toolResult' || (calls.length > 0 && calls.every(Boolean));
      const article = element(isTool ? 'details' : 'article', isTool ? 'message tool-message' : `message ${message.role === 'user' ? 'user-message' : 'assistant-message'}`);
      if (isTool) {
        article.dataset.content = JSON.stringify([message.role, message.text]);
        article.open = expanded.has(article.dataset.content);
      }
      const heading = element(isTool ? 'summary' : 'h3', '', isTool ? (message.role === 'toolResult' ? 'Tool result — tap to inspect' : calls.map((call) => call[2] ? `${call[1]}: ${call[2]}` : call[1]).join('\n')) : message.role === 'user' ? 'You' : 'Pi');
      article.append(heading, element('pre', '', message.text));
      messages.append(article);
    }
    messages.dataset.signature = signature;
  }
  $('live').textContent = session?.live || '';
  $('live-panel').hidden = !session?.live;
  renderQueued(session);
  const prompt = renderDialogs(session);
  if (prompt) {
    scroller.scrollTop = Math.max(0, prompt.offsetTop - 8);
  } else if (stickToBottom) {
    scroller.scrollTop = scroller.scrollHeight;
  }
  $('latest').hidden = nearBottom(scroller);
}

// Messages Pi holds until it can deliver them. Pi reports them only for conversations started here.
function renderQueued(session) {
  const container = $('queued');
  const queued = session?.queued || [];
  // The server shows only the first few; the total counts every message Pi holds.
  const total = Number.isInteger(session?.queuedTotal) && session.queuedTotal >= queued.length ? session.queuedTotal : queued.length;
  container.hidden = !total;
  const signature = JSON.stringify([key(session), total, queued]);
  if (container.dataset.signature === signature) return;
  container.dataset.signature = signature;
  const shown = total > queued.length ? ` (showing ${queued.length})` : '';
  container.replaceChildren(element('h3', '', `${total} ${total === 1 ? 'message' : 'messages'} queued for Pi${shown}`),
    ...queued.map((item) => element('pre', '', `${item.mode === 'followUp' ? 'Follow-up' : 'Steer'}: ${item.text}`)));
}

$('chat-scroll').addEventListener('scroll', () => {
  stickToBottom = nearBottom($('chat-scroll'));
  $('latest').hidden = stickToBottom;
}, { passive: true });
// The keyboard or a growing draft shrinks the transcript; keep the newest message in view.
new ResizeObserver(() => {
  if (stickToBottom && !$('chat-view').hidden) $('chat-scroll').scrollTop = $('chat-scroll').scrollHeight;
}).observe($('chat-scroll'));
$('latest').addEventListener('click', () => {
  stickToBottom = true;
  $('chat-scroll').scrollTo({ top: $('chat-scroll').scrollHeight, behavior: 'smooth' });
});

// Removes every private thing from the page, not just from view.
function forgetSessions() {
  sessions = [];
  service = { generation: null, projects: [] };
  archives = { projectId: '', list: [], state: 'idle' };
  archiveLoad++;
  resumeChoice = null;
  awaitingSession = '';
  operation = null;
  if (awaitingPrompt) uncertain = UNCERTAIN_SIGNED_OUT; // Pi had not confirmed it; the saved flag stays set.
  awaitingPrompt = null;
  for (const id of ['dialogs', 'queued', 'messages', 'session-list', 'project-list', 'project-live-list', 'archive-list']) {
    $(id).replaceChildren();
    $(id).dataset.signature = '';
  }
  $('live').textContent = '';
  $('operation-status').textContent = '';
  $('resume-name').textContent = '';
  if (uncertain) uncertain = UNCERTAIN_SIGNED_OUT;
  $('rename').value = '';
  $('session-action-status').textContent = '';
  $('manager-status').textContent = '';
  fresh = false;
  drafts.clear();
  setDraft('');
  render();
}

function showOperation() {
  $('operation').hidden = !operation;
  $('operation').classList.toggle('error', Boolean(operation?.failed));
  $('operation').classList.toggle('brief', Boolean(operation?.sent));
  $('operation-status').textContent = !operation ? '' : operation.sent ? operation.message : `${operation.label}: ${operation.message}`;
  controls();
}

function clearOperation() {
  operation = null;
  showOperation();
}

function signedOut(message) {
  generation++; // Results of requests sent before this must not show.
  authenticated = false;
  forgetSessions();
  if (message) error(message);
}

// Sends one change to Pi. Returns { ok, data } or { ok: false, error }, or { unknown } when
// Pi may have run it: a lost connection, a timeout or an unreadable answer. An unknown
// outcome blocks all new changes until the user confirms they checked. Nothing is retried.
// { stale } means the user signed out meanwhile, so the page must not show the result.
async function mutate(path, payload, label) {
  const version = generation;
  mutating = true;
  pendingFlag.set();
  controls();
  try {
    let response, data;
    try { ({ response, data } = await request(path, payload, 75000)); } catch { /* No readable answer. */ }
    if (!response || data?.unknown === true || response.status >= 500 || typeof data?.ok !== 'boolean') {
      // After sign-out the lock stays, but the label may name a private conversation.
      uncertain = version === generation
        ? `${label}: outcome unknown. Pi may have received it. Check the conversation or terminal before you change anything else. Nothing was retried.`
        : UNCERTAIN_SIGNED_OUT;
      return version === generation ? { unknown: true } : { stale: true };
    }
    // A definite answer. A lock set meanwhile, for example by a prompt settled from a poll, stays,
    // and so does the flag of a prompt Pi has not confirmed yet.
    if (!uncertain && !awaitingPrompt) pendingFlag.clear();
    if (version !== generation) return { stale: true };
    if (response.status === 401) {
      signedOut(SIGN_IN_ENDED);
      return { stale: true };
    }
    if (response.ok && data.ok) return { ok: true, data };
    return { ok: false, error: typeof data.error === 'string' ? data.error : 'Request rejected.' };
  } finally {
    mutating = false;
    render();
  }
}

async function poll() {
  clearTimeout(pollTimer);
  if (document.hidden || !navigator.onLine || polling || loggingOut || paused) return;
  polling = true;
  const version = generation;
  const shown = operation; // Only a state read after a change was accepted can tell whether its run ended.
  const asked = awaitingPrompt; // Likewise, only a read begun after Pi opened its dialog can settle a prompt.
  try {
    const { response, data } = await request('/api/state');
    if (version !== generation) return;
    if (response.status === 401) {
      ready = true;
      signedOut(authenticated ? SIGN_IN_ENDED : undefined); // Only when this page was signed in.
      return;
    }
    if (!response.ok || !Array.isArray(data.sessions) || !Array.isArray(data.projects)) throw new Error('state');
    saveDraft();
    const previousKey = key(target());
    authenticated = true;
    fresh = true;
    service = { generation: data.generation, projects: data.projects };
    sessions = data.sessions;
    if (awaitingPrompt === asked) settlePrompt();
    const activeKeys = new Set(sessions.map(key));
    for (const draftKey of drafts.keys()) if (!activeKeys.has(draftKey)) drafts.delete(draftKey);
    if (previousKey !== key(target())) setDraft(drafts.get(key(target())) || '');
    if (operation?.sent && operation === shown) {
      // A sent notice goes once the run after it ends, its conversation is gone or it expires.
      const session = sessions.find((item) => key(item) === operation.key);
      if (session?.busy) operation.sawBusy = true;
      if (!session || (operation.sawBusy && !session.busy) || Date.now() - operation.sentAt > SENT_NOTICE_MS) clearOperation();
    }
    ready = true;
    render();
    if (route.view === 'project' && archives.state === 'idle') void loadArchives();
  } catch {
    if (version === generation) {
      fresh = false;
      ready = true;
      render();
    }
  } finally {
    polling = false;
    if (!document.hidden && !loggingOut && !paused) pollTimer = setTimeout(poll, 1000);
  }
}

$('login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (signingIn || loggingOut) return;
  signingIn = true;
  $('login-button').disabled = true;
  controls();
  const credentials = { username: $('username').value, password: $('password').value };
  $('password').value = '';
  error();
  try {
    const { response, data } = await request('/api/login', credentials);
    if (!response.ok) {
      // Fixed text per known case; server text is never shown.
      if (response.status === 401) error('Wrong username or password.');
      else if (response.status === 429 && data?.error === 'Too many browser sessions') {
        error('Too many browsers are signed in. Sign out on another device and try again.');
      } else if (response.status === 429) error('Too many sign-in attempts. Wait a minute and try again.');
      else error('Sign-in failed. Try again.');
      return;
    }
    logoutFlag.clear(); // Signing in revokes this browser's earlier sign-in on the server.
    paused = false;
    await poll();
  } catch {
    error('Could not reach the service. Check your connection and try again.');
  } finally {
    signingIn = false;
    $('login-button').disabled = false;
    controls();
  }
});

$('draft').addEventListener('input', () => {
  if (operation?.sent || operation?.failed) clearOperation(); // A new draft replaces the last outcome.
  saveDraft();
  fitDraft();
  controls();
});
$('draft').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    void submit('prompt');
  }
});

async function submit(action) {
  controls();
  if ($(action === 'prompt' ? 'send' : 'abort').disabled) return;
  const session = target();
  const text = $('draft').value;
  const draftKey = key(session);
  const time = new Date().toLocaleTimeString();
  const label = `${action === 'prompt' ? 'Prompt' : 'Stop'} to ${sessionTitle(session)}, sent ${time}`;
  operation = { label, message: 'Submitting… Do not repeat this command.' };
  showOperation();
  const payload = {
    id: crypto.randomUUID(), sessionId: session.id, epoch: session.epoch,
    action, ...(action === 'prompt' ? { text, mode: $('mode').value } : {}),
  };
  const result = await mutate('/api/command', payload, label);
  if (result.stale) return;
  if (result.unknown) {
    operation = null; // The banner at the top explains it. The draft is kept.
  } else if (result.ok && result.data.awaitingDialog) {
    // Pi asked a question before confirming the prompt. The draft stays until it does.
    // Until Pi confirms it, a reload or sign-out must not forget it: keep the saved flag set.
    // `before` is the prompt this page last saw, so a read that still shows it is not an answer.
    awaitingPrompt = { id: payload.id, sessionId: session.id, draftKey, text, label, time, before: session.prompt?.id ?? null };
    pendingFlag.set();
    operation = { label, message: 'Pi opened a question before confirming this prompt. Answer it above, in the conversation. Your draft is kept, and Send unlocks once Pi confirms or rejects this prompt.' };
  } else if (result.ok) {
    // Stop was only enabled while Pi was busy, so the next idle state clears its notice.
    submitted({ label, draftKey, text, time, action, sawBusy: action === 'abort' });
  } else {
    operation = { label, failed: true, message: `Rejected: ${result.error} Your draft is kept; nothing was retried.` };
  }
  showOperation();
}

// Shows a brief "sent" notice (not proof the work finished) that clears once the run after it
// ends or after SENT_NOTICE_MS. Clears the sent draft only if it is still exactly what was sent, so later edits stay.
function submitted({ label, draftKey, text, time, action, sawBusy }) {
  operation = { label, sent: true, key: draftKey, sawBusy, sentAt: Date.now(),
    message: action === 'prompt' ? `Sent to Pi at ${time}. Watch the transcript for the result.` : `Stop sent to Pi at ${time}. Watch the transcript.` };
  if (action === 'prompt' && drafts.get(draftKey) === text) {
    drafts.delete(draftKey);
    if (key(target()) === draftKey && $('draft').value === text) setDraft('');
  }
  stickToBottom = true;
}

// Reports what Pi did with a prompt that opened a dialog first, once a poll shows it.
// Runs before drafts of retired epochs are dropped, so a kept draft can move with a switch.
function settlePrompt() {
  if (!awaitingPrompt) return;
  const { id, sessionId, draftKey, text, label, time } = awaitingPrompt;
  const session = sessions.find((item) => item.id === sessionId);
  const outcome = session?.prompt?.id === id ? session.prompt.state : '';
  const moved = Boolean(session) && key(session) !== draftKey;
  // Still the prompt shown before this one was sent: Pi's reply is not known yet.
  if (session && !moved && (session.prompt?.id ?? null) === awaitingPrompt.before) return;
  if (outcome === 'pending' && !moved) return;
  awaitingPrompt = null;
  const kept = 'Your draft is kept; nothing was retried.';
  if (outcome === 'accepted') submitted({ label, draftKey, text, time, action: 'prompt', sawBusy: false });
  else if (outcome === 'unknown' || !session) {
    // Pi's reply was unreadable, or Pi exited or was stopped before replying: Pi may have run
    // it. Lock like any unknown outcome, also after a reload. The banner at the top explains it.
    uncertain = `${label}: outcome unknown. Pi may have received it. Check the conversation or terminal before you change anything else. Nothing was retried.`;
    pendingFlag.set();
    operation = null;
  } else {
    operation = { label, failed: true, message: outcome === 'rejected' ? `Rejected: Pi rejected this prompt. ${kept}`
      : moved ? `Pi switched to another conversation before confirming this prompt. Check the transcript. ${kept}`
        : `Pi's reply to this prompt was not seen. Check the transcript. ${kept}` };
  }
  if (!uncertain) pendingFlag.clear(); // Pi's reply was seen.
  // Pi switched conversations: keep what is left of the draft, but never send it by itself.
  if (moved && drafts.has(draftKey) && !drafts.has(key(session))) drafts.set(key(session), drafts.get(draftKey));
  showOperation();
}

$('composer').addEventListener('submit', (event) => { event.preventDefault(); void submit('prompt'); });
$('abort').addEventListener('click', () => { void submit('abort'); });
$('uncertain-resolve').addEventListener('click', () => {
  uncertain = '';
  if (!awaitingPrompt) pendingFlag.clear(); // A prompt Pi has not confirmed still counts after a reload.
  $('manager-status').textContent = '';
  $('session-action-status').textContent = '';
  // A dialog that is still open may be answered again; the user has checked.
  for (const form of $('dialogs').children) {
    form.dataset.sent = '';
    const status = form.querySelector('[role="status"]');
    if (status) status.textContent = '';
  }
  controls();
});

$('logout').addEventListener('click', async () => {
  generation++;
  paused = true;
  loggingOut = true;
  clearTimeout(pollTimer);
  authenticated = false;
  operation = null;
  $('password').value = '';
  $('username').value = '';
  forgetSessions();
  go({ view: 'home' }, { replace: true });
  showOperation();
  error();
  await confirmSignOut();
});

// Asks the server to end this browser's sign-in. A 401 means it already has.
async function confirmSignOut() {
  if (signingIn) return;
  loggingOut = true;
  logoutFlag.set();
  $('login-button').disabled = true;
  controls();
  try {
    const { response } = await request('/api/logout', {});
    if (!response.ok && response.status !== 401) throw new Error('logout');
    logoutFlag.clear();
    error();
  } catch {
    error('The page is cleared, but the server did not confirm sign-out, so this browser may still be signed in. Tap "Retry sign-out" when you are connected. Any pending command may still run.');
  } finally {
    loggingOut = false;
    $('login-button').disabled = false;
    controls();
  }
}
$('logout-retry').addEventListener('click', () => void confirmSignOut());

document.addEventListener('visibilitychange', () => {
  clearTimeout(pollTimer);
  if (!document.hidden) { fresh = false; controls(); void poll(); }
});
window.addEventListener('online', () => { controls(); void poll(); });
window.addEventListener('offline', () => { fresh = false; controls(); });

// Listing previous sessions has no side effects, so it loads automatically and failures are safe to retry.
async function loadArchives() {
  const projectId = route.projectId;
  if (route.view !== 'project' || !projectId || !fresh || archives.state === 'loading') return;
  const version = generation;
  const attempt = ++archiveLoad;
  archives = { projectId, list: archives.projectId === projectId ? archives.list : [], state: 'loading' };
  render();
  try {
    const { response, data } = await request(`/api/archives?projectId=${encodeURIComponent(projectId)}`);
    if (version !== generation || attempt !== archiveLoad) return;
    if (!response.ok || !Array.isArray(data.archives)) throw new Error('archives');
    archives = { projectId, list: data.archives, state: 'loaded' };
  } catch {
    if (version !== generation || attempt !== archiveLoad) return;
    archives = { ...archives, state: 'failed' };
  }
  if (resumeChoice && !archives.list.some((archive) => archive.archiveId === resumeChoice.archiveId)) resumeChoice = null;
  render();
}

async function manage(action) {
  controls();
  if ($(action === 'resume' ? 'resume-session' : 'new-session').disabled) return;
  const payload = { id: crypto.randomUUID(), generation: service.generation, projectId: route.projectId };
  if (action === 'resume') payload.archiveId = resumeChoice.archiveId;
  $('manager-status').textContent = 'Working… Do not repeat this request.';
  const label = action === 'resume' ? `Resume ${resumeChoice.name}` : 'New conversation';
  const result = await mutate('/api/sessions', payload, label);
  if (result.stale) return;
  $('manager-status').textContent = result.ok || result.unknown ? '' : result.error;
  if (!result.ok) return;
  resumeChoice = null;
  awaitingSession = String(result.data.sessionId);
  go({ view: 'chat', sessionId: awaitingSession });
  void poll();
}
$('new-session').addEventListener('click', () => void manage('create'));
$('load-archives').addEventListener('click', () => void loadArchives());
$('resume-session').addEventListener('click', () => void manage('resume'));
$('resume-cancel').addEventListener('click', () => { resumeChoice = null; render(); });
$('resume-exclusive').addEventListener('change', controls);

// Returns the container when it shows a new prompt, so the transcript can scroll to it.
function renderDialogs(session) {
  const container = $('dialogs');
  const dialogs = session?.dialogs || [];
  const signature = JSON.stringify([key(session), dialogs]);
  container.hidden = !dialogs.length;
  if (container.dataset.signature === signature) return null;
  container.dataset.signature = signature;
  container.replaceChildren();
  for (const dialog of dialogs) {
    const form = element('form', 'notice');
    form.append(element('h3', '', dialog.title || 'Pi needs your answer'), element('p', '', dialog.message || ''));
    let input;
    if (dialog.method !== 'confirm') {
      input = document.createElement(dialog.method === 'select' ? 'select' : 'textarea');
      input.setAttribute('aria-label', dialog.title || 'Your answer');
      if (dialog.method === 'select') for (const value of dialog.options) {
        const option = element('option', '', value); option.value = value; input.append(option);
      }
      else { input.value = dialog.prefill || ''; input.placeholder = dialog.placeholder || ''; input.maxLength = 8000; input.rows = 3; }
      form.append(input);
    }
    const actions = element('div', 'actions');
    const status = element('p'); status.setAttribute('role', 'status');
    // A text field turns CRLF into LF. An untouched prefill goes back exactly as Pi sent it.
    const original = (value) => (dialog.prefill && value === dialog.prefill.replace(/\r\n?/g, '\n') ? dialog.prefill : value);
    const send = async (answer) => {
      if (form.dataset.sent === 'true' || mutating || uncertain) return;
      form.dataset.sent = 'true';
      status.textContent = 'Sending answer…';
      const result = await mutate('/api/command', { id: crypto.randomUUID(), sessionId: session.id, epoch: session.epoch,
        action: 'answer', dialogId: dialog.id, ...answer }, `Answer to ${dialog.title || 'a Pi question'}`);
      if (result.stale) return;
      if (!result.ok && !result.unknown) form.dataset.sent = '';
      status.textContent = result.ok ? 'Answer submitted.' : result.unknown ? '' : result.error;
      controls();
    };
    for (const [label, answer] of dialog.method === 'confirm' ? [['Allow', { confirmed: true }], ['Deny', { confirmed: false }], ['Cancel', { cancelled: true }]] : [['Send answer', null], ['Cancel', { cancelled: true }]]) {
      const button = element('button', ['Deny', 'Cancel'].includes(label) ? 'secondary' : '', label); button.type = 'button';
      button.addEventListener('click', () => void send(answer || { value: original(input.value) })); actions.append(button);
    }
    form.addEventListener('submit', (event) => event.preventDefault());
    form.append(actions, status); container.append(form);
  }
  return dialogs.length ? container : null;
}

async function sessionAction(action) {
  controls();
  const session = target();
  if (!session || $(action === 'stop' ? 'close-session' : 'rename-save').disabled) return;
  const text = $('rename').value.trim();
  if (action === 'rename' && !text) return;
  if (action === 'stop' && !window.confirm('Close this conversation? Active work stops. You can resume it later from its project page.')) return;
  $('session-action-status').textContent = 'Submitting…';
  const result = await mutate('/api/command', { id: crypto.randomUUID(), sessionId: session.id, epoch: session.epoch, action,
    ...(action === 'rename' ? { name: text } : {}) }, `${action === 'stop' ? 'Close' : 'Rename'} ${sessionTitle(session)}`);
  if (result.stale) return;
  $('session-action-status').textContent = result.ok ? 'Submitted.' : result.unknown ? '' : result.error;
  if (result.ok && action === 'stop') go({ view: 'home' }, { replace: true });
  void poll();
}
$('rename').addEventListener('focus', () => $('rename').select());
$('rename-form').addEventListener('submit', (event) => { event.preventDefault(); void sessionAction('rename'); });
$('close-session').addEventListener('click', () => void sessionAction('stop'));

// Restore the page after a reload; history keeps its state but never the transcript.
const initial = views[history.state?.view] ? history.state : { view: 'home', depth: 0 };
history.replaceState(initial, '', location.pathname);
show(initial);
if (logoutFlag.get()) {
  // Sign-out was not confirmed before this reload: show nothing private until it is.
  paused = true;
  ready = true;
  render();
  error(storageWorks ? 'Sign-out was not confirmed. Tap "Retry sign-out", or sign in again.'
    : 'This browser blocks tab storage, so the page cannot tell whether you signed out earlier. Sign in again, or tap "Retry sign-out".');
} else void poll();
