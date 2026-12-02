#!/usr/bin/env node
// Run the native NSURLSession adapter against a local HTTP fixture.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const qjs = join(root, 'hosts/kindle/artifacts/quickjs-2026-06-04');
const out = join(root, 'build/ios-http-smoke');
// The engine as one library (hosts/mac/build-engine.sh, shared with the Mac
// host); the UIKit/AV/GLES parts Runtime.m calls are stubbed (AppleHostStubs.m).
const engine = execFileSync('bash', [join(root, 'hosts/mac/build-engine.sh')],
  { stdio: ['ignore', 'pipe', 'inherit'] }).toString().trim();
execFileSync('xcrun', ['clang', '-fobjc-arc', '-fblocks', '-fwrapv', '-D_GNU_SOURCE',
  '-DCONFIG_VERSION="2026-06-04"', '-target', 'arm64-apple-macos14', '-iquote', qjs,
  '-I' + join(root, 'engine'), '-I' + join(root, 'hosts/android/jni'),
  join(root, 'tools/ios/http-smoke.m'), join(root, 'hosts/mac/AppleHostStubs.m'),
  join(root, 'hosts/ios/RescueHost.m'), engine,
  '-framework', 'Foundation', '-o', out], { stdio: 'inherit' });

// Echo the POST body and the test header back as JSON.
const server = createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    const payload = Buffer.from(JSON.stringify({ body, header: req.headers['x-berrry-test'] ?? null }));
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': payload.length });
    res.end(payload);
  });
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const data = mkdtempSync(join(tmpdir(), 'berrry-ios-smoke-'));
let status = 1;
try {
  mkdirSync(join(data, 'state'));
  mkdirSync(join(data, 'data'));
  status = await new Promise((done, failed) => {
    const child = spawn(out, [`http://127.0.0.1:${server.address().port}/echo`,
      join(root, 'build/ios-resources'), data], { stdio: 'inherit', timeout: 20000 });
    child.on('error', failed);
    child.on('exit', (code, signal) => done(signal ? 1 : code));
  });
  if (status !== 0) console.error(`${out} failed with status ${status}`);
} finally {
  server.close();
  server.closeAllConnections();
  rmSync(data, { recursive: true, force: true });
}
process.exit(status === 0 ? 0 : 1);
