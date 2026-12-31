// Service worker: runs the browser tools, keeps the line to the companion program open, and
// relays between the companion and the side panel.
import { runTool, endSession } from '../lib/tools.js';
import { loggedArgs } from '../lib/steps.js';
import { recorderPort } from '../lib/recorder.js';

const HOST = 'ca.3d3d.browser_octopus';
let host = null;
let hostInfo = { connected: false, error: null, version: null };
const panels = new Set();
// Claude lane run -> the tab the person was on when they sent it. The lane may use that tab until the run ends.
const grants = new Map();

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// ---------- activity log ----------

async function logAction(entry) {
  const { activity = [] } = await chrome.storage.session.get('activity');
  activity.push(entry);
  await chrome.storage.session.set({ activity: activity.slice(-300) });
  host?.postMessage({ type: 'log', entry });
  for (const p of panels) p.postMessage({ kind: 'activity', entry });
}

function summarize(args) {
  const s = JSON.stringify(loggedArgs(args ?? {}));
  return s.length > 300 ? s.slice(0, 300) + '…' : s;
}

async function toolWithLog(tool, args, ctx) {
  const started = Date.now();
  const result = await runTool(tool, args, { ...ctx, ask: q => askPerson(q, ctx), handOver: handToPerson, host: hostRequest });
  // The site is read after the step, so a navigation is listed under where it went.
  const tab = Number.isInteger(args?.tabId) ? await chrome.tabs.get(args.tabId).catch(() => null) : null;
  let site = '';
  try { site = tab?.url ? new URL(tab.url).host : args?.url ? new URL(args.url).host : ''; } catch {}
  logAction({ time: started, source: ctx.source, client: ctx.client, site, tool, args: summarize(args), ok: !result.isError, ms: Date.now() - started });
  return result;
}

// ---------- asking the person ----------
// One question at a time. It goes to the side panel that sent the task, else a panel open in the tab's
// window, else any open panel, else a small window of its own. No answer in time is a no.

const ASK_MS = 120000;
const asks = new Map(); // id -> { q, port, popup, done(answer) }
let askQueue = Promise.resolve();

function askPerson(q, ctx) {
  // An outside call has a deadline (the companion gives up at 180 s); the time in the queue counts.
  const until = Math.min(Date.now() + ASK_MS, ctx.deadline ?? Infinity);
  const turn = askQueue.then(() => askNow(q, ctx, until));
  askQueue = turn.catch(() => {});
  return turn;
}

function askNow(q, ctx, until) {
  const left = until - Date.now();
  if (left < 3000) return 'timeout';
  const id = crypto.randomUUID();
  return new Promise(resolve => {
    const a = { q: { ...q, id, seconds: Math.round(left / 1000) } };
    a.done = answer => {
      if (asks.get(id) !== a) return;
      asks.delete(id);
      clearTimeout(a.timer);
      a.port?.postMessage({ kind: 'confirm_close', id });
      if (a.popup) chrome.windows.remove(a.popup).catch(() => {});
      resolve(answer);
    };
    asks.set(id, a);
    a.timer = setTimeout(() => a.done('timeout'), left);
    const panel = (ctx.source === 'panel' && panels.has(ctx.port) && ctx.port)
      || [...panels].find(p => p.windowId === q.windowId) || [...panels][0];
    if (panel) {
      a.port = panel;
      panel.postMessage({ kind: 'confirm', ...a.q });
    } else {
      chrome.windows.create({ url: chrome.runtime.getURL(`confirm/confirm.html?id=${id}`), type: 'popup', width: 440, height: 320, focused: false }) // on top, but the person keeps typing where they were
        .then(w => { if (asks.get(id) === a) a.popup = w.id; else chrome.windows.remove(w.id).catch(() => {}); })
        .catch(() => a.done(false));
    }
  });
}

// ---------- handing a tab to the person ----------
// A sign-in or a check takes as long as it takes, and a call may not wait for ever. So the small window stays, a call
// that has waited long enough says so, and the next one for the same tab waits on the same window.
const HAND_MS = 150000;
const hands = new Map(); // tabId + session -> { q, popup, answer: Promise }

async function handToPerson(q) {
  const key = `${q.tabId}|${q.session}`;
  let h = hands.get(key);
  if (!h) {
    const id = crypto.randomUUID();
    h = { q: { ...q, id, hand: true } };
    h.answer = new Promise(resolve => { h.done = v => { asks.delete(id); if (h.popup) chrome.windows.remove(h.popup).catch(() => {}); resolve(v); }; });
    hands.set(key, h);
    asks.set(id, h);
    // On top, but the person keeps typing where they were; Show me the tab brings the tab forward.
    chrome.windows.create({ url: chrome.runtime.getURL(`confirm/confirm.html?id=${id}`), type: 'popup', width: 440, height: 320, focused: false })
      .then(w => { if (asks.get(id) === h) h.popup = w.id; else chrome.windows.remove(w.id).catch(() => {}); })
      .catch(() => h.done(false));
  }
  const answer = await Promise.race([h.answer, new Promise(r => setTimeout(r, HAND_MS, 'waiting'))]);
  if (answer !== 'waiting') hands.delete(key);
  return answer;
}

chrome.windows.onRemoved.addListener(winId => {
  for (const a of asks.values()) if (a.popup === winId) a.done(false);
});
chrome.tabs.onRemoved.addListener(tabId => {
  for (const h of hands.values()) if (h.q.tabId === tabId) h.done(false);
});

// ---------- companion ----------

// A request from a tool to the companion (saving a file), answered by the reply with the same id.
const hostWaits = new Map();
let hostSeq = 0;
function hostRequest(msg, ms = 60000) {
  if (!host) connectHost();
  if (!host) return Promise.resolve({ error: 'This needs the companion, which is not connected. Settings shows how to install it.' });
  const id = `sw${++hostSeq}`;
  return new Promise(resolve => {
    const t = setTimeout(() => { hostWaits.delete(id); resolve({ error: `The companion did not answer in ${ms / 1000} s` }); }, ms);
    hostWaits.set(id, r => { clearTimeout(t); hostWaits.delete(id); resolve(r); });
    host.postMessage({ ...msg, id });
  });
}

function broadcastHost() {
  for (const p of panels) p.postMessage({ kind: 'host_status', status: hostInfo });
}

function connectHost() {
  if (host) return;
  try {
    host = chrome.runtime.connectNative(HOST);
  } catch (e) {
    hostInfo = { connected: false, error: e.message, version: null };
    broadcastHost();
    return;
  }
  host.onMessage.addListener(onHostMessage);
  host.onDisconnect.addListener(() => {
    const err = chrome.runtime.lastError?.message || 'The companion closed';
    const wasUp = hostInfo.connected;
    host = null;
    grants.clear(); // every Claude run ended with the companion
    for (const done of hostWaits.values()) done({ error: `The companion closed: ${err}` });
    hostInfo = { connected: false, error: err, version: null };
    broadcastHost();
    // Reconnect only after a working line drops; a missing companion is reported, not retried in a loop.
    if (wasUp) setTimeout(connectHost, 2000);
  });
  host.postMessage({ type: 'hello', extension: chrome.runtime.getManifest().version });
}

async function onHostMessage(msg) {
  if (typeof msg.id === 'string' && hostWaits.has(msg.id)) return hostWaits.get(msg.id)(msg);
  if (msg.type === 'hello') {
    hostInfo = { connected: true, error: null, version: msg.version, socket: msg.socket, claude: msg.claude };
    broadcastHost();
  } else if (msg.type === 'tool_call') {
    // The companion marks calls from the Claude lane it started; every other caller is an outside agent.
    const source = msg.lane === 'claude' ? 'claude' : 'mcp';
    const here = source === 'claude' ? grants.get(msg.run) : undefined;
    const result = await toolWithLog(msg.tool, msg.args || {}, { source, client: msg.client, session: msg.session, place: msg.place, here, deadline: Date.now() + 170000 });
    host?.postMessage({ type: 'tool_result', id: msg.id, result });
  } else if (msg.type === 'session_end') {
    for (const h of hands.values()) if (h.q.session === msg.session) h.done(false);
    await endSession(msg.session);
  } else {
    if (msg.type === 'claude_done') grants.delete(msg.run_id);
    if (msg.type === 'error' && msg.ref) grants.delete(msg.ref);
    for (const p of panels) p.postMessage({ kind: 'host', msg });
  }
}

chrome.runtime.onStartup.addListener(connectHost);
chrome.runtime.onInstalled.addListener(connectHost);
connectHost();

// ---------- side panel ----------

// Only this extension's own pages: the side panel, and the question window.
const ownPage = (port, path) => port.sender?.id === chrome.runtime.id && port.sender?.url?.startsWith(chrome.runtime.getURL(path));

chrome.runtime.onConnect.addListener(port => {
  if (port.name === 'confirm' && ownPage(port, 'confirm/confirm.html')) return confirmWindow(port);
  if (port.name === 'recorder' && ownPage(port, 'record/record.html')) return recorderPort(port);
  if (port.name !== 'panel' || !ownPage(port, 'sidepanel/')) return port.disconnect();
  panels.add(port);
  port.onDisconnect.addListener(() => {
    panels.delete(port);
    for (const a of asks.values()) if (a.port === port) a.done(false);
  });
  connectHost();
  port.postMessage({ kind: 'host_status', status: hostInfo });
  port.onMessage.addListener(async m => {
    if (Number.isInteger(m.windowId)) port.windowId = m.windowId;
    if (m.kind === 'tool') {
      const result = await toolWithLog(m.tool, m.args || {}, { source: 'panel', windowId: m.windowId, port, here: m.here });
      port.postMessage({ kind: 'tool_result', id: m.id, result });
    } else if (m.kind === 'confirm_answer') {
      const a = asks.get(m.id);
      if (a?.port === port) a.done(m.yes === true);
    } else if (m.kind === 'host') {
      if (m.msg.type === 'claude_run' && Number.isInteger(m.msg.here)) grants.set(m.msg.run_id, m.msg.here);
      if (!host) connectHost();
      if (host) host.postMessage(m.msg);
      else {
        grants.delete(m.msg.run_id);
        port.postMessage({ kind: 'host', msg: { type: 'error', ref: m.msg.run_id || m.msg.id, message: hostInfo.error || 'Companion not connected' } });
      }
    } else if (m.kind === 'host_status') {
      connectHost();
      port.postMessage({ kind: 'host_status', status: hostInfo });
    } else if (m.kind === 'activity') {
      const { activity = [] } = await chrome.storage.session.get('activity');
      port.postMessage({ kind: 'activity_list', activity });
    }
  });
});

// The small question window: it asks for its question, answers once, and sends a beat while open
// so the service worker is not stopped mid-question.
function confirmWindow(port) {
  let mine = null;
  port.onMessage.addListener(m => {
    const a = asks.get(m.id);
    if (!a) return port.postMessage({ kind: 'gone' });
    if (m.kind === 'get') { mine = a; a.port = port; port.postMessage({ kind: 'confirm', ...a.q }); }
    else if (m.kind === 'confirm_answer' && a === mine) a.done(m.yes === true);
    else if (m.kind === 'show_tab' && a === mine && a.q.hand) { // the person's own press, so the tab may take the front
      chrome.tabs.update(a.q.tabId, { active: true }).catch(() => {});
      chrome.windows.update(a.q.windowId, { focused: true }).catch(() => {});
    }
  });
  port.onDisconnect.addListener(() => mine?.done(false));
}
