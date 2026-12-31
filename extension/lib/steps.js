// What a step did, in words, for the person reading the chat. No tool names or ids: the raw call is
// one click away in the step's detail. Browser tools come as their own name or mcp__browser-octopus__<name>;
// another server's tool as mcp__<server>__<tool>; Scrapling's plain reader as mcp__scrapling__make_request.

const clip = (s, n = 60) => { s = String(s ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '…' : s; };
const host = u => { try { return new URL(u).host || clip(u); } catch { return clip(u); } };
const quoted = (s, n = 40) => (s ? `"${clip(s, n)}"` : '');

const SAID = {
  tabs_list: () => 'Listed the tabs',
  tab_create: a => (a.url ? `Opened ${host(a.url)}` : 'Opened a new tab'),
  tab_close: () => 'Closed a tab',
  tab_take: () => 'Took over a tab',
  navigate: a => (a.url === 'back' ? 'Went back' : a.url === 'forward' ? 'Went forward' : a.url === 'reload' ? 'Reloaded the page' : a.url ? `Went to ${host(a.url)}` : 'Went to a page'),
  read_page: () => 'Read the page',
  find: a => (a.query ? `Looked for ${quoted(a.query)}` : 'Looked for something on the page'),
  get_page_text: () => 'Read the page text',
  click: a => (a.coordinate ? 'Clicked a spot on the page' : 'Clicked'),
  type: a => (a.text ? `Typed ${quoted(a.text)}` : a.text_chars ? `Typed ${a.text_chars} characters` : 'Typed'),
  key: a => (a.keys ? `Pressed ${clip(a.keys, 30)}` : 'Pressed a key'),
  scroll: () => 'Scrolled',
  hover: () => 'Pointed at something',
  drag: () => 'Dragged',
  form_input: a => (a.value !== undefined ? `Set a field to ${quoted(String(a.value)) || 'a value'}` : a.value_chars !== undefined ? `Set a field (${a.value_chars} characters)` : 'Set a field'),
  upload_file: () => 'Attached a file',
  screenshot: a => (a.ref || a.region ? 'Took a close-up' : 'Took a screenshot'),
  javascript: () => 'Ran code on the page',
  record: a => (a.stop ? 'Saved a video of the tab' : 'Started a video of the tab'),
  ask_person: () => 'Asked you to do something in the tab',
  wait: a => (a.text ? `Waited for ${quoted(a.text)}` : a.text_chars ? 'Waited for some words' : a.gone ? `Waited until ${quoted(a.gone)} was gone` : a.seconds ? `Waited ${a.seconds} s` : 'Waited'),
  console_messages: () => "Read the page's console",
  network_requests: () => "Read the page's network traffic",
  resize_window: () => 'Resized the window',
  fetch_url: a => (a.url ? `Read ${host(a.url)} without a tab` : 'Read a page without a tab'),
  save: a => (a.screenshot ? 'Saved a picture of the page' : a.page ? 'Saved the page' : 'Saved a note'),
  batch: a => `Ran ${Array.isArray(a.actions) ? a.actions.length : 'several'} steps`,
};

// What the action log keeps of a call: what was done, not what was typed. Typed text, form values,
// page code and save data are kept as their length only, also inside a batch.
const SECRET = ['text', 'value', 'code', 'data'];
export function loggedArgs(args) {
  if (!args || typeof args !== 'object') return args;
  if (Array.isArray(args)) return args.map(loggedArgs);
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    if (SECRET.includes(k) && v !== undefined && v !== null) out[`${k}_chars`] = String(typeof v === 'object' ? JSON.stringify(v) : v).length;
    else out[k] = typeof v === 'object' ? loggedArgs(v) : v;
  }
  return out;
}

export function stepTitle(name, input) {
  const a = input || {};
  const n = String(name || '');
  const browser = n.replace(/^mcp__browser-octopus__/, '');
  if (SAID[browser]) return SAID[browser](a);
  if (n === 'mcp__scrapling__make_request') return a.url ? `Read ${host(a.url)} without a tab` : 'Read a page without a tab';
  if (n === 'WebSearch') return a.query ? `Searched the web for ${quoted(a.query)}` : 'Searched the web';
  if (n === 'WebFetch') return a.url ? `Fetched ${host(a.url)}` : 'Fetched a page';
  const m = n.match(/^mcp__(.+?)__.+$/);
  if (m) return `Used a tool from ${m[1]}`;
  return "Used one of Claude's own tools";
}
