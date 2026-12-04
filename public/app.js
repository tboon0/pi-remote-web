'use strict';

const $ = id => document.getElementById(id);
const unknown = 'This may have reached Pi. Check the chat before you send it again.';
let view = 'login', projectId, sessionId, changing = false, polling = false, atEnd = true;
let state = { projects: [], sessions: [] };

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
function home() {
  show('home');
  $('sessions').replaceChildren(...state.sessions.map(s =>
    card(s.name, `${state.projects.find(p => p.id === s.projectId)?.name ?? ''} · ${activity(s)}`, () => chat(s.id), 'live',
      s.dialogs?.length ? 'attention' : s.busy ? 'busy' : '')));
  if (!state.sessions.length) $('sessions').textContent = 'No live conversations. Choose a project below.';
  $('projects').replaceChildren(...state.projects.map(p => button(p.name, () => project(p))));
}
async function project(p) {
  projectId = p.id; show('project', p.name);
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
function start(archiveId) {
  return change('/api/sessions', { projectId, archiveId }, data => { chat(data.sessionId); void poll(); });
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
