#!/usr/bin/env node
// WPE WebKit Remote Inspector Server
// Speaks the GLib SocketConnection wire protocol:
//   [4 bytes: body_size BE] [1 byte: flags] [name\0] [GVariant params]
// Usage: node tools/inspector-server.js
//        adb reverse tcp:9222 tcp:9222

const net = require('net');
const readline = require('readline');
const os = require('os');

const PORT = 9222;
let client = null;
let recvBuf = Buffer.alloc(0);

// Flag: 0x01 = little-endian data
const FLAG_LE = 0x01;
const IS_LE = os.endianness() === 'LE';

function parseGVariantTuple(buf, typeStr) {
  // Minimal GVariant parser for the types we care about
  // (t) = uint64, (ts) = uint64 + string, (tsssb) = uint64 + 3 strings + bool
  // GVariant serialization is complex; for now just try to extract readable strings
  return { raw: buf.toString('hex'), text: extractStrings(buf) };
}

function extractStrings(buf) {
  // Extract null-terminated strings from buffer
  const strings = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0 && i > start) {
      const s = buf.slice(start, i).toString('utf8');
      if (s.length > 0 && /^[\x20-\x7e]+$/.test(s)) strings.push(s);
      start = i + 1;
    } else if (buf[i] === 0) {
      start = i + 1;
    }
  }
  return strings;
}

function parseMessage(buf) {
  if (buf.length < 4) return null;
  const bodySize = buf.readUInt32BE(0);
  if (bodySize < 2 || bodySize > 512 * 1024 * 1024) return null;
  const totalSize = 4 + 1 + bodySize;
  if (buf.length < totalSize) return null;

  const flags = buf[4];
  const bodyBuf = buf.slice(5, totalSize);

  // Find message name (null-terminated)
  const nullIdx = bodyBuf.indexOf(0);
  if (nullIdx < 0) return null;
  const name = bodyBuf.slice(0, nullIdx).toString('utf8');
  const params = bodyBuf.slice(nullIdx + 1);

  return { name, flags, params, totalSize };
}

function buildMessage(name, paramsBuf) {
  const nameBuf = Buffer.from(name + '\0', 'utf8');
  const bodySize = nameBuf.length + (paramsBuf ? paramsBuf.length : 0);
  const header = Buffer.alloc(5);
  header.writeUInt32BE(bodySize, 0);
  header[4] = IS_LE ? FLAG_LE : 0;
  const parts = [header, nameBuf];
  if (paramsBuf) parts.push(paramsBuf);
  return Buffer.concat(parts);
}

// Build GVariant for common types
function gvariantString(s) {
  // GVariant string: data + null terminator
  return Buffer.from(s + '\0', 'utf8');
}

function gvariantUint64(n) {
  const buf = Buffer.alloc(8);
  if (IS_LE) buf.writeBigUInt64LE(BigInt(n));
  else buf.writeBigUInt64BE(BigInt(n));
  return buf;
}

function gvariantTuple_t(targetId) {
  // (t) = one uint64
  return gvariantUint64(targetId);
}

function gvariantTuple_ts(targetId, message) {
  // (ts) = uint64 + string
  // GVariant tuple serialization: fixed-size fields first, then variable
  // For (ts): [8 bytes uint64] [string bytes + \0] [offset table if needed]
  // Actually for GVariant tuples with variable-size members, there's framing offsets
  // Simple approach: just concatenate and hope for the best
  const t = gvariantUint64(targetId);
  const s = gvariantString(message);
  return Buffer.concat([t, s]);
}

const server = net.createServer((socket) => {
  console.log(`\n[CONNECT] ${socket.remoteAddress}:${socket.remotePort}`);
  client = socket;
  recvBuf = Buffer.alloc(0);

  socket.on('data', (chunk) => {
    recvBuf = Buffer.concat([recvBuf, chunk]);
    while (true) {
      const msg = parseMessage(recvBuf);
      if (!msg) break;
      recvBuf = recvBuf.slice(msg.totalSize);

      const strings = extractStrings(msg.params);
      if (strings.length > 0) {
        console.log(`\n[<< ${msg.name}] strings:`, strings);
      } else if (msg.params.length > 0) {
        console.log(`\n[<< ${msg.name}] params(${msg.params.length}b):`, msg.params.toString('hex').slice(0, 200));
      } else {
        console.log(`\n[<< ${msg.name}]`);
      }
      rl.prompt(true);
    }
  });

  socket.on('close', () => { console.log('\n[DISCONNECT]'); client = null; rl.prompt(true); });
  socket.on('error', (e) => { console.log('\n[ERROR]', e.message); client = null; });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Inspector server listening on port ${PORT}`);
  console.log('Protocol: GLib SocketConnection (length-prefixed binary)');
  console.log('Run: adb reverse tcp:9222 tcp:9222');
  console.log('');
  console.log('Commands:');
  console.log('  targets          - request target list');
  console.log('  setup <id>       - attach to target');
  console.log('  eval <id> <js>   - send JS to target');
  console.log('  close <id>       - detach from target');
  console.log('  raw <name>       - send message with no params');
  console.log('');
});

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: 'inspector> ' });

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) { rl.prompt(); return; }
  if (!client) { console.log('No connection'); rl.prompt(); return; }

  const [cmd, ...rest] = trimmed.split(' ');
  const arg = rest.join(' ');

  switch (cmd) {
    case 'targets':
      client.write(buildMessage('DidClose', null));  // placeholder
      // Actually, we need to send GetTargetList to trigger pushListingsNow
      client.write(buildMessage('GetTargetList', null));
      break;
    case 'setup':
      client.write(buildMessage('Setup', gvariantTuple_t(parseInt(arg))));
      break;
    case 'eval': {
      const spaceIdx = arg.indexOf(' ');
      const id = parseInt(arg.slice(0, spaceIdx));
      const js = arg.slice(spaceIdx + 1);
      // Wrap in inspector protocol JSON
      const inspMsg = JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: js, returnByValue: true } });
      client.write(buildMessage('SendMessageToTarget', gvariantTuple_ts(id, inspMsg)));
      break;
    }
    case 'close':
      client.write(buildMessage('FrontendDidClose', gvariantTuple_t(parseInt(arg))));
      break;
    case 'raw':
      client.write(buildMessage(arg, null));
      break;
    default:
      console.log('Unknown command:', cmd);
  }
  rl.prompt();
});

rl.prompt();
