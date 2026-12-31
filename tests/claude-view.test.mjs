// The Claude lane's renderer, driven by events captured from real claude runs (tests/fixtures).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { claudeReader, troubleText } from '../extension/lib/claude-view.js';
import { stepTitle, loggedArgs } from '../extension/lib/steps.js';
import TOOLS from '../extension/lib/tools.json' with { type: 'json' };

const events = name => readFileSync(new URL(`./fixtures/${name}.jsonl`, import.meta.url), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const play = evs => { const read = claudeReader(); return evs.flatMap(read); };
const of = (acts, kind) => acts.filter(a => a.kind === kind);

test('a run with a failed step and a screenshot: each step, its result, the picture, the answer and the cost', () => {
  const acts = play(events('claude-steps'));
  assert.deepEqual(of(acts, 'step').map(a => a.item.title), ['… Read the page text', '… Listed the tabs', '… Took a screenshot'], 'tool loading (ToolSearch) is not shown');
  const done = of(acts, 'done').map(a => a.item);
  assert.deepEqual(done.map(d => d.title), ['✗ Read the page text', '✓ Listed the tabs', '✓ Took a screenshot']);
  assert.equal(done[0].bad, true);
  assert.match(done[0].detail, /No tab 1/);
  assert.match(done[2].image, /^data:image\/jpeg;base64,/);
  assert.doesNotMatch(done[2].detail, /\[Image: source/);
  assert.match(of(acts, 'text').map(a => a.text).join(''), /DONE/);
  assert.equal(of(acts, 'answer').length, 0, 'the answer was streamed, so it is not added twice');
  assert.match(of(acts, 'cost')[0].text, /^5 turns · estimated \$\d+\.\d\d at API prices for this conversation, not a charge on your subscription$/);
  assert.ok(of(acts, 'session')[0].id);
  assert.equal(of(acts, 'error').length, 0);
});

test('a run stopped during a tool ends as halted, its step marked as not done', () => {
  const acts = play(events('claude-stopped'));
  const done = of(acts, 'done').map(a => a.item);
  assert.equal(done.length, 1);
  assert.equal(done[0].title, '✗ Waited 25 s');
  assert.equal(of(acts, 'halted').length, 1);
  assert.equal(of(acts, 'error').length, 0);
});

test('the plain reader shows as reading the page without a tab', () => {
  const titles = of(play(events('claude-reader')), 'done').map(a => a.item.title);
  assert.ok(titles.length >= 1);
  for (const t of titles) assert.equal(t, '✓ Read example.com without a tab');
});

test('signed out: one plain sentence saying what to do', () => {
  const acts = play(events('claude-signed-out'));
  assert.deepEqual(of(acts, 'error').map(a => a.text), ['Claude is not signed in on this computer. Open a terminal, run claude, sign in with /login, then send this again.']);
  assert.equal(of(acts, 'cost').length, 0);
});

test('over the plan limit: says so and when it resets', () => {
  // The signed-out capture with its error swapped for the limit wording the claude program carries.
  const evs = events('claude-signed-out').map(e => e.type === 'assistant' ? { ...e, error: 'rate_limit', message: { ...e.message, content: [{ type: 'text', text: "You've hit your session limit · resets 3pm" }] } }
    : e.type === 'result' ? { ...e, api_error: 'rate_limit', result: "You've hit your session limit · resets 3pm" } : e);
  evs.splice(1, 0, { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1796834400, rateLimitType: 'five_hour' } });
  const err = of(play(evs), 'error')[0].text;
  assert.match(err, /^Your Claude plan's usage limit is reached/);
  assert.equal(troubleText({ kind: 'limit', resetsAt: 1796834400 }, () => 'Wed 15:00'), "Your Claude plan's usage limit is reached; it resets Wed 15:00. Wait until then, or use the AI-key lane in Settings.");
});

test('steps are told in words, not tool names', () => {
  assert.equal(stepTitle('mcp__browser-octopus__tab_create', { url: 'https://3d3d.ca/shop' }), 'Opened 3d3d.ca');
  assert.equal(stepTitle('find', { query: 'buy now' }), 'Looked for "buy now"');
  assert.equal(stepTitle('click', { coordinate: [10.4, 20.6] }), 'Clicked a spot on the page');
  assert.equal(stepTitle('WebSearch', { query: 'pla price' }), 'Searched the web for "pla price"');
  assert.equal(stepTitle('mcp__other_srv__do_it', {}), 'Used a tool from other_srv');
  assert.equal(stepTitle('Bash', { command: 'ls' }), "Used one of Claude's own tools");
});

test('every browser tool has a sentence, with and without arguments, and none shows the tool name', () => {
  for (const t of TOOLS) {
    for (const args of [{}, { url: 'https://example.com/x', query: 'q', text: 't', keys: 'Enter', value: 'v', seconds: 2, ref: 'ref_1', tabId: 3, actions: [] }]) {
      for (const name of [t.name, `mcp__browser-octopus__${t.name}`]) {
        const s = stepTitle(name, args);
        assert.doesNotMatch(s, /^Used /, `${name} has no sentence`);
        assert.ok(!(t.name.includes('_') && s.includes(t.name)) && !/ref_|tabId|\b3\b/.test(s), `${name}: "${s}" shows a name or id`);
        assert.match(s, /^[A-Z]/);
      }
    }
  }
});

test('the action log keeps what was done, not what was typed', () => {
  const typed = loggedArgs({ tabId: 4, ref: 'ref_2', text: 'my secret 1234' });
  assert.deepEqual(typed, { tabId: 4, ref: 'ref_2', text_chars: 14 });
  assert.ok(!JSON.stringify(typed).includes('secret'));
  assert.equal(stepTitle('type', typed), 'Typed 14 characters');
  const batch = JSON.stringify(loggedArgs({ actions: [{ tool: 'form_input', args: { ref: 'ref_1', value: 'hunter2' } }, { tool: 'javascript', args: { code: 'steal()' } }] }));
  assert.ok(!/hunter2|steal/.test(batch), batch);
  assert.equal(stepTitle('form_input', loggedArgs({ value: 'abc' })), 'Set a field (3 characters)');
  assert.deepEqual(loggedArgs({ url: 'https://a.example/', keys: 'Enter' }), { url: 'https://a.example/', keys: 'Enter' });
});
