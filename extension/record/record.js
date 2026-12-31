// Turns the pictures the browser sends of a tab into a video. It runs in a hidden page of the extension, because the
// service worker has no canvas recorder. Nothing leaves this computer: the finished file goes back to the service worker.
const TYPE = ['video/mp4;codecs=avc1.42E01F', 'video/webm;codecs=vp9', 'video/webm'].find(t => MediaRecorder.isTypeSupported(t));
const FPS = 15, RING_MS = 700;
const jobs = new Map(); // tabId -> { canvas, ctx, rec, parts, rings, timer }

function begin(id, img) {
  const canvas = document.createElement('canvas');
  const s = Math.min(1, 1280 / Math.max(img.width, img.height));
  canvas.width = Math.round(img.width * s / 2) * 2; canvas.height = Math.round(img.height * s / 2) * 2; // H.264 wants even sizes
  const j = { canvas, ctx: canvas.getContext('2d'), parts: [], rings: [], img };
  j.rec = new MediaRecorder(canvas.captureStream(FPS), { mimeType: TYPE, videoBitsPerSecond: 1_000_000 });
  j.rec.ondataavailable = e => e.data.size && j.parts.push(e.data);
  const draw = () => {
    const { ctx } = j, now = performance.now(), k = Math.min(canvas.width / j.img.width, canvas.height / j.img.height);
    ctx.fillStyle = '#141717'; ctx.fillRect(0, 0, canvas.width, canvas.height); // the window may have changed its shape
    ctx.drawImage(j.img, 0, 0, j.img.width * k, j.img.height * k);
    j.rings = j.rings.filter(r => now - r.at < RING_MS);
    for (const r of j.rings) {
      const t = (now - r.at) / RING_MS;
      ctx.globalAlpha = 1 - t * t;
      ctx.beginPath(); ctx.arc(r.x * j.img.width * k, r.y * j.img.width * k, 12 + 26 * t, 0, 7);
      for (const [w, c] of [[11, '#141717'], [6, '#fff']]) { ctx.lineWidth = w; ctx.strokeStyle = c; ctx.stroke(); } // seen on any colour
      ctx.globalAlpha = 1;
    }
  };
  draw();
  j.timer = setInterval(draw, 1000 / FPS);
  j.rec.start(1000);
  jobs.set(id, j);
}

async function finish(id) {
  const j = jobs.get(id);
  if (!j) return { error: 'the tab gave no picture' };
  jobs.delete(id);
  await new Promise(r => { j.rec.onstop = r; j.rec.stop(); });
  clearInterval(j.timer);
  const url = await new Promise(r => { const f = new FileReader(); f.onload = () => r(f.result); f.readAsDataURL(new Blob(j.parts)); });
  return { data: url.slice(url.indexOf(',') + 1), ext: TYPE.startsWith('video/mp4') ? '.mp4' : '.webm' };
}

const port = chrome.runtime.connect({ name: 'recorder' });
port.onMessage.addListener(async m => {
  if (m.kind === 'frame') {
    const img = await createImageBitmap(await (await fetch('data:image/jpeg;base64,' + m.data)).blob());
    const j = jobs.get(m.id);
    if (j) { j.img.close(); j.img = img; } else begin(m.id, img);
  } else if (m.kind === 'ring') jobs.get(m.id)?.rings.push({ x: m.x, y: m.y, at: performance.now() });
  else if (m.kind === 'finish') port.postMessage({ kind: 'done', id: m.id, ...(await finish(m.id).catch(e => ({ error: e.message }))) });
});
