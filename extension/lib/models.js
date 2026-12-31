// Model access for the side panel. Two wire formats cover every provider:
//   anthropic  -> Anthropic Messages API
//   openai     -> OpenAI-compatible Chat Completions (OpenAI, OpenRouter, Groq, DeepSeek, NVIDIA,
//                 Gemini's compatible endpoint, MiniMax, Cerebras, xAI, Mistral, Ollama, LM Studio, custom)
// Messages are kept in Anthropic's block shape inside Octopus and converted at the edge. Pure except fetch.

export const PROVIDERS = {
  anthropic: { name: 'Anthropic', wire: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', key: true, defaultModel: 'claude-sonnet-5-5' },
  openai: { name: 'OpenAI', wire: 'openai', baseUrl: 'https://api.openai.com/v1', key: true },
  openrouter: { name: 'OpenRouter', wire: 'openai', baseUrl: 'https://openrouter.ai/api/v1', key: true },
  gemini: { name: 'Google Gemini', wire: 'openai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', key: true },
  groq: { name: 'Groq', wire: 'openai', baseUrl: 'https://api.groq.com/openai/v1', key: true },
  deepseek: { name: 'DeepSeek', wire: 'openai', baseUrl: 'https://api.deepseek.com/v1', key: true },
  nvidia: { name: 'NVIDIA', wire: 'openai', baseUrl: 'https://integrate.api.nvidia.com/v1', key: true },
  minimax: { name: 'MiniMax', wire: 'openai', baseUrl: 'https://api.minimax.io/v1', key: true },
  cerebras: { name: 'Cerebras', wire: 'openai', baseUrl: 'https://api.cerebras.ai/v1', key: true },
  xai: { name: 'xAI', wire: 'openai', baseUrl: 'https://api.x.ai/v1', key: true },
  mistral: { name: 'Mistral', wire: 'openai', baseUrl: 'https://api.mistral.ai/v1', key: true },
  ollama: { name: 'Ollama (this computer)', wire: 'openai', baseUrl: 'http://localhost:11434/v1', key: false },
  lmstudio: { name: 'LM Studio (this computer)', wire: 'openai', baseUrl: 'http://localhost:1234/v1', key: false },
  custom: { name: 'Other (OpenAI-compatible)', wire: 'openai', baseUrl: '', key: false },
};

// ---------- request building ----------

export function toAnthropic({ system, messages, tools, model, maxTokens = 8192, textTools }) {
  // Two cache marks: the tool list and system prompt, and the conversation so far. Each step then
  // pays full price only for what is new.
  const cache = { cache_control: { type: 'ephemeral' } };
  let msgs = textTools ? flattenForText(messages) : messages;
  const last = msgs.at(-1);
  if (Array.isArray(last?.content) && last.content.length) {
    msgs = [...msgs.slice(0, -1), { ...last, content: [...last.content.slice(0, -1), { ...last.content.at(-1), ...cache }] }];
  }
  const body = { model, max_tokens: maxTokens, stream: true, system: [{ type: 'text', text: system, ...cache }], messages: msgs };
  if (tools?.length && !textTools) body.tools = tools.map(t => ({ name: t.name, description: t.description, input_schema: t.inputSchema }));
  return body;
}

export function toOpenAI({ system, messages, tools, model, maxTokens = 8192, textTools, openaiNewLimit }) {
  const out = [{ role: 'system', content: system }];
  const src = textTools ? flattenForText(messages) : messages;
  for (const m of src) {
    if (typeof m.content === 'string') { out.push({ role: m.role, content: m.content }); continue; }
    if (m.role === 'assistant') {
      const textPart = m.content.filter(b => b.type === 'text').map(b => b.text).join('');
      const calls = m.content.filter(b => b.type === 'tool_use').map(b => ({
        id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
      }));
      const msg = { role: 'assistant', content: textPart || null };
      if (calls.length) msg.tool_calls = calls;
      out.push(msg);
      continue;
    }
    // user turn: tool results become role "tool" messages; their pictures follow in one user message,
    // because most OpenAI-compatible servers accept images only from the user.
    const images = [];
    const parts = [];
    for (const b of m.content) {
      if (b.type === 'tool_result') {
        const txt = (b.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n') || (b.is_error ? 'error' : 'done');
        out.push({ role: 'tool', tool_call_id: b.tool_use_id, content: b.is_error ? 'ERROR: ' + txt : txt });
        for (const c of b.content || []) if (c.type === 'image') images.push(c);
      } else if (b.type === 'text') parts.push({ type: 'text', text: b.text });
      else if (b.type === 'image') images.push(b);
    }
    for (const img of images) {
      parts.push({ type: 'image_url', image_url: { url: `data:${img.source.media_type};base64,${img.source.data}` } });
    }
    if (parts.length) out.push({ role: 'user', content: parts.length === 1 && parts[0].type === 'text' ? parts[0].text : parts });
  }
  const body = { model, messages: out, stream: true };
  // OpenAI's current models refuse max_tokens; every other compatible server still expects it.
  body[openaiNewLimit ? 'max_completion_tokens' : 'max_tokens'] = maxTokens;
  // OpenAI sends token use only when asked (developers.openai.com/api/reference/resources/chat). Other
  // servers are not asked, since some refuse fields they do not know; any usage they send is still read.
  if (openaiNewLimit) body.stream_options = { include_usage: true };
  if (tools?.length && !textTools) {
    body.tools = tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
  }
  return body;
}

// For models without tool calling: tool use and results are written as plain text the model can read.
export function flattenForText(messages) {
  return messages.map(m => {
    if (typeof m.content === 'string') return m;
    const texts = [];
    const images = [];
    for (const b of m.content) {
      if (b.type === 'text') texts.push(b.text);
      else if (b.type === 'tool_use') texts.push(`<tool name="${b.name}">${JSON.stringify(b.input ?? {})}</tool>`);
      else if (b.type === 'tool_result') {
        texts.push(`<result for="${b.tool_use_id}"${b.is_error ? ' error="true"' : ''}>\n${(b.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n')}\n</result>`);
        images.push(...(b.content || []).filter(c => c.type === 'image'));
      } else if (b.type === 'image') images.push(b);
    }
    const content = [{ type: 'text', text: texts.join('\n') || '(empty)' }, ...images];
    return { role: m.role, content: content.length === 1 ? content[0].text : content };
  });
}

export function textToolPrompt(tools) {
  return `\n\n# Tools\nYou call a tool by writing exactly <tool name="TOOL_NAME">{JSON arguments}</tool> and then stopping. ` +
    `You may call several in a row. Results come back as <result> blocks. When you are finished, answer without any <tool> tag.\n` +
    tools.map(t => `- ${t.name}: ${t.description} Arguments schema: ${JSON.stringify(t.inputSchema.properties || {})}`).join('\n');
}

let textCallSeq = 0;
export function parseTextToolCalls(text) {
  const calls = [];
  const re = /<tool name="([\w-]+)">([\s\S]*?)<\/tool>/g;
  let m;
  while ((m = re.exec(text))) {
    let input = {};
    try { input = m[2].trim() ? JSON.parse(m[2]) : {}; } catch { input = { __bad_json: m[2] }; }
    calls.push({ type: 'tool_use', id: `text_${Date.now()}_${textCallSeq++}`, name: m[1], input });
  }
  const before = text.split('<tool name=')[0].trim();
  return { text: before, calls };
}

// ---------- streaming ----------

async function* sseLines(resp, signal) {
  const reader = resp.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  while (true) {
    if (signal?.aborted) { reader.cancel().catch(() => {}); return; }
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      if (line.startsWith('data:')) yield line.slice(5).trim();
    }
  }
  if (buf.startsWith('data:')) yield buf.slice(5).trim();
}

// Folds Anthropic stream events into { content: blocks, stopReason, usage }. Exported for tests.
export function anthropicAccumulator(onText) {
  const blocks = [];
  const partial = [];
  const st = { stopReason: null, usage: {} };
  return {
    push(ev) {
      if (ev.type === 'message_start') Object.assign(st.usage, ev.message?.usage || {});
      else if (ev.type === 'content_block_start') {
        blocks[ev.index] = { ...ev.content_block };
        if (ev.content_block.type === 'tool_use') partial[ev.index] = '';
      } else if (ev.type === 'content_block_delta') {
        const b = blocks[ev.index];
        if (ev.delta.type === 'text_delta') { b.text = (b.text || '') + ev.delta.text; onText?.(ev.delta.text); }
        else if (ev.delta.type === 'input_json_delta') partial[ev.index] += ev.delta.partial_json;
      } else if (ev.type === 'content_block_stop') {
        const b = blocks[ev.index];
        if (b?.type === 'tool_use') { try { b.input = partial[ev.index] ? JSON.parse(partial[ev.index]) : {}; } catch { b.input = {}; } }
      } else if (ev.type === 'message_delta') {
        st.stopReason = ev.delta?.stop_reason ?? st.stopReason;
        Object.assign(st.usage, ev.usage || {});
      } else if (ev.type === 'error') throw new Error(ev.error?.message || 'stream error');
    },
    result: () => ({ content: blocks.filter(b => b && (b.type === 'text' || b.type === 'tool_use')), stopReason: st.stopReason, usage: st.usage }),
  };
}

export function openaiAccumulator(onText) {
  let text = '';
  const calls = [];
  const st = { stopReason: null, usage: {} };
  return {
    push(ev) {
      if (ev.error) throw new Error(ev.error.message || JSON.stringify(ev.error));
      if (ev.usage) {
        // OpenAI counts cached prompt tokens inside prompt_tokens; they are split out to match Anthropic's shape.
        const cached = ev.usage.prompt_tokens_details?.cached_tokens || 0;
        st.usage = { input_tokens: (ev.usage.prompt_tokens || 0) - cached, output_tokens: ev.usage.completion_tokens, cache_read_input_tokens: cached };
      }
      const c = ev.choices?.[0];
      if (!c) return;
      const d = c.delta || {};
      if (d.content) { text += d.content; onText?.(d.content); }
      for (const tc of d.tool_calls || []) {
        const i = tc.index ?? calls.length;
        calls[i] ??= { id: '', name: '', args: '' };
        if (tc.id) calls[i].id = tc.id;
        if (tc.function?.name) calls[i].name += tc.function.name;
        if (tc.function?.arguments) calls[i].args += tc.function.arguments;
      }
      if (c.finish_reason) st.stopReason = c.finish_reason;
    },
    result() {
      const content = [];
      if (text) content.push({ type: 'text', text });
      for (const [i, c] of calls.entries()) {
        if (!c) continue;
        let input = {};
        try { input = c.args ? JSON.parse(c.args) : {}; } catch { input = {}; }
        content.push({ type: 'tool_use', id: c.id || `call_${Date.now()}_${i}`, name: c.name, input });
      }
      return { content, stopReason: st.stopReason, usage: st.usage };
    },
  };
}

function endpoint(cfg) {
  const p = PROVIDERS[cfg.provider];
  if (!p) throw new Error(`Unknown provider ${cfg.provider}`);
  const base = (cfg.baseUrl || p.baseUrl || '').replace(/\/+$/, '');
  if (!base) throw new Error('Set the base URL for this provider in Settings');
  return { p, base };
}

function headers(cfg, p) {
  if (p.wire === 'anthropic') return {
    'content-type': 'application/json', 'x-api-key': cfg.apiKey, 'anthropic-version': '2023-06-01',
    'anthropic-dangerous-direct-browser-access': 'true',
  };
  const h = { 'content-type': 'application/json' };
  if (cfg.apiKey) h.authorization = `Bearer ${cfg.apiKey}`;
  return h;
}

export class ToolsUnsupported extends Error {}

// A busy or rate-limited provider is tried again a few times before the task fails.
async function fetchRetry(url, init, tries = 4) {
  for (let i = 0; ; i++) {
    const resp = await fetch(url, init);
    if (![429, 500, 502, 503, 529].includes(resp.status) || i >= tries - 1) return resp;
    const after = resp.headers.get('retry-after');
    const wait = after !== null && !isNaN(after) ? Math.min(Number(after) * 1000, 30000) : 1500 * 2 ** i;
    await new Promise((r, j) => {
      const t = setTimeout(r, wait);
      init.signal?.addEventListener('abort', () => { clearTimeout(t); j(new Error('stopped')); }, { once: true });
    });
  }
}

// One model turn. Returns { content, stopReason, usage }. onText receives text as it streams.
export async function callModel(cfg, { system, messages, tools, onText, signal, textTools }) {
  const { p, base } = endpoint(cfg);
  if (p.key && !cfg.apiKey) throw new Error(`Add your ${p.name} key in Settings`);
  const sys = textTools ? system + textToolPrompt(tools) : system;
  const args = { system: sys, messages, tools, model: cfg.model, maxTokens: cfg.maxTokens, textTools, openaiNewLimit: cfg.provider === 'openai' };
  const url = p.wire === 'anthropic' ? `${base}/messages` : `${base}/chat/completions`;
  const body = p.wire === 'anthropic' ? toAnthropic(args) : toOpenAI(args);
  const resp = await fetchRetry(url, { method: 'POST', headers: headers(cfg, p), body: JSON.stringify(body), signal });
  if (!resp.ok) {
    const err = await resp.text().catch(() => '');
    if (!textTools && resp.status === 400 && /tool|function/i.test(err)) throw new ToolsUnsupported(err);
    throw new Error(`${p.name} answered ${resp.status}: ${err.slice(0, 600)}`);
  }
  const acc = p.wire === 'anthropic' ? anthropicAccumulator(onText) : openaiAccumulator(onText);
  for await (const line of sseLines(resp, signal)) {
    if (!line || line === '[DONE]') continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    acc.push(ev);
  }
  const r = acc.result();
  if (textTools) {
    const t = r.content.filter(b => b.type === 'text').map(b => b.text).join('');
    const { text, calls } = parseTextToolCalls(t);
    r.content = [...(text ? [{ type: 'text', text }] : []), ...calls];
  }
  return r;
}

export async function listModels(cfg) {
  const { p, base } = endpoint(cfg);
  const resp = await fetch(`${base}/models`, { headers: headers(cfg, p) });
  if (!resp.ok) throw new Error(`${p.name} model list answered ${resp.status}: ${(await resp.text()).slice(0, 300)}`);
  const j = await resp.json();
  return (j.data || j.models || []).map(m => m.id || m.name).filter(Boolean).sort();
}
