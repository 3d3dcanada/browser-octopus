// How well find does on real sites: everyday requests, and what the right answer looks like. Not a gate (sites
// change): read the list before and after a change to the search. Uses a throwaway headless Brave, signed in nowhere.
//   env -u DISPLAY -u XAUTHORITY -u WAYLAND_DISPLAY node e2e/search-bench.mjs [site name]
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';

const CASES = {
  'https://en.wikipedia.org/wiki/Octopus': [['search box', /search/i], ['log in link', /link "Log in"/i], ['heading about reproduction', /heading "Reproduction/i], ['donate', /Donate/i]],
  'https://news.ycombinator.com/': [['login link', /link "login"/], ['next page', /link "More"/], ['submit a story link', /link "submit"/], ['search box', /textbox/]],
  'https://github.com/3d3dcanada/browser-octopus': [['link to releases', /link "[^"]*Releases?/i], ['sign in button', /"Sign in"/i], ['search button', /button "Search/i], ['license', /license/i]],
  'https://www.python.org/': [['search field', /textbox|searchbox/], ['downloads link', /link "Downloads"/i], ['donate button', /Donate/i]],
  'https://developer.mozilla.org/en-US/docs/Web/HTML': [['search box', /search/i], ['log in', /log ?in|sign ?in/i]],
  'https://www.canada.ca/en.html': [['search box', /search/i], ['French link', /Fran[cç]ais/i], ['contact us', /Contact/i]],
  'https://www.gov.uk/': [['search box', /search/i], ['cookies button', /cookies/i]],
  'https://archive.org/': [['sign up link', /sign ?up/i], ['login', /log ?in/i], ['upload', /upload/i], ['search box', /search/i]],
  'https://www.bbc.com/news': [['search', /search/i], ['sign in', /sign in|register/i], ['menu button', /menu/i]],
  'https://3d3d.ca/': [['get a quote', /quote/i], ['cart', /cart|basket/i], ['sign in', /sign in|account/i]],
};

const root = join(dirname(fileURLToPath(import.meta.url)), '..'), ext = join(root, 'extension'), host = join(root, 'host/target/debug/browser-octopus');
const tmp = mkdtempSync(join(tmpdir(), 'octopus-bench-')), sleep = ms => new Promise(r => setTimeout(r, ms));
const env = { ...process.env, BROWSER_OCTOPUS_SOCKET: join(tmp, 'run/host.sock'), XDG_STATE_HOME: join(tmp, 's'), XDG_DATA_HOME: join(tmp, 'd'), BROWSER_OCTOPUS_CONFIG: join(tmp, 'c.json'), XDG_CONFIG_HOME: join(tmp, 'cfg') };
writeFileSync(env.BROWSER_OCTOPUS_CONFIG, '{}');
execFileSync(host, ['install', '--browser-dir', join(env.XDG_CONFIG_HOME, 'BraveSoftware/Brave-Browser'), '--no-copy'], { env });
const browser = spawn('brave-browser', ['--headless=new', `--user-data-dir=${tmp}/p`, `--load-extension=${ext}`, `--disable-extensions-except=${ext}`, '--no-first-run', '--disable-gpu', '--window-size=1280,900', 'about:blank'], { env, stdio: 'ignore', detached: true });
let mcp;
try {
  for (let i = 0; i < 75 && !existsSync(env.BROWSER_OCTOPUS_SOCKET); i++) await sleep(200);
  mcp = spawn(host, ['mcp'], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  const wait = new Map(); let n = 0;
  createInterface({ input: mcp.stdout }).on('line', l => { const m = JSON.parse(l); wait.get(m.id)?.(m); });
  const rpc = (method, params) => new Promise(r => { wait.set(++n, r); mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n'); });
  const call = async (name, args) => (await rpc('tools/call', { name, arguments: args })).result.content.map(c => c.text || '').join('\n');
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bench', version: '1' } });
  let first = 0, listed = 0, all = 0;
  const only = process.argv[2];
  await Promise.all(Object.entries(CASES).filter(([u]) => !only || u.includes(only)).map(async ([url, cases]) => {
    const made = await call('tab_create', { url });
    let tabId; try { ({ tabId } = JSON.parse(made)); } catch { return console.log(`${url}: ${made}`); }
    await sleep(2500);
    let out = `\n${url}\n`;
    for (const [q, right] of cases) {
      const t0 = Date.now(), r = await call('find', { tabId, query: q }), ms = Date.now() - t0, lines = r.split('\n').filter(l => !/^(Nothing|\()/.test(l));
      const at = lines.findIndex(l => right.test(/^\w+ "/.test(l) ? l.replace(/ href=.*/, '') : l));
      all++; if (at === 0) first++; if (at >= 0 && at < 5) listed++;
      out += `  ${at === 0 ? 'first ' : at > 0 ? `at ${String(at + 1).padEnd(3)}` : 'MISSED'} ${q} (${r.length} chars, ${ms} ms)${at === 0 ? '' : '\n        ' + r.slice(0, 420).replace(/\n/g, '\n        ')}\n`;
    }
    console.log(out);
  }));
  console.log(`\nfirst: ${first}/${all}, in the first five: ${listed}/${all}`);
} finally {
  mcp?.kill();
  try { process.kill(-browser.pid, 'SIGTERM'); } catch {}
  await sleep(1500);
  try { process.kill(-browser.pid, 'SIGKILL'); } catch {}
  await sleep(200);
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(0);
