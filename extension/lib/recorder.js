// Recording a tab as a short video. The browser sends a picture whenever it paints the page; record/record.js, a hidden
// page, draws them into a film. A tab behind another one is hardly painted, so when no picture comes one is taken.
// This file starts and stops it and decides which pictures may go in.
const MAX_MS = 120000; // the companion saves at most 20 MB
const QUIET_MS = 400;
const recs = new Map(); // tabId -> { session, name, t0, ok, last, timer, end, stopped }
let port = null, opening = null;
const waiting = new Map(); // tabId -> resolve

export function recorderPort(p) {
  port = p;
  p.onMessage.addListener(m => { if (m.kind === 'done') { waiting.get(m.id)?.(m); waiting.delete(m.id); } });
  p.onDisconnect.addListener(() => { if (port === p) port = null; for (const r of waiting.values()) r({ error: 'the recorder closed' }); waiting.clear(); });
}

async function open() {
  if (port) return;
  opening ??= chrome.offscreen.createDocument({ url: 'record/record.html', reasons: ['BLOBS'], justification: 'Turns pictures of a tab into a video file.' })
    .catch(e => { if (!/single offscreen/i.test(e.message)) throw e; }).finally(() => { opening = null; });
  await opening;
  for (let i = 0; i < 40 && !port; i++) await new Promise(r => setTimeout(r, 50));
  if (!port) throw new Error('The recorder did not start');
}

export const recording = tabId => recs.has(tabId);
export const recordingOf = tabId => recs.get(tabId);

// may: whether the tab, as it is now, may be looked at (a page the person blocked never gets into a film).
export async function startRecording(tabId, { session, name, cdp, may, save }) {
  if (recs.has(tabId)) throw new Error('This tab is being recorded already. Call record with stop to finish it.');
  await open();
  const r = { session, name, t0: Date.now(), last: 0, may, cdp, save };
  recs.set(tabId, r);
  try {
    await cdp(tabId, 'Page.startScreencast', { format: 'jpeg', quality: 80, maxWidth: 1280, maxHeight: 1280, everyNthFrame: 2 });
    // A page that stands still sends its first picture late: the film starts with one taken now.
    const v = (await cdp(tabId, 'Page.getLayoutMetrics')).cssVisualViewport;
    r.width ??= v.clientWidth;
    port?.postMessage({ kind: 'frame', id: tabId, data: await take(r, tabId) });
  } catch (e) { recs.delete(tabId); cdp(tabId, 'Page.stopScreencast', {}).catch(() => {}); throw e; }
  r.timer = setTimeout(() => stopRecording(tabId).catch(() => {}), MAX_MS);
  keepUp(r, tabId);
}

const take = async (r, tabId) => (await r.cdp(tabId, 'Page.captureScreenshot', { format: 'jpeg', quality: 80 })).data;
const allowed = r => r.may().catch(() => false);

async function keepUp(r, tabId) {
  while (!r.end) {
    await new Promise(go => setTimeout(go, QUIET_MS));
    if (r.end || Date.now() - r.last < QUIET_MS || !(await allowed(r))) continue;
    const asked = Date.now(), data = await take(r, tabId).catch(() => null);
    if (data && !r.end && r.last < asked && await allowed(r)) port?.postMessage({ kind: 'frame', id: tabId, data });
  }
}

export async function onFrame(tabId, p) {
  const r = recs.get(tabId);
  r?.cdp(tabId, 'Page.screencastFrameAck', { sessionId: p.sessionId }).catch(() => {});
  if (!r || r.end || !(await allowed(r)) || r.end) return;
  r.last = Date.now();
  r.width = p.metadata.deviceWidth;
  port?.postMessage({ kind: 'frame', id: tabId, data: p.data });
}

// Where the agent pressed, in the page's own pixels.
export function ring(tabId, x, y) {
  const w = recs.get(tabId)?.width;
  if (w) port?.postMessage({ kind: 'ring', id: tabId, x: x / w, y: y / w }); // both as parts of the width
}

// Finishes and saves once, whoever asks: the agent, the time limit, a closed tab or the end of the session.
export function stopRecording(tabId) {
  const r = recs.get(tabId);
  if (!r) throw new Error('This tab is not being recorded');
  r.end ??= (async () => {
    clearTimeout(r.timer);
    const seconds = Math.round((Date.now() - r.t0) / 1000);
    await r.cdp(tabId, 'Page.stopScreencast', {}).catch(() => {});
    const film = port ? await new Promise(done => { waiting.set(tabId, done); port.postMessage({ kind: 'finish', id: tabId }); }) : { error: 'the recorder closed' };
    if (film.error) throw new Error(`Nothing was recorded: ${film.error}`);
    return { path: await r.save(film.data, film.ext), seconds };
  })().finally(() => {
    // Kept for a moment, so an agent that calls stop just after the time limit still hears where the film is.
    setTimeout(() => { if (recs.get(tabId) === r) recs.delete(tabId); if (!recs.size && port) chrome.offscreen.closeDocument().catch(() => {}); }, r.asked ? 0 : 60000);
  });
  return r.end;
}

export const stopAllOf = session => { for (const [id, r] of recs) if (r.session === session) stopRecording(id).catch(() => {}); };
