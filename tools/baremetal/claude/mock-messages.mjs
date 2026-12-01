// Streaming mock Messages API for the QuickJS Claude host. PORT env, HOST env
// (default 127.0.0.1). Streams the reply word by word (DELAY ms apart) with
// chunked encoding; logs each request line to stderr with a timestamp.
import http from 'node:http';
const DELAY = +(process.env.DELAY || 250);
const sse = (e, d) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`;
const t0 = Date.now();
http.createServer((q, r) => {
  let b = '';
  q.on('data', (d) => (b += d));
  q.on('end', async () => {
    let prompt = '';
    try { const j = JSON.parse(b); const m = j.messages && j.messages[j.messages.length - 1]; prompt = typeof m?.content === 'string' ? m.content : (m?.content || []).map((c) => c.text || '').join(' '); } catch {}
    console.error(`[${Date.now() - t0}ms] ${q.method} ${q.url} key=${q.headers['x-api-key'] ? q.headers['x-api-key'].slice(0, 12) : '-'} body=${b.length}B prompt=${JSON.stringify(prompt.slice(-60))}`);
    if (!q.url.startsWith('/v1/messages') || q.url.includes('count_tokens')) {
      r.writeHead(200, { 'content-type': 'application/json' });
      return r.end(q.url.includes('count_tokens') ? '{"input_tokens":10}' : '{}');
    }
    const words = ('Hello from the mock Messages API, streamed word by word to QuickJS. You said: ' + prompt.slice(-40)).split(' ');
    r.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    r.write(sse('message_start', { type: 'message_start', message: { id: 'msg_mock', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } }));
    r.write(sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
    for (let i = 0; i < words.length; i++) {
      await new Promise((res) => setTimeout(res, DELAY));
      r.write(sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: (i ? ' ' : '') + words[i] } }));
    }
    r.write(sse('content_block_stop', { type: 'content_block_stop', index: 0 }));
    r.write(sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: words.length } }));
    r.end(sse('message_stop', { type: 'message_stop' }));
    console.error(`[${Date.now() - t0}ms] done ${words.length} words`);
  });
}).listen(+process.env.PORT, process.env.HOST || '127.0.0.1', () => console.error('mock listening ' + process.env.PORT));
