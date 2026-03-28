#!/usr/bin/env node
// Quick DOM query via WPE inspector - connects, finds page target, evals JS
// Usage: node tools/inspect-dom.js 'document.querySelector("input[type=checkbox]").outerHTML'

const net = require('net');
const os = require('os');
const PORT = 9223, HOST = '127.0.0.1';
const IS_LE = os.endianness() === 'LE';
const FLAG_LE = 0x01;
const expr = process.argv[2] || 'document.title';

let socket, recvBuf = Buffer.alloc(0), msgId = 1;
let connId = null, targetId = null, setupDone = false;

function gu64(n) { const b = Buffer.alloc(8); IS_LE ? b.writeBigUInt64LE(BigInt(n)) : b.writeBigUInt64BE(BigInt(n)); return b; }
function ru64(buf, off) { return Number(IS_LE ? buf.readBigUInt64LE(off) : buf.readBigUInt64BE(off)); }
function buildMsg(name, params) {
  const nb = Buffer.from(name + '\0', 'utf8');
  const bodySize = nb.length + (params ? params.length : 0);
  const h = Buffer.alloc(5); h.writeUInt32BE(bodySize, 0); h[4] = IS_LE ? FLAG_LE : 0;
  return Buffer.concat(params ? [h, nb, params] : [h, nb]);
}
function parseMsg(buf) {
  if (buf.length < 5) return null;
  const bodySize = buf.readUInt32BE(0);
  if (bodySize < 2 || bodySize > 512*1024*1024) return null;
  const total = 5 + bodySize;
  if (buf.length < total) return null;
  const body = buf.slice(5, total);
  const ni = body.indexOf(0);
  if (ni < 0) return null;
  return { name: body.slice(0, ni).toString('utf8'), params: body.slice(ni+1), totalSize: total };
}

function sendToTarget(connId, targetId, jsonObj) {
  const s = JSON.stringify(jsonObj);
  socket.write(buildMsg('SendMessageToBackend', Buffer.concat([gu64(connId), gu64(targetId), Buffer.from(s + '\0')])));
}

socket = net.createConnection({ port: PORT, host: HOST }, () => {
  socket.write(buildMsg('SetupInspectorClient', Buffer.from('\0')));
});

socket.on('data', chunk => {
  recvBuf = Buffer.concat([recvBuf, chunk]);
  while (true) {
    const m = parseMsg(recvBuf);
    if (!m) break;
    recvBuf = recvBuf.slice(m.totalSize);
    handle(m);
  }
});

socket.on('error', e => { console.error('Error:', e.message); process.exit(1); });

let timeout = setTimeout(() => { console.error('Timeout'); process.exit(1); }, 10000);

function handle(m) {
  if (m.name === 'DidSetupInspectorClient') {
    setupDone = true;
  } else if (m.name === 'SetTargetList') {
    if (m.params.length >= 8) {
      connId = ru64(m.params, 0);
      // Parse target IDs from the rest - first uint64 after array header
      const rest = m.params.slice(8);
      // Find target - try to extract first target ID
      // Target format: (tsssb) - uint64 id, strings...
      if (rest.length >= 8) {
        targetId = ru64(rest, 0);
        console.error(`Found target: conn=${connId} target=${targetId}`);
        // Setup connection to target
        socket.write(buildMsg('Setup', Buffer.concat([gu64(connId), gu64(targetId)])));
        // Wait a bit then eval
        setTimeout(() => {
          sendToTarget(connId, targetId, {
            id: msgId++,
            method: 'Runtime.evaluate',
            params: { expression: expr, returnByValue: true }
          });
        }, 500);
      }
    }
  } else if (m.name === 'SendMessageToFrontend') {
    if (m.params.length >= 16) {
      const json = m.params.slice(16).toString('utf8').replace(/\0+$/, '');
      try {
        const obj = JSON.parse(json);
        if (obj.result && obj.result.result) {
          console.log(JSON.stringify(obj.result.result, null, 2));
          clearTimeout(timeout);
          setTimeout(() => process.exit(0), 200);
        } else if (obj.error) {
          console.error('Error:', JSON.stringify(obj.error));
          clearTimeout(timeout);
          setTimeout(() => process.exit(1), 200);
        }
      } catch(e) {}
    }
  }
}
