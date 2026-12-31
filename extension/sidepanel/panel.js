import { PROVIDERS, listModels } from '../lib/models.js';
import { runAgent } from '../lib/agent.js';
import TOOL_DEFS from '../lib/tools.json' with { type: 'json' };
import { questionLines, blockedBy, siteEntry, isWebUrl, webTab, hereLine } from '../lib/guard.js';
import { claudeReader, rawCall } from '../lib/claude-view.js';
import { markdown } from '../lib/markdown.js';
import { stepTitle } from '../lib/steps.js';

const $ = id => document.getElementById(id);
const windowId = (await chrome.windows.getCurrent()).id;
const port = chrome.runtime.connect({ name: 'panel' });
port.postMessage({ kind: 'hello', windowId });

let settings = {
  lane: 'api', provider: 'anthropic', apiKeys: {}, models: {}, baseUrls: {}, maxSteps: 60, textTools: {}, askOutside: true, blockedSites: [], toolServers: {},
  ...(await chrome.storage.local.get('settings')).settings,
};
// Conversations: the last 30 are kept, newest first. Pictures are never stored.
const MAX_CONVOS = 30;
const fresh = () => ({ id: `v${Date.now()}`, title: '', updated: Date.now(), items: [], messages: [], claudeSession: null });
let { convos, convo: oldConvo } = await chrome.storage.local.get(['convos', 'convo']);
if (!Array.isArray(convos)) convos = oldConvo?.items?.length ? [{ ...fresh(), ...oldConvo, title: oldConvo.items.find(i => i.role === 'user')?.text.slice(0, 80) || '' }] : [];
let convo = convos[0] || fresh();
let hostStatus = { connected: false };
let running = null; // { abort(), kind }
let hereTab = null; // the tab the person is looking at (see "the tab Octopus works on")
let skipHere = false;

// ---------- request/response over the port ----------

let seq = 0;
const waiting = new Map();
function ask(kind, body) {
  const id = `p${Date.now()}_${seq++}`;
  return new Promise(resolve => {
    waiting.set(id, resolve);
    port.postMessage({ kind, id, windowId, ...body });
  }).finally(() => waiting.delete(id));
}
function askHost(msg) {
  const id = `h${Date.now()}_${seq++}`;
  return new Promise(resolve => {
    waiting.set(id, resolve);
    port.postMessage({ kind: 'host', msg: { ...msg, id } });
    setTimeout(() => waiting.has(id) && resolve({ type: 'error', message: 'The companion did not answer in 60 s' }), 60000);
  }).finally(() => waiting.delete(id));
}

const claudeHandlers = new Map();
port.onMessage.addListener(m => {
  if (m.kind === 'tool_result') waiting.get(m.id)?.(m.result);
  else if (m.kind === 'confirm') confirmAction(m);
  else if (m.kind === 'confirm_close') closeConfirm(m.id);
  else if (m.kind === 'host_status') { hostStatus = m.status; renderHost(); }
  else if (m.kind === 'activity') addActivity(m.entry, true);
  else if (m.kind === 'activity_list') { $('activityList').textContent = ''; m.activity.forEach(e => addActivity(e, true)); activityEmpty(); }
  else if (m.kind === 'host') {
    const msg = m.msg;
    if (msg.run_id && claudeHandlers.has(msg.run_id)) claudeHandlers.get(msg.run_id)(msg);
    else if (msg.id && waiting.has(msg.id)) waiting.get(msg.id)(msg);
    else if (msg.type === 'error' && msg.ref && claudeHandlers.has(msg.ref)) claudeHandlers.get(msg.ref)({ type: 'claude_done', error: msg.message });
  }
});

// ---------- rendering ----------

function esc(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
const md = markdown;

const ICON = {
  done: '<svg viewBox="0 0 14 14" aria-hidden="true"><path d="M2.5 7.5l3 3 6-7"/></svg>',
  bad: '<svg viewBox="0 0 14 14" aria-hidden="true"><path d="M3 3l8 8M11 3l-8 8"/></svg>',
};

function addItem(item, save = true) {
  const node = renderItem(item);
  const log = $('log');
  log.append(node);
  log.scrollTop = log.scrollHeight;
  if (save) { convo.items.push({ ...item, image: undefined }); saveConvo(); }
  return node;
}

function renderItem(item) {
  let node;
  if (item.role === 'saved') {
    node = document.createElement('div');
    node.className = 'msg saved';
    node.append(item.text);
    for (const p of item.paths) {
      const row = document.createElement('div');
      row.className = 'path';
      const code = document.createElement('code');
      code.textContent = p;
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'link';
      copy.textContent = 'Copy path';
      copy.addEventListener('click', async () => {
        await navigator.clipboard.writeText(p).then(() => (copy.textContent = 'Copied'), () => (copy.textContent = 'Select the path to copy it'));
      });
      row.append(code, copy);
      node.append(row);
    }
  } else if (item.role === 'tool') {
    // A step: its sentence, with the raw call and result one click away and its picture shown.
    // Old saved steps carry "✓ name args" titles; the mark is taken from them and the rest shown as it was.
    const state = item.pending ? 'pending' : item.bad || /^✗/.test(item.title) ? 'bad' : 'done';
    const what = String(item.title || '').replace(/^(✓|✗|→|…) /, '');
    node = document.createElement('div');
    node.className = `tool ${state}`;
    const raw = [item.call, item.detail].filter(Boolean).join('\n\n');
    node.innerHTML = `<details><summary><span class="mark" aria-label="${state === 'bad' ? 'failed' : state === 'pending' ? 'running' : 'done'}">${ICON[state] || ''}</span><span class="what">${esc(what)}</span>${raw ? '<span class="more">details</span>' : ''}</summary>${raw ? `<div class="detail"><pre>${esc(raw)}</pre></div>` : ''}</details>`;
    if (!raw) node.querySelector('summary').addEventListener('click', e => e.preventDefault());
    if (item.image) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'shot';
      b.setAttribute('aria-label', 'Open the picture larger');
      const img = document.createElement('img');
      img.alt = `Picture from the step: ${what}`;
      img.src = item.image;
      b.append(img);
      b.addEventListener('click', () => { $('viewerImg').src = item.image; $('viewer').showModal(); });
      node.append(b);
    }
  } else {
    node = document.createElement('div');
    node.className = `msg ${item.role}`;
    if (item.role === 'assistant') node.innerHTML = md(item.text);
    else node.textContent = item.text;
  }
  return node;
}

function streamingNode() {
  const node = addItem({ role: 'assistant', text: '' }, false);
  let text = '';
  return {
    add(d) { text += d; node.innerHTML = md(text); $('log').scrollTop = $('log').scrollHeight; },
    done() { if (text.trim()) { convo.items.push({ role: 'assistant', text }); saveConvo(); } else node.remove(); },
    get text() { return text; },
  };
}

function stripImages(messages) {
  return messages.map(m => Array.isArray(m.content) ? { ...m, content: m.content.map(b => b.type === 'tool_result'
    ? { ...b, content: (b.content || []).map(c => c.type === 'image' ? { type: 'text', text: '[screenshot not kept]' } : c) }
    : b.type === 'image' ? { type: 'text', text: '[image not kept]' } : b) } : m);
}

let saveTimer;
function saveConvo() {
  if (!convo.title) convo.title = convo.items.find(i => i.role === 'user')?.text.replace(/\s+/g, ' ').slice(0, 80) || '';
  $('chatTitle').textContent = convo.title || 'New conversation';
  clearTimeout(saveTimer);
  saveTimer = setTimeout(storeConvo, 300);
}
// Writes the open conversation now. Called before another one replaces it, so nothing is lost.
function storeConvo() {
  clearTimeout(saveTimer);
  if (!convo.items.length) return;
  convo.updated = Date.now();
  const kept = { ...convo, messages: stripImages(convo.messages), items: convo.items.map(i => ({ ...i, image: undefined })) };
  convos = [kept, ...convos.filter(c => c.id !== convo.id)].slice(0, MAX_CONVOS);
  chrome.storage.local.set({ convos });
  chrome.storage.local.remove('convo');
}

function renderConvo() {
  $('log').textContent = '';
  for (const it of convo.items) addItem(it, false);
  if (!convo.items.length) addItem({ role: 'hint', text: 'Ask Octopus to do something in this browser: "find the cheapest 1 kg PETG on these three sites", "fill this form from my notes", "summarize this page".' }, false);
  $('chatTitle').textContent = convo.title || 'New conversation';
  renderWelcome();
}

function setBusy(b, label = '') {
  $('send').hidden = b; $('stop').hidden = !b; $('status').textContent = label;
  $('ask').classList.toggle('busy', b);
  $('prompt').disabled = false;
}

// The state line above the message box: companion, lane, model, and (from renderHere) the tab.
function laneInfo() {
  $('lane').value = settings.lane;
  const dot = $('hostDot');
  dot.className = `dot ${hostStatus.connected ? 'on' : 'off'}`;
  dot.title = hostStatus.connected ? 'The companion is connected' : 'The companion is not connected';
  dot.setAttribute('aria-label', dot.title);
  if (settings.lane === 'claude') {
    $('laneInfo').textContent = !hostStatus.connected ? 'needs the companion' : hostStatus.claude ? 'Claude Code' : 'Claude Code not found';
  } else {
    const p = PROVIDERS[settings.provider];
    $('laneInfo').textContent = settings.models[settings.provider] || p?.defaultModel || 'pick a model in Settings';
  }
  $('laneInfo').title = settings.lane === 'claude' ? 'Your signed-in Claude Code on this computer' : `${PROVIDERS[settings.provider]?.name || settings.provider}: ${$('laneInfo').textContent}`;
}

// ---------- the two lanes ----------

async function companionTools() {
  if (!hostStatus.connected) return [];
  const r = await askHost({ type: 'mcp_list' });
  if (r.type !== 'mcp_list_result') return [];
  for (const e of r.errors || []) addItem({ role: 'notice', text: `Tool server ${e.server} did not start: ${e.message}` }, false);
  // A server's tools reach the agent only after the person switched it on in Settings; the public page
  // reader is filtered by the companion and always on.
  return (r.tools || []).filter(t => t.plain_reader || settings.toolServers?.[t.server] === true).map(t => ({ ...t, name: `${t.server}__${t.name}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64), server: t.server, remote: t.name }));
}

// ---------- the tab Octopus works on ----------
// The tab the person is looking at when they send a message is usable for that run only, in either lane.
// They can leave it out for one message.

async function refreshHere() {
  [hereTab] = await chrome.tabs.query({ active: true, windowId });
  renderHere();
}

function hereProblem(t) {
  const url = t.pendingUrl || t.url || '';
  if (!isWebUrl(url) || !webTab(t)) return 'This tab is not a web page. Octopus works on web pages only.';
  const site = blockedBy(url, settings.blockedSites) || blockedBy(t.url, settings.blockedSites);
  if (site) return `Octopus never touches ${site}: it is blocked in Settings.`;
  return null;
}

function renderHere() {
  const box = $('here');
  box.hidden = !hereTab;
  $('hereToggle').hidden = $('savePage').hidden = !hereTab;
  if (!hereTab) return;
  const text = $('hereText');
  const problem = hereProblem(hereTab);
  text.textContent = '';
  $('hereToggle').hidden = !!problem;
  $('savePage').hidden = !!problem || !hostStatus.connected;
  if (problem) { text.textContent = problem; return; }
  if (skipHere) {
    text.textContent = 'Not using this tab for your next message';
    $('hereToggle').textContent = 'Use it';
    return;
  }
  const url = hereTab.pendingUrl || hereTab.url;
  const name = document.createElement('strong');
  name.textContent = hereTab.title || new URL(url).host;
  text.append('Working on ', name);
  text.title = `${hereTab.title || ''}\n${url}`;
  $('hereToggle').textContent = "Don't use this tab";
}

// At send time: the tab this message may use, or null. "Don't use this tab" lasts one message.
function takeHere() {
  const t = hereTab && !skipHere && !hereProblem(hereTab) ? hereTab : null;
  skipHere = false;
  renderHere();
  return t;
}

chrome.tabs.onActivated.addListener(i => { if (i.windowId === windowId) refreshHere(); });
chrome.tabs.onUpdated.addListener((id, ch) => { if (id === hereTab?.id && (ch.title || ch.url || ch.status)) refreshHere(); });
$('hereToggle').addEventListener('click', () => { skipHere = !skipHere; renderHere(); });

// Save page: the page as text and a picture of it, into the save folder, with no model call.
$('savePage').addEventListener('click', async () => {
  const t = hereTab;
  if (!t || hereProblem(t)) return;
  $('savePage').disabled = true;
  try {
    const paths = [];
    for (const args of [{ page: t.id }, { screenshot: t.id }]) {
      const r = await ask('tool', { tool: 'save', args, here: t.id });
      const msg = (r.content || []).map(c => c.text || '').join(' ');
      if (r.isError) throw new Error(msg.replace(/^save failed: /, ''));
      paths.push(msg.replace(/^Saved /, ''));
    }
    document.querySelectorAll('#log .hint').forEach(n => n.remove());
    addItem({ role: 'saved', text: `Saved "${t.title || 'this page'}"`, paths });
  } catch (e) {
    addItem({ role: 'error', text: `Could not save the page: ${e.message}` });
  } finally { $('savePage').disabled = false; }
});

async function runApi(prompt, here) {
  const provider = settings.provider;
  const cfg = {
    provider, apiKey: settings.apiKeys[provider], baseUrl: settings.baseUrls[provider],
    model: settings.models[provider] || PROVIDERS[provider]?.defaultModel, textTools: settings.textTools[provider],
  };
  if (!cfg.model) throw new Error('Pick a model in Settings first');
  const extra = await companionTools();
  // batch and resize_window are for outside agents; the panel's agent works one checked step at a time.
  // With Scrapling's plain reader up, fetch_url is left out: the reader does the same job better.
  const reader = extra.some(t => t.plain_reader);
  const tools = [...TOOL_DEFS.filter(t => t.name !== 'batch' && t.name !== 'resize_window' && !(reader && t.name === 'fetch_url')), ...extra];
  if (here) prompt += hereLine(here);
  const byName = new Map(extra.map(t => [t.name, t]));
  // A companion tool is told by its own name on its server (scrapling__make_request reads a page).
  const stepOf = call => { const t = byName.get(call.name); return stepTitle(t ? (t.plain_reader ? `mcp__scrapling__${t.remote}` : `mcp__${t.server}__${t.remote}`) : call.name, call.input); };
  let pending = null;
  convo.messages.push({ role: 'user', content: [{ type: 'text', text: prompt }] });
  const ctl = new AbortController();
  running = { abort: () => ctl.abort(), kind: 'api' };
  let stream = streamingNode();
  const out = await runAgent({
    cfg, messages: convo.messages, tools, signal: ctl.signal, maxSteps: settings.maxSteps,
    hooks: {
      onText: d => stream.add(d),
      onNotice: t => addItem({ role: 'notice', text: t }),
      onToolStart: call => {
        stream.done();
        const words = stepOf(call);
        pending = addItem({ role: 'tool', title: words, pending: true }, false);
        setBusy(true, 'Working…');
      },
      onToolEnd: (call, r) => {
        const txt = (r.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n');
        const img = (r.content || []).find(c => c.type === 'image');
        const item = { role: 'tool', title: stepOf(call), call: rawCall(call.name, call.input), detail: txt.slice(0, 4000), bad: !!r.isError, image: img ? `data:${img.mimeType};base64,${img.data}` : undefined };
        const node = renderItem(item);
        if (pending) pending.replaceWith(node); else $('log').append(node);
        pending = null;
        convo.items.push({ ...item, image: undefined });
        saveConvo();
        stream = streamingNode();
        setBusy(true, 'Thinking…');
      },
      runTool: async (name, args) => {
        const remote = byName.get(name);
        if (remote) {
          const r = await askHost({ type: 'mcp_call', server: remote.server, tool: remote.remote, args });
          return r.type === 'mcp_call_result' ? r.result : { content: [{ type: 'text', text: r.message || 'companion error' }], isError: true };
        }
        return ask('tool', { tool: name, args, here: here?.id });
      },
    },
  });
  stream.done();
  pending?.remove();
  const line = usageLine(out.usage);
  if (line && out.stopped !== 'stop') addItem({ role: 'cost', text: line });
  if (out.textTools && !settings.textTools[provider]) { settings.textTools[provider] = true; chrome.storage.local.set({ settings }); }
  if (out.stopped === 'steps') addItem({ role: 'notice', text: `Stopped after ${settings.maxSteps} steps. Say "continue" to go on.` });
  if (out.stopped === 'stop') addItem({ role: 'notice', text: 'Stopped.' });
  saveConvo();
}

// After a key-lane answer: tokens in and out for the whole task, and the cached share when the provider says.
function usageLine(u = {}) {
  const k = n => (n >= 10000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  if (!u.input_tokens && !u.output_tokens) return null;
  const read = u.cache_read_input_tokens || 0;
  const all = (u.input_tokens || 0) + read + (u.cache_creation_input_tokens || 0);
  return `${k(all)} tokens in, ${k(u.output_tokens || 0)} out` + (read ? ` · ${Math.round((100 * read) / all)} % read from cache` : '');
}

function runClaude(prompt, here) {
  if (!hostStatus.connected) throw new Error('The Claude lane needs the companion. Settings shows how to install it.');
  const run_id = crypto.randomUUID();
  const read = claudeReader();
  const steps = new Map(); // tool_use id -> its node in the log while it runs
  let stream = streamingNode();
  let stopping = false;
  let ended = false;
  return new Promise(resolve => {
    running = { abort: () => { stopping = true; port.postMessage({ kind: 'host', msg: { type: 'claude_stop', run_id } }); }, kind: 'claude' };
    claudeHandlers.set(run_id, msg => {
      if (msg.type === 'claude_event') {
        for (const a of read(msg.event)) {
          if (a.kind === 'session') convo.claudeSession = a.id;
          else if (a.kind === 'text') stream.add(a.text);
          else if (a.kind === 'step') {
            stream.done();
            steps.set(a.id, addItem(a.item, false));
            stream = streamingNode();
            setBusy(true, 'Working…');
          } else if (a.kind === 'done') {
            const node = renderItem(a.item);
            const old = steps.get(a.id);
            if (old) { old.replaceWith(node); steps.delete(a.id); } else $('log').append(node);
            convo.items.push({ ...a.item, image: undefined });
            saveConvo();
          } else if (a.kind === 'answer') stream.add(a.text);
          else if (a.kind === 'error') { stream.done(); stream = streamingNode(); addItem({ role: 'error', text: a.text }); ended = true; }
          else if (a.kind === 'halted') { addItem({ role: 'notice', text: stopping ? 'Stopped. Send another message to go on from here.' : 'Claude stopped before it finished.' }); ended = true; }
          else if (a.kind === 'cost') { stream.done(); stream = streamingNode(); addItem({ role: 'cost', text: a.text }); }
        }
      } else if (msg.type === 'claude_done') {
        stream.done();
        for (const node of steps.values()) node.remove();
        if (msg.error) addItem({ role: 'error', text: msg.error });
        else if (stopping && !ended) addItem({ role: 'notice', text: 'Stopped. Send another message to go on from here.' });
        else if (msg.code && msg.code !== 0 && !ended) addItem({ role: 'error', text: `Claude Code exited with code ${msg.code}. ${msg.stderr || ''}`.trim() });
        claudeHandlers.delete(run_id);
        saveConvo();
        resolve();
      }
    });
    // The service worker lets this run use the tab in `here` until the companion reports it done.
    port.postMessage({ kind: 'host', msg: { type: 'claude_run', run_id, prompt: here ? prompt + hereLine(here) : prompt, resume: convo.claudeSession, here: here?.id } });
  });
}

// A question from the service worker's confirm gate, for any caller. The answer goes back over the port;
// a beat while it is open keeps the service worker from being stopped mid-question.
let asking = null;
function confirmAction(q) {
  closeConfirm(asking?.id);
  const [title, what] = questionLines(q);
  $('confirmTitle').textContent = title;
  $('confirmText').textContent = what;
  const d = $('confirm');
  const end = Date.now() + q.seconds * 1000;
  const tick = () => { $('confirmLeft').textContent = `No answer in ${Math.max(0, Math.round((end - Date.now()) / 1000))} s counts as no.`; port.postMessage({ kind: 'alive' }); };
  tick();
  asking = { id: q.id, beat: setInterval(tick, 1000) };
  // The buttons answer at once; the close event covers Escape. (The close event alone arrives late,
  // or not at all, while the panel's tab is in the background.)
  const done = yes => { if (asking?.id !== q.id) return; port.postMessage({ kind: 'confirm_answer', id: q.id, yes }); closeConfirm(q.id); };
  for (const b of d.querySelectorAll('button')) b.onclick = e => { e.preventDefault(); done(b.value === 'yes'); };
  d.onclose = () => done(false);
  d.showModal();
  d.querySelector('button[value=no]').focus();
}
function closeConfirm(id) {
  if (!asking || asking.id !== id) return;
  clearInterval(asking.beat);
  asking = null;
  const d = $('confirm');
  d.onclose = null;
  if (d.open) d.close();
}

$('ask').addEventListener('submit', async e => {
  e.preventDefault();
  const prompt = $('prompt').value.trim();
  if (!prompt || running) return;
  $('prompt').value = '';
  document.querySelectorAll('#log .hint').forEach(n => n.remove());
  addItem({ role: 'user', text: prompt });
  setBusy(true, 'Thinking…');
  try {
    const here = takeHere();
    if (settings.lane === 'claude') await runClaude(prompt, here);
    else await runApi(prompt, here);
  } catch (err) {
    addItem({ role: 'error', text: err.message });
  } finally {
    running = null;
    setBusy(false);
  }
});
$('prompt').addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('ask').requestSubmit(); }
});
$('stop').addEventListener('click', () => running?.abort());
function newChat() {
  if (running) return;
  storeConvo();
  convo = fresh();
  show('chat');
  renderConvo();
}
$('newChat').addEventListener('click', newChat);
$('newChat2').addEventListener('click', newChat);
$('lane').addEventListener('change', () => { settings.lane = $('lane').value; $('laneSet').value = settings.lane; chrome.storage.local.set({ settings }); laneInfo(); renderWelcome(); });

// ---------- conversations ----------

$('chatsBtn').addEventListener('click', () => show('chats'));
function renderChats() {
  const list = $('chatList');
  list.textContent = '';
  const all = convo.items.length && !convos.some(c => c.id === convo.id) ? [convo, ...convos] : convos;
  if (!all.length) { const li = document.createElement('li'); li.className = 'empty'; li.textContent = 'No conversations yet.'; list.append(li); return; }
  for (const c of all) {
    const li = document.createElement('li');
    if (c.id === convo.id) li.className = 'current';
    const b = document.createElement('button');
    b.type = 'button';
    const t = document.createElement('span');
    t.textContent = c.title || 'Untitled';
    const w = document.createElement('span');
    w.className = 'when';
    w.textContent = new Date(c.updated).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    b.append(t, w);
    b.addEventListener('click', () => {
      if (running) return;
      storeConvo();
      convo = structuredClone(convos.find(x => x.id === c.id) || c);
      show('chat');
      renderConvo();
    });
    li.append(b);
    list.append(li);
  }
}

// ---------- views ----------

function show(view) {
  const navView = view === 'chats' ? 'chat' : view;
  document.querySelectorAll('nav button').forEach(x => { x.classList.toggle('on', x.dataset.view === navView); x.toggleAttribute('aria-current', x.dataset.view === navView); });
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('on', v.id === view));
  if (view === 'chats') renderChats();
  if (view === 'activity') port.postMessage({ kind: 'activity' });
  if (view === 'settings') { port.postMessage({ kind: 'host_status' }); loadMcpList(); loadSaveFolder(); }
}
document.querySelectorAll('nav button').forEach(b => b.addEventListener('click', () => show(b.dataset.view)));

// ---------- activity: what every agent did in this browser ----------

const WHO = { panel: 'You, in this panel', claude: 'Claude, your subscription', mcp: 'An outside agent' };
function addActivity(e, prepend) {
  const li = document.createElement('li');
  li.className = `act ${e.ok ? 'done' : 'bad'}`;
  li.hidden = $('onlyBad').checked && e.ok;
  let input = {};
  try { input = JSON.parse(e.args); } catch {}
  const mark = document.createElement('span');
  mark.className = 'mark';
  mark.innerHTML = e.ok ? ICON.done : ICON.bad;
  mark.setAttribute('aria-label', e.ok ? 'done' : 'failed');
  const what = document.createElement('span');
  what.className = 'what';
  what.textContent = stepTitle(e.tool, input) + (e.ok ? '' : ': it failed');
  const time = document.createElement('time');
  time.dateTime = new Date(e.time).toISOString();
  time.textContent = new Date(e.time).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
  const who = document.createElement('span');
  who.className = 'who';
  who.textContent = [e.source === 'mcp' && e.client && e.client !== 'mcp' ? `The outside agent "${e.client}"` : WHO[e.source] || e.source, e.site].filter(Boolean).join(' · ');
  li.append(mark, what, time, who);
  const list = $('activityList');
  list.querySelector('.empty')?.remove();
  prepend ? list.prepend(li) : list.append(li);
}
function activityEmpty() {
  const list = $('activityList');
  if (list.querySelector('li:not([hidden]):not(.empty)') || list.querySelector('.empty')) return;
  const li = document.createElement('li');
  li.className = 'empty';
  li.textContent = $('onlyBad').checked ? 'Nothing failed in this browser session.' : 'Nothing yet in this browser session.';
  list.append(li);
}
$('onlyBad').addEventListener('change', () => {
  $('activityList').querySelector('.empty')?.remove();
  for (const li of $('activityList').querySelectorAll('.act')) li.hidden = $('onlyBad').checked && !li.classList.contains('bad');
  activityEmpty();
});

// ---------- settings ----------

// Providers shown first; the rest sit under "More providers".
const MAIN_PROVIDERS = ['anthropic', 'openai', 'openrouter', 'ollama', 'custom'];
function providerOptions(sel) {
  const opt = id => `<option value="${id}">${esc(PROVIDERS[id].name)}</option>`;
  const main = MAIN_PROVIDERS.filter(id => PROVIDERS[id]);
  const more = Object.keys(PROVIDERS).filter(id => !main.includes(id));
  sel.innerHTML = main.map(opt).join('') + (more.length ? `<optgroup label="More providers">${more.map(opt).join('')}</optgroup>` : '');
}

function fillSettings() {
  providerOptions($('provider'));
  providerOptions($('wProvider'));
  $('provider').value = settings.provider;
  $('wProvider').value = settings.provider;
  showProvider();
  showWProvider();
  $('maxSteps').value = settings.maxSteps;
  $('lane').value = settings.lane;
  $('laneSet').value = settings.lane;
  $('askOutside').checked = settings.askOutside !== false;
  $('blockedSites').value = (settings.blockedSites || []).join('\n');
}
function showProvider() {
  const id = $('provider').value;
  const p = PROVIDERS[id];
  $('keyRow').hidden = !p.key && id !== 'custom';
  $('apiKey').value = settings.apiKeys[id] || '';
  $('baseUrl').value = settings.baseUrls[id] || '';
  $('baseUrl').placeholder = p.baseUrl || 'https://your-server/v1';
  $('baseRow').hidden = !(id === 'custom' || id === 'ollama' || id === 'lmstudio' || settings.baseUrls[id]);
  $('model').value = settings.models[id] || p.defaultModel || '';
  $('modelList').textContent = '';
  $('modelNote').textContent = '';
  loadModelsSoon();
}
$('provider').addEventListener('change', showProvider);
$('apiKey').addEventListener('input', loadModelsSoon);
$('baseUrl').addEventListener('change', loadModelsSoon);
$('laneSet').addEventListener('change', () => { $('lane').value = $('laneSet').value; });

// The model list loads by itself once the provider can be asked (a key, or a server that needs none).
let modelsTimer;
function loadModelsSoon() {
  clearTimeout(modelsTimer);
  modelsTimer = setTimeout(async () => {
    const id = $('provider').value;
    const key = $('apiKey').value.trim();
    if (PROVIDERS[id].key && !key) { $('modelNote').textContent = 'Add a key and the models load here.'; return; }
    try {
      const list = await listModels({ provider: id, apiKey: key, baseUrl: $('baseUrl').value.trim() });
      if (id !== $('provider').value) return;
      $('modelList').innerHTML = list.map(m => `<option value="${esc(m)}">`).join('');
      $('modelNote').textContent = `${list.length} models found. Click the model box to pick one.`;
    } catch (e) { if (id === $('provider').value) $('modelNote').textContent = `Could not list the models: ${e.message}`; }
  }, 500);
}

// One save for every part, so a change in one part is never lost by saving another.
async function saveAll(note) {
  const id = $('provider').value;
  settings.lane = $('laneSet').value;
  settings.provider = id;
  settings.apiKeys[id] = $('apiKey').value.trim();
  settings.baseUrls[id] = $('baseUrl').value.trim();
  settings.models[id] = $('model').value.trim();
  settings.maxSteps = Math.min(300, Math.max(5, Number($('maxSteps').value) || 60));
  settings.askOutside = $('askOutside').checked;
  settings.blockedSites = [...new Set($('blockedSites').value.split(/[\s,]+/).map(siteEntry).filter(Boolean))];
  $('blockedSites').value = settings.blockedSites.join('\n');
  delete settings.textTools[id];
  settings.ready = true;
  await chrome.storage.local.set({ settings });
  $(note).textContent = 'Saved';
  setTimeout(() => ($(note).textContent = ''), 1500);
  $('lane').value = settings.lane;
  laneInfo();
  renderHere();
  renderWelcome();
}
$('save').addEventListener('click', () => saveAll('saved'));
$('saveSafety').addEventListener('click', () => saveAll('savedSafety'));

document.querySelectorAll('.seg button').forEach(b => b.addEventListener('click', () => {
  document.querySelectorAll('.seg button').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
  document.querySelectorAll('.part').forEach(p => p.classList.toggle('on', p.id === `part-${b.dataset.part}`));
}));

// ---------- first run: pick how Octopus thinks ----------

function configured() {
  if (settings.ready) return true;
  if (settings.lane === 'claude') return true;
  return Object.values(settings.apiKeys || {}).some(Boolean) || Object.values(settings.baseUrls || {}).some(Boolean);
}
function renderWelcome() {
  const first = !configured() && !convo.items.length;
  $('welcome').hidden = !first;
  $('log').hidden = first;
  $('ask').hidden = first;
}
function setupStep(which) {
  $('choices').hidden = !!which;
  $('setupClaude').hidden = which !== 'claude';
  $('setupKey').hidden = which !== 'key';
  if (which === 'claude') checkClaude();
}
$('pickClaude').addEventListener('click', () => setupStep('claude'));
$('pickKey').addEventListener('click', () => setupStep('key'));
document.querySelectorAll('[data-back]').forEach(b => b.addEventListener('click', () => setupStep(null)));
$('recheck').addEventListener('click', () => { port.postMessage({ kind: 'host_status' }); setTimeout(checkClaude, 600); });
function checkClaude() {
  const rows = [
    [hostStatus.connected, hostStatus.connected ? 'The companion is connected.' : 'The companion is not installed or not running.'],
    [hostStatus.connected && hostStatus.claude, hostStatus.claude ? 'Claude Code is on this computer.' : 'Claude Code was not found on this computer.'],
  ];
  $('claudeChecks').innerHTML = rows.map(([ok, t]) => `<li class="${ok ? 'ok' : 'bad'}">${esc(t)}</li>`).join('');
  const fix = $('claudeFix');
  if (!hostStatus.connected) fix.innerHTML = '<p class="note">Install the companion once, from the Browser Octopus download, then reload this extension:</p><pre class="cmd">browser-octopus install</pre>';
  else if (!hostStatus.claude) fix.innerHTML = '<p class="note">Install Claude Code and sign in once by running <code>claude</code> in a terminal, then check again.</p>';
  else fix.innerHTML = '<p class="note">Ready. Octopus runs your own Claude Code; your Claude login never leaves it.</p>';
  $('startClaude').disabled = !(hostStatus.connected && hostStatus.claude);
}
$('startClaude').addEventListener('click', async () => {
  settings.lane = 'claude';
  settings.ready = true;
  await chrome.storage.local.set({ settings });
  fillSettings();
  laneInfo();
  renderWelcome();
});
function showWProvider() {
  const id = $('wProvider').value;
  const p = PROVIDERS[id];
  $('wKeyRow').hidden = !p.key && id !== 'custom';
  $('wBaseRow').hidden = !(id === 'custom' || !p.key);
  $('wBase').placeholder = p.baseUrl || 'https://your-server/v1';
  $('wKey').value = settings.apiKeys[id] || '';
  $('wTestNote').textContent = '';
}
$('wProvider').addEventListener('change', showWProvider);
function wConfig() {
  const id = $('wProvider').value;
  return { provider: id, apiKey: $('wKey').value.trim(), baseUrl: $('wBase').value.trim(), model: settings.models[id] || PROVIDERS[id].defaultModel };
}
// One tiny call: list the models, which every provider answers without spending.
$('wTest').addEventListener('click', async () => {
  const c = wConfig();
  $('wTestNote').textContent = 'Asking the provider…';
  try {
    const list = await listModels(c);
    $('wTestNote').textContent = `It works: ${PROVIDERS[c.provider].name} answered with ${list.length} models.`;
  } catch (e) { $('wTestNote').textContent = `It did not work: ${e.message}`; }
});
$('startKey').addEventListener('click', async () => {
  const c = wConfig();
  if (PROVIDERS[c.provider].key && !c.apiKey) { $('wTestNote').textContent = 'Paste your key first.'; return; }
  Object.assign(settings, { lane: 'api', provider: c.provider, ready: true });
  settings.apiKeys[c.provider] = c.apiKey;
  if (c.baseUrl) settings.baseUrls[c.provider] = c.baseUrl;
  if (!settings.models[c.provider] && c.model) settings.models[c.provider] = c.model;
  await chrome.storage.local.set({ settings });
  fillSettings();
  laneInfo();
  renderWelcome();
});

function renderHost() {
  laneInfo();
  renderHere();
  if (hostStatus.connected) {
    $('hostState').textContent = `Connected, version ${hostStatus.version}. Outside agents and the Claude lane reach this browser through it.`;
    $('hostHelp').innerHTML = `<p class="note">To let Claude Code on this computer use this browser, run once:</p><pre class="cmd">claude mcp add --scope user browser-octopus -- browser-octopus mcp</pre>` +
      (hostStatus.claude ? '' : '<p class="note">Claude Code was not found. Install it and sign in once with <code>claude</code> to use the Claude lane.</p>');
  } else {
    $('hostState').textContent = `Not connected: ${hostStatus.error || 'starting'}`;
    $('hostHelp').innerHTML = `<p class="note">Install the companion once, from the Browser Octopus download, then reload this extension:</p><pre class="cmd">browser-octopus install</pre>` +
      `<p class="note">Without it the panel still works with an AI key. The Claude lane, saving and outside agents need it.</p>`;
  }
  if (!$('setupClaude').hidden) checkClaude();
}
async function loadSaveFolder() {
  if (!hostStatus.connected) { $('saveFolderNote').textContent = 'Saving needs the companion (below).'; return; }
  const r = await askHost({ type: 'save_folder' });
  if (r.path) $('saveFolder').value = r.path;
}
$('setSaveFolder').addEventListener('click', async () => {
  const r = await askHost({ type: 'save_folder', path: $('saveFolder').value });
  if (r.path) { $('saveFolder').value = r.path; $('saveFolderNote').textContent = `Saving into ${r.path}`; }
  else $('saveFolderNote').textContent = r.error || r.message || 'The companion did not take that folder.';
});

async function loadMcpList() {
  if (!hostStatus.connected) { $('mcpList').innerHTML = '<li>Needs the companion.</li>'; $('readerState').textContent = 'Needs the companion.'; return; }
  const r = await askHost({ type: 'mcp_list' });
  const tools = r.tools || [];
  const servers = [...new Set(tools.map(t => t.server))];
  $('readerState').textContent = `Reads public pages without opening a tab: ${{ on: 'on', off: 'off (switched off in the companion config)', missing: 'not installed (install Scrapling to turn it on)' }[r.reader] || 'unknown'}`;
  // The built-in reader gets a plain name; a server Sam added keeps the name he gave it.
  const named = s => (s === 'scrapling' ? 'Public page reader' : s);
  const count = s => ((n) => `${n} tool${n === 1 ? '' : 's'}`)(tools.filter(t => t.server === s).length);
  const reader = s => tools.some(t => t.server === s && t.plain_reader);
  $('mcpList').innerHTML = (servers.map(s => reader(s) ? `<li>${esc(named(s))}: ${count(s)}, always on (it only reads public pages)</li>`
    : `<li><label class="check"><input type="checkbox" data-server="${esc(s)}"${settings.toolServers?.[s] === true ? ' checked' : ''}> <span>${esc(named(s))}: ${count(s)}</span></label></li>`).join('') +
    (r.errors || []).map(e => `<li>${esc(named(e.server))}: ${esc(e.message)}</li>`).join('')) ||
    `<li>None. List them in ${esc(r.config || 'the companion config')} under "mcpServers", the same shape Claude Code uses.</li>`;
}

// A switch per tool server, saved as soon as it changes.
$('mcpList').addEventListener('change', async e => {
  const s = e.target.dataset?.server;
  if (!s) return;
  settings.toolServers = { ...settings.toolServers, [s]: e.target.checked };
  await chrome.storage.local.set({ settings });
});

fillSettings();
renderConvo();
refreshHere();
// The status sent when the port opened arrived before this page was listening: ask again.
port.postMessage({ kind: 'host_status' });
laneInfo();
