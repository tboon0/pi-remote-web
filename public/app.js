'use strict';

const $ = (id) => document.getElementById(id);
let authenticated = false;
let ready = false;
let sessions = [];
let service = { generation: null, projects: [] };
let managerBusy = false;
let managerUncertain = false;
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
let loggingOut = false;
let paused = false;
const drafts = new Map();
const views = { login: 'login-panel', home: 'home-view', project: 'project-view', chat: 'chat-view', settings: 'settings-view' };

function error(message = '') {
  $('error').textContent = message;
  $('error').hidden = !message;
}

async function request(path, body) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25000);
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

function sessionTitle(session) {
  if (!session) return 'Conversation';
  const firstPrompt = session.messages?.find((message) => message.role === 'user')?.text.replace(/\s+/g, ' ').trim();
  const directory = folder(session.cwd);
  const title = session.name && session.name !== directory ? session.name : firstPrompt || session.name || 'Untitled session';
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
  if (route.view === 'chat') stickToBottom = true;
  if (route.view === 'project') {
    resumeChoice = null;
    if (!managerUncertain) $('manager-status').textContent = '';
    archives = { projectId: route.projectId, list: archives.projectId === route.projectId ? archives.list : [], state: 'idle' };
  }
  if (route.view === 'settings') {
    $('rename').value = target()?.name || '';
    $('session-action-status').textContent = '';
  }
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
  const blocked = !authenticated || !fresh || !navigator.onLine || !session || loggingOut ||
    operation?.state === 'submitting' || operation?.state === 'unknown';
  $('send').disabled = blocked || !$('draft').value.trim();
  $('abort').disabled = blocked || !session?.busy;
  $('draft').disabled = !authenticated || !session || loggingOut;
  $('mode').disabled = !authenticated || !session || loggingOut;
  $('logout').disabled = loggingOut;
  const connection = !navigator.onLine ? 'Offline' : !authenticated ? 'Signed out' : fresh ? 'Connected' : 'Not updating';
  $('connection').textContent = connection;
  $('connection').classList.toggle('bad', connection !== 'Connected');
  const project = service.projects.find((item) => item.id === route.projectId);
  const managerBlocked = managerBusy || managerUncertain || !fresh || !project;
  $('new-session').disabled = managerBlocked;
  $('resume-session').disabled = managerBlocked || !resumeChoice || !$('resume-exclusive').checked;
  $('load-archives').disabled = !fresh || archives.state === 'loading';
  $('manager-resolve').hidden = !managerUncertain;
  $('close-session').disabled = !fresh || !started(session);
  $('rename-save').disabled = !fresh || !session;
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

function render() {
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
      const isTool = message.role === 'toolResult' || /^\[Tool: [^\n]+\]$/.test(message.text);
      const article = element(isTool ? 'details' : 'article', isTool ? 'message tool-message' : `message ${message.role === 'user' ? 'user-message' : 'assistant-message'}`);
      if (isTool) {
        article.dataset.content = JSON.stringify([message.role, message.text]);
        article.open = expanded.has(article.dataset.content);
      }
      const heading = element(isTool ? 'summary' : 'h3', '', isTool ? (message.role === 'toolResult' ? 'Tool result — tap to inspect' : message.text.slice(1, -1)) : message.role === 'user' ? 'You' : 'Pi');
      article.append(heading, element('pre', '', message.text));
      messages.append(article);
    }
    messages.dataset.signature = signature;
  }
  $('live').textContent = session?.live || '';
  $('live-panel').hidden = !session?.live;
  const prompt = renderDialogs(session);
  if (prompt) {
    scroller.scrollTop = Math.max(0, prompt.offsetTop - 8);
  } else if (stickToBottom) {
    scroller.scrollTop = scroller.scrollHeight;
  }
  $('latest').hidden = nearBottom(scroller);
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

function forgetSessions() {
  sessions = [];
  service = { generation: null, projects: [] };
  archives = { projectId: '', list: [], state: 'idle' };
  archiveLoad++;
  resumeChoice = null;
  awaitingSession = '';
  $('dialogs').replaceChildren();
  $('dialogs').dataset.signature = '';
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
  $('resolve').hidden = operation?.state !== 'unknown';
  $('operation').classList.toggle('error', operation?.state === 'unknown' || operation?.state === 'failed');
  $('operation-status').textContent = operation ? `${operation.label}: ${operation.message}` : '';
  controls();
}

async function poll() {
  clearTimeout(pollTimer);
  if (document.hidden || !navigator.onLine || polling || loggingOut || paused) return;
  polling = true;
  const version = generation;
  try {
    const { response, data } = await request('/api/state');
    if (version !== generation) return;
    if (response.status === 401) {
      authenticated = false;
      ready = true;
      forgetSessions();
      return;
    }
    if (!response.ok || !Array.isArray(data.sessions) || !Array.isArray(data.projects)) throw new Error('state');
    saveDraft();
    const previousKey = key(target());
    authenticated = true;
    fresh = true;
    service = { generation: data.generation, projects: data.projects };
    sessions = data.sessions;
    const activeKeys = new Set(sessions.map(key));
    for (const draftKey of drafts.keys()) if (!activeKeys.has(draftKey)) drafts.delete(draftKey);
    if (previousKey !== key(target())) setDraft(drafts.get(key(target())) || '');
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
  $('login-button').disabled = true;
  const credentials = { username: $('username').value, password: $('password').value };
  $('password').value = '';
  error();
  try {
    const { response } = await request('/api/login', credentials);
    if (!response.ok) throw new Error('login');
    paused = false;
    await poll();
  } catch {
    error('Sign-in failed or could not be confirmed. Check your connection and login details.');
  } finally {
    $('login-button').disabled = false;
  }
});

$('draft').addEventListener('input', () => {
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
  const payload = Object.freeze({
    id: crypto.randomUUID(), sessionId: session.id, epoch: session.epoch,
    action, ...(action === 'prompt' ? { text, mode: $('mode').value } : {}),
  });
  const current = {
    state: 'submitting', label: `${action === 'prompt' ? 'Prompt' : 'Stop'} to ${session.name || session.id}`,
    message: 'Submitting… Do not repeat this command.',
  };
  operation = current;
  showOperation();
  try {
    const { response, data } = await request('/api/command', payload);
    if (operation !== current) return;
    if (response.status === 401) {
      authenticated = false;
      forgetSessions();
      error('Your sign-in expired. Sign in again before sending commands.');
    }
    if (data.unknown === true || response.status >= 500 || typeof data.ok !== 'boolean') throw new Error('unknown');
    if (response.ok && data.ok) {
      current.state = 'submitted';
      current.message = 'Submitted to Pi — not confirmation of delivery or completion. Check the transcript or terminal.';
      if (action === 'prompt' && drafts.get(draftKey) === text) {
        drafts.delete(draftKey);
        if (key(target()) === draftKey && $('draft').value === text) setDraft('');
      }
      stickToBottom = true;
    } else {
      current.state = 'failed';
      current.message = `Rejected: ${typeof data.error === 'string' ? data.error : 'command was not accepted'}. Your draft is retained; no automatic retry.`;
    }
  } catch {
    if (operation !== current) return;
    current.state = 'unknown';
    current.message = 'OUTCOME UNKNOWN. Pi may have received this command. Check the terminal before sending anything again. No automatic retry; your draft is retained.';
  }
  showOperation();
}

$('composer').addEventListener('submit', (event) => { event.preventDefault(); void submit('prompt'); });
$('abort').addEventListener('click', () => { void submit('abort'); });
$('resolve').addEventListener('click', () => {
  if (operation?.state !== 'unknown') return;
  operation = null;
  showOperation();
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
  $('login-button').disabled = true;
  try {
    const { response } = await request('/api/logout', {});
    if (!response.ok) throw new Error('logout');
  } catch {
    error('Local display cleared, but server logout could not be confirmed. Close this page and retry logout when connected. Any pending command may still run.');
  } finally {
    loggingOut = false;
    $('login-button').disabled = false;
    controls();
  }
});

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
  const projectId = route.projectId;
  if (managerBusy || managerUncertain || !fresh || !projectId) return;
  if (action === 'resume' && (!resumeChoice || !$('resume-exclusive').checked)) return;
  managerBusy = true;
  const version = generation;
  $('manager-status').textContent = 'Working… Do not repeat this request.';
  render();
  try {
    const payload = { id: crypto.randomUUID(), generation: service.generation, projectId };
    if (action === 'resume') payload.archiveId = resumeChoice.archiveId;
    const { response, data } = await request('/api/sessions', payload);
    if (version !== generation) return;
    if (!response.ok) {
      if (data.unknown || response.status >= 500) managerUncertain = true;
      throw new Error(data.unknown ? 'Outcome unknown. Inspect the conversation list before allowing another request.' : data.error || 'Request rejected.');
    }
    $('manager-status').textContent = '';
    resumeChoice = null;
    awaitingSession = data.sessionId;
    managerBusy = false;
    go({ view: 'chat', sessionId: data.sessionId });
    void poll();
  } catch (failure) {
    if (failure.name === 'AbortError' || failure instanceof TypeError) managerUncertain = true;
    if (version === generation) $('manager-status').textContent = managerUncertain ? 'Outcome unknown. Check the conversation list before allowing another request; nothing was retried.' : failure.message;
  } finally {
    managerBusy = false;
    render();
  }
}
$('manager-resolve').addEventListener('click', () => { managerUncertain = false; $('manager-status').textContent = ''; render(); });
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
      else { input.value = dialog.prefill || ''; input.maxLength = 8000; input.rows = 3; }
      form.append(input);
    }
    const actions = element('div', 'actions');
    const status = element('p'); status.setAttribute('role', 'status');
    const send = async (answer) => {
      for (const button of actions.children) button.disabled = true;
      status.textContent = 'Sending answer…';
      try {
        const { response, data } = await request('/api/command', { id: crypto.randomUUID(), sessionId: session.id, epoch: session.epoch, action: 'answer', dialogId: dialog.id, ...answer });
        status.textContent = response.ok && data.ok ? 'Answer submitted.' : data.unknown ? 'Outcome unknown. Do not submit again until state refreshes.' : data.error || 'Answer rejected.';
      } catch { status.textContent = 'Outcome unknown. Do not submit again until state refreshes.'; }
    };
    for (const [label, answer] of dialog.method === 'confirm' ? [['Allow', { confirmed: true }], ['Deny', { confirmed: false }], ['Cancel', { cancelled: true }]] : [['Send answer', null], ['Cancel', { cancelled: true }]]) {
      const button = element('button', '', label); button.type = 'button';
      button.addEventListener('click', () => void send(answer || { value: input.value })); actions.append(button);
    }
    form.addEventListener('submit', (event) => event.preventDefault());
    form.append(actions, status); container.append(form);
  }
  return dialogs.length ? container : null;
}

async function sessionAction(action) {
  const session = target();
  if (!session || !fresh) return;
  if (action === 'stop' && !window.confirm('Close this conversation? Active work stops. You can resume it later from its project page.')) return;
  const text = $('rename').value.trim();
  if (action === 'rename' && !text) return;
  $('session-action-status').textContent = 'Submitting…';
  try {
    const payload = { id: crypto.randomUUID(), sessionId: session.id, epoch: session.epoch, action,
      ...(action === 'rename' ? { name: text } : {}) };
    const { response, data } = await request('/api/command', payload);
    const ok = response.ok && data.ok;
    $('session-action-status').textContent = ok ? 'Submitted.' : data.error || 'Request rejected.';
    if (ok && action === 'stop') go({ view: 'home' }, { replace: true });
    await poll();
  } catch { $('session-action-status').textContent = 'Outcome unknown. Check refreshed session state before trying again.'; }
}
$('rename-form').addEventListener('submit', (event) => { event.preventDefault(); void sessionAction('rename'); });
$('close-session').addEventListener('click', () => void sessionAction('stop'));

// Restore the page after a reload; history keeps its state but never the transcript.
const initial = views[history.state?.view] ? history.state : { view: 'home', depth: 0 };
history.replaceState(initial, '', location.pathname);
show(initial);
void poll();
