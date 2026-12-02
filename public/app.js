'use strict';

const $ = id => document.getElementById(id);
const unknown = 'This may have reached Pi. Check the chat before you send it again.';
let view = 'login', projectId, sessionId, changing = false, polling = false;
let state = { projects: [], sessions: [] };

function node(tag, text) {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  return el;
}
function button(label, click) {
  const b = node('button', label); b.type = 'button'; b.onclick = click; return b;
}
function error(text = '') { $('error').textContent = text; $('error').hidden = !text; }
function show(next, title = 'Pi Remote') {
  view = next;
  for (const id of ['login', 'home', 'project', 'chat']) $(id).hidden = id !== view;
  $('back').hidden = view !== 'project' && view !== 'chat';
  $('logout').hidden = view !== 'home';
  $('title').textContent = title;
}
function controls() {
  for (const el of document.querySelectorAll('button,input,textarea,select')) el.disabled = changing;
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

function home() {
  show('home');
  $('sessions').replaceChildren(...state.sessions.map(s => button(s.name, () => chat(s.id))));
  if (!state.sessions.length) $('sessions').textContent = 'No live conversations. Choose a project below.';
  $('projects').replaceChildren(...state.projects.map(p => button(p.name, () => project(p))));
}
async function project(p) {
  projectId = p.id; show('project', p.name);
  $('archives').textContent = 'Loading…';
  try {
    const { archives } = await request(`/api/archives?projectId=${encodeURIComponent(p.id)}`);
    if (view !== 'project' || projectId !== p.id) return;
    $('archives').replaceChildren(...archives.map(a => button(a.name, () => {
      if (confirm(`Resume ${a.name}? Confirm this conversation is not open in another terminal.`)) start(a.archiveId);
    })));
    if (!archives.length) $('archives').textContent = 'No previous conversations.';
    controls();
  } catch (e) { error(e.status ? e.message : 'Could not load previous conversations'); }
}
function start(archiveId) {
  return change('/api/sessions', { projectId, archiveId }, data => { chat(data.sessionId); void poll(); });
}
function chat(id) {
  sessionId = id; $('draft').value = ''; show('chat', 'Conversation');
  renderChat(); controls();
}
function dialogForm(d) {
  const form = node('div'); form.className = 'notice';
  form.append(node('h3', d.title || 'Pi needs your answer'), node('p', d.message));
  const answer = fields => command('answer', { dialogId: d.id, ...fields }, () => form.remove());
  if (d.method === 'confirm') {
    form.append(button('Yes', () => answer({ confirmed: true })), button('No', () => answer({ confirmed: false })));
  } else {
    const input = node(d.method === 'select' ? 'select' : 'textarea');
    if (d.method === 'select') for (const option of d.options) input.append(node('option', option));
    else { input.value = d.prefill || ''; input.placeholder = d.placeholder || ''; }
    input.setAttribute('aria-label', d.title || 'Your answer');
    form.append(input, button('Send answer', () => answer({ value: input.value })));
  }
  form.append(button('Cancel', () => answer({ cancelled: true })));
  return form;
}
function renderChat() {
  const s = state.sessions.find(item => item.id === sessionId);
  $('title').textContent = s?.name || 'Conversation';
  $('status').textContent = !s ? 'Conversation unavailable' : s.status !== 'ready' ? s.status : s.busy ? 'Working' : 'Idle';
  const scroll = $('scroll');
  const atEnd = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 80;
  $('messages').replaceChildren(...(s?.messages || []).map(m => {
    const article = node('article');
    article.append(node('h3', m.role === 'user' ? 'You' : m.role === 'assistant' ? 'Pi' : 'Tool result'), node('pre', m.text));
    return article;
  }));
  $('live').textContent = s?.live || '';
  $('queued').replaceChildren(...(s?.queued || []).map(q => node('pre', `${q.mode === 'steer' ? 'Steer' : 'Follow-up'} queued: ${q.text}`)));
  // Leave inputs alone across polls so an answer in progress is not lost.
  const signature = JSON.stringify([sessionId, s?.dialogs]);
  if ($('dialogs').dataset.signature !== signature) {
    $('dialogs').replaceChildren(...(s?.dialogs || []).map(dialogForm));
    $('dialogs').dataset.signature = signature;
  }
  if (atEnd) scroll.scrollTop = scroll.scrollHeight;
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
$('login').onsubmit = async event => {
  event.preventDefault(); error();
  const credentials = { username: $('username').value, password: $('password').value };
  $('password').value = '';
  try { await request('/api/login', credentials); await poll(); }
  catch (e) { error(e.status ? e.message : 'Could not sign in'); }
};
$('logout').onclick = async () => {
  try { await request('/api/logout', {}); location.reload(); }
  catch (e) { error(e.status ? e.message : 'Could not confirm sign-out'); }
};
$('back').onclick = home;
$('start').onclick = () => start();
$('draft').oninput = controls;
$('composer').onsubmit = event => {
  event.preventDefault();
  if (!$('send').disabled) command('prompt', { text: $('draft').value, mode: $('mode').value }, () => { $('draft').value = ''; });
};
$('abort').onclick = () => command('abort');
$('close').onclick = () => { if (confirm('Close this conversation and stop its work?')) command('stop', {}, home); };
setInterval(poll, 1000);
document.addEventListener('visibilitychange', poll);
void poll();
