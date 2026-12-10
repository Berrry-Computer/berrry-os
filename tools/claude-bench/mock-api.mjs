// Local mock Messages API for tools/claude-bench (never the real API).
//   PORT=18791 EVENTS=/path/events.jsonl node tools/claude-bench/mock-api.mjs
// The main conversation request (it carries the Bash tool) is answered by the
// last user message:
//   ... BENCHPING ...      -> text "BENCH_PONG" (any case: QEMU sendkey typing drops shift)
//   ... BENCHBASH ...      -> tool_use Bash {command: "ls | wc -l"} (BASH_CMD env: another command)
//   BENCHCMD[ms]: <cmd>    -> tool_use Bash {command: <cmd>, timeout: ms (optional)}
//   ... BENCHREAD / BENCHEDIT -> tool_use Read / Edit ("alpha" -> "BENCH_EDITED") of EDIT_FILE
//   a tool_result          -> text "BENCH_TOOL_DONE <result>" (EVENTS gets the whole
//                             result as {ev: "tool_result", text})
// Side requests (titles, topic checks, quota probes) get a small JSON text.
// Every request and the end of every reply goes to EVENTS as one JSON line
// {t: epoch ms, ev, ...}; bench.py reads it for the tool_use -> tool_result time.
import http from 'node:http';
import fs from 'node:fs';

const EVENTS = process.env.EVENTS || '/dev/null';
const BASH_CMD = process.env.BASH_CMD || 'ls | wc -l';
const log = (o) => fs.appendFileSync(EVENTS, JSON.stringify({ t: Date.now(), ...o }) + '\n');
const sse = (e, d) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`;
const usage = { input_tokens: 10, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
let seq = 0;

function lastUser(body) {
  const ms = (body && body.messages) || [];
  for (let i = ms.length - 1; i >= 0; i--) if (ms[i].role === 'user') return ms[i];
  return null;
}
function textOf(m) {
  if (!m) return '';
  if (typeof m.content === 'string') return m.content;
  return (m.content || []).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
}
function toolResult(m) {
  if (!m || typeof m.content === 'string') return null;
  const r = (m.content || []).find((c) => c.type === 'tool_result');
  if (!r) return null;
  const c = typeof r.content === 'string' ? r.content : (r.content || []).map((x) => x.text || '').join('');
  return c.trim();
}

function reply(body) {
  const main = Array.isArray(body.tools) && body.tools.some((t) => t.name === 'Bash');
  const u = lastUser(body);
  if (main) {
    const tr = toolResult(u);
    if (tr !== null) log({ ev: 'tool_result', text: tr.slice(0, 4000), len: tr.length });
    if (tr !== null) return { kind: 'tool_result', blocks: [{ type: 'text', text: 'BENCH_TOOL_DONE ' + tr.replace(/\s+/g, ' ').slice(0, 40) }], stop: 'end_turn' };
    const tx = textOf(u);
    const cm = /BENCHCMD(?:\[(\d+)\])?:\s*([^\n]+)/.exec(tx);
    if (cm)
      return { kind: 'tool_use', blocks: [{ type: 'tool_use', id: 'toolu_bench' + ++seq, name: 'Bash', input: { command: cm[2].trim(), description: 'Run a command', ...(cm[1] ? { timeout: +cm[1] } : {}) } }], stop: 'tool_use' };
    if (/benchbash/i.test(tx))
      return { kind: 'tool_use', blocks: [{ type: 'tool_use', id: 'toolu_bench' + ++seq, name: 'Bash', input: { command: BASH_CMD, description: 'Count entries' } }], stop: 'tool_use' };
    // EDIT_FILE (absolute): BENCHREAD reads it, BENCHEDIT then replaces "alpha"
    if (/benchread/i.test(tx) && process.env.EDIT_FILE)
      return { kind: 'tool_use', blocks: [{ type: 'tool_use', id: 'toolu_bench' + ++seq, name: 'Read', input: { file_path: process.env.EDIT_FILE } }], stop: 'tool_use' };
    if (/benchedit/i.test(tx) && process.env.EDIT_FILE)
      return { kind: 'tool_use', blocks: [{ type: 'tool_use', id: 'toolu_bench' + ++seq, name: 'Edit', input: { file_path: process.env.EDIT_FILE, old_string: 'alpha', new_string: 'BENCH_EDITED' } }], stop: 'tool_use' };
    if (/benchping/i.test(tx)) return { kind: 'ping', blocks: [{ type: 'text', text: 'BENCH_PONG' }], stop: 'end_turn' };
    return { kind: 'main_other', blocks: [{ type: 'text', text: 'ok' }], stop: 'end_turn' };
  }
  return { kind: 'side', blocks: [{ type: 'text', text: '{"isNewTopic": false, "title": null}' }], stop: 'end_turn' };
}

http.createServer((q, r) => {
  const chunks = [];
  q.on('data', (d) => chunks.push(d));
  q.on('end', () => {
    const raw = Buffer.concat(chunks).toString();
    let body = {};
    try { body = JSON.parse(raw); } catch {}
    if (!q.url.startsWith('/v1/messages') || q.url.includes('count_tokens')) {
      log({ ev: 'other', url: q.url });
      r.writeHead(200, { 'content-type': 'application/json' });
      return r.end(q.url.includes('count_tokens') ? '{"input_tokens":10}' : '{}');
    }
    const a = reply(body);
    log({ ev: 'req', kind: a.kind, bytes: raw.length, stream: !!body.stream });
    const msg = { id: 'msg_bench' + ++seq, type: 'message', role: 'assistant', model: body.model || 'claude-opus-5-5', stop_sequence: null };
    if (!body.stream) {
      r.writeHead(200, { 'content-type': 'application/json' });
      r.end(JSON.stringify({ ...msg, content: a.blocks, stop_reason: a.stop, usage }));
      return log({ ev: 'sent', kind: a.kind });
    }
    r.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    r.write(sse('message_start', { type: 'message_start', message: { ...msg, content: [], stop_reason: null, usage } }));
    a.blocks.forEach((b, i) => {
      if (b.type === 'text') {
        r.write(sse('content_block_start', { type: 'content_block_start', index: i, content_block: { type: 'text', text: '' } }));
        r.write(sse('content_block_delta', { type: 'content_block_delta', index: i, delta: { type: 'text_delta', text: b.text } }));
      } else {
        r.write(sse('content_block_start', { type: 'content_block_start', index: i, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } }));
        r.write(sse('content_block_delta', { type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } }));
      }
      r.write(sse('content_block_stop', { type: 'content_block_stop', index: i }));
    });
    r.write(sse('message_delta', { type: 'message_delta', delta: { stop_reason: a.stop, stop_sequence: null }, usage: { output_tokens: 5 } }));
    r.end(sse('message_stop', { type: 'message_stop' }));
    log({ ev: 'sent', kind: a.kind });
  });
// BIND: the address to listen on (the Kindle bench binds the Mac's USBNet address)
}).listen(+process.env.PORT, process.env.BIND || '127.0.0.1', () => console.error('mock listening ' + process.env.PORT));
