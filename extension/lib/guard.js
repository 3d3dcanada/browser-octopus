// Pure safety rules shared by the tools. Tested in tests/.

// True for this computer and private networks: a model steered by a web page must not reach
// printers, routers or local services through fetch_url.
// shortcut: checks the name only, so a public name that resolves to a private address passes; resolve in the companion if that matters.
export function isPrivateUrl(url) {
  let u;
  try { u = new URL(url); } catch { return true; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return true;
  const h = u.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || !h.includes('.') && !h.includes(':')) return true;
  if (h === '::1' || h === '::' || /^f[cd]/.test(h) || /^fe[89ab]/.test(h) || h.startsWith('::ffff:')) return true;
  const m = h.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

// ---------- the confirm gate ----------

// Words on a control that make pressing it consequential. English only; other languages are not covered yet.
// Everyday steps are left out on purpose (Continue, Next, Save, Apply, Add to cart, OK, Close, a dialog's
// plain Cancel): a question on every ordinary click teaches people to press yes.
export const CONSEQUENTIAL = new RegExp('\\b(' + [
  // spends or moves money
  'buy', 'purchase', 'place (your )?order', 'order now', 'pay', 'checkout', 'check out', 'transfer', 'withdraw', 'donate', 'book now',
  // speaks or publishes for the person
  'send', 'submit', 'post', 'publish', 'reply', 'share',
  // removes something
  'delete', 'remove',
  // gives another app access, or agrees, signs or approves in the person's name ("sign in" and "sign out" are not signing)
  'authori[sz]e', 'allow', 'grant', 'accept', 'agree', 'approve', 'confirm', 'sign(?!\\s*-?\\s*(in|on|out|off)\\b)',
  // starts or ends something that bills
  'subscribe', 'unsubscribe', 'sign up',
  'cancel\\s+(my\\s+|your\\s+|the\\s+|this\\s+)?(subscription|order|plan|membership|booking|reservation|account|payment|trial)',
].join('|') + ')\\b', 'i');
// A cookie banner's "Accept all" or "Allow cookies" is asked on nearly every site and gives no account away.
const COOKIES = /cookie|^\s*(accept|allow)\s+all\s*$/i;
export const consequential = name => CONSEQUENTIAL.test(name) && !(COOKIES.test(name) && !CONSEQUENTIAL.test(name.replace(/\b(accept|allow)\b/gi, '')));

const clip = (s, n = 80) => { s = String(s ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '…' : s; };
const named = t => `the ${t.role && t.role !== 'generic' ? t.role.replace('-', ' ') : 'element'}${t.name ? ` "${clip(t.name)}"` : ''}`;
// Steps through a form that send nothing for good. Not when the form holds a password or a payment card.
const EVERYDAY = /^\s*(continue|next|back|previous|search|find|filter|calculate)\b/i;
const everyday = (name, t) => EVERYDAY.test(name || '') && !consequential(name) && !t.secret;
// A button with no type is a submit button even outside a form, where it submits nothing.
const pressing = t => !!t && (consequential(t.name || '') || (t.type === 'submit' && t.inForm && !everyday(t.name, t)));

// Buttons that speak, sign up or pay in the person's name without a word from the list above: asked every time.
const EACH_TIME = /\b(comment|tweet|invite|register|create|apply|order|message|envoyer|publier|payer|acheter|commander|supprimer|valider|enviar|publicar|pagar|comprar|eliminar|senden|kaufen|bezahlen|l[öo]schen)\b/i;
/**
 * The name of the button when a press only sends a form with a named button of no consequence ("Get rates"), else null.
 * One yes then covers that button on that site for a while, so the same screen does not ask over and over.
 */
export function formStep(t) {
  if (!t?.inForm || t.secret || consequential(t.name || '')) return null;
  const name = t.type === 'submit' ? t.name : t.submits;
  return name && !consequential(name) && !EACH_TIME.test(name) ? name : null;
}

/**
 * What a tool call is about to do, as a plain phrase to put to the person, or null when it needs no question.
 * target: what the click or key would hit ({ name, role, type, inForm }), null when Octopus could not see it.
 */
export function consequence(tool, args = {}, target) {
  if (tool === 'click') {
    if (target === null) return `click ${Array.isArray(args.coordinate) ? 'a spot' : 'something'} on the page that Octopus cannot see`;
    // target.covers: something lies over the ref's element at the click point, and the click goes to it.
    return pressing(target) ? `click ${named(target)}${target.covers ? ', which lies over what was meant to be clicked' : ''}` : null;
  }
  // One press, as keys.js spells it ("Enter", "ctrl+Enter", "space"), judged against the focus at that moment.
  // target also says whether the focus is a box a person types into (editable) and if it holds several lines.
  if (tool === 'key') {
    const parts = String(args.keys || '').trim().toLowerCase().split('+');
    const key = parts.pop();
    if (key === 'enter') {
      if (target === null) return 'press Enter where Octopus cannot see the page';
      if (parts.includes('shift') && target.multiLine) return null; // a new line
      // Chat and mail boxes sit outside any form and send on Enter; a search or filter box only looks something up.
      const searchBox = target.type === 'search' || target.role === 'searchbox';
      const search = searchBox || target.role === 'combobox';
      // In a form, only a search that opens an address passes. A combobox there may be a mail's "To", so its form must say it is a search.
      const lookup = target.lookup && (searchBox || (search && target.searchForm)) && !consequential(target.submits || '');
      const step = everyday(target.type === 'submit' ? target.name : target.submits, target);
      if ((target.inForm && !lookup && !step) || pressing(target)) return `press Enter on ${named(target)}, which may send the form`;
      if (target.editable && !search && !step) return `press Enter in the box${target.name ? ` "${clip(target.name)}"` : ''}, which may send it`;
      return null;
    }
    if (key === 'space') {
      if (target === null) return 'press Space where Octopus cannot see the page';
      return !target.editable && pressing(target) ? `press Space on ${named(target)}` : null;
    }
    return null;
  }
  // A drag presses at its start and lets go at its end, which clicks whatever control holds both.
  // target: { from, to }, each what is under that point, null when Octopus could not see it.
  if (tool === 'drag') {
    const ends = [target?.from, target?.to];
    if (ends.some(t => t === null)) return 'drag across a spot on the page that Octopus cannot see, which may press something';
    const hit = ends.find(pressing);
    return hit ? `drag on ${named(hit)}, which may press it` : null;
  }
  // Page code can do anything a person can, however it is written, so every call asks and shows the code.
  if (tool === 'javascript') {
    const code = String(args.code ?? '');
    return `run this code in the page: "${clip(code, 160)}"${code.length > 160 ? ` (${code.length} characters, the start shown)` : ''}`;
  }
  if (tool === 'upload_file') {
    const paths = (Array.isArray(args.paths) ? args.paths : [args.paths]).map(p => shownPath(filePath(p)));
    return `give the page ${paths.length === 1 ? 'this file' : `these ${paths.length} files`} from this computer: ${paths.join(', ')}`;
  }
  return null;
}

// A file to upload as one absolute path with no ".", ".." or doubled slashes, which is also what is attached,
// so the person is asked about the file that is sent. A path that is not absolute is refused.
export function filePath(p) {
  const s = String(p ?? '');
  if (!s.startsWith('/')) throw new Error(`Give each file as a full path from the root of this computer (it starts with /): ${clip(s, 80)}`);
  const out = [];
  for (const part of s.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop(); else out.push(part);
  }
  return '/' + out.join('/');
}
// A long path keeps the start of its folders and the whole file name: "/home/u/projects/…/.ssh/id_rsa".
export function shownPath(p, n = 90) {
  if (p.length <= n) return p;
  const parts = p.split('/');
  const tail = parts.slice(-2).join('/');
  const end = tail.length + 2 <= n - 20 ? tail : parts.at(-1);
  return p.slice(0, Math.max(20, n - end.length - 2)) + '…/' + end;
}

// The site a question names: the frame's own site when the target sits in a frame from another site.
export function siteLine(tabUrl, frameUrl) {
  const top = siteOf(tabUrl);
  if (!frameUrl || !/^https?:/i.test(frameUrl)) return top;
  const inner = siteOf(frameUrl);
  return inner === top ? top : `${inner} (inside ${top})`;
}

// What the model is told about the tab the person is on: its id and site only. The title and the rest of the
// address are written by the page and would land inside the person's own message.
export const hereLine = t => `\n\n[The person is looking at tab ${t.id} on ${siteOf(t.pendingUrl || t.url)}. You may use this tab for this message.]`;

// Plain names for MCP clients that announce themselves. Anything else is shown as it came, marked as outside.
const CLIENTS = { 'claude-code': 'Claude Code', codex: 'Codex', 'codex-mcp-client': 'Codex', goose: 'Goose', ora: 'Octopus', cursor: 'Cursor' };

// Who is asking, in words. An outside agent's own name is always labelled as outside, so it cannot pass as the panel.
export function askerName(ctx = {}) {
  if (ctx.source === 'panel') return 'Octopus in this side panel';
  if (ctx.source === 'claude') return 'Claude (your subscription)';
  const n = clip(ctx.client, 40);
  return n && n !== 'mcp' ? `The outside agent "${CLIENTS[n.toLowerCase()] || n}"` : 'An outside agent';
}

// Whether this caller is asked. Uploads always are; the person may let outside agents act unasked.
export function mustAsk(tool, ctx = {}, askOutside = true) {
  if (tool === 'upload_file') return true;
  if (ctx.source === 'mcp') return askOutside !== false;
  return true;
}

// Host of a tab's address for the question; never read from the page itself.
export function siteOf(url) {
  try { const u = new URL(url); return u.host || u.protocol.replace(':', ' page'); } catch { return 'this page'; }
}

// The question as shown: a title and one sentence saying who, what and where.
export function questionLines({ who, what, site, covers }) {
  return ['Allow this?', `${who} wants to ${what}${site ? ` on ${site}` : ''}.${covers ? ' Yes also covers this button here for the next hour.' : ''}`];
}

// ---------- sites Octopus never touches ----------

// One line of the person's list as a host name: "https://www.MyBank.com/login" -> "www.mybank.com".
// Returns null for a line that names no host.
export function siteEntry(line) {
  const s = String(line || '').trim().toLowerCase().replace(/^\*\./, '');
  if (!s) return null;
  try {
    const h = new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(s) ? s : 'https://' + s).hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
    return h || null;
  } catch { return null; }
}

// The entry of the list that covers this address (the host itself or one of its subdomains), or null.
// "mybank.com" covers "www.mybank.com" and "mybank.com", never "notmybank.com".
// An address inside another ("view-source:https://mybank.com/", "blob:https://mybank.com/id") is judged by the inner one.
export function blockedBy(url, list = []) {
  let h;
  try {
    let u = new URL(url);
    for (let i = 0; i < 4 && /^(view-source|blob|filesystem):$/.test(u.protocol); i++) u = new URL(u.href.slice(u.protocol.length));
    h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  } catch { return null; }
  if (!h) return null;
  for (const line of list) {
    const e = siteEntry(line);
    if (e && (h === e || h.endsWith('.' + e))) return e;
  }
  return null;
}

// ---------- web pages only ----------
// Octopus opens and works on http and https pages, and on a new empty tab. Anything else is refused: a file
// address reads this computer, view-source: and blob: hide which site they show, browser pages are settings.
export const NOT_WEB = 'Octopus works on web pages only (http or https addresses). Files on this computer, browser pages and other kinds of address are refused.';
export function isWebUrl(url) {
  try { const u = new URL(url); return u.protocol === 'http:' || u.protocol === 'https:'; } catch { return false; }
}
// A tab Octopus may use: its address and the one it is going to are web pages, or it is a new empty tab.
// An address not committed yet is empty (developer.chrome.com/docs/extensions/reference/api/tabs, Tab.url).
export const webTab = t => !!(t.url || t.pendingUrl) && [t.url, t.pendingUrl].every(u => !u || u === 'about:blank' || isWebUrl(u));

// An address as typed by a model, made whole: "3d3d.ca" and "localhost:8080" get https://.
// Returns the parsed address, which is what is opened, so what was judged is what loads. Throws for anything
// that is not a web page. A javascript: address runs page code, so it is refused and the javascript tool (which asks) is the way.
export function fullUrl(url) {
  const s = String(url || '').replace(/[\t\n\r]/g, '').trim();
  if (/^about:blank$/i.test(s)) return 'about:blank';
  if (/^javascript:/i.test(s)) throw new Error('Addresses that run code are refused; use the javascript tool.');
  // "localhost:8080" is a host and a port, not a scheme.
  const scheme = /^[a-z][a-z0-9+.-]*:/i.test(s) && !/^[^:/?#]+:\d+([/?#]|$)/.test(s);
  const full = scheme ? s : 'https://' + s;
  if (!isWebUrl(full)) throw new Error(NOT_WEB);
  return new URL(full).href;
}
