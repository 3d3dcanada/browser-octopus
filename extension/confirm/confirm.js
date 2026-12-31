// The small window that asks the person when no side panel is open. The question comes from the
// service worker; page and agent text are set as text, never as markup.
import { questionLines } from '../lib/guard.js';

const id = new URLSearchParams(location.search).get('id');
const port = chrome.runtime.connect({ name: 'confirm' });
const $ = s => document.getElementById(s);
let beat;

port.onMessage.addListener(m => {
  if (m.kind === 'gone' || m.kind === 'confirm_close') return window.close();
  if (m.kind !== 'confirm') return;
  const [title, what] = questionLines(m);
  $('askTitle').firstChild.textContent = title;
  $('what').textContent = what;
  if (m.hand) {
    document.title = 'Browser Octopus: your turn';
    $('left').textContent = 'Press Done when you have finished. The agent waits.';
    $('no').textContent = 'Not now';
    $('yes').textContent = 'Done';
    $('show').hidden = false;
    for (const b of ['yes', 'no']) $(b).disabled = false;
    beat = setInterval(() => port.postMessage({ kind: 'alive', id }), 1000);
    return $('show').focus();
  }
  const end = Date.now() + m.seconds * 1000;
  const tick = () => { $('left').textContent = `No answer in ${Math.max(0, Math.round((end - Date.now()) / 1000))} s counts as no.`; };
  tick();
  beat = setInterval(() => { tick(); port.postMessage({ kind: 'alive', id }); }, 1000);
  for (const b of ['yes', 'no']) $(b).disabled = false;
  $('no').focus();
});

const answer = yes => { clearInterval(beat); port.postMessage({ kind: 'confirm_answer', id, yes }); };
$('yes').addEventListener('click', () => answer(true));
$('no').addEventListener('click', () => answer(false));
$('show').addEventListener('click', () => port.postMessage({ kind: 'show_tab', id }));
addEventListener('keydown', e => { if (e.key === 'Escape') answer(false); });
port.postMessage({ kind: 'get', id });
