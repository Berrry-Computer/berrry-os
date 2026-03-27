#!/usr/bin/env node
// WPE WebKit Remote Inspector Client
// Connects to RemoteInspectorServer (WEBKIT_INSPECTOR_SERVER)
// Protocol: GLib SocketConnection — [4B size BE][1B flags][name\0][GVariant params]
// Usage: adb forward tcp:9223 tcp:9222 && node tools/inspector-client.js

const net = require('net');
const readline = require('readline');
const os = require('os');

const PORT = parseInt(process.argv[2]) || 9223;
const HOST = '127.0.0.1';
const IS_LE = os.endianness() === 'LE';
const FLAG_LE = 0x01;

let socket = null;
let recvBuf = Buffer.alloc(0);
let inspMsgId = 1;

// --- Wire protocol ---

function parseMessage(buf) {
  if (buf.length < 5) return null;
  const bodySize = buf.readUInt32BE(0);
  if (bodySize < 2 || bodySize > 512 * 1024 * 1024) return null;
  const totalSize = 5 + bodySize;
  if (buf.length < totalSize) return null;
  const flags = buf[4];
  const body = buf.slice(5, totalSize);
  const nullIdx = body.indexOf(0);
  if (nullIdx < 0) return null;
  return { name: body.slice(0, nullIdx).toString('utf8'), flags, params: body.slice(nullIdx + 1), totalSize };
}

function buildMessage(name, paramsBuf) {
  const nameBuf = Buffer.from(name + '\0', 'utf8');
  const bodySize = nameBuf.length + (paramsBuf ? paramsBuf.length : 0);
  const header = Buffer.alloc(5);
  header.writeUInt32BE(bodySize, 0);
  header[4] = IS_LE ? FLAG_LE : 0;
  return Buffer.concat(paramsBuf ? [header, nameBuf, paramsBuf] : [header, nameBuf]);
}

// --- GVariant helpers (minimal, native endian) ---

function gu64(n) {
  const b = Buffer.alloc(8);
  IS_LE ? b.writeBigUInt64LE(BigInt(n)) : b.writeBigUInt64BE(BigInt(n));
  return b;
}

function ru64(buf, off) {
  return Number(IS_LE ? buf.readBigUInt64LE(off) : buf.readBigUInt64BE(off));
}

function gBytestring(s) {
  // GVariant 'ay' bytestring: bytes + null terminator
  return Buffer.from(s + '\0', 'utf8');
}

function gTuple_ay(bytestr) {
  // (ay) — just the bytestring content
  return gBytestring(bytestr);
}

function gTuple_tt(a, b) {
  return Buffer.concat([gu64(a), gu64(b)]);
}

function gTuple_tts(a, b, s) {
  // (tts) — two uint64 + string
  // GVariant tuple with fixed + variable: [t][t][s\0] then frame offset
  const sb = Buffer.from(s + '\0', 'utf8');
  // Frame offsets for variable members in tuples:
  // offset of end of first variable member from start of tuple body
  const offsetBuf = Buffer.alloc(1);
  offsetBuf[0] = 16 + sb.length; // offset pointing past the string
  // Actually, for GVariant tuples, frame offsets point to the END of each variable-size
  // member except the last. Since string is the last member, no frame offset needed.
  return Buffer.concat([gu64(a), gu64(b), sb]);
}

function extractStrings(buf) {
  const strings = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0 && i > start) {
      const s = buf.slice(start, i).toString('utf8');
      if (/^[\x20-\x7e]+$/.test(s)) strings.push(s);
      start = i + 1;
    } else if (buf[i] === 0) start = i + 1;
  }
  return strings;
}

// --- Connection ---

socket = net.createConnection({ port: PORT, host: HOST }, () => {
  console.log(`Connected to ${HOST}:${PORT}`);
  // Register as inspector client
  console.log('Sending SetupInspectorClient...');
  socket.write(buildMessage('SetupInspectorClient', gTuple_ay('')));
});

socket.on('data', (chunk) => {
  recvBuf = Buffer.concat([recvBuf, chunk]);
  while (true) {
    const msg = parseMessage(recvBuf);
    if (!msg) break;
    recvBuf = recvBuf.slice(msg.totalSize);
    handleMessage(msg);
  }
});

socket.on('close', () => { console.log('Disconnected'); process.exit(0); });
socket.on('error', (e) => { console.error('Error:', e.message); process.exit(1); });

function handleMessage(msg) {
  switch (msg.name) {
    case 'DidSetupInspectorClient': {
      console.log('[DidSetupInspectorClient] Backend commands received');
      // Backend commands are in (ay) — a bytestring
      const cmds = msg.params.toString('utf8').replace(/\0+$/, '');
      if (cmds.length > 0 && cmds.length < 200) console.log('  commands:', cmds);
      else if (cmds.length > 0) console.log('  commands: %d bytes', cmds.length);
      break;
    }
    case 'SetTargetList': {
      // (t a(tsssb)) — connectionID + array of targets
      if (msg.params.length >= 8) {
        const connId = ru64(msg.params, 0);
        const rest = msg.params.slice(8);
        const strings = extractStrings(rest);
        console.log(`\n[SetTargetList] connectionID=${connId}`);
        console.log('  targets:', strings);
        console.log('  hex:', rest.toString('hex').slice(0, 300));
      }
      break;
    }
    case 'SendMessageToFrontend': {
      // (tts) — connectionID, targetID, JSON message
      if (msg.params.length >= 16) {
        const connId = ru64(msg.params, 0);
        const targetId = ru64(msg.params, 8);
        const jsonStr = msg.params.slice(16).toString('utf8').replace(/\0+$/, '');
        try {
          const json = JSON.parse(jsonStr);
          const preview = JSON.stringify(json, null, 2);
          console.log(`\n[Frontend conn=${connId} target=${targetId}]`, preview.slice(0, 2000));
        } catch (e) {
          console.log(`\n[Frontend conn=${connId} target=${targetId}]`, jsonStr.slice(0, 500));
        }
      }
      break;
    }
    default:
      console.log(`\n[${msg.name}]`, extractStrings(msg.params));
  }
  rl.prompt(true);
}

// --- REPL ---

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: 'wpe> ' });

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) { rl.prompt(); return; }
  const [cmd, ...rest] = trimmed.split(' ');
  const arg = rest.join(' ');

  switch (cmd) {
    case 'setup': {
      // setup <connId> <targetId>
      const [c, t] = arg.split(' ').map(Number);
      socket.write(buildMessage('Setup', gTuple_tt(c, t)));
      console.log(`Setup conn=${c} target=${t}`);
      break;
    }
    case 'eval': {
      // eval <connId> <targetId> <js>
      const parts = arg.split(' ');
      const c = parseInt(parts[0]), t = parseInt(parts[1]);
      const js = parts.slice(2).join(' ');
      const msg = JSON.stringify({ id: inspMsgId++, method: 'Runtime.evaluate', params: { expression: js, returnByValue: true } });
      socket.write(buildMessage('SendMessageToBackend', gTuple_tts(c, t, msg)));
      break;
    }
    case 'dom': {
      const [c, t] = arg.split(' ').map(Number);
      const msg = JSON.stringify({ id: inspMsgId++, method: 'DOM.getDocument', params: { depth: 3 } });
      socket.write(buildMessage('SendMessageToBackend', gTuple_tts(c, t, msg)));
      break;
    }
    case 'net': {
      const [c, t] = arg.split(' ').map(Number);
      const msg = JSON.stringify({ id: inspMsgId++, method: 'Network.enable', params: {} });
      socket.write(buildMessage('SendMessageToBackend', gTuple_tts(c, t, msg)));
      break;
    }
    case 'close': {
      const [c, t] = arg.split(' ').map(Number);
      socket.write(buildMessage('FrontendDidClose', gTuple_tt(c, t)));
      break;
    }
    case 'raw':
      socket.write(buildMessage(arg));
      break;
    default:
      console.log('Commands: setup <c> <t>, eval <c> <t> <js>, dom <c> <t>, net <c> <t>, close <c> <t>');
  }
  rl.prompt();
});

console.log('');
console.log('Commands: setup <c> <t>, eval <c> <t> <js>, dom <c> <t>, net <c> <t>');
rl.prompt();
