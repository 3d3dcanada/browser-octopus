// Injected into pages (isolated world) by tools.js. Defines window.__octopus once per document.
// Refs map to elements through WeakRefs, so a ref dies with its element instead of leaking it.
(() => {
  // Bump V when the runtime gains a function, so a page injected by an older copy gets the new one.
  const V = 14;
  if (window.__octopus?.V === V) return;

  const byId = new Map();
  const idOf = new WeakMap();
  let next = 1;
  // Each page load gets its own tag, so a ref kept from an earlier page can never hit an element on this one.
  const docTag = Math.random().toString(36).slice(2, 5);

  const INTERACTIVE_TAGS = new Set(['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY', 'OPTION', 'LABEL']);
  const INTERACTIVE_ROLES = new Set(['button', 'link', 'checkbox', 'radio', 'tab', 'menuitem', 'menuitemcheckbox',
    'menuitemradio', 'option', 'switch', 'textbox', 'searchbox', 'combobox', 'slider', 'spinbutton', 'treeitem']);
  const LANDMARK_TAGS = { H1: 'heading', H2: 'heading', H3: 'heading', H4: 'heading', H5: 'heading', H6: 'heading',
    NAV: 'navigation', MAIN: 'main', HEADER: 'banner', FOOTER: 'contentinfo', FORM: 'form', DIALOG: 'dialog',
    TABLE: 'table', IMG: 'img', UL: 'list', OL: 'list', LI: 'listitem', P: 'paragraph', ASIDE: 'complementary' };
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'META', 'LINK', 'HEAD', 'SVG', 'PATH']);

  // Refs made in a child frame carry its frame id ("ref_f12_ab3"), so a tool can send them to the right document.
  let framePart = '';

  function refFor(el) {
    let id = idOf.get(el);
    if (!id) {
      id = `ref_${framePart}${docTag}${next++}`;
      idOf.set(el, id);
      byId.set(id, new WeakRef(el));
    }
    return id;
  }

  function el(ref) {
    const e = byId.get(ref)?.deref();
    if (!e || !e.isConnected) throw new Error(`${ref} is gone from the page; call read_page or find again`);
    return e;
  }

  function visible(e) {
    if (e.getAttribute?.('aria-hidden') === 'true') return false;
    if (e.type === 'file' && e.tagName === 'INPUT') return true; // sites hide it behind a button of their own; upload_file needs its ref
    const s = getComputedStyle(e);
    // A styled checkbox or switch is often the real one made see-through, with a picture over it.
    const seeThrough = s.opacity === '0' && !(e.tagName === 'INPUT' && (e.type === 'checkbox' || e.type === 'radio'));
    if (s.display === 'none' || s.visibility === 'hidden' || seeThrough) return false;
    const r = e.getBoundingClientRect();
    return r.width > 0 || r.height > 0 || s.display === 'contents';
  }

  function interactive(e) {
    if (INTERACTIVE_TAGS.has(e.tagName)) return !(e.tagName === 'A' && !e.hasAttribute('href')) && e.tagName !== 'LABEL';
    const role = e.getAttribute('role');
    if (role && INTERACTIVE_ROLES.has(role)) return true;
    if (e.isContentEditable && !e.parentElement?.isContentEditable) return true;
    if (e.hasAttribute('onclick') || e.tabIndex >= 0 && e.hasAttribute('tabindex')) return true;
    return false;
  }

  function roleOf(e) {
    const r = e.getAttribute('role');
    if (r) return r;
    switch (e.tagName) {
      case 'A': return 'link';
      case 'BUTTON': case 'SUMMARY': return 'button';
      case 'SELECT': return 'combobox';
      case 'TEXTAREA': return 'textbox';
      case 'OPTION': return 'option';
      case 'INPUT': {
        const t = (e.type || 'text').toLowerCase();
        if (['button', 'submit', 'reset', 'image'].includes(t)) return 'button';
        if (t === 'checkbox' || t === 'radio') return t;
        if (t === 'range') return 'slider';
        if (t === 'file') return 'file-input';
        return 'textbox';
      }
    }
    if (e.isContentEditable) return 'textbox';
    return LANDMARK_TAGS[e.tagName] || 'generic';
  }

  // Long addresses are mostly tracking, and links were a quarter to a half of an outline: the part after the
  // path is left out ("?…"). read_page with a ref_id gives them whole.
  let wholeLinks = false;
  function shortHref(h, n = 80) {
    if (wholeLinks || h.length <= n) return clean(h, 2000);
    const path = h.split(/[?#]/)[0];
    return path.length > n ? path.slice(0, n) + '…' : path + '?…';
  }

  function clean(s, n = 120) {
    s = (s || '').replace(/\s+/g, ' ').trim();
    return s.length > n ? s.slice(0, n) + '…' : s;
  }

  // A label that wraps its control also holds the control's own text (a select's options); leave it out.
  function labelText(label, n) {
    const c = label.cloneNode(true);
    c.querySelectorAll('select, textarea, input, button').forEach(x => x.remove());
    return clean(c.textContent, n);
  }

  function nameOf(e, n = 120) {
    const aria = e.getAttribute('aria-label');
    if (aria) return clean(aria, n);
    const by = e.getAttribute('aria-labelledby');
    if (by) {
      const t = by.split(/\s+/).map(id => document.getElementById(id)?.innerText || '').join(' ');
      if (t.trim()) return clean(t, n);
    }
    if (e.labels?.length) return labelText(e.labels[0], n);
    if (e.tagName === 'IMG') return clean(e.alt, n);
    if (e.tagName === 'INPUT' && ['button', 'submit', 'reset'].includes(e.type)) return clean(e.value, n);
    const t = e.innerText ?? e.textContent;
    if (t && t.trim()) return clean(t, n);
    // A button that is only a picture is named by the picture.
    const pic = e.querySelector('img[alt]:not([alt=""]), [aria-label], svg title');
    return clean(e.getAttribute('title') || e.getAttribute('placeholder') || pic?.getAttribute('aria-label') || pic?.getAttribute('alt') || pic?.textContent || '', n);
  }

  const secret = e => e.type === 'password' || /(^|\s)(cc-|one-time-code|(current|new)-password)/.test(e.getAttribute('autocomplete') || '');

  function describe(e) {
    const role = roleOf(e);
    let line = role;
    const name = nameOf(e);
    if (name) line += ` "${name.replace(/"/g, "'")}"`;
    if (/^H[1-6]$/.test(e.tagName)) line += ` level=${e.tagName[1]}`;
    if (interactive(e)) line += ` [${refFor(e)}]`;
    if (e.tagName === 'A' && e.href) line += ` href="${shortHref(e.getAttribute('href'))}"`;
    if ('value' in e && e.tagName !== 'BUTTON' && e.tagName !== 'OPTION' && e.type !== 'checkbox' && e.type !== 'radio' && e.value)
      line += secret(e) ? ' filled' : ` value="${clean(String(e.value), 200)}"`; // what a person typed into a password or card box is not told
    if (e.placeholder) line += ` placeholder="${clean(e.placeholder)}"`;
    if (e.type === 'checkbox' || e.type === 'radio') line += e.checked ? ' checked' : ' unchecked';
    if (e.getAttribute('aria-checked')) line += ` checked=${e.getAttribute('aria-checked')}`;
    if (e.getAttribute('aria-expanded')) line += ` expanded=${e.getAttribute('aria-expanded')}`;
    if (e.disabled) line += ' disabled';
    if (e.tagName === 'SELECT') line += ` options=[${[...e.options].slice(0, 30).map(o => `"${clean(o.text, 40)}"${o.selected ? '*' : ''}`).join(', ')}]`;
    return line;
  }

  function kids(e) {
    const out = [...e.children];
    if (e.shadowRoot) out.unshift(...e.shadowRoot.children);
    return out;
  }

  function hasOwnText(e) {
    for (const n of e.childNodes) if (n.nodeType === 3 && n.textContent.trim()) return true;
    return false;
  }

  function outline({ filter = 'all', ref_id, max_chars = 40000, child = false } = {}) {
    const root = ref_id ? el(ref_id) : document.body;
    wholeLinks = !!ref_id;
    const lines = [];
    let size = 0;
    let cut = false;
    const walk = (e, depth) => {
      if (cut || SKIP_TAGS.has(e.tagName) || !visible(e)) return;
      if (e.tagName === 'IFRAME' || e.tagName === 'FRAME') {
        // The frame's own content is read separately and put under this line by tools.js.
        const r = e.getBoundingClientRect();
        const k = frameIndexOf(e);
        if (r.width < 2 || r.height < 2 || k < 0) return;
        const name = e.getAttribute('title') || e.getAttribute('name') || '';
        const line = '  '.repeat(depth) + `- iframe${name ? ` "${clean(name)}"` : ''} [frame:${k}]`;
        size += line.length + 1;
        lines.push(line);
        return;
      }
      const act = interactive(e);
      const show = act || (filter === 'all' && (e.tagName in LANDMARK_TAGS || e.getAttribute('role') || hasOwnText(e)));
      let d = depth;
      if (show) {
        const line = '  '.repeat(depth) + '- ' + describe(e);
        size += line.length + 1;
        if (size > max_chars) { cut = true; return; }
        lines.push(line);
        d = depth + 1;
      }
      if (e.tagName === 'SELECT') return;
      for (const c of kids(e)) walk(c, d);
    };
    walk(root, 0);
    wholeLinks = false;
    if (child) return lines.join('\n');
    const head = `URL: ${shortHref(location.href, 150)}\nTitle: ${document.title}\nViewport: ${innerWidth}x${innerHeight}, scrolled to ${Math.round(scrollY)} of ${document.documentElement.scrollHeight}\n`;
    return head + lines.join('\n') + (cut ? `\n[cut at ${max_chars} characters: use filter "interactive", ref_id or find]` : '');
  }

  const plain = s => String(s ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
  // Whether text holds a word or phrase: 1 as whole words, less as the start of one ("release" in "Releases"), 0 not.
  function fits(text, term) {
    let best = 0;
    for (let i = text.indexOf(term); i >= 0; i = text.indexOf(term, i + 1)) {
      const before = i === 0 || !/[a-z0-9]/.test(text[i - 1]);
      const after = !/[a-z0-9]/.test(text[i + term.length] || ' ');
      if (before && after) return 1;
      best = Math.max(best, before && term.length > 2 ? 0.85 : term.length > 3 ? 0.6 : 0);
    }
    return best;
  }
  // The whole word, then its plural or singular.
  const oneWord = (text, term) => fits(text, term) || (term.length > 4 && term.endsWith('s') ? 0.9 * fits(text, term.slice(0, -1)) : 0);
  // A phrase may have other words in it: "Add 2 mugs to cart".
  const holdsWord = (text, term) => oneWord(text, term) || (term.includes(' ') && term.split(' ').every(w => fits(text, w) >= 0.85) ? 0.8 : 0);
  // What stands around a control and belongs to it alone: up to where another of the same name comes in, such as the
  // next product's own "Add to cart".
  function around(e) {
    const name = plain(nameOf(e));
    let best = '';
    for (let p = e.parentElement, i = 0; p && p !== document.body && i < 6; p = p.parentElement, i++) {
      if (p.textContent.length > 600 || [...p.querySelectorAll(e.tagName)].some(x => x !== e && plain(nameOf(x)) === name)) break;
      best = p;
    }
    return best ? clean(best.innerText, 600) : '';
  }
  const KIND_ROLES = { button: ['button', 'menuitem', 'switch', 'tab'], link: ['link', 'menuitem'], box: ['textbox', 'searchbox', 'combobox', 'spinbutton', 'file-input'],
    check: ['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio'], choice: ['combobox', 'listbox', 'option', 'menu'], heading: ['heading'], tab: ['tab'] };

  // Controls, headings and labels, scored by how well they fit; then plain text, as the smallest element that holds
  // all the words close together. query is taken apart by search.js, which also puts the answer into words.
  function find({ words, terms, kind }) {
    const out = { full: [], near: [], texts: [] };
    if (tiny()) return out;
    const wanted = kind && KIND_ROLES[kind];
    const asked = words.join(' ');
    // What a control says of itself, and how much each part counts.
    const parts = e => {
      const pic = e.childElementCount && e.childElementCount < 12 ? [...e.querySelectorAll('svg, use, i, img, span')].slice(0, 6).map(x => `${x.getAttribute('class') || ''} ${x.getAttribute('href') || x.getAttribute('src')?.split('/').pop() || ''}`).join(' ') : '';
      const attrs = ['placeholder', 'title', 'name', 'id', 'type', 'autocomplete', 'data-testid'].map(a => e.getAttribute(a) || '').join(' ')
        + (e.form && editable(e) ? ` ${e.form.getAttribute('action') || ''} ${e.form.getAttribute('role') || ''}${/^(q|query)$/.test(e.name) ? ' search' : ''}` : '');
      const spaced = t => plain(t.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_\-/.#?=&:]+/g, ' '));
      return [[plain(nameOf(e, 2000)), 1], [plain(attrs) + ' ' + spaced(attrs), 0.75],
        [e.tagName === 'A' ? spaced((e.getAttribute('href') || '').slice(0, 200)) : '', 0.55], [spaced(`${typeof e.className === 'string' ? e.className : ''} ${pic}`), kind === 'icon' && !nameOf(e) ? 1 : 0.45]];
    };
    const score = e => {
      const of = parts(e), name = of[0][0];
      let sum = 0, met = 0, near = '';
      const missed = [];
      for (const term of terms) {
        let best = 0;
        term.forEach((t, i) => of.forEach(([text, weight]) => {
          const h = text && holdsWord(text, t);
          if (h) best = Math.max(best, h * weight * (i ? 0.9 : 1));
        }));
        sum += best;
        if (best) met++; else missed.push(term);
      }
      if (met && missed.length && interactive(e)) {
        const by = around(e), text = plain(by);
        for (const term of missed) if (term.some(t => holdsWord(text, t) >= 0.85)) { met++; sum += 0.5; near = by; }
      }
      const right = !wanted || wanted.includes(roleOf(e)) || (kind === 'button' && e.tagName === 'A' && /\bb(tn|utton)\b/i.test(e.className));
      if (terms.length ? !met : !right) return null;
      let s = terms.length ? sum / terms.length : 0.5;
      if (name && (name === asked || terms.length === 1 && terms[0].includes(name))) s += 0.3;
      else if (name) s += 0.1 * Math.min(1, asked.length / name.length);
      // People say button for a link that looks like one, and the other way round.
      if (wanted) s += right ? 0.25 : /^(button|link)$/.test(kind) && /^(button|link)$/.test(roleOf(e)) ? 0.1 : -0.3;
      else if (interactive(e)) s += kind === 'icon' && !name ? 0.25 : 0.05; // an icon seldom has a name
      return { s, near, full: met === terms.length && s >= 0.35 };
    };
    // Where a text holds every word within a sentence or two, or -1.
    const together = t => {
      for (let i = t.indexOf(words[0]); i >= 0; i = t.indexOf(words[0], i + 1)) {
        const from = Math.max(0, i - 200), bit = t.slice(from, i + 200);
        if (words.every(w => (w.length > 4 ? bit.includes(w) : fits(bit, w) >= 0.85 || bit.includes(' ' + w)))) return from + Math.min(...words.map(w => bit.indexOf(w)));
      }
      return -1;
    };
    const hits = [];
    const walk = e => { // true when e or something in it holds the words
      if (SKIP_TAGS.has(e.tagName) || !visible(e)) return false;
      const head = /^H[1-6]$/.test(e.tagName);
      const got = (interactive(e) || head || e.tagName === 'LABEL') ? score(e) : null;
      const at = hits.length;
      const inner = kids(e).map(walk).includes(true);
      // A focusable box is named by all it holds: when the match is something in it, that is the answer.
      const mine = got && !(inner && roleOf(e) === 'generic');
      if (mine) hits.splice(at, 0, [got, e]);
      let hit = !!(mine && got.full) || inner;
      if (!hit && words.length && e.textContent.length < 3000) {
        const t = clean(e.innerText, 3000), i = together(plain(t));
        if (i >= 0) { hit = true; out.texts.push(`text "${(i > 80 ? '…' : '') + clean(t.slice(i > 80 ? i - 40 : 0), 200).replace(/"/g, "'")}" [${refFor(e)}]`); }
      }
      return hit;
    };
    walk(document.body);
    const line = (e, near) => {
      const l = describe(e) + (interactive(e) ? '' : ` [${refFor(e)}]`) + (near ? ` beside="${clean(near, 60).replace(/"/g, "'")}"` : '');
      const look = !nameOf(e) && clean([e.id, typeof e.className === 'string' ? e.className : '', e.querySelector('svg, i, use')?.getAttribute('class')].filter(Boolean).join(' '), 40);
      return look ? `${l} looks="${look}"` : l; // a control with no name of its own
    };
    const best = k => hits.filter(([g]) => g.full === k).sort((a, b) => b[0].s - a[0].s).slice(0, 30).map(([g, e]) => [g.s, line(e, g.near)]);
    out.full = best(true);
    if (!out.full.length && !out.texts.length) out.near = best(false);
    return out;
  }

  // Whether the page shows this text now, for wait.
  function shows({ text }) {
    return plain(document.body?.innerText).includes(plain(text)) || plain(document.title).includes(plain(text));
  }

  // Where the page's own content is: its main part, or the one article that is most of it. A page of many
  // articles (a feed, a shop) is not its first one.
  function contentRoot() {
    const size = e => (e.innerText || '').length;
    const main = [...document.querySelectorAll('main, [role=main]')].filter(visible).sort((a, b) => size(b) - size(a))[0] || document.body;
    const articles = [...main.querySelectorAll('article')].filter(visible);
    return articles.length === 1 && size(articles[0]) > size(main) / 2 ? articles[0] : main;
  }

  function pageText({ max_chars = 50000 } = {}) {
    if (document.contentType === 'application/pdf') return '\u0000PDF';
    if (tiny()) return '';
    const main = contentRoot();
    const t = (main.innerText || '').replace(/\n{3,}/g, '\n\n').trim();
    return `URL: ${shortHref(location.href, 150)}\nTitle: ${document.title}\n\n` + (t.length > max_chars ? t.slice(0, max_chars) + `\n[cut at ${max_chars} characters]` : t);
  }

  // The page as Markdown-like text for saving: headings, paragraphs, lists, links, quotes, code and tables.
  function markdown({ max_chars = 2000000 } = {}) {
    const root = contentRoot();
    const lines = [];
    const inlineEl = n => getComputedStyle(n).display.startsWith('inline');
    const inline = e => {
      let s = '';
      for (const n of e.childNodes) {
        if (n.nodeType === 3) s += n.textContent;
        else if (n.nodeType !== 1 || SKIP_TAGS.has(n.tagName) || !visible(n)) continue;
        else if (n.tagName === 'A' && n.getAttribute('href')) { const t = inline(n).trim(); if (t) s += `[${t}](${n.href})`; }
        else if (n.tagName === 'BR') s += '\n';
        else if (n.tagName === 'STRONG' || n.tagName === 'B') { const t = inline(n).trim(); if (t) s += `**${t}**`; }
        else if (n.tagName === 'CODE') s += '`' + n.textContent + '`';
        else if (n.tagName === 'IMG') { if (n.alt) s += n.alt; }
        else s += inline(n);
      }
      return s.replace(/[ \t\r\f\v]+/g, ' ');
    };
    const walk = e => {
      if (SKIP_TAGS.has(e.tagName) || !visible(e)) return;
      const t = e.tagName;
      if (/^H[1-6]$/.test(t)) lines.push('', '#'.repeat(+t[1]) + ' ' + inline(e).trim(), '');
      else if (t === 'LI') lines.push((e.parentElement?.tagName === 'OL' ? '1. ' : '- ') + inline(e).trim().replace(/\n+/g, ' '));
      else if (t === 'PRE') lines.push('', '```', e.innerText.replace(/\n$/, ''), '```', '');
      else if (t === 'BLOCKQUOTE') lines.push('', ...inline(e).trim().split('\n').map(l => '> ' + l), '');
      else if (t === 'TR') {
        lines.push('| ' + [...e.cells].map(c => inline(c).trim().replace(/\|/g, '\\|').replace(/\n+/g, ' ')).join(' | ') + ' |');
        if (e.rowIndex === 0) lines.push('|' + ' --- |'.repeat(e.cells.length));
      } else if (t === 'IMG') { if (e.alt) lines.push(`![${clean(e.alt)}](${e.src})`); }
      else if (/^(P|DT|DD|FIGCAPTION|CAPTION|SUMMARY)$/.test(t)) lines.push('', inline(e).trim(), '');
      else {
        // A container: runs of text and inline elements become one paragraph; blocks are walked.
        let run = '';
        const flush = () => { if (run.trim()) lines.push('', run.trim(), ''); run = ''; };
        for (const n of e.childNodes) {
          if (n.nodeType === 3) run += n.textContent;
          else if (n.nodeType !== 1 || SKIP_TAGS.has(n.tagName)) continue;
          else if (inlineEl(n) && n.tagName !== 'IMG') run += inline({ childNodes: [n] });
          else { flush(); walk(n); }
        }
        flush();
      }
    };
    walk(root);
    const body = lines.join('\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    const head = `# ${document.title || location.host}\n\n${location.href}\nSaved ${new Date().toISOString()}\n\n`;
    return head + (body.length > max_chars ? body.slice(0, max_chars) + `\n\n[cut at ${max_chars} characters]` : body) + '\n';
  }

  // Scrolls the element into view and returns its centre in viewport CSS pixels for CDP mouse events.
  // After a scroll, pointer events are routed by what is on screen, so a press sent before the scrolled
  // frame is shown can land on whatever was there before (seen: a dropped press on a link). When the element
  // moved, wait two painted frames, at most 80 ms, the fixed delay this replaces.
  async function scrolledIntoView(e) {
    const a = e.getBoundingClientRect();
    e.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const b = e.getBoundingClientRect();
    if (a.top === b.top && a.left === b.left) return;
    await new Promise(r => { requestAnimationFrame(() => requestAnimationFrame(() => r())); setTimeout(r, 80); });
  }

  // `whole` gives the middle of the whole element (a close-up); otherwise it is a spot a press lands on: the middle
  // of a link that wraps over two lines is often the gap between them, so its largest piece is used.
  async function point({ ref, scroll = true, whole = false }) {
    const e = el(ref);
    if (scroll) await scrolledIntoView(e);
    const r = e.getBoundingClientRect();
    if (!r.width && !r.height) throw new Error(`${ref} is not drawn on the page, so there is nothing to press${e.type === 'file' ? '; give it files with upload_file' : ''}`);
    const pieces = whole ? [] : [...e.getClientRects()].sort((a, b) => b.width * b.height - a.width * a.height);
    const p = pieces.length > 1 ? pieces[0] : r;
    return { x: p.left + p.width / 2, y: p.top + p.height / 2, w: r.width, h: r.height, name: nameOf(e), role: roleOf(e), tag: e.tagName };
  }

  // Every control a person could use right now, as outline lines (hover compares these before and after).
  function visibleControls() {
    const out = [];
    const walk = e => {
      if (out.length >= 400 || SKIP_TAGS.has(e.tagName) || !visible(e)) return;
      if (interactive(e)) out.push(describe(e));
      for (const c of kids(e)) walk(c);
    };
    walk(document.body);
    return out;
  }

  // ---------- frames ----------

  // Index of an iframe element in window.frames (-1 when it holds no frame).
  function frameIndexOf(f) {
    for (let k = 0; k < window.length; k++) if (window[k] === f.contentWindow) return k;
    return -1;
  }
  // This document's index in its parent's frames; allowed across origins.
  function frameIndex() {
    if (window.parent === window) return -1;
    for (let k = 0; k < window.parent.length; k++) if (window.parent[k] === window) return k;
    return -1;
  }
  // Where the content of child frame `index` starts, in this document's viewport pixels.
  function boxOf(f) {
    const r = f.getBoundingClientRect();
    const s = getComputedStyle(f);
    return { x: r.left + f.clientLeft + parseFloat(s.paddingLeft), y: r.top + f.clientTop + parseFloat(s.paddingTop) };
  }
  async function frameBox({ index, scroll }) {
    const f = [...document.querySelectorAll('iframe, frame')].find(x => frameIndexOf(x) === index);
    if (!f) throw new Error('The frame is gone from the page; call read_page or find again');
    if (scroll) await scrolledIntoView(f);
    return boxOf(f);
  }
  // Marks child frame `index` so the browser's own layout can be asked where it is drawn; no mark removes it.
  function markFrame({ index, mark }) {
    const f = [...document.querySelectorAll('iframe, frame')].find(x => frameIndexOf(x) === index);
    if (!f) throw new Error('The frame is gone from the page; call read_page or find again');
    if (mark) f.setAttribute('data-octopus-frame', mark); else f.removeAttribute('data-octopus-frame');
    return true;
  }
  const viewport = () => ({ w: innerWidth, h: innerHeight });
  // A hidden 100 px box at this document's top left, marked so the browser's layout can be asked where it
  // is drawn: comparing the two gives the map from this document's pixels to the process that draws it.
  // No mark removes it.
  function probeBox({ mark }) {
    document.querySelectorAll('[data-octopus-probe]').forEach(e => e.remove());
    if (!mark) return null;
    const d = document.createElement('div');
    d.setAttribute('data-octopus-probe', '');
    d.setAttribute('data-octopus-frame', mark);
    d.style.cssText = 'position:fixed;left:0;top:0;width:100px;height:100px;margin:0;padding:0;border:0;visibility:hidden;pointer-events:none';
    document.documentElement.append(d);
    const r = d.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  }
  // A frame too small to show anything is left out of find and page text.
  const tiny = () => window.parent !== window && (innerWidth < 2 || innerHeight < 2);

  // A box a person types into: a text-like input, a textarea or an editable region. multiLine: Enter there
  // may be a new line (Shift+Enter always is).
  const TEXT_INPUTS = new Set(['text', 'search', 'email', 'url', 'tel', 'password', 'number']);
  const editable = e => e.isContentEditable || e.tagName === 'TEXTAREA' || (e.tagName === 'INPUT' && TEXT_INPUTS.has(e.type));

  // Enter in this form only opens an address: it says GET or names a page (a form run by script does neither), and so does
  // the button Enter would press. Attributes, because a field called "method" hides form.method.
  const buttonOf = form => [...form.getRootNode().querySelectorAll('button, input')].find(b => b.form === form && (b.type === 'submit' || b.type === 'image'));
  const opensAddress = (form, button) => (form.hasAttribute('method') || form.hasAttribute('action'))
    && [form.getAttribute('method'), button?.getAttribute('formmethod')].every(m => !m || m.toLowerCase() === 'get');

  // What a press inside a form would do, for the confirm gate. secret: the form holds a password or a payment card.
  const SECRET = 'input[type="password"], [autocomplete*="cc-"]';
  function formOf(e) {
    const form = e.form || e.closest?.('form');
    // goes: a link that only opens another page.
    if (e.tagName === 'A' && /^https?:/.test(e.href) && !/^#/.test(e.getAttribute('href')) && !e.hasAttribute('onclick')) return { inForm: !!form, goes: true, secret: !!form?.querySelector(SECRET) };
    if (!form) return { inForm: false };
    const button = buttonOf(form);
    return { inForm: true, lookup: opensAddress(form, button), searchForm: !!form.closest('search, [role="search"]'),
      submits: button ? nameOf(button) : '', secret: !!form.querySelector(SECRET) };
  }

  // With no ref it describes the focused element (what a key press would hit), into open shadow roots.
  function info({ ref }) {
    let e = ref ? el(ref) : document.activeElement;
    if (!ref) while (e?.shadowRoot?.activeElement) e = e.shadowRoot.activeElement;
    if (!e) return null;
    if (!ref && (e.tagName === 'IFRAME' || e.tagName === 'FRAME')) return { frameIndex: frameIndexOf(e) };
    return { name: nameOf(e), role: roleOf(e), tag: e.tagName, type: e.type || '', ...formOf(e),
      editable: editable(e), multiLine: e.tagName === 'TEXTAREA' || e.isContentEditable };
  }

  // What a click at a viewport point would hit: the control under it (through open shadow roots),
  // or the element itself when it has its own text. Used by the confirm gate.
  // With a ref: covers is true when what is on top there is not the ref's element or inside it.
  function topAt(x, y) {
    let e = document.elementFromPoint(x, y);
    while (e?.shadowRoot) {
      const inner = e.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === e) break;
      e = inner;
    }
    return e;
  }
  const above = e => e.parentElement || e.getRootNode()?.host;
  function infoAt({ x, y, ref }) {
    const e = topAt(x, y);
    const covers = !!ref;
    if (!e) return { name: '', role: 'generic', tag: '', type: '', inForm: false, covers };
    if (e.tagName === 'IFRAME' || e.tagName === 'FRAME') {
      const b = boxOf(e);
      return { frameIndex: frameIndexOf(e), x: x - b.x, y: y - b.y };
    }
    // A ref made in another document is not found here, so anything on top of its frame covers it.
    const mine = ref && byId.get(ref)?.deref();
    for (let a = e; a && mine; a = a.parentElement || a.getRootNode()?.host) if (a === mine) return { ...info({ ref }), covers: false };
    for (let a = e; a; a = a.parentElement || a.getRootNode()?.host) {
      if (interactive(a)) return { name: nameOf(a), role: roleOf(a), tag: a.tagName, type: a.type || '', ...formOf(a), covers };
    }
    const own = [...e.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join(' ');
    return { name: clean(own), role: roleOf(e), tag: e.tagName, type: '', inForm: !!e.closest('form'), covers };
  }

  // A press made inside the page, for when the person is working in another window: the browser's own mouse press
  // brings its window to the front and takes the keyboard from them. Events as a mouse sends them, with a pause between
  // for the page's own work. { real } means only the browser's own press will do (a drawing, a player, a slider), and
  // then nothing was sent. The last click goes after the answer, so a page it closes or a dialog it opens cannot lose it.
  const NEEDS_MOUSE = 'canvas, embed, object, video, audio, input[type="range"]';
  async function press({ x, y, button = 'left', clicks = 1 }) {
    const e = topAt(x, y);
    if (!e) return { done: true };
    if (e.tagName === 'IFRAME' || e.tagName === 'FRAME') {
      const b = boxOf(e);
      e.focus({ preventScroll: true });
      return { frameIndex: frameIndexOf(e), x: x - b.x, y: y - b.y };
    }
    if (e.matches(NEEDS_MOUSE)) return { real: true };
    if (e.closest(':disabled')) return { done: true };
    const right = button === 'right';
    const send = (at, type, detail, down) => at.dispatchEvent(new (type.startsWith('pointer') || type === 'click' || type === 'contextmenu' ? PointerEvent : MouseEvent)(type, {
      bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y, screenX: screenX + x, screenY: screenY + y,
      button: right ? 2 : 0, buttons: down ? (right ? 2 : 1) : 0, detail, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
    const pause = () => new Promise(r => setTimeout(r));
    for (let i = 1; i <= clicks; i++) {
      const on = i === 1 ? e : topAt(x, y);
      if (!on) break;
      send(on, 'pointerdown', 0, true);
      if (send(on, 'mousedown', i, true)) takeFocus(on, x, y);
      if (right) send(on, 'contextmenu', 0, true);
      await pause();
      const up = topAt(x, y) || on;
      send(up, 'pointerup', 0);
      send(up, 'mouseup', i);
      await pause();
      if (right) continue;
      // Pressed on one thing and let go on another: the click is for what holds both, as with a mouse.
      let to = up;
      while (to && to !== on && !holds(to, on)) to = above(to);
      const last = () => { if (to?.isConnected) { send(to, 'click', i); if (i === 2) send(to, 'dblclick', i); } };
      if (i === clicks) setTimeout(last); else { last(); await pause(); }
    }
    return { done: true };
  }
  const holds = (a, b) => { for (let n = b; n; n = above(n)) if (n === a) return true; return false; };
  // Where a mouse press puts the keyboard: the nearest thing that takes it, the caret where it was pressed.
  function takeFocus(on, x, y) {
    let to = on;
    while (to && !(to.tabIndex >= 0 || to.isContentEditable)) to = above(to);
    if (!to) return document.activeElement?.blur?.();
    const had = document.activeElement === to;
    to.focus({ preventScroll: true });
    if (to.isContentEditable) {
      const r = document.caretRangeFromPoint(x, y);
      if (r) { getSelection().removeAllRanges(); getSelection().addRange(r); }
    } else if (!had && to.tagName === 'INPUT' && editable(to)) { try { to.setSelectionRange(to.value.length, to.value.length); } catch {} } // email and number have no caret to set
  }

  function focus({ ref, clear }) {
    const e = el(ref);
    e.scrollIntoView({ block: 'center', behavior: 'instant' });
    e.focus();
    if (clear) {
      if ('value' in e) { e.select?.(); }
      else if (e.isContentEditable) { const r = document.createRange(); r.selectNodeContents(e); getSelection().removeAllRanges(); getSelection().addRange(r); }
    }
    return { focused: document.activeElement === e || e.contains(document.activeElement) };
  }

  function setValue({ ref, value }) {
    const e = el(ref);
    if (e.tagName === 'SELECT') {
      const want = String(value).toLowerCase();
      const opt = [...e.options].find(o => o.value.toLowerCase() === want || o.text.trim().toLowerCase() === want)
        || [...e.options].find(o => o.text.toLowerCase().includes(want));
      if (!opt) throw new Error(`No option "${value}". Options: ${[...e.options].map(o => o.text.trim()).join(', ')}`);
      e.value = opt.value;
    } else if (e.type === 'checkbox' || e.type === 'radio') {
      e.checked = value === true || value === 'true';
    } else if ('value' in e) {
      // Use the prototype setter so React and similar frameworks see the change.
      const proto = e.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(e, String(value));
    } else if (e.isContentEditable) {
      e.textContent = String(value);
    } else {
      throw new Error(`${ref} is a ${e.tagName.toLowerCase()}, not a field`);
    }
    e.dispatchEvent(new Event('input', { bubbles: true }));
    e.dispatchEvent(new Event('change', { bubbles: true }));
    return `Set ${roleOf(e)} "${nameOf(e)}" to ${JSON.stringify(e.type === 'checkbox' ? e.checked : e.value ?? value)}`;
  }

  // Returns a CSS selector unique enough for CDP DOM.querySelector (used by upload_file).
  function mark({ ref }) {
    const e = el(ref);
    const id = 'octopus-' + ref;
    e.setAttribute('data-octopus-ref', id);
    return `[data-octopus-ref="${id}"]`;
  }

  // Scrolls what a mouse wheel at the centre of the window would scroll: the nearest scrollable
  // box under that point, else the page. (CDP mouseWheel events hang in headless browsers.)
  function scrollAt({ dx, dy }) {
    let e = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
    while (e && e !== document.body && e !== document.documentElement) {
      const s = getComputedStyle(e);
      const canY = dy && /(auto|scroll)/.test(s.overflowY) && e.scrollHeight > e.clientHeight;
      const canX = dx && /(auto|scroll)/.test(s.overflowX) && e.scrollWidth > e.clientWidth;
      if (canY || canX) { e.scrollBy({ left: dx, top: dy, behavior: 'instant' }); return { box: describe(e), x: e.scrollLeft, y: e.scrollTop, height: e.scrollHeight }; }
      e = e.parentElement;
    }
    scrollBy({ left: dx, top: dy, behavior: 'instant' });
    return { box: 'page', x: scrollX, y: scrollY, height: document.documentElement.scrollHeight };
  }

  // ---------- what an action changed ----------

  // Waits for the page to settle: one painted frame, then a short quiet spell with no DOM changes, never longer
  // than `max` ms (the fixed delay this replaces). A hidden tab paints no frame, so that wait is capped too.
  async function settle({ max = 250, quiet = 60 } = {}) {
    const start = performance.now();
    let last = start;
    const mo = new MutationObserver(() => { last = performance.now(); });
    mo.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    await new Promise(r => { requestAnimationFrame(() => r()); setTimeout(r, 50); });
    while (performance.now() - last < quiet && performance.now() - start < max) await new Promise(r => setTimeout(r, 15));
    mo.disconnect();
    return Math.round(performance.now() - start);
  }

  const dialogs = () => [...document.querySelectorAll('dialog[open], [role=dialog], [role=alertdialog], [aria-modal=true]')]
    .filter(visible).map(e => nameOf(e) || describe(e));
  const textLines = () => (document.body?.innerText || '').split('\n').map(l => l.trim()).filter(Boolean).slice(0, 3000);
  let before = null;

  // Before an action: what the page shows now.
  function snap() {
    before = { url: location.href, title: document.title, controls: visibleControls(), text: textLines(), dialogs: dialogs() };
    return true;
  }

  // After it: what changed since snap(). `fresh` means this is a different document (snap ran in the one before).
  async function changes({ max, quiet }) {
    const waited = await settle({ max, quiet });
    if (!before) return { fresh: true, url: location.href, title: document.title, waited };
    const b = before;
    before = null;
    const now = { controls: visibleControls(), text: textLines(), dialogs: dialogs() };
    const was = { controls: new Set(b.controls), text: new Set(b.text), dialogs: new Set(b.dialogs) };
    const is = { controls: new Set(now.controls), text: new Set(now.text) };
    return {
      url: location.href !== b.url ? location.href : undefined,
      title: document.title !== b.title ? document.title : undefined,
      dialogs: now.dialogs.filter(d => !was.dialogs.has(d)),
      added: now.controls.filter(c => !was.controls.has(c)),
      removed: b.controls.filter(c => !is.controls.has(c)),
      text: now.text.filter(t => !was.text.has(t)),
      gone: b.text.filter(t => !is.text.has(t)),
      waited,
    };
  }

  const api = { outline, find, shows, pageText, markdown, point, info, infoAt, press, focus, setValue, mark, scrollAt, frameIndex, frameBox, markFrame, viewport, probeBox, visibleControls, settle, snap, changes };
  // Every call says which frame this document is (0 for the top), for the refs it makes.
  window.__octopus = { V, call(fn, args) { framePart = args?.__frame ? `f${args.__frame}_` : ''; return api[fn](args); } };
})();
