'use strict';

const $ = id => document.getElementById(id);
const unknown = 'This may have reached Pi. Check the chat before you send it again.';
let view = 'login', projectId, sessionId, changing = false, polling = false, atEnd = true;
let state = { projects: [], sessions: [] };
// The model list of the open project, and the model and thinking level chosen for new
// conversations. Kept in memory only: a reload goes back to Pi's defaults.
let catalog = null, pick = null;

function node(tag, text) {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  return el;
}
function button(label, click, className = '') {
  const b = node('button', label); b.type = 'button'; b.onclick = click; b.className = className; return b;
}
// Text for screen readers only, so roles stay clear without visible headings.
function hidden(text) { const s = node('span', text); s.className = 'sr'; return s; }
function error(text = '') { $('error').textContent = text; $('error').hidden = !text; }
function show(next, title = 'Pi Remote') {
  view = next;
  for (const id of ['login', 'home', 'project', 'chat']) $(id).hidden = id !== view;
  $('back').hidden = view !== 'project' && view !== 'chat';
  $('logout').hidden = view !== 'home';
  $('close').hidden = view !== 'chat';
  $('subtitle').hidden = true;
  $('title').textContent = title;
}
function controls() {
  // The draft stays editable: a phone closes the keyboard when a focused field turns disabled or read-only.
  for (const el of document.querySelectorAll('button,input,textarea:not(#draft),select')) el.disabled = changing;
  const session = state.sessions.find(s => s.id === sessionId);
  $('abort').disabled = changing || !session?.busy;
  $('send').disabled = changing || !session || !$('draft').value.trim();
}

async function request(path, body) {
  const response = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST', signal: AbortSignal.timeout(45000),
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error), { status: response.status });
  return data;
}
async function change(path, body, success = () => {}) {
  if (changing) return;
  changing = true; controls(); error();
  try { success(await request(path, body)); }
  catch (e) { error(!e.status || e.status === 504 ? unknown : e.message); }
  finally { changing = false; controls(); }
}
function command(action, fields = {}, success) {
  return change('/api/command', { sessionId, action, ...fields }, success);
}

// A button with a label line and a smaller detail line, such as a date or state.
function card(label, detail, click, className = '', detailClass = '') {
  const b = button(undefined, click, `card ${className}`);
  const meta = node('span', detail); meta.className = `meta ${detailClass}`;
  b.append(node('span', label), meta);
  return b;
}
function activity(s) {
  return s.dialogs?.length ? 'Needs your answer' : s.status !== 'ready' ? s.status : s.busy ? 'Working' : 'Idle';
}
const folder = [];
function home() {
  const [root, ...projects] = state.projects;
  const current = folder.at(-1) ?? root;
  const prefix = folder.length ? `${current.name}/` : '';
  const title = prefix ? current.name.split('/').at(-1) : root.name;
  show('home', prefix ? title : undefined);
  $('back').hidden = !prefix;
  $('overview').hidden = !!prefix;
  const shortcut = button(`${title} (${prefix ? 'this folder' : 'root'})`, () => project(current));
  const children = [], folders = new Set();
  for (const p of projects) {
    if (!p.name.startsWith(prefix)) continue;
    const [name, child] = p.name.slice(prefix.length).split('/', 2);
    if (child) folders.add(name);
    else children.push(p);
  }
  $('projects').replaceChildren(shortcut, ...children.map(p => {
    const name = p.name.slice(prefix.length);
    return folders.has(name) ? button(`${name} ›`, () => { folder.push(p); home(); })
      : button(name, () => project(p));
  }));
  if (prefix) return;
  $('sessions').replaceChildren(...state.sessions.map(s =>
    card(s.name, `${state.projects.find(p => p.id === s.projectId)?.name ?? ''} · ${activity(s)}`, () => chat(s.id), 'live',
      s.dialogs?.length ? 'attention' : s.busy ? 'busy' : '')));
  if (!state.sessions.length) $('sessions').textContent = 'No live conversations. Choose a project below.';
}
const key = m => m ? `${m.provider}\n${m.id}` : '';
// A model name and its thinking level as two spans, so a line breaks between them.
function modelLabel(el, name, thinking) {
  const level = node('span', thinking && `Thinking: ${thinking}`); level.className = 'thinking';
  el.replaceChildren(node('span', name), ' ', ...(thinking ? [level] : []));
}
const modelOf = p => catalog?.models?.find(m => key(m) === key(p));
// A button in a radio group, such as a model row or a thinking-level pill.
function radio(el, value, click) {
  el.setAttribute('role', 'radio'); el.dataset.value = value; el.onclick = click; return el;
}
// Keep the thinking level if the model offers it, else Pi's default, else the model's first.
function choose(m, thinking) {
  const levels = m.levels, fallback = catalog.defaults?.thinking;
  pick = { provider: m.provider, id: m.id,
    thinking: levels.includes(thinking) ? thinking : levels.includes(fallback) ? fallback : levels[0] };
  renderSetup();
}
function openSetup(open) {
  $('setup-panel').hidden = !open; $('setup-toggle').setAttribute('aria-expanded', String(open));
  // Centre the chosen model in the list without scrolling the page.
  const list = $('model-list'), row = list.querySelector('[aria-checked="true"]');
  if (open && row) {
    const l = list.getBoundingClientRect(), r = row.getBoundingClientRect();
    list.scrollTop += r.top - l.top - (l.height - r.height) / 2;
  }
}
function renderSetup() {
  const m = modelOf(pick);
  if (m) modelLabel($('setup-summary'), m.name, pick.thinking);
  else $('setup-summary').textContent = catalog ? "Pi's default model" : 'Loading models…';
  $('setup-note').textContent = catalog?.error ? `${catalog.error}. New conversations use Pi's defaults.` : 'Model for new conversations';
  $('setup-toggle').querySelector('.change').hidden = !catalog?.models;
  for (const row of $('model-list').children) row.setAttribute('aria-checked', String(row.dataset.value === key(m)));
  if ($('thinking').dataset.model !== key(m)) {
    $('thinking').replaceChildren(...(m?.levels ?? []).map(level =>
      radio(button(level, undefined, 'pill'), level, () => choose(m, level))));
    $('thinking').dataset.model = key(m);
  }
  for (const pill of $('thinking').children) pill.setAttribute('aria-checked', String(pill.dataset.value === pick?.thinking));
  $('thinking-group').hidden = !m?.levels.length;
}
async function loadModels(p) {
  catalog = null; openSetup(false); $('model-list').replaceChildren(); renderSetup();
  try {
    const list = await request(`/api/models?projectId=${encodeURIComponent(p.id)}`);
    if (view !== 'project' || projectId !== p.id) return;
    catalog = { projectId: p.id, models: list.models, defaults: list.defaults };
    $('model-list').replaceChildren(...list.models.map(m => radio(card(m.name, m.provider, undefined, 'choice'), key(m), () => choose(m, pick?.thinking))));
    const current = modelOf(pick) ? pick : list.defaults, m = modelOf(current);
    pick = null;
    if (m) choose(m, current.thinking);
    controls();
  } catch (e) {
    if (view !== 'project' || projectId !== p.id) return;
    catalog = { projectId: p.id, error: e.status ? e.message : 'Could not load models' };
  }
  renderSetup();
}
async function project(p) {
  projectId = p.id; show('project', p.name);
  void loadModels(p);
  $('archives').textContent = 'Loading…';
  try {
    const { archives } = await request(`/api/archives?projectId=${encodeURIComponent(p.id)}`);
    if (view !== 'project' || projectId !== p.id) return;
    $('archives').replaceChildren(...archives.map(a => {
      const date = new Date(a.modified);
      const when = isNaN(date) ? '' : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
      const label = a.name || a.firstMessage || 'Untitled session';
      return card(label, when, () => {
        if (confirm(`Resume "${label}"${when ? ` from ${when}` : ''}? Confirm this conversation is not open in another terminal.`)) start(a.archiveId);
      });
    }));
    if (!archives.length) $('archives').textContent = 'No previous conversations.';
    controls();
  } catch (e) { error(e.status ? e.message : 'Could not load previous conversations'); }
}
// A new conversation starts with the chosen model; a resumed one keeps its own.
function start(archiveId) {
  const m = !archiveId && catalog?.projectId === projectId && modelOf(pick);
  const choice = m ? { provider: m.provider, model: m.id, thinking: pick.thinking } : {};
  return change('/api/sessions', { projectId, archiveId, ...choice }, data => { chat(data.sessionId); void poll(); });
}
function chat(id) {
  sessionId = id; $('draft').value = ''; atEnd = true; show('chat', 'Conversation');
  renderChat(); controls();
}
function dialogForm(d) {
  const form = node('div'); form.className = 'dialog';
  form.append(node('h3', d.title || 'Pi needs your answer'));
  if (d.message) form.append(node('p', d.message));
  const buttons = node('div'); buttons.className = 'actions';
  const answer = fields => command('answer', { dialogId: d.id, ...fields }, () => form.remove());
  if (d.method === 'confirm') {
    buttons.append(button('Yes', () => answer({ confirmed: true })), button('No', () => answer({ confirmed: false }), 'secondary'));
  } else {
    const input = node(d.method === 'select' ? 'select' : 'textarea');
    if (d.method === 'select') for (const option of d.options) input.append(node('option', option));
    else { input.value = d.prefill || ''; input.placeholder = d.placeholder || ''; }
    input.setAttribute('aria-label', d.title || 'Your answer');
    form.append(input);
    buttons.append(button('Send answer', () => answer({ value: input.value })));
  }
  buttons.append(button('Cancel', () => answer({ cancelled: true }), 'secondary'));
  form.append(buttons);
  return form;
}
// Monospace block for a tool call or result, with a small visible tag such as "bash".
function toolBlock(role, tag, text) {
  const pre = node('pre'); pre.className = 'tool';
  const label = node('span', tag); label.className = 'tag';
  pre.append(hidden(role), label, text);
  return pre;
}
// Each user prompt is its own card. Pi's replies, tool calls and tool results up to the
// next prompt share one card. The server writes each tool call as a line: `[Tool: name] summary`.
function messageCards(messages) {
  const cards = [];
  let pi;
  for (const m of messages) {
    if (m.role === 'user') {
      const article = node('article'); article.className = 'user';
      article.append(hidden('You: '), node('p', m.text));
      cards.push(article); pi = undefined; continue;
    }
    if (!pi) { pi = node('article'); pi.className = 'pi'; pi.append(hidden('Pi: ')); cards.push(pi); }
    if (m.role === 'toolResult') { pi.append(toolBlock('Tool result: ', 'result', m.text)); continue; }
    let text = [];
    const flush = () => { if (text.length) pi.append(node('p', text.join('\n'))); text = []; };
    for (const line of m.text.split('\n')) {
      const tool = /^\[Tool: (.*?)\](?: (.*))?$/.exec(line);
      if (!tool) { text.push(line); continue; }
      flush(); pi.append(toolBlock('Tool call: ', tool[1] || 'tool', tool[2] || ''));
    }
    flush();
  }
  return cards;
}
function renderChat() {
  const s = state.sessions.find(item => item.id === sessionId);
  $('title').textContent = s?.name || 'Conversation';
  // The server label is "name · Thinking: level", or just the name.
  const [name, thinking] = (s?.model || '').split(' · Thinking: ');
  modelLabel($('subtitle'), name, thinking); $('subtitle').hidden = !s?.model;
  $('status').textContent = s ? activity(s) : 'Conversation unavailable';
  $('status').className = s?.dialogs?.length ? 'attention' : s?.busy ? 'busy' : '';
  $('messages').replaceChildren(...messageCards(s?.messages || []));
  $('live').textContent = s?.live || '';
  $('queued').replaceChildren(...(s?.queued || []).map(q => node('p', `${q.mode === 'steer' ? 'Steer' : 'Follow-up'} queued: ${q.text}`)));
  // Leave inputs alone across polls so an answer in progress is not lost.
  const signature = JSON.stringify([sessionId, s?.dialogs]);
  if ($('dialogs').dataset.signature !== signature) {
    $('dialogs').replaceChildren(...(s?.dialogs || []).map(dialogForm));
    $('dialogs').dataset.signature = signature;
    if (s?.dialogs?.length) atEnd = true;
  }
  if (atEnd) $('scroll').scrollTop = $('scroll').scrollHeight;
}
async function poll() {
  if (document.hidden || polling) return;
  polling = true;
  try {
    state = await request('/api/state');
    if (view === 'login' || view === 'home') home();
    if (view === 'chat') renderChat();
    controls();
  } catch (e) {
    if (e.status === 401) {
      if (view !== 'login') location.reload();
      else show('login');
    } else if (!$('error').textContent) error('Could not update the chat');
  } finally { polling = false; }
}
function showPassword(visible) {
  $('password').type = visible ? 'text' : 'password';
  const label = visible ? 'Hide' : 'Show';
  $('toggle-password').textContent = label;
  $('toggle-password').setAttribute('aria-label', `${label} password`);
}
$('toggle-password').onmousedown = event => event.preventDefault();
$('toggle-password').onclick = () => showPassword($('password').type === 'password');
$('login').onsubmit = async event => {
  event.preventDefault(); error();
  $('username').value = $('username').value.trim();
  const credentials = { username: $('username').value, password: $('password').value };
  $('password').value = '';
  showPassword(false);
  try { await request('/api/login', credentials); await poll(); }
  catch (e) { error(e.status ? e.message : 'Could not sign in'); }
};
$('logout').onclick = async () => {
  try { await request('/api/logout', {}); location.reload(); }
  catch (e) { error(e.status ? e.message : 'Could not confirm sign-out'); }
};
$('back').onclick = () => {
  if (view === 'home') folder.pop();
  home();
};
$('start').onclick = () => start();
$('setup-toggle').onclick = () => { if (catalog?.models) openSetup($('setup-panel').hidden); };
$('setup-done').onclick = () => { openSetup(false); $('setup-toggle').focus(); };
$('draft').oninput = controls;
// Tapping Send must not move focus off the draft, or the phone keyboard closes.
$('send').onmousedown = event => event.preventDefault();
$('composer').onsubmit = event => {
  event.preventDefault();
  const text = $('draft').value;
  // Keep anything typed while the prompt was being sent, then show the end of the chat.
  if (!$('send').disabled) command('prompt', { text, mode: $('mode').value }, () => {
    const draft = $('draft').value;
    if (draft.startsWith(text)) $('draft').value = draft.slice(text.length).trimStart();
    atEnd = true; $('scroll').scrollTop = $('scroll').scrollHeight;
  });
};
// Stay at the latest message when the chat area shrinks, such as when the keyboard opens.
$('scroll').onscroll = () => { const s = $('scroll'); atEnd = s.scrollHeight - s.scrollTop - s.clientHeight < 80; };
new ResizeObserver(() => { if (atEnd) $('scroll').scrollTop = $('scroll').scrollHeight; }).observe($('scroll'));
$('abort').onclick = () => command('abort');
$('close').onclick = () => { if (confirm('Close this conversation and stop its work?')) command('stop', {}, home); };
setInterval(poll, 1000);
document.addEventListener('visibilitychange', poll);
void poll();
