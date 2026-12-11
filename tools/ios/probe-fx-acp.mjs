#!/usr/bin/env node
// Exercise the real embedded Fx ACP server over borrowed socket streams.
//
// Usage: node tools/ios/probe-fx-acp.mjs LIBFX_EMBEDDED_DYLIB
// Node has no FFI, so tools/ios/probe-fx-acp-host.c (compiled here) loads the
// library and calls berrry_fx_run; this driver owns the other end of every
// socket stream and speaks JSON-RPC to it.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ATTEMPTS = 2;
const LIMIT = 1024 * 1024;
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const library = resolve(process.argv[2]);
const host = join(root, 'build/probe-fx-acp-host');
mkdirSync(dirname(host), { recursive: true });
execFileSync('clang', ['-Wall', '-Wextra', '-Werror', join(root, 'tools/ios/probe-fx-acp-host.c'),
  '-o', host], { stdio: 'inherit' });

function check(ok, detail) {
  if (!ok) throw new Error('AssertionError: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)));
}

// Newline-delimited reader over a stream; every read waits at most 10 s.
function lineReader(stream, what) {
  let pending = Buffer.alloc(0);
  let ended = false;
  let wake = null;
  stream.on('data', (chunk) => { pending = Buffer.concat([pending, chunk]); wake?.(); });
  stream.on('end', () => { ended = true; wake?.(); });
  stream.on('error', () => { ended = true; wake?.(); });
  return async function next() {
    for (;;) {
      const at = pending.indexOf(10);
      if (at >= 0) {
        const line = pending.subarray(0, at).toString('utf8');
        pending = pending.subarray(at + 1);
        return line;
      }
      check(pending.length <= LIMIT, `${what} line exceeds 1 MiB`);
      if (ended) throw new Error(`AssertionError: ${what} ended before response`);
      await new Promise((done, failed) => {
        const timer = setTimeout(() => failed(new Error(`timed out reading ${what}`)), 10000);
        wake = () => { clearTimeout(timer); wake = null; done(); };
      });
    }
  };
}

const directory = mkdtempSync(join(tmpdir(), 'berrry-fx-acp-'));
const workspace = join(directory, 'workspace');
mkdirSync(workspace);
const jobHome = join(directory, 'job-home');
mkdirSync(jobHome);
const hostHome = join(directory, 'host-home');
mkdirSync(hostHome);
// Even a regression must not touch the developer's actual home/credentials:
// the host process gets only this environment, in the workspace.
const child = spawn(host, [library, jobHome, String(ATTEMPTS)], {
  cwd: workspace,
  env: { HOME: hostHome, TERM: 'dumb' },
  stdio: ['ignore', 'pipe', 'inherit', ...Array(3 * ATTEMPTS).fill('pipe')],
});
const exited = new Promise((done) => child.on('exit', (code, signal) => done({ code, signal })));
// A stuck native worker must not leave the verification process running forever.
const alarm = setTimeout(() => { child.kill('SIGKILL'); process.kill(process.pid, 'SIGALRM'); }, 45000);
const statusLine = lineReader(child.stdout, 'host status');
try {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const [input, output, errors] = [3, 4, 5].map((fd) => child.stdio[fd + 3 * attempt]);
    const responses = lineReader(output, 'ACP output');
    const errorBytes = [];
    let errorLength = 0;
    errors.on('data', (chunk) => { errorBytes.push(chunk); errorLength += chunk.length; });
    const errorsEnded = new Promise((done) => { errors.on('end', done); errors.on('close', done); });

    const request = async (id, method, params) => {
      input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      for (;;) {
        const response = JSON.parse(await responses());
        if (response.id === id) return response;
      }
    };

    let response = await request(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} });
    check(response.result?.protocolVersion === 1, response);
    check(response.result?.agentInfo?.name === 'fx', response);
    response = await request(2, 'berrry/unsupported', {});
    check(response.error?.code === -32601, response);
    response = await request(3, 'session/new', { cwd: workspace, mcpServers: [] });
    const sessionId = response.result?.sessionId;
    check(typeof sessionId === 'string' && sessionId, response);
    response = await request(4, 'session/close', { sessionId });
    check('result' in response, response);
    input.end(); // shutdown(SHUT_WR): input EOF
    const status = await statusLine().catch(() => 'no status');
    check(status !== 'no status', 'ACP did not return after input EOF');
    check(!status.startsWith('closed'), `Fx closed borrowed descriptor ${status.slice(7)}`);
    check(status === '0', [Number(status)]);
    check(readdirSync(hostHome).length === 0, 'Fx wrote into ambient HOME');
    // Fx v0.0.20 discards a pristine session, so a create/close may write
    // nothing at all; whatever it does write belongs under the job HOME's .fx.
    const jobEntries = readdirSync(jobHome);
    check(jobEntries.every((name) => name === '.fx'), `Fx wrote outside the job HOME's .fx: ${jobEntries}`);
    check(jobEntries.length === 0 || statSync(join(jobHome, '.fx')).isDirectory(), 'job HOME .fx is not a directory');
    check(readdirSync(workspace).length === 0, 'Fx wrote into the workspace');
    await errorsEnded;
    check(errorLength <= LIMIT, 'error output exceeds 1 MiB');
    check(errorLength === 0, Buffer.concat(errorBytes).toString('utf8'));
    for (const stream of [input, output, errors]) stream.destroy();
    console.log(`ACP attempt ${attempt}: initialize, protocol error, session create/close, EOF passed`);
  }
  const { code, signal } = await exited;
  check(code === 0, `host exited with ${signal ?? code}`);
} catch (error) {
  child.kill('SIGKILL');
  console.error(error.message);
  process.exitCode = 1;
} finally {
  clearTimeout(alarm);
  rmSync(directory, { recursive: true, force: true });
}
