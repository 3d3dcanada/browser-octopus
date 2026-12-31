// Pure helpers for what the tools report. Kept apart from tools.js so they run under node --test.

// How many times larger a close-up of a w x h CSS-pixel area is drawn: big enough to read small print,
// never past 4 times, about 1600 pixels across at most, and never smaller than the page itself.
export function zoomFor(w, h) {
  const z = Math.min(4, 1600 / w, 4000 / h);
  return Math.max(1, Math.round(z * 10) / 10);
}

// An address in a tool's answer: a long one loses what follows its path, which is mostly tracking. tabs_list gives it whole.
export function shortUrl(url, n = 150) {
  const u = String(url ?? '');
  if (u.length <= n) return u;
  const path = u.split(/[?#]/)[0];
  return path.length > n ? path.slice(0, n) + '…' : path + '?…';
}

// One sentence about a download (a chrome.downloads DownloadItem).
export function downloadLine(d) {
  const name = d.filename ? d.filename.split(/[\\/]/).pop() : d.url;
  if (d.state === 'complete') return `This started a download: "${name}" (${d.fileSize >= 0 ? d.fileSize : d.bytesReceived} bytes), saved to ${d.filename}.`;
  if (d.state === 'interrupted') return `A download of "${name}" failed (${d.error || 'interrupted'}).`;
  return `A download of "${name}" is still running (${d.bytesReceived} bytes so far).`;
}

// What an action changed on the page, from page-runtime changes(), in a few short lines. Capped small:
// it is there so the model rarely needs a read_page just to check, not to replace one.
export function changeText(d) {
  if (!d) return '';
  const q = s => `"${String(s).length > 120 ? String(s).slice(0, 120) + '…' : s}"`;
  if (d.fresh) return `The page is now ${q(d.title || d.url)} (${shortUrl(d.url)}).`;
  const out = [];
  if (d.url) out.push(`The address is now ${shortUrl(d.url)}.`);
  if (d.title) out.push(`The title is now ${q(d.title)}.`);
  for (const x of (d.dialogs || []).slice(0, 2)) out.push(`A dialog opened: ${q(x)}.`);
  // Text that only names a new control is said once, with the control.
  const named = new Set((d.added || []).map(c => (/"(.*)"/.exec(c) || [])[1]).filter(Boolean));
  const text = (d.text || []).filter(t => !named.has(t));
  if (text.length) out.push(`New text: ${text.slice(0, 5).map(q).join(' · ')}${text.length > 5 ? ` and ${text.length - 5} more lines` : ''}.`);
  if (d.gone?.length) out.push(`Gone: ${d.gone.slice(0, 3).map(q).join(' · ')}${d.gone.length > 3 ? ` and ${d.gone.length - 3} more lines` : ''}.`);
  // The same ref on both sides is one control that changed (a field's value, a box ticked), not one gone and one new.
  const refOf = c => (/\[(ref_\w+)\]/.exec(c) || [])[1];
  const before = new Set((d.removed || []).map(refOf).filter(Boolean));
  const changed = (d.added || []).filter(c => before.has(refOf(c)));
  const added = (d.added || []).filter(c => !before.has(refOf(c)));
  const removed = (d.removed || []).filter(c => !changed.some(x => refOf(x) === refOf(c)));
  if (changed.length) out.push(`Changed:\n${changed.slice(0, 8).join('\n')}${changed.length > 8 ? `\n…and ${changed.length - 8} more` : ''}`);
  if (added.length) out.push(`New controls:\n${added.slice(0, 8).join('\n')}${added.length > 8 ? `\n…and ${added.length - 8} more` : ''}`);
  if (removed.length) out.push(`${removed.length} control${removed.length === 1 ? '' : 's'} went away${removed.length <= 3 ? `: ${removed.join(', ')}` : ''}.`);
  const s = out.join('\n') || 'Nothing changed on the page that Octopus could see.';
  return s.length > 1500 ? s.slice(0, 1500) + '…' : s;
}
