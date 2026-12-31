// The Claude lane's stream (claude -p --output-format stream-json), read into panel items.
// Pure: events in, actions out, so it is tested on captured runs (tests/fixtures/claude-*.jsonl).
// Shapes checked against real runs of Claude Code 2.1.340 and https://code.claude.com/docs/en/headless.

import { stepTitle } from './steps.js';

const clip = (s, n = 60) => { s = String(s ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '…' : s; };

export { stepTitle };

// Steps that only load tools are plumbing, not work the person asked for.
const HIDDEN = new Set(['ToolSearch']);

// The step as the tool saw it, for the detail under the sentence.
export const rawCall = (name, input) => `${name} ${JSON.stringify(input ?? {})}`.slice(0, 1000);

function resultParts(content) {
  const parts = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
  const text = parts.filter(p => p.type === 'text' && !/^\[Image: source: /.test(p.text || '')).map(p => p.text).join('\n');
  const img = parts.find(p => p.type === 'image' && p.source?.data);
  return { text, image: img ? `data:${img.source.media_type || 'image/jpeg'};base64,${img.source.data}` : undefined };
}

// One quiet line after the answer. The figure is Claude Code's own estimate at API prices, for the
// whole conversation when it was resumed; a subscription is not charged per message.
export function costLine(ev) {
  if (typeof ev.total_cost_usd !== 'number') return null;
  const n = ev.num_turns || 0;
  return `${n} turn${n === 1 ? '' : 's'} · estimated $${ev.total_cost_usd.toFixed(2)} at API prices for this conversation, not a charge on your subscription`;
}

const when = ts => new Date(ts * 1000).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });

// One plain sentence for a run that could not do its work, with what to do.
export function troubleText(t, fmt = when) {
  if (t.kind === 'auth') return 'Claude is not signed in on this computer. Open a terminal, run claude, sign in with /login, then send this again.';
  if (t.kind === 'limit') return `Your Claude plan's usage limit is reached${t.resetsAt ? `; it resets ${fmt(t.resetsAt)}` : ''}. Wait until then, or use the AI-key lane in Settings.`;
  if (t.kind === 'billing') return `Claude cannot be used on this account right now. Claude Code said: "${clip(t.text, 200)}"`;
  return t.text ? `Claude stopped with an error: ${clip(t.text, 300)}` : 'Claude stopped before it finished.';
}

function troubleOf(errorCode, text) {
  const s = String(text || '');
  if (errorCode === 'authentication_failed' || errorCode === 'no_credential' || /not logged in|run \/login/i.test(s)) return 'auth';
  if (errorCode === 'rate_limit' || /hit your .*limit|usage limit reached/i.test(s)) return 'limit';
  if (errorCode === 'billing_error' || /credit balance is too low|requires usage credits/i.test(s)) return 'billing';
  return null;
}

/**
 * A reader for one run. Each event gives a list of actions:
 *   { kind: 'session', id }               the session to resume with
 *   { kind: 'text', text }                answer text as it streams
 *   { kind: 'step', id, item }            a tool step started (item.pending)
 *   { kind: 'done', id, item }            that step finished: item has detail, image, bad
 *   { kind: 'answer', text }              the final answer, when none was streamed
 *   { kind: 'cost', text }                the quiet line after the answer
 *   { kind: 'halted' }                    the run ended before finishing its turn (Stop, or a crash)
 *   { kind: 'error', text }               a run that could not work: signed out, over its limit, …
 */
export function claudeReader() {
  const open = new Map();
  let streamed = false;
  let trouble = null;
  let limit = null;
  return function read(ev) {
    const out = [];
    if (!ev || typeof ev !== 'object') return out;
    if (ev.type === 'system' && ev.subtype === 'init' && ev.session_id) out.push({ kind: 'session', id: ev.session_id });
    else if (ev.type === 'rate_limit_event') {
      const i = ev.rate_limit_info || {};
      if (i.status && i.status !== 'allowed' && i.status !== 'allowed_warning') limit = { kind: 'limit', resetsAt: i.resetsAt };
    } else if (ev.type === 'stream_event' && ev.event?.type === 'content_block_delta' && ev.event.delta?.type === 'text_delta') {
      if (!ev.parent_tool_use_id) { streamed = true; out.push({ kind: 'text', text: ev.event.delta.text }); }
    } else if (ev.type === 'assistant') {
      const kind = troubleOf(ev.error, (ev.message?.content || []).map(b => b.text || '').join(' '));
      if (ev.error) trouble = { kind: kind || 'other', text: (ev.message?.content || []).map(b => b.text || '').join(' ') };
      for (const b of ev.message?.content || []) {
        if (b.type !== 'tool_use' || HIDDEN.has(b.name)) continue;
        open.set(b.id, b);
        out.push({ kind: 'step', id: b.id, item: { role: 'tool', title: `… ${stepTitle(b.name, b.input)}`, pending: true } });
      }
    } else if (ev.type === 'user' && Array.isArray(ev.message?.content)) {
      for (const b of ev.message.content) {
        if (b.type !== 'tool_result' || !open.has(b.tool_use_id)) continue;
        const call = open.get(b.tool_use_id);
        open.delete(b.tool_use_id);
        const { text, image } = resultParts(b.content);
        const bad = !!b.is_error;
        out.push({ kind: 'done', id: b.tool_use_id, item: { role: 'tool', title: `${bad ? '✗' : '✓'} ${stepTitle(call.name, call.input)}`, detail: text.slice(0, 4000), call: rawCall(call.name, call.input), image, bad } });
      }
    } else if (ev.type === 'result') {
      if (ev.session_id) out.push({ kind: 'session', id: ev.session_id });
      const kind = troubleOf(ev.api_error, ev.result);
      const t = (kind && { kind, text: ev.result }) || (ev.is_error && limit) || trouble;
      if (t && t.kind !== 'other') out.push({ kind: 'error', text: troubleText(t) });
      else if (ev.subtype === 'error_during_execution' || (ev.is_error && !ev.result)) out.push({ kind: 'halted' });
      else if (ev.is_error) out.push({ kind: 'error', text: troubleText({ kind: 'other', text: ev.result }) });
      else if (!streamed && ev.result) out.push({ kind: 'answer', text: ev.result });
      const c = !ev.is_error || ev.subtype === 'error_during_execution' ? costLine(ev) : null;
      if (c) out.push({ kind: 'cost', text: c });
    }
    return out;
  };
}
