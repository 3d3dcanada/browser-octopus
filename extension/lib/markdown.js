// Markdown for model answers, small and safe. Model text can carry page text, so everything is escaped
// first and only then formatted; the only tags made are the ones below, links only for http, https and
// mailto, and no pictures (a picture would load from anywhere).

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Inline formatting on already-escaped text.
function inline(s) {
  const keep = [];
  const hold = html => `\u0001${keep.push(html) - 1}\u0001`;
  s = s.replace(/`([^`\n]+)`/g, (_, c) => hold(`<code>${c}</code>`));
  s = s.replace(/!?\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:)[^)\s]+)\)/g, (_, t, u) => hold(`<a href="${u}" target="_blank" rel="noreferrer">${t}</a>`));
  s = s.replace(/(^|[\s(])(https?:\/\/(?:(?!&quot;|&#39;|&lt;|&gt;)[^\s<])*(?:(?!&quot;|&#39;|&lt;|&gt;)[^\s<.,;:!?)]))/g, (_, pre, u) => pre + hold(`<a href="${u}" target="_blank" rel="noreferrer">${u}</a>`));
  s = s.replace(/\*\*([^*\n]+)\*\*|__([^_\n]+)__/g, (_, a, b) => `<strong>${a ?? b}</strong>`)
    .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, '$1<em>$2</em>')
    .replace(/(^|[^_\w])_([^_\n]+)_(?!\w)/g, '$1<em>$2</em>')
    .replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
  return s.replace(/\u0001(\d+)\u0001/g, (_, i) => keep[i]);
}

const cells = row => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
const isRule = l => /^ {0,3}([-*_])( *\1){2,} *$/.test(l);
const listItem = l => l.match(/^( *)([-*+]|\d{1,3}[.)]) +(.*)$/);

export function markdown(src) {
  const lines = esc(String(src ?? '').replace(/\r\n?/g, '\n')).split('\n');
  const out = [];
  let para = [];
  const flush = () => { if (para.length) { out.push(`<p>${para.map(inline).join('<br>')}</p>`); para = []; } };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const fence = l.match(/^ {0,3}```/);
    if (fence) {
      flush();
      const code = [];
      while (++i < lines.length && !/^ {0,3}```/.test(lines[i])) code.push(lines[i]);
      out.push(`<pre><code>${code.join('\n')}</code></pre>`);
      continue;
    }
    if (!l.trim()) { flush(); continue; }
    const h = l.match(/^ {0,3}(#{1,6}) +(.*?)#* *$/);
    if (h) { flush(); const lv = Math.min(6, h[1].length + 2); out.push(`<h${lv}>${inline(h[2])}</h${lv}>`); continue; }
    if (isRule(l)) { flush(); out.push('<hr>'); continue; }
    if (/^ {0,3}&gt; ?/.test(l)) {
      flush();
      const q = [];
      for (; i < lines.length && /^ {0,3}&gt; ?/.test(lines[i]); i++) q.push(lines[i].replace(/^ {0,3}&gt; ?/, ''));
      i--;
      out.push(`<blockquote>${markdown.inner(q)}</blockquote>`);
      continue;
    }
    if (l.includes('|') && i + 1 < lines.length && /^ *\|? *:?-{2,}:? *(\| *:?-{2,}:? *)*\|? *$/.test(lines[i + 1])) {
      flush();
      const head = cells(l);
      const align = cells(lines[i + 1]).map(c => (/^:-+:$/.test(c) ? 'center' : /-:$/.test(c) ? 'right' : ''));
      const body = [];
      for (i += 2; i < lines.length && lines[i].includes('|') && lines[i].trim(); i++) body.push(cells(lines[i]));
      i--;
      const td = (tag, c, k) => `<${tag}${align[k] ? ` style="text-align:${align[k]}"` : ''}>${inline(c)}</${tag}>`;
      out.push(`<div class="table"><table><thead><tr>${head.map((c, k) => td('th', c, k)).join('')}</tr></thead><tbody>${body.map(r => `<tr>${head.map((_, k) => td('td', r[k] ?? '', k)).join('')}</tr>`).join('')}</tbody></table></div>`);
      continue;
    }
    if (listItem(l)) {
      flush();
      // Lists nest by indentation: a deeper item opens a list inside the item above it.
      const stack = [];
      let html = '';
      for (; i < lines.length; i++) {
        const m = listItem(lines[i]);
        if (!m) {
          if (lines[i].trim() && /^ {2,}/.test(lines[i]) && stack.length) { html += '<br>' + inline(lines[i].trim()); continue; }
          break;
        }
        const depth = m[1].length;
        const tag = /\d/.test(m[2]) ? 'ol' : 'ul';
        while (stack.length && depth < stack.at(-1).depth) html += `</li></${stack.pop().tag}>`;
        if (!stack.length || depth > stack.at(-1).depth) {
          const start = tag === 'ol' && parseInt(m[2], 10) !== 1 ? ` start="${parseInt(m[2], 10)}"` : '';
          stack.push({ depth, tag });
          html += `<${tag}${start}><li>`;
        } else html += '</li><li>';
        html += inline(m[3]);
      }
      i--;
      while (stack.length) html += `</li></${stack.pop().tag}>`;
      out.push(html);
      continue;
    }
    para.push(l.trim());
  }
  flush();
  return out.join('');
}
// A quote's lines are already escaped; render them without escaping twice.
markdown.inner = lines => {
  const un = lines.map(l => l.replace(/&(amp|lt|gt|quot|#39);/g, m => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" }[m])));
  return markdown(un.join('\n'));
};
