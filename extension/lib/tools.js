// Browser tools. Runs in the service worker. One implementation serves the side panel agent and,
// through the companion, every MCP client (Claude Code, Codex, Goose, Octopus).
import { parseKeys } from './keys.js';
import { isPrivateUrl, consequence, formStep, askerName, mustAsk, siteLine, blockedBy, fullUrl, webTab, NOT_WEB, filePath } from './guard.js';
import { parseQuery, searchAnswer } from './search.js';
import { plain } from './words.js';
import { zoomFor, downloadLine, changeText, shortUrl } from './report.js';
import { startRecording, stopRecording, stopAllOf, onFrame, ring, recording, recordingOf } from './recorder.js';
import { RUNTIME_V } from './runtime-version.js';
import { IDENTITY, quadMap, compose, apply, invert, mappedSize } from './geometry.js';
import TOOL_DEFS from './tools.json' with { type: 'json' };

export { TOOL_DEFS };

const GROUP_TITLE = 'Octopus';
const BUFFER = 500;
const attached = new Map(); // tabId -> { console: [], network: Map(requestId -> entry), timer }
const IDLE_DETACH_MS = 120000;
const notes = new Map(); // tabId -> things that happened on the tab, told to the caller with its next result
const drags = new Map(); // tabId -> the drag data the browser handed over when a drag started (drag tool)

function note(tabId, line) {
  const list = notes.get(tabId) || [];
  list.push(line);
  notes.set(tabId, list.slice(-5));
}

// ---------- scope ----------

async function ourGroupIds() {
  return new Set((await ourGroups()).map(g => g.id));
}
// "Octopus" (the side panel, or a group the person made) and "Octopus · folder", one per agent session.
const ourGroups = async windowId => (await chrome.tabGroups.query(windowId === undefined ? {} : { windowId }))
  .filter(g => g.title === GROUP_TITLE || g.title?.startsWith(`${GROUP_TITLE} · `));
const groupTitle = ctx => {
  const place = ctx.source === 'mcp' ? String(ctx.place || '').replace(/[^\w.\- ]/g, '').slice(0, 30) : '';
  return place ? `${GROUP_TITLE} · ${place}` : GROUP_TITLE;
};

// ---------- whose tab ----------
// Several agent sessions share one browser. A tab belongs to the session that opened or last used it; other
// sessions are not shown it as theirs and cannot act on it. It is free again when that session ends, or has not used it
// for LAPSE_MS. The side panel and the Claude lane are the person's own and are not limited by this.
const LAPSE_MS = 15 * 60000;
let owners = null; // tabId -> { session, place, last }, kept in session storage so the service worker sleeping loses nothing
async function ownersNow() {
  if (!owners) {
    const { owners: kept = [] } = await chrome.storage.session.get('owners');
    owners ??= new Map(kept);
  }
  return owners;
}
const keepOwners = () => chrome.storage.session.set({ owners: [...owners] });
async function otherOwner(tabId, ctx) {
  if (ctx.source !== 'mcp' || !ctx.session) return null;
  const o = (await ownersNow()).get(tabId);
  return o && o.session !== ctx.session && Date.now() - o.last < LAPSE_MS ? o : null;
}
async function claim(tabId, ctx) {
  if (ctx.source !== 'mcp' || !ctx.session) return;
  (await ownersNow()).set(tabId, { session: ctx.session, place: ctx.place, last: Date.now() });
  await keepOwners();
}
export async function endSession(session) {
  stopAllOf(session);
  for (const [id, o] of await ownersNow()) if (o.session === session) owners.delete(id);
  await keepOwners();
  const { formOk = {} } = await chrome.storage.session.get('formOk');
  await chrome.storage.session.set({ formOk: Object.fromEntries(Object.entries(formOk).filter(([k]) => JSON.parse(k)[1] !== session)) });
}

// One action at a time in a window: a press or a picture needs its tab in front, so two sessions that share a
// window would keep taking the front from each other halfway through.
const turns = new Map(); // windowId -> the last action's promise
const NEEDS_FRONT = new Set(['click', 'type', 'drag', 'hover', 'screenshot']);
async function inTurn(tabId, fn) {
  const windowId = (await chrome.tabs.get(tabId).catch(() => null))?.windowId; // a tab that is gone: the tool says so
  const mine = (turns.get(windowId) || Promise.resolve()).then(fn);
  turns.set(windowId, mine.catch(() => {}));
  return mine;
}

// Sites the person listed in Settings: never read, never acted on, by any caller.
async function blockedList() {
  const { settings } = await chrome.storage.local.get('settings');
  return Array.isArray(settings?.blockedSites) ? settings.blockedSites : [];
}
const blockedError = site => new Error(`Octopus never reads or acts on ${site}: the person blocked it in Settings. Tell them instead of trying another way.`);
async function refuseBlocked(url) {
  const site = blockedBy(url, await blockedList());
  if (site) throw blockedError(site);
}

// Every caller may use the Octopus tab group. ctx.here is the one tab the person was looking at when they
// sent the message (panel and Claude lane), usable for that run only.
function allowed(tab, ctx, groups) {
  return groups.has(tab.groupId) || (Number.isInteger(ctx.here) && tab.id === ctx.here);
}

async function tabsInScope(ctx) {
  const [groups, all, list] = await Promise.all([ourGroupIds(), chrome.tabs.query({}), blockedList()]);
  return all.filter(t => allowed(t, ctx, groups) && webTab(t) && !blockedBy(t.pendingUrl || t.url, list) && !blockedBy(t.url, list));
}

async function scopedTab(tabId, ctx) {
  if (!Number.isInteger(tabId)) throw new Error('tabId is required; call tabs_list or tab_create first');
  let tab;
  try { tab = await chrome.tabs.get(tabId); } catch { throw new Error(`No tab ${tabId}; call tabs_list`); }
  if (!allowed(tab, ctx, await ourGroupIds()))
    throw new Error(`Tab ${tabId} is not yours to use. Use the tab the person is on, tabs in the Octopus tab group, or open one with tab_create.`);
  const other = await otherOwner(tabId, ctx);
  if (other) throw new Error(`Tab ${tabId} belongs to another session${other.place ? ` (${other.place})` : ''}. Open your own with tab_create; call tab_take only when the person asked for that very tab.`);
  if (!webTab(tab)) throw new Error(NOT_WEB);
  await refuseBlocked(tab.url);
  if (tab.pendingUrl) await refuseBlocked(tab.pendingUrl);
  await claim(tabId, ctx);
  return tab;
}

// Outside agents work in their own window, so the person's windows keep the tab they were looking at.
// The side panel opens tabs in its own window, where the person is watching.
async function openTab(url, ctx) {
  if (ctx.source === 'panel') {
    const tab = await chrome.tabs.create({ url, windowId: ctx.windowId, active: true });
    await group(tab, ctx);
    return tab;
  }
  const all = await ourGroups();
  const g = all.find(x => x.title === groupTitle(ctx)) || all[0];
  const win = g && (await chrome.windows.get(g.windowId).catch(() => null));
  if (win) {
    // Opened behind and then shown: a tab created in front takes the keyboard from the window the person is typing in.
    const tab = await chrome.tabs.create({ url, windowId: win.id, active: false });
    await group(tab, ctx);
    await chrome.tabs.update(tab.id, { active: true });
    return tab;
  }
  const w = await chrome.windows.create({ url, focused: false, width: 1280, height: 900 });
  const tab = w.tabs[0];
  await group(tab, ctx);
  return tab;
}

async function group(tab, ctx) {
  const title = groupTitle(ctx);
  await claim(tab.id, ctx);
  const g = (await ourGroups(tab.windowId)).find(x => x.title === title);
  if (g) await chrome.tabs.group({ tabIds: tab.id, groupId: g.id });
  else {
    const id = await chrome.tabs.group({ tabIds: tab.id, createProperties: { windowId: tab.windowId } });
    await chrome.tabGroups.update(id, { title, color: 'cyan' });
  }
}

// Mouse events wait for the next painted frame, and a hidden tab paints none: a click on a
// background tab took 5.3 s in the end-to-end check. Only Octopus-group tabs are brought forward,
// and only inside their own window.
async function ensureFront(tab) {
  if (tab.active) return;
  const groups = await ourGroupIds();
  if (groups.has(tab.groupId)) await chrome.tabs.update(tab.id, { active: true });
}

// ---------- time limits ----------
// A page that never answers (a script that keeps it busy; executeScript into a view-source: tab never settled)
// fails the one call that waits on it, and nothing else waits. Neither executeScript nor debugger.sendCommand
// has a time limit of its own (developer.chrome.com/docs/extensions/reference/api/scripting).
const PAGE_MS = 8000;
const CDP_MS = 15000; // a mouse event on a tab that paints no frames waits about 5 s
function inTime(p, ms) {
  let timer;
  const late = new Promise((_, no) => { timer = setTimeout(() => no(new Error(`The page did not answer in ${ms / 1000} s (it may be busy or stuck). ` +
    'What was sent to it may still happen when it wakes, so look at the page again before repeating it.')), ms); });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

// ---------- CDP ----------

async function cdp(tabId, method, params = {}, ms = CDP_MS) {
  return inTime(cdpNow(tabId, method, params), ms);
}
async function cdpNow(tabId, method, params) {
  await attach(tabId);
  // Let go of an idle tab, so the browser's "started debugging" banner does not stay for good.
  const s = attached.get(tabId);
  clearTimeout(s.timer);
  // onDetach does not fire for the extension's own detach, so the tab is forgotten here.
  const letGo = () => {
    if (recording(tabId)) return void (s.timer = setTimeout(letGo, IDLE_DETACH_MS));
    attached.delete(tabId); chrome.debugger.detach({ tabId }).catch(() => {});
  };
  s.timer = setTimeout(letGo, IDLE_DETACH_MS);
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

async function attach(tabId) {
  if (attached.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (e) {
    if (!/already attached/i.test(e.message)) throw new Error(`Cannot control tab ${tabId}: ${e.message}`);
  }
  attached.set(tabId, { console: [], network: new Map() });
  await chrome.debugger.sendCommand({ tabId }, 'Runtime.enable');
  await chrome.debugger.sendCommand({ tabId }, 'Network.enable');
  await chrome.debugger.sendCommand({ tabId }, 'Page.enable');
}

function push(list, item) {
  list.push(item);
  if (list.length > BUFFER) list.shift();
}

chrome.debugger.onEvent.addListener(({ tabId, sessionId }, method, p) => {
  const s = attached.get(tabId);
  if (!s) return;
  // Frames from other sites have sessions of their own (see frameSessions); only their frames are used.
  if (method === 'Target.attachedToTarget' && s.kids) {
    s.kids.set(p.sessionId, p.targetInfo.targetId);
    chrome.debugger.sendCommand({ tabId, sessionId: p.sessionId }, 'Target.setAutoAttach', AUTO_ATTACH).catch(() => {});
    return;
  }
  if (method === 'Target.detachedFromTarget') return void s.kids?.delete(p.sessionId);
  if (sessionId) return;
  if (s.blocked && /^(Runtime|Network)\./.test(method)) return;
  if (method === 'Page.screencastFrame') onFrame(tabId, p);
  else if (method === 'Input.dragIntercepted') drags.set(tabId, p.data);
  else if (method === 'Page.javascriptDialogOpening') {
    // An open alert or confirm box freezes the page and every tool with it. An alert is closed;
    // a question is answered Cancel, because saying yes is the person's decision.
    const accept = p.type === 'alert' || p.type === 'beforeunload';
    chrome.debugger.sendCommand({ tabId }, 'Page.handleJavaScriptDialog', { accept }).catch(() => {});
    note(tabId, `The page showed a ${p.type} box: "${String(p.message).slice(0, 300)}". Octopus ${accept ? 'closed it' : 'answered Cancel; ask the person if it should be accepted'}.`);
  } else if (method === 'Runtime.consoleAPICalled') {
    const text = p.args.map(a => a.value ?? a.description ?? a.type).join(' ');
    push(s.console, { level: p.type, text, time: Date.now() });
  } else if (method === 'Runtime.exceptionThrown') {
    const d = p.exceptionDetails;
    push(s.console, { level: 'exception', text: d.exception?.description || d.text, time: Date.now() });
  } else if (method === 'Network.requestWillBeSent') {
    s.network.set(p.requestId, { method: p.request.method, url: p.request.url, type: p.type, status: null, time: Date.now() });
    if (s.network.size > BUFFER) s.network.delete(s.network.keys().next().value);
  } else if (method === 'Network.responseReceived') {
    const r = s.network.get(p.requestId);
    if (r) { r.status = p.response.status; r.mime = p.response.mimeType; }
  } else if (method === 'Network.loadingFailed') {
    const r = s.network.get(p.requestId);
    if (r) r.status = 'failed: ' + p.errorText;
  }
});

chrome.debugger.onDetach.addListener(({ tabId }) => attached.delete(tabId));
chrome.tabs.onRemoved.addListener(tabId => { if (recording(tabId)) stopRecording(tabId).catch(() => {}); attached.delete(tabId); notes.delete(tabId); ownersNow().then(o => o.delete(tabId) && keepOwners()); });

// A click in an Octopus-group tab that opens a new tab: the new tab joins the group, so the agent can follow it.
chrome.tabs.onCreated.addListener(async tab => {
  if (!tab.openerTabId) return;
  const opener = await chrome.tabs.get(tab.openerTabId).catch(() => null);
  if (!opener || !(await ourGroupIds()).has(opener.groupId)) return;
  await chrome.tabs.group({ tabIds: tab.id, groupId: opener.groupId }).catch(() => {});
  const o = (await ownersNow()).get(opener.id);
  if (o) { owners.set(tab.id, { ...o }); await keepOwners(); }
  note(opener.id, `This opened a new tab: tabId ${tab.id}.`);
});

// ---------- page helpers ----------

// A ref made in a child frame names it: "ref_f12_ab3" lives in frame 12. Others live in the top frame (0).
const frameOfRef = ref => Number(/^ref_f(\d+)_/.exec(ref || '')?.[1] || 0);

// Runs a page-runtime function in one frame of the tab (by default the frame the ref names).
async function page(tabId, fn, args = {}, frameId = frameOfRef(args.ref)) {
  if (frameId) {
    const f = (await allFrames(tabId)).find(x => x.frameId === frameId);
    if (!f) throw new Error('The frame that held it is gone; call read_page or find again');
    await refuseBlocked(f.url);
  }
  const target = { tabId, frameIds: [frameId] };
  let res;
  // The runtime stays in the document once injected, so it is only sent when it is missing or older.
  const run = () => chrome.scripting.executeScript({
    target,
    func: async (fn, args, v) => {
      if (window.__octopus?.V !== v) return { missing: true };
      try { return { ok: await window.__octopus.call(fn, args) }; } catch (e) { return { err: e.message }; }
    },
    args: [fn, { ...args, __frame: frameId }, RUNTIME_V],
  });
  try {
    res = await inTime((async () => {
      const [r] = await run();
      if (!r?.result?.missing) return r;
      await chrome.scripting.executeScript({ target, files: ['lib/page-runtime.js'] });
      return (await run())[0];
    })(), PAGE_MS);
  } catch (e) {
    if (frameId) throw new Error(`Octopus cannot read that frame: ${e.message}`);
    throw e;
  }
  if (!res) throw new Error('The page did not answer (it may be a browser page Octopus cannot read)');
  if (res.result?.err) throw new Error(res.result.err);
  return res.result?.ok;
}

// ---------- frames ----------

// The tab's frames as webNavigation lists them. A page restored from the back-forward cache comes back with
// only its top frame listed, so then the frames are asked directly: each says its index path from the top
// (window.frames may be walked across sites), which gives the parent of each.
async function allFrames(tabId) {
  const known = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null) || [];
  if (known.some(f => f.frameId !== 0)) return known;
  const res = await inTime(chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: () => {
      const path = [];
      for (let w = window; w !== w.parent; w = w.parent) {
        let k = -1;
        for (let i = 0; i < w.parent.length; i++) if (w.parent[i] === w) { k = i; break; }
        path.unshift(k);
      }
      return { url: location.href, path };
    },
  }), PAGE_MS).then(r => r.filter(x => x.result), () => []); // a frame still loading after a reload can give no result
  if (res.length <= 1) return known;
  const byPath = new Map(res.map(r => [r.result.path.join('.'), r.frameId]));
  return res.map(r => ({ frameId: r.frameId, url: r.result.url,
    parentFrameId: r.frameId === 0 ? -1 : byPath.get(r.result.path.slice(0, -1).join('.')) ?? 0 }));
}

// Child frames of one frame, by their index in that frame's window.frames.
async function childFrames(tabId, parentId, all) {
  all ??= await allFrames(tabId);
  const kids = all.filter(f => f.parentFrameId === parentId);
  const idx = await Promise.all(kids.map(f => page(tabId, 'frameIndex', {}, f.frameId).catch(() => -1)));
  return new Map(kids.map((f, i) => [idx[i], f]).filter(([k]) => k >= 0));
}

// read_page across frames: each "[frame:k]" line the runtime leaves gets that frame's outline under it.
// A frame with nothing to show is left out; one Octopus cannot read (a blocked site, a browser page) says so.
async function outlineDeep(tabId, args, frameId = 0, depth = 0) {
  const out = await page(tabId, 'outline', { ...args, child: frameId !== 0 }, frameId);
  if (!out.includes('[frame:') || depth > 5) return out.replace(/ \[frame:\d+\]$/gm, '');
  const kids = await childFrames(tabId, frameId);
  const lines = [];
  for (const line of out.split('\n')) {
    const m = line.match(/^(\s*)(- .*) \[frame:(\d+)\]$/);
    if (!m) { lines.push(line); continue; }
    const f = kids.get(Number(m[3]));
    let inner = null;
    if (f) inner = await outlineDeep(tabId, { ...args, ref_id: undefined }, f.frameId, depth + 1).catch(() => null);
    if (inner === null) { lines.push(`${m[1]}${m[2]} (Octopus cannot read this frame)`); continue; }
    if (!inner.trim()) continue;
    lines.push(m[1] + m[2], ...inner.split('\n').map(l => m[1] + '  ' + l));
  }
  return lines.join('\n');
}

// Every frame but the top one that Octopus may read, for find and page text.
async function readableFrames(tabId) {
  const list = await blockedList();
  return (await allFrames(tabId)).filter(f => f.frameId !== 0 && /^https?:/.test(f.url) && !blockedBy(f.url, list));
}

// A frame and the frames above it: [child, parent, index of child in parent's frames], innermost first.
async function frameChain(tabId, frameId) {
  const byId = new Map((await allFrames(tabId)).map(f => [f.frameId, f]));
  const chain = [];
  for (let f = frameId; f !== 0; f = byId.get(f).parentFrameId) {
    if (!byId.has(f)) throw new Error('The frame that held it is gone; call read_page or find again');
    chain.push([f, byId.get(f).parentFrameId]);
  }
  const idx = await Promise.all(chain.map(([c]) => page(tabId, 'frameIndex', {}, c)));
  return chain.map((c, i) => [...c, idx[i]]);
}

// The tab's DevTools sessions: its own, and one per frame from another site, which the browser lays out
// in a process of its own. https://developer.chrome.com/docs/extensions/reference/api/debugger (flat
// sessions); auto-attach is not recursive, so each frame's session is asked for its own frames too.
const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'iframe' }, { exclude: true }] };
async function frameSessions(tabId) {
  await cdp(tabId, 'Runtime.evaluate', { expression: '0' }); // attached, and kept from the idle let-go
  const s = attached.get(tabId);
  if (!s.kids) {
    s.kids = new Map(); // sessionId -> targetId
    await cdp(tabId, 'Target.setAutoAttach', AUTO_ATTACH);
  }
  return [undefined, ...s.kids.keys()];
}

// The map from a frame's viewport pixels to the tab's, from the browser's own layout. For each frame on the
// way down: its frame element's content quad (turns, scaling and zoom included) and a hidden box in the
// parent, both as the DevTools session that draws the parent gives them, and the frame's viewport size. The
// box turns the quad into the parent's own pixels, whatever map that session uses (inside a zoomed same-site
// frame it leaves the zoom out). Elements are found by marks put on them for this one call.
// When Octopus cannot work it out it refuses: adding offsets is how a press ended up on the wrong button.
async function frameMatrix(tabId, frameId) {
  if (!frameId) return IDENTITY;
  const chain = (await frameChain(tabId, frameId)).reverse(); // outermost first
  const mark = crypto.randomUUID();
  const parents = [...new Set(chain.map(([, parent]) => parent))];
  try {
    await Promise.all(chain.map(([c, parent, index]) => page(tabId, 'markFrame', { index, mark: `${mark}-${c}` }, parent)));
    const boxes = new Map(await Promise.all(parents.map(async p => [p, await page(tabId, 'probeBox', { mark: `${mark}-p${p}` }, p)])));
    const sizes = await Promise.all(chain.map(([c]) => page(tabId, 'viewport', {}, c)));
    const keys = [...chain.map(([c]) => `${c}`), ...parents.map(p => `p${p}`)];
    const found = new Map(); // key -> { session, nodeId }
    for (let tries = 0; found.size < keys.length && tries < 8; tries++) {
      if (tries) await sleep(150); // a frame's session may still be on its way
      for (const session of await frameSessions(tabId)) {
        const target = session ? { tabId, sessionId: session } : { tabId };
        const doc = await inTime(chrome.debugger.sendCommand(target, 'DOM.getDocument', { depth: -1, pierce: true }), CDP_MS).catch(() => null);
        if (doc) for (const [k, nodeId] of marked(doc.root, mark)) if (!found.has(k)) found.set(k, { session, nodeId });
      }
    }
    const quad = async (k, box) => {
      const o = found.get(k);
      if (!o) throw new Error('the browser did not show where the frame is drawn');
      const target = o.session ? { tabId, sessionId: o.session } : { tabId };
      const { model } = await inTime(chrome.debugger.sendCommand(target, 'DOM.getBoxModel', { nodeId: o.nodeId }), CDP_MS);
      return { q: model[box], session: o.session };
    };
    let m = IDENTITY;
    for (const [i, [c, parent]] of chain.entries()) {
      const owner = await quad(`${c}`, 'content');
      const probe = await quad(`p${parent}`, 'border');
      if (owner.session !== probe.session) throw new Error('the frame and the page around it are drawn apart');
      const b = boxes.get(parent);
      const back = invert(compose(quadMap(probe.q, b.w, b.h), [1, 0, 0, 1, -b.x, -b.y])); // session pixels -> parent's
      const local = [0, 2, 4, 6].flatMap(j => Object.values(apply(back, { x: owner.q[j], y: owner.q[j + 1] })));
      m = compose(m, quadMap(local, sizes[i].w, sizes[i].h));
    }
    return m;
  } catch (e) {
    throw new Error(`Octopus cannot tell where that frame is on the screen (${e.message}), so it did not press anything there`);
  } finally {
    await Promise.all([
      ...chain.map(([, parent, index]) => page(tabId, 'markFrame', { index, mark: null }, parent).catch(() => {})),
      ...parents.map(p => page(tabId, 'probeBox', { mark: null }, p).catch(() => {})),
    ]);
  }
}
function* marked(node, mark) {
  const a = node.attributes || [];
  for (let i = 0; i < a.length; i += 2) if (a[i] === 'data-octopus-frame' && a[i + 1].startsWith(mark + '-')) yield [a[i + 1].slice(mark.length + 1), node.nodeId];
  for (const c of [...(node.children || []), ...(node.shadowRoots || []), ...(node.contentDocument ? [node.contentDocument] : [])]) yield* marked(c, mark);
}

// A ref's centre in top-level viewport pixels, for CDP mouse events. Inside frames the frame
// elements are scrolled into view top-down, then the point goes through the frame map.
async function pointOf(tabId, ref, scroll = true, whole = false) {
  const frameId = frameOfRef(ref);
  if (!frameId) return page(tabId, 'point', { ref, scroll, whole });
  if (scroll) for (const [, parent, index] of (await frameChain(tabId, frameId)).reverse()) await page(tabId, 'frameBox', { index, scroll: true }, parent);
  const p = await page(tabId, 'point', { ref, scroll, whole }, frameId);
  const m = await frameMatrix(tabId, frameId);
  return { ...p, ...apply(m, p), ...mappedSize(m, p.w, p.h) };
}

// What is under a point, or focused, following frames down (for the confirm gate).
async function deepInfo(tabId, fn, args) {
  let frame = 0;
  let r = await page(tabId, fn, args, 0);
  for (let i = 0; i < 6 && r?.frameIndex !== undefined; i++) {
    const f = (await childFrames(tabId, frame)).get(r.frameIndex);
    if (!f) return null;
    frame = f.frameId;
    // The tab's point in this frame's pixels, through the same map a click uses.
    const local = 'x' in args ? apply(invert(await frameMatrix(tabId, frame)), args) : null;
    r = await page(tabId, fn, { ...args, ...local }, frame);
  }
  return r?.frameIndex !== undefined || !r ? null : { ...r, frameId: frame }; // frameId: where it is, for the question's site
}

// A marked element's node id anywhere in the tab's DOM, through same-site frames and open shadow roots.
function findMarked(node, mark) {
  const a = node.attributes || [];
  for (let i = 0; i < a.length; i += 2) if (a[i] === 'data-octopus-ref' && a[i + 1] === mark) return node.nodeId;
  for (const c of [...(node.children || []), ...(node.shadowRoots || []), ...(node.contentDocument ? [node.contentDocument] : [])]) {
    const id = findMarked(c, mark);
    if (id) return id;
  }
  return 0;
}

// ---------- navigation ----------
// The top frame's last navigation in each tab, from webNavigation: when it started, committed and became
// readable (DOM parsed; a page restored from the back-forward cache sends onCompleted only), or failed.
// https://developer.chrome.com/docs/extensions/reference/api/webNavigation
const navs = new Map(); // tabId -> { started, committed, doc, ready }
const topFrame = f => (d => d.frameId === 0 && f(d));
chrome.webNavigation?.onBeforeNavigate.addListener(topFrame(d => navs.set(d.tabId, { started: Date.now() })));
chrome.webNavigation?.onCommitted.addListener(topFrame(d => {
  const n = navs.get(d.tabId) || { started: Date.now() };
  navs.set(d.tabId, { ...n, committed: Date.now(), doc: d.documentId, ready: undefined });
}));
// What a tab did on a blocked site is not kept: its console lines and requests are dropped when it
// arrives there, and nothing is recorded until it leaves.
chrome.webNavigation?.onCommitted.addListener(topFrame(async d => {
  const blocked = !!blockedBy(d.url, await blockedList());
  const s = attached.get(d.tabId);
  if (!s) return;
  s.blocked = blocked;
  if (blocked) { s.console.length = 0; s.network.clear(); }
}));
const readyNow = topFrame(d => { const n = navs.get(d.tabId); if (n && (!n.doc || !d.documentId || n.doc === d.documentId)) n.ready = Date.now(); });
chrome.webNavigation?.onDOMContentLoaded.addListener(readyNow);
chrome.webNavigation?.onCompleted.addListener(readyNow);
chrome.webNavigation?.onErrorOccurred.addListener(topFrame(d => { const n = navs.get(d.tabId); if (n) n.ready = Date.now(); }));
// A jump within the page (#part, history.pushState) is a whole navigation in one step.
// A page that rewrites its address while it is still loading does not end that load's wait.
const inPage = topFrame(d => {
  const n = navs.get(d.tabId);
  if (n && n.doc === d.documentId && !n.ready) return;
  const t = Date.now();
  navs.set(d.tabId, { started: t, committed: t, doc: d.documentId, ready: t, inPage: true });
});
chrome.webNavigation?.onReferenceFragmentUpdated.addListener(inPage);
chrome.webNavigation?.onHistoryStateUpdated.addListener(inPage);

// A new document since `since` (an in-page jump keeps the document, so its changes are reported instead).
const navStarted = (tabId, since) => { const n = navs.get(tabId); return !!n && !n.inPage && n.started >= since; };

// Waits until a navigation that started at or after `since` is readable. One that has not started within
// `startMs` is taken as none coming (back with no history, say). Gives up after `ms`.
async function readable(tabId, since, ms = 15000, startMs = 1000) {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(20)) {
    const n = navs.get(tabId);
    if (n?.started >= since && n.ready >= since) return;
    if (!(n?.started >= since) && Date.now() - t0 > startMs) return;
  }
}

// The tab after a navigation, with a note when it is still loading (pictures and the like).
const STILL = 'readable, still loading; take a screenshot after a moment if pictures matter';
async function landed(tabId) {
  const t = await chrome.tabs.get(tabId);
  return { t, loading: t.status !== 'complete' ? STILL : undefined };
}
// Where a tab ended up may be refused even when the address asked for was not (back, forward, a redirect).
async function refuseLanded(t) {
  if (!webTab(t)) throw new Error(NOT_WEB);
  await refuseBlocked(t.url);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// A page can be read before its own scripts listen, and a press that lands in between is lost: presses and typing
// wait for the load to end, at most 3 s after the page became readable (a page that never stops loading). Many
// pages start their scripts and move things right after it, so a page that just loaded also gets to go quiet.
const PRESSES = new Set(['click', 'type', 'key', 'form_input', 'hover', 'drag']);
async function loaded(tabId, ctx) {
  await scopedTab(tabId, ctx); // before anything touches the page
  const n = navs.get(tabId);
  if (!n || Date.now() - (n.ready || n.started) >= 3000) return;
  while ((await chrome.tabs.get(tabId).catch(() => null))?.status === 'loading') {
    if (Date.now() - (n.ready || n.started) >= 3000) return;
    await sleep(20);
  }
  await scopedTab(tabId, ctx); // it may have gone somewhere else while it loaded
  await page(tabId, 'settle', { max: 800, quiet: 150 }).catch(() => {});
}
const text = t => ({ content: [{ type: 'text', text: typeof t === 'string' ? t : JSON.stringify(t, null, 2) }] });

// A page in a minimised window or behind another tab is not drawn. The browser throws away input for a page it never
// drew, without a word, and holds a mouse move until the next drawing. Taking a picture makes it draw.
const draw = tabId => cdp(tabId, 'Page.captureScreenshot', { format: 'jpeg', quality: 1 });
const drawn = new Map(); // tabId -> the page (as in navs) that was drawn for input
async function send(tabId, method, params) {
  // What follows a move or a key going down needs no look at the page, which that press may just have closed.
  if (!['mouseMoved', 'keyDown', 'rawKeyDown'].includes(params.type)) return cdp(tabId, method, params);
  const hidden = (await cdp(tabId, 'Runtime.evaluate', { expression: 'document.hidden' })).result.value === true;
  if (hidden && (!drawn.has(tabId) || drawn.get(tabId) !== navs.get(tabId))) { await draw(tabId); drawn.set(tabId, navs.get(tabId)); }
  const sent = cdp(tabId, method, params);
  if (hidden && params.type === 'mouseMoved') draw(tabId).catch(() => {});
  return sent;
}

// The browser's own press brings its window to the front, so it is used only when the window is already there (or for
// what a page cannot press by itself); otherwise the press is made inside the page and the person keeps typing elsewhere.
async function mouseClick(tabId, x, y, button = 'left', clicks = 1) {
  ring(tabId, x, y);
  await send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  const inFront = (await chrome.windows.get((await chrome.tabs.get(tabId)).windowId)).focused;
  if (!inFront && button !== 'middle') {
    await cdp(tabId, 'Runtime.evaluate', { expression: '0', userGesture: true }); // the page may then open a tab, as after a real press
    const r = await deepInfo(tabId, 'press', { x, y, button, clicks });
    if (r?.done) return;
  }
  for (let i = 1; i <= clicks; i++) {
    await send(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: i });
    await send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: i });
  }
}

// Captured at CSS-pixel scale so a point read off the picture is a point click accepts.
// With a region ([x, y, width, height] in those pixels) only that part is taken, `zoom` times larger.
async function capture(tabId, ctx, region, zoom = 1) {
  await ensureFront(await scopedTab(tabId, ctx));
  const m = await cdp(tabId, 'Page.getLayoutMetrics');
  const v = m.cssVisualViewport;
  const dpr = (await inTime(chrome.scripting.executeScript({ target: { tabId }, func: () => devicePixelRatio }), PAGE_MS))[0].result || 1;
  const [x, y, w, h] = region || [0, 0, v.clientWidth, v.clientHeight];
  const { data } = await cdp(tabId, 'Page.captureScreenshot', {
    format: 'jpeg', quality: region ? 85 : 70,
    clip: { x: v.pageX + x, y: v.pageY + y, width: w, height: h, scale: zoom / dpr },
    captureBeyondViewport: false,
  });
  return { data, width: Math.round(w * zoom), height: Math.round(h * zoom) };
}

// ---------- what an action changed ----------
// Before a click, key, type or form fill the page notes what it shows; after, the result says what changed,
// so the model rarely needs a read_page just to check. A frame Octopus cannot read gives no report, not an error.
async function before(tabId, frameId) {
  const since = Date.now();
  await page(tabId, 'snap', {}, frameId).catch(() => {});
  return since;
}
async function after(tabId, frameId, since, max, quiet) {
  // A document that unloads while it waits never answers, so the wait also ends when a new page starts.
  const report = page(tabId, 'changes', { max, quiet }, frameId).catch(() => null);
  const d = await Promise.race([report, (async () => {
    for (const t0 = Date.now(); Date.now() - t0 < max + 1500 && !navStarted(tabId, since);) await sleep(20);
    return null;
  })()]);
  const moved = navStarted(tabId, since);
  if (moved) await readable(tabId, since, 5000);
  // A page may close its own tab (a popup's Close button): the action worked, and there is no page left.
  if (!(await chrome.tabs.get(tabId).catch(() => null))) return '\nThe tab closed.';
  const { t, loading } = await landed(tabId);
  // The action may have led to a site the person blocked: say so, and nothing it shows.
  if (!webTab(t)) return '\nThe page went to an address that is not a web page. Octopus does not read it.';
  const site = blockedBy(t.url, await blockedList());
  if (site) return `\nThe page went to ${site}, which the person blocked in Settings. Octopus does not read it.`;
  if (moved) return `\nThe page changed: now "${t.title}" (${shortUrl(t.url)})${loading ? `, ${STILL}` : ''}.`;
  return d ? '\n' + changeText(d) : '';
}

// ---------- downloads ----------
// A download carries no tab, so it is put down to the tab Octopus last clicked or pressed keys in, within 10 s.
// One that ends after the tool returned is told with that tab's next result.
let lastActed = null;
const downloadOwner = new Map(); // download id -> tabId
const downloadTold = new Set();


chrome.downloads?.onCreated.addListener(d => {
  if (lastActed && Date.now() - lastActed.time < 10000) downloadOwner.set(d.id, lastActed.tabId);
});
chrome.downloads?.onChanged.addListener(async delta => {
  const tabId = downloadOwner.get(delta.id);
  if (tabId === undefined || downloadTold.has(delta.id) || !['complete', 'interrupted'].includes(delta.state?.current)) return;
  const [d] = await chrome.downloads.search({ id: delta.id });
  if (!d || downloadTold.has(delta.id)) return;
  downloadTold.add(delta.id);
  note(tabId, downloadLine(d));
});

// After a click or key press: the downloads it started, waited for up to 10 s. Empty when there were none.
async function downloadsSince(tabId, t0) {
  await sleep(Math.max(0, t0 + 150 - Date.now())); // a download's onCreated comes shortly after the click

  const mine = () => [...downloadOwner].filter(([id, t]) => t === tabId && !downloadTold.has(id)).map(([id]) => id);
  if (!chrome.downloads || !mine().length) return '';
  const lines = [];
  for (let waited = 0; waited <= 10000; waited += 250) {
    const items = (await chrome.downloads.search({ startedAfter: new Date(t0 - 1000).toISOString() })).filter(d => mine().includes(d.id));
    if (items.length && (items.every(d => d.state !== 'in_progress') || waited >= 10000)) {
      for (const d of items) { if (d.state !== 'in_progress') downloadTold.add(d.id); lines.push(downloadLine(d)); }
      break;
    }
    await sleep(250);
  }
  return lines.length ? '\n' + lines.join('\n') : '';
}

// ---------- PDF ----------
// The browser's PDF viewer cannot be scripted, so the file is fetched and the companion reads it with pdftotext.
async function pdfText(tab, ctx, cap) {
  const help = 'Save it with the save tool and take a screenshot to read it instead.';
  if (typeof ctx.host !== 'function') return `This tab shows a PDF. Reading its text needs the companion. ${help}`;
  const resp = await fetch(tab.url, { credentials: 'include', signal: AbortSignal.timeout(60000) });
  const buf = new Uint8Array(await resp.arrayBuffer());
  if (buf.length > 20 * 1024 * 1024) return `This PDF is over 20 MB, too big to read here. ${help}`;
  let bin = '';
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  const r = await ctx.host({ type: 'pdf_text', data: btoa(bin) });
  if (r.error) return `Octopus could not read this PDF's text: ${r.error}. ${help}`;
  const t = String(r.text || '').trim();
  if (!t) return `This PDF has no text to read (it may be scanned pictures). ${help}`;
  return `URL: ${tab.url}\nTitle: ${tab.title}\n\n` + (t.length > cap ? t.slice(0, cap) + `\n[cut at ${cap} characters]` : t);
}

// A file name from a page title: "Octopus test shop" -> "octopus-test-shop-2026-12-09".
function nameFrom(title, ext) {
  const slug = String(title || 'page').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'page';
  return `${slug}-${new Date().toISOString().slice(0, 10)}${ext}`;
}
const withExt = (name, ext) => (/\.[a-z0-9]{1,8}$/i.test(name) ? name : name + ext);

// ---------- tools ----------

const TOOLS = {
  async tabs_list(_, ctx) {
    const mine = [], others = [];
    for (const t of await tabsInScope(ctx)) {
      const o = await otherOwner(t.id, ctx);
      if (o) others.push(`${t.id} "${t.title}"${o.place ? ` (${o.place})` : ''}`); else mine.push(t);
    }
    const r = text(mine.length ? mine.map(t => ({ tabId: t.id, title: t.title, url: t.url, active: t.active })) : 'No tabs yet. Use tab_create to open one.');
    if (others.length) r.content.push({ type: 'text', text: `Other sessions are using these, leave them alone: ${others.join(', ')}` });
    return r;
  },

  async tab_take({ tabId }, ctx) {
    const o = await otherOwner(tabId, ctx);
    const tab = o ? (await tabsInScope(ctx)).find(t => t.id === tabId) : await scopedTab(tabId, ctx);
    if (!tab) throw new Error(`No tab ${tabId}; call tabs_list`);
    await group(tab, ctx);
    return text(`Tab ${tabId} "${tab.title}" is yours now${o ? `; ${o.place || 'the other session'} can no longer use it` : ''}.`);
  },

  async tab_create({ url }, ctx) {
    if (url) url = fullUrl(url);
    if (url) await refuseBlocked(url);
    const stop = url && await askOpen(url, ctx);
    if (stop) return stop;
    const since = Date.now();
    const tab = await openTab(url || 'about:blank', ctx);
    if (url) await readable(tab.id, since, 15000, 3000);
    const { t, loading } = await landed(tab.id);
    try { await refuseLanded(t); } catch (e) { await chrome.tabs.remove(tab.id).catch(() => {}); throw e; }
    return text({ tabId: t.id, title: t.title, url: shortUrl(t.url || t.pendingUrl), loading });
  },

  async tab_close({ tabId }, ctx) {
    await scopedTab(tabId, ctx);
    await chrome.tabs.remove(tabId);
    return text(`Closed tab ${tabId}`);
  },

  async navigate({ tabId, url }, ctx) {
    const tab = await scopedTab(tabId, ctx);
    const since = Date.now();
    if (url === 'back') await chrome.tabs.goBack(tabId);
    else if (url === 'forward') await chrome.tabs.goForward(tabId);
    else if (url === 'reload') await chrome.tabs.reload(tabId);
    else {
      url = fullUrl(url);
      await refuseBlocked(url);
      const stop = await askOpen(url, ctx, tab);
      if (stop) return stop;
      await chrome.tabs.update(tabId, { url });
    }
    await readable(tabId, since);
    const { t, loading } = await landed(tabId);
    await refuseLanded(t);
    return text({ tabId, title: t.title, url: shortUrl(t.url), loading });
  },

  async read_page({ tabId, filter, ref_id, max_chars }, ctx) {
    await scopedTab(tabId, ctx);
    const cap = max_chars || 40000;
    let out = await outlineDeep(tabId, { filter, ref_id, max_chars: cap }, frameOfRef(ref_id));
    if (out.length > cap) out = out.slice(0, cap) + `\n[cut at ${cap} characters: use filter "interactive", ref_id or find]`;
    return text(out);
  },

  async find({ tabId, query }, ctx) {
    await scopedTab(tabId, ctx);
    // "the search box, the cart" is two searches in one call.
    const asked = String(query ?? '').split(/[,;\n]+/).map(s => s.trim()).filter(s => parseQuery(s).words.length).slice(0, 6);
    if (!asked.length) throw new Error('Say what to look for');
    const none = { full: [], near: [], texts: [] }, frames = await readableFrames(tabId);
    const answers = await Promise.all(asked.map(async one => {
      const q = parseQuery(one);
      return searchAnswer(one, await Promise.all([page(tabId, 'find', q), ...frames.map(f => page(tabId, 'find', q, f.frameId).catch(() => none))]), q.kind);
    }));
    return text(answers.length === 1 ? answers[0] : answers.map((a, i) => `${asked[i]}:\n${a}`).join('\n\n'));
  },

  async get_page_text({ tabId, max_chars }, ctx) {
    const tab = await scopedTab(tabId, ctx);
    const cap = max_chars || 50000;
    let out;
    try { out = await page(tabId, 'pageText', { max_chars: cap }); } catch (e) {
      if (!/\.pdf($|[?#])/i.test(tab.url)) throw e;
      out = '\u0000PDF';
    }
    if (out === '\u0000PDF') return text(await pdfText(tab, ctx, cap));
    for (const f of await readableFrames(tabId)) {
      if (out.length >= cap) break;
      const t = (await page(tabId, 'pageText', { max_chars: cap - out.length }, f.frameId).catch(() => '')).replace(/^URL: .*\nTitle: .*\n\n/, '').trim();
      if (t) out += `\n\n[In a frame from ${new URL(f.url).host}]\n${t}`;
    }
    return text(out);
  },

  async click({ tabId, ref, coordinate, button = 'left', clicks = 1 }, ctx) {
    await ensureFront(await scopedTab(tabId, ctx));
    let x, y, label = '';
    let covered = '';
    if (ref) await pointOf(tabId, ref); // scrolls to it
    else if (Array.isArray(coordinate)) {
      [x, y] = coordinate;
    } else throw new Error('Give ref or coordinate');
    // A click by point is reported from the frame under it.
    const frame = ref ? frameOfRef(ref) : (await deepInfo(tabId, 'infoAt', { x, y }).catch(() => null))?.frameId ?? 0;
    const t0 = await before(tabId, frame);
    lastActed = { tabId, time: t0 };
    if (ref) {
      // Measured last, right before the press: a page can move things while it is being looked at.
      const p = await pointOf(tabId, ref, false);
      ({ x, y } = p);
      label = ` ${p.role} "${p.name}"`;
      const top = await deepInfo(tabId, 'infoAt', { x, y, ref }).catch(() => null);
      if (top?.covers) covered = `\nSomething lies over it there, so the click went to the ${top.role} "${top.name}".`;
    }
    await mouseClick(tabId, x, y, button, clicks);
    const changed = await after(tabId, frame, t0, 250);
    return text(`Clicked${label} at (${Math.round(x)}, ${Math.round(y)})` + covered + await downloadsSince(tabId, t0) + changed);
  },

  async type({ tabId, text: t, ref, clear }, ctx) {
    const tab = await scopedTab(tabId, ctx);
    if (ref) {
      // Only a box a person types into: the focusing click below would press a button.
      const f = await page(tabId, 'info', { ref });
      if (!f.editable) throw new Error(`${ref} is the ${f.role} "${f.name}", not a box to type into. ${f.tag === 'SELECT' ? 'Use form_input to choose an option.' : 'Use click to press it, or form_input for a checkbox or a list.'}`);
    }
    if (ref && frameOfRef(ref)) {
      // A script in another site's frame may not take the focus by itself; a real click on the field does.
      await ensureFront(tab);
      const p = await pointOf(tabId, ref);
      await mouseClick(tabId, p.x, p.y);
    }
    const frame = frameOfRef(ref);
    const t0 = await before(tabId, frame);
    if (ref) await page(tabId, 'focus', { ref, clear });
    if (clear && ref) await send(tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 })
      .then(() => send(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }));
    await cdp(tabId, 'Input.insertText', { text: t });
    return text(`Typed ${t.length} characters` + await after(tabId, frame, t0, 100, 30));
  },

  async key({ tabId, keys }, ctx) {
    await scopedTab(tabId, ctx);
    const presses = parseKeys(keys);
    const names = String(keys).trim().split(/\s+/);
    // Keys go to the focus, so the change is reported from the frame that holds it.
    const frame = (await deepInfo(tabId, 'info', {}).catch(() => null))?.frameId ?? 0;
    const t0 = await before(tabId, frame);
    lastActed = { tabId, time: t0 };
    for (const [i, k] of presses.entries()) {
      // Enter and Space are judged against the focus as it is now, after the presses before them.
      if (k.key === 'Enter' || k.code === 'Space') {
        const stop = await gate('key', { tabId, keys: names[i] }, ctx);
        if (stop) {
          if (i) stop.content[0].text += ` Stopped before ${names[i]}; ${names.slice(0, i).join(' ')} ${i > 1 ? 'were' : 'was'} already pressed.`;
          return stop;
        }
      }
      await send(tabId, 'Input.dispatchKeyEvent', { ...k, type: k.text ? 'keyDown' : 'rawKeyDown' });
      await send(tabId, 'Input.dispatchKeyEvent', { ...k, type: 'keyUp', text: undefined });
    }
    const changed = await after(tabId, frame, t0, 150);
    return text(`Pressed ${keys}` + await downloadsSince(tabId, t0) + changed);
  },

  async scroll({ tabId, direction = 'down', amount = 600, ref }, ctx) {
    await scopedTab(tabId, ctx);
    if (ref) {
      const p = await pointOf(tabId, ref);
      return text(`Scrolled ${p.role} "${p.name}" into view`);
    }
    const dx = direction === 'left' ? -amount : direction === 'right' ? amount : 0;
    const dy = direction === 'up' ? -amount : direction === 'down' ? amount : 0;
    const r = await page(tabId, 'scrollAt', { dx, dy });
    await page(tabId, 'settle', { max: 200 }).catch(() => {}); // content a page loads as it scrolls
    return text(`Scrolled ${r.box === 'page' ? 'the page' : r.box} ${direction}; now at y=${Math.round(r.y)} of ${r.height}`);
  },

  async form_input({ tabId, ref, value }, ctx) {
    await scopedTab(tabId, ctx);
    const frame = frameOfRef(ref);
    const t0 = await before(tabId, frame);
    const said = await page(tabId, 'setValue', { ref, value });
    return text(said + await after(tabId, frame, t0, 100, 30)); // typing and filling seldom start slow work
  },

  async screenshot({ tabId, ref, region, scale = 1 }, ctx) {
    if (ref) region = ref;
    if (region === undefined) {
      const k = Math.min(1, Math.max(0.2, Number(scale) || 1));
      const { data, width, height } = await capture(tabId, ctx, undefined, k);
      return { content: [{ type: 'image', data, mimeType: 'image/jpeg' }, { type: 'text', text: k === 1 ? `Screenshot ${width}x${height} (CSS pixels)`
        : `Screenshot at ${k} of its size (${width}x${height}). To click a point (px, py) in this picture, click (px / ${k}, py / ${k}).` }] };
    }
    let r;
    if (typeof region === 'string') {
      await scopedTab(tabId, ctx);
      const p = await pointOf(tabId, region, true, true);
      r = [p.x - p.w / 2 - 8, p.y - p.h / 2 - 8, p.w + 16, p.h + 16];
    } else if (Array.isArray(region) && region.length === 4 && region.every(Number.isFinite)) r = region;
    else throw new Error('region is a ref or [x, y, width, height]');
    r = [Math.max(0, r[0]), Math.max(0, r[1]), Math.max(4, r[2]), Math.max(4, r[3])];
    const z = zoomFor(r[2], r[3]);
    const { data, width, height } = await capture(tabId, ctx, r, z);
    const [x, y] = r.map(n => Math.round(n));
    return { content: [{ type: 'image', data, mimeType: 'image/jpeg' }, { type: 'text', text:
      `Close-up of the area at (${x}, ${y}), ${Math.round(r[2])}x${Math.round(r[3])} CSS pixels, shown ${z} times larger (${width}x${height}). ` +
      `To click a point (px, py) in this picture, click (${x} + px / ${z}, ${y} + py / ${z}).` }] };
  },

  async hover({ tabId, ref, coordinate }, ctx) {
    await ensureFront(await scopedTab(tabId, ctx));
    const frame = frameOfRef(ref);
    const before = new Set(await page(tabId, 'visibleControls', {}, frame));
    let x, y, label = '';
    if (ref) { const p = await pointOf(tabId, ref); ({ x, y } = p); label = ` ${p.role} "${p.name}"`; }
    else if (Array.isArray(coordinate)) [x, y] = coordinate;
    else throw new Error('Give ref or coordinate');
    await send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await sleep(300);
    const fresh = (await page(tabId, 'visibleControls', {}, frame)).filter(l => !before.has(l));
    const head = `The pointer is ${label ? `over${label} ` : ''}at (${Math.round(x)}, ${Math.round(y)}).`;
    return text(fresh.length ? `${head} This appeared:\n${fresh.slice(0, 20).join('\n')}${fresh.length > 20 ? `\n…and ${fresh.length - 20} more` : ''}` : `${head} Nothing new appeared.`);
  },

  async drag({ tabId, ref, coordinate, to_ref, to_coordinate }, ctx) {
    await ensureFront(await scopedTab(tabId, ctx));
    const at = async (r, c, scroll) => (r ? pointOf(tabId, r, scroll) : Array.isArray(c) ? { x: c[0], y: c[1] } : null);
    const from = await at(ref, coordinate, true);
    if (!from) throw new Error('Give ref or coordinate for where the drag starts');
    const to = await at(to_ref, to_coordinate, false);
    if (!to) throw new Error('Give to_ref or to_coordinate for where it ends');
    const move = (x, y) => send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 });
    // An HTML drag-and-drop list and a pointer-driven slider need different events: the browser's own drag
    // is caught as it starts and finished with drag events; otherwise the pointer keeps moving to the end.
    drags.delete(tabId);
    await cdp(tabId, 'Input.setInterceptDrags', { enabled: true });
    try {
      await send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y });
      await send(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1, clickCount: 1 });
      const steps = 12;
      for (let i = 1; i <= steps; i++) {
        await move(from.x + (to.x - from.x) * i / steps, from.y + (to.y - from.y) * i / steps);
        await sleep(16);
        if (drags.has(tabId)) break;
      }
      await sleep(50);
      const data = drags.get(tabId);
      if (data) {
        for (const type of ['dragEnter', 'dragOver', 'drop']) await send(tabId, 'Input.dispatchDragEvent', { type, x: to.x, y: to.y, data });
      }
      await send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', buttons: 0, clickCount: 1 });
      await sleep(200);
      return text(`Dragged from (${Math.round(from.x)}, ${Math.round(from.y)}) to (${Math.round(to.x)}, ${Math.round(to.y)})${data ? ' as a drag-and-drop' : ''}.`);
    } finally {
      drags.delete(tabId);
      await cdp(tabId, 'Input.setInterceptDrags', { enabled: false }).catch(() => {});
    }
  },

  async javascript({ tabId, code }, ctx) {
    await scopedTab(tabId, ctx);
    const r = await cdp(tabId, 'Runtime.evaluate', {
      expression: `(async () => {\n${code}\n})()`,
      awaitPromise: true, returnByValue: true, userGesture: true, timeout: 30000,
    }, 35000);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    const v = r.result.value;
    return text(v === undefined ? 'undefined' : JSON.stringify(v, null, 2)?.slice(0, 100000) ?? String(v));
  },

  async console_messages({ tabId, pattern, clear, limit = 100 }, ctx) {
    await scopedTab(tabId, ctx);
    await inTime(attach(tabId), CDP_MS);
    const s = attached.get(tabId);
    const re = pattern ? new RegExp(pattern, 'i') : null;
    const out = s.console.filter(m => !re || re.test(m.text)).slice(-limit);
    if (clear) s.console.length = 0;
    return text(out.length ? out.map(m => `[${m.level}] ${m.text}`).join('\n') : 'No console messages yet (only those after Octopus first acted on this tab are kept).');
  },

  async network_requests({ tabId, pattern, clear, limit = 100 }, ctx) {
    await scopedTab(tabId, ctx);
    await inTime(attach(tabId), CDP_MS);
    const s = attached.get(tabId);
    const re = pattern ? new RegExp(pattern, 'i') : null;
    const out = [...s.network.values()].filter(r => !re || re.test(r.url)).slice(-limit);
    if (clear) s.network.clear();
    return text(out.length ? out.map(r => `${r.method} ${r.status ?? '...'} ${r.type || ''} ${r.url}`).join('\n') : 'No requests recorded yet (only those after Octopus first acted on this tab are kept).');
  },

  async upload_file({ tabId, ref, paths }, ctx) {
    await scopedTab(tabId, ctx);
    const selector = await page(tabId, 'mark', { ref });
    let nodeId;
    if (frameOfRef(ref)) {
      const { root } = await cdp(tabId, 'DOM.getDocument', { depth: -1, pierce: true });
      nodeId = findMarked(root, selector.match(/"(.+)"/)[1]);
      if (!nodeId) throw new Error('Octopus cannot attach files inside a frame from another site yet. Open that frame\'s page in its own tab.');
    } else {
      const { root } = await cdp(tabId, 'DOM.getDocument', { depth: 0 });
      ({ nodeId } = await cdp(tabId, 'DOM.querySelector', { nodeId: root.nodeId, selector }));
    }
    if (!nodeId) throw new Error(`${ref} is not reachable for upload (it may sit in a shadow root)`);
    await cdp(tabId, 'DOM.setFileInputFiles', { nodeId, files: paths.map(filePath) }); // the paths the person was shown
    return text(`Attached ${paths.length} file(s)`);
  },

  async resize_window({ tabId, width, height }, ctx) {
    const tab = await scopedTab(tabId, ctx);
    await chrome.windows.update(tab.windowId, { state: 'normal', width, height });
    return text(`Window is now ${width}x${height}`);
  },

  async wait({ seconds, tabId, text: want, gone }, ctx) {
    if (want === undefined && gone === undefined) {
      await sleep(Math.min(Math.max(Number(seconds) || 1, 0), 30) * 1000);
      return text(`Waited ${seconds} s`);
    }
    if (want !== undefined && gone !== undefined) throw new Error('Give text or gone, not both');
    if (!plain(want ?? gone)) throw new Error('Say which words to wait for');
    const t0 = Date.now(), end = t0 + Math.min(Math.max(Number(seconds) || 30, 1), 120) * 1000;
    const said = `"${want ?? gone}"`;
    for (;;) {
      await scopedTab(tabId, ctx); // the page may have moved on to a site that is off limits
      // A page on its way to the next one cannot answer: neither there nor gone.
      const on = await Promise.all([page(tabId, 'shows', { text: want ?? gone }), ...(await readableFrames(tabId)).map(f => page(tabId, 'shows', { text: want ?? gone }, f.frameId).catch(() => false))]).catch(() => null);
      if (on && on.includes(true) === (want !== undefined)) return text(`${said} ${want !== undefined ? 'is there' : 'is gone'} after ${((Date.now() - t0) / 1000).toFixed(1)} s`);
      if (Date.now() >= end) return { ...text(`${said} ${want !== undefined ? 'did not show up' : 'is still there'} after ${Math.round((Date.now() - t0) / 1000)} s`), isError: true };
      await sleep(400);
    }
  },

  async ask_person({ tabId, what }, ctx) {
    const tab = await scopedTab(tabId, ctx);
    if (typeof ctx.handOver !== 'function') return refused('There was no way to reach the person. Tell them what you need instead.');
    if (!String(what || '').trim()) throw new Error('Say what the person should do');
    const answer = await ctx.handOver({ who: askerName(ctx), what: String(what), site: siteLine(tab.url), tabId, windowId: tab.windowId, session: ctx.session || ctx.source });
    if (answer === 'waiting') return text('The person has not finished yet. Call ask_person again with the same tab to keep waiting.');
    if (answer !== true) return refused('The person closed the request without doing it. Ask them what to do.');
    const now = await scopedTab(tabId, ctx);
    return text(`The person says it is done. The tab now shows "${now.title}" (${shortUrl(now.url)})`);
  },

  async fetch_url({ url, max_chars = 50000 }, ctx) {
    if (await privateAddress(url, ctx)) throw new Error('fetch_url reads public web addresses only. Open this one in a tab instead.');
    await refuseBlocked(url);
    const r = await fetch(url, { redirect: 'follow', credentials: 'omit' });
    // shortcut: the redirect was already followed when this runs; the answer is withheld, the request is not undone.
    if (await privateAddress(r.url, ctx)) throw new Error('That address redirected to a private one; nothing was read.');
    await refuseBlocked(r.url);
    let body = await r.text();
    if (/html/i.test(r.headers.get('content-type') || '')) body = htmlToText(body);
    if (body.length > max_chars) body = body.slice(0, max_chars) + `\n[cut at ${max_chars} characters]`;
    return text(`Status ${r.status} ${r.url}\n\n${body}`);
  },

  async save({ name, text: t, page: pageTab, screenshot: shotTab }, ctx) {
    if ([t, pageTab, shotTab].filter(v => v !== undefined).length !== 1) throw new Error('Give exactly one of text, page or screenshot');
    if (typeof ctx.host !== 'function') throw new Error('Saving needs the companion. Settings shows how to install it.');
    let data, encoding = 'utf8';
    if (t !== undefined) {
      if (!name) throw new Error('Give a file name, for example notes.md');
      data = String(t);
    } else if (pageTab !== undefined) {
      const tab = await scopedTab(pageTab, ctx);
      name = name ? withExt(name, '.md') : nameFrom(tab.title, '.md');
      data = await page(pageTab, 'markdown', {});
    } else {
      const tab = await scopedTab(shotTab, ctx);
      name = name ? withExt(name, '.jpg') : nameFrom(tab.title, '.jpg');
      ({ data } = await capture(shotTab, ctx));
      encoding = 'base64';
    }
    const r = await ctx.host({ type: 'save', name, encoding, data });
    if (r.error) throw new Error(r.error);
    return text(`Saved ${r.path}`);
  },

  async record({ tabId, name, stop }, ctx) {
    const session = ctx.session || ctx.source;
    if (stop) {
      const r = recordingOf(tabId); // the tab may be closed by now
      if (!r || r.session !== session) throw new Error('This tab is not being recorded by you');
      r.asked = true;
      const { path, seconds } = await stopRecording(tabId);
      return text(`Saved ${path} (${seconds} s)`);
    }
    if (typeof ctx.host !== 'function') throw new Error('Recording needs the companion, which saves the file. Settings shows how to install it.');
    const tab = await scopedTab(tabId, ctx);
    const as = name ? String(name).replace(/\.(mp4|webm)$/i, '') : nameFrom(tab.title, '');
    await ensureFront(tab);
    if (!attached.has(tabId)) { await attach(tabId); await sleep(600); } // the browser's banner slides in and makes the page lower
    await startRecording(tabId, {
      session, cdp, may: async () => { const t = await chrome.tabs.get(tabId); await refuseBlocked(t.url); return webTab(t); },
      save: async (data, ext) => { const r = await ctx.host({ type: 'save', name: as + ext, encoding: 'base64', data }); if (r.error) throw new Error(r.error); return r.path; },
    });
    return text('Recording this tab. Do the work, then call record with stop: true. It ends by itself after 2 minutes.');
  },

  async batch({ actions }, ctx) {
    const results = [];
    for (const [i, a] of (actions || []).entries()) {
      if (a.tool === 'batch') throw new Error('batch cannot hold batch');
      try {
        const r = await runTool(a.tool, a.args || {}, ctx);
        results.push(...r.content.map(c => c.type === 'text' ? { ...c, text: `${i + 1}. ${a.tool}: ${c.text}` } : c));
        if (r.isError) return { content: [...results, { type: 'text', text: 'Stopped here.' }], isError: true };
      } catch (e) {
        results.push({ type: 'text', text: `${i + 1}. ${a.tool} failed: ${e.message}. Stopped here.` });
        return { content: results, isError: true };
      }
    }
    return { content: results };
  },
};

export function htmlToText(html) {
  return html
    .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, '')
    .replace(/<\/(p|div|li|h[1-6]|tr|br|section|article)>|<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n\s*\n+/g, '\n\n').trim();
}

// ---------- the confirm gate ----------
// Every caller (the panel's agent, the Claude lane, outside agents, and each action inside batch)
// passes here before a tool runs; key passes here before each Enter or Space it sends. ctx.ask(question) puts the question to the person: true, false or 'timeout'.

const GATED = new Set(['click', 'key', 'javascript', 'upload_file', 'drag']);
const NO = 'The person said no to this action. Do not try it another way; ask them what to do.';
const refused = t => ({ content: [{ type: 'text', text: t }], isError: true });

// What a click or key would hit. A ref that is gone throws (the tool would fail the same way);
// a page Octopus cannot read gives null, which the rule treats as "ask".
// For a ref: what is on top at its centre once scrolled there, which is where the mouse press lands.
async function underRef(tabId, ref, scroll) {
  const p = await pointOf(tabId, ref, scroll);
  return deepInfo(tabId, 'infoAt', { x: p.x, y: p.y, ref }).catch(() => null);
}
async function targetOf(name, args) {
  if (name === 'click') {
    if (args.ref) return underRef(args.tabId, args.ref, true);
    if (Array.isArray(args.coordinate)) return deepInfo(args.tabId, 'infoAt', { x: args.coordinate[0], y: args.coordinate[1] }).catch(() => null);
  }
  if (name === 'key') return deepInfo(args.tabId, 'info', {}).catch(() => null);
  if (name === 'drag') {
    const end = async (ref, c, scroll) => {
      if (ref) return underRef(args.tabId, ref, scroll);
      return Array.isArray(c) ? deepInfo(args.tabId, 'infoAt', { x: c[0], y: c[1] }).catch(() => null) : null;
    };
    return { from: await end(args.ref, args.coordinate, true), to: await end(args.to_ref, args.to_coordinate, false) };
  }
  return undefined;
}

// Puts one question to the person. null when they said yes, else the refusal to return.
async function putToPerson(ctx, q) {
  if (typeof ctx.ask !== 'function') return refused('This needs the person\'s yes and there was no way to ask them, so it was not done.');
  const answer = await ctx.ask({ who: askerName(ctx), ...q });
  if (answer === 'timeout') return refused('The person did not answer in time, so this was not done. Ask them what to do.');
  if (answer !== true) return refused(NO);
  return null;
}

// ---------- private addresses ----------
// Whether an address is on this computer or the local network: the name rule, then the companion, which
// resolves the name (scrapling.rs private_by_lookup). With no companion, or an older one that does not know
// the message, the name rule alone decides: a public name that resolves to a private address then passes.
async function privateAddress(url, ctx) {
  if (isPrivateUrl(url)) return true;
  if (typeof ctx.host !== 'function') return false;
  const r = await ctx.host({ type: 'check_url', url }, 10000);
  return r.type === 'check_url' && r.private === true;
}

// Opening a router, a printer or a service on this computer in a tab is asked, once per caller and site for
// this browser session (kept in session storage, so the service worker sleeping does not ask again).
async function askOpen(url, ctx, tab) {
  if (!(await privateAddress(url, ctx))) return null;
  const host = new URL(url).host;
  const who = `${ctx.source}|${ctx.client || ''}`;
  const { privateOk = {} } = await chrome.storage.session.get('privateOk');
  if (privateOk[who]?.includes(host)) return null;
  const { settings } = await chrome.storage.local.get('settings').catch(() => ({}));
  if (!mustAsk('navigate', ctx, settings?.askOutside)) return null;
  const stop = await putToPerson(ctx, { site: '', what: `open ${host}, an address on this computer or your local network`, tabId: tab?.id, windowId: tab?.windowId ?? ctx.windowId });
  if (stop) return stop;
  const now = (await chrome.storage.session.get('privateOk')).privateOk || {};
  now[who] = [...new Set([...(now[who] || []), host])];
  await chrome.storage.session.set({ privateOk: now });
  return null;
}

const FORM_OK_MS = 60 * 60000; // how long a yes to a plain form button holds, for that agent, site and button
async function gate(name, args, ctx) {
  if (!GATED.has(name)) return null;
  const tab = await scopedTab(args.tabId, ctx);
  const target = await targetOf(name, args);
  const what = consequence(name, args, target);
  if (!what) return null;
  const { settings } = await chrome.storage.local.get('settings').catch(() => ({}));
  if (!mustAsk(name, ctx, settings?.askOutside)) return null;
  // A target in another site's frame is named by that frame's address, never by what the page says.
  const fid = target?.frameId ?? target?.from?.frameId ?? target?.to?.frameId ?? frameOfRef(args.ref);
  const frameUrl = fid ? (await allFrames(tab.id)).find(f => f.frameId === fid)?.url : null;
  const site = siteLine(tab.url, frameUrl);
  const step = name === 'click' || name === 'key' ? formStep(target) : null;
  const okKey = JSON.stringify([ctx.source, ctx.session || '', site, step]);
  if (step && Date.now() - ((await chrome.storage.session.get('formOk')).formOk?.[okKey] || 0) < FORM_OK_MS) return null;
  const stop = await putToPerson(ctx, { site, what, covers: !!step, tabId: tab.id, windowId: tab.windowId });
  if (stop) return stop;
  // The yes was for what they saw: if the page changed under the question, nothing is done.
  const again = consequence(name, args, await targetOf(name, args).catch(() => null));
  if (again !== what) return refused('The page changed while the person was being asked, so nothing was done. Look at the page again.');
  if (step) {
    const { formOk = {} } = await chrome.storage.session.get('formOk');
    await chrome.storage.session.set({ formOk: { ...formOk, [okKey]: Date.now() } });
  }
  return null;
}

// Returns MCP-shaped results ({ content: [...], isError? }) and never throws.
export async function runTool(name, args = {}, ctx = { source: 'mcp' }) {
  const fn = TOOLS[name];
  if (!fn) return { content: [{ type: 'text', text: `Unknown tool "${name}". Tools: ${Object.keys(TOOLS).join(', ')}` }], isError: true };
  try {
    if (PRESSES.has(name)) await loaded(args.tabId, ctx);
    const stop = name === 'key' ? null : await gate(name, args, ctx); // key asks press by press, itself
    if (stop) return stop;
    const front = NEEDS_FRONT.has(name) ? args.tabId : name === 'save' ? args.screenshot : undefined;
    const r = Number.isInteger(front) ? await inTurn(front, () => fn(args, ctx)) : await fn(args, ctx);
    const said = Number.isInteger(args.tabId) && notes.get(args.tabId);
    if (said) { notes.delete(args.tabId); r.content = [...r.content, { type: 'text', text: said.join('\n') }]; }
    return r;
  } catch (e) {
    return { content: [{ type: 'text', text: `${name} failed: ${e.message}` }], isError: true };
  }
}
