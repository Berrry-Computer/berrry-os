#!/usr/bin/env node
// tools/conform/run-web.mjs -- run conformance timelines (or plain specs) on
// the web host in headless Chrome, writing the same out-dir files as run-c.sh
// (docs/web-conformance.md; formats in hosts/web/conform/README.md).
//
//   node tools/conform/run-web.mjs [<case.timeline.json|dir>...] [--out DIR]
//        [--spec SPEC --w N --h N --dpi N --color 0|1 --shot out.png]
//        [--chrome PATH] [--profile DIR] [--keep]
//
//   cases   default hosts/web/conform/cases; out default build/conform/out/web
//   DIR/<case>/ api.json calls.jsonl zones.json scene.json state.json
//               errors.json log.txt frame.png frames/eNNN.png
//   --spec  instead of cases: render one spec interactively-booted (no
//           trace) and screenshot it to --shot (smoke checks)
//           --wait MS before the screenshot (default 150)
//           --perf SEC: then time the live loop for SEC seconds (frames,
//           ms per frame p50/p95/max, app GL batch and readback ms)
//
// Zero dependencies: Node's built-in WebSocket speaks CDP to the installed
// Chrome, launched headless with --use-angle=metal and a throwaway
// --user-data-dir (never the user's profile; default under $TMPDIR).
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, readdirSync, statSync, rmSync, mkdtempSync } from 'node:fs';
import { join, resolve, dirname, basename, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const argv = process.argv.slice(2);
const opt = { out: join(ROOT, 'build/conform/out/web'), chrome: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
              profile: null, keep: false, spec: null, w: 600, h: 800, dpi: 0, color: 1, shot: null, cadence: '', extra: '',
              timeout: 60000, wait: 150, perf: 0 };
const cases = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--out') opt.out = resolve(argv[++i]);
  else if (a === '--chrome') opt.chrome = argv[++i];
  else if (a === '--profile') opt.profile = resolve(argv[++i]);
  else if (a === '--keep') opt.keep = true;
  else if (a === '--spec') opt.spec = argv[++i];
  else if (a === '--w') opt.w = +argv[++i];
  else if (a === '--h') opt.h = +argv[++i];
  else if (a === '--dpi') opt.dpi = +argv[++i];
  else if (a === '--color') opt.color = +argv[++i];
  else if (a === '--cadence') opt.cadence = argv[++i];
  else if (a === '--query') opt.extra = argv[++i];
  else if (a === '--shot') opt.shot = resolve(argv[++i]);
  else if (a === '--timeout') opt.timeout = +argv[++i];
  else if (a === '--wait') opt.wait = +argv[++i];
  else if (a === '--perf') opt.perf = +argv[++i];
  else if (a === '-h' || a === '--help') { console.log('see the header of tools/conform/run-web.mjs'); process.exit(0); }
  else cases.push(resolve(a));
}

function timelineFiles(list) {
  if (!list.length) list = [join(ROOT, 'hosts/web/conform/cases')];
  const out = [];
  for (const c of list) {
    if (existsSync(c) && statSync(c).isDirectory()) {
      for (const f of readdirSync(c).sort()) if (f.endsWith('.timeline.json')) out.push(join(c, f));
    } else out.push(c);
  }
  return out;
}
const caseName = (f) => basename(f).replace(/\.timeline\.json$/, '').replace(/\.json$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- dev server -----------------------------------------------------------
async function startServer() {
  const { start } = await import(join(ROOT, 'tools/web/serve.mjs'));
  const srv = await start(0, '127.0.0.1');
  return { srv, base: `http://127.0.0.1:${srv.address().port}` };
}

// ---- chrome + CDP ---------------------------------------------------------
async function launchChrome() {
  const base = opt.profile || process.env.BERRRY_CHROME_PROFILE_DIR || tmpdir();
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, 'berrry-chrome-'));
  const proc = spawn(opt.chrome, ['--headless=new', '--use-angle=metal', '--remote-debugging-port=0',
    `--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--disable-background-networking', '--disable-sync', '--hide-scrollbars', '--mute-audio',
    '--font-render-hinting=none', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  const ws = await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('chrome did not start: ' + err.slice(-500))), 20000);
    proc.stderr.on('data', (d) => {
      err += d;
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(err);
      if (m) { clearTimeout(t); res(m[1]); }
    });
    proc.on('exit', (c) => { clearTimeout(t); rej(new Error('chrome exited ' + c + ': ' + err.slice(-500))); });
  });
  return { proc, ws, dir };
}

class CDP {
  constructor(url) { this.url = url; this.id = 0; this.wait = new Map(); this.handlers = []; }
  open() {
    return new Promise((res, rej) => {
      this.sock = new WebSocket(this.url);
      this.sock.onopen = () => res();
      this.sock.onerror = (e) => rej(new Error('cdp socket error'));
      this.sock.onmessage = (m) => {
        const msg = JSON.parse(typeof m.data === 'string' ? m.data : Buffer.from(m.data).toString());
        if (msg.id && this.wait.has(msg.id)) {
          const { res, rej } = this.wait.get(msg.id); this.wait.delete(msg.id);
          msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
        } else if (msg.method) for (const h of this.handlers) h(msg);
      };
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    this.sock.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((res, rej) => this.wait.set(id, { res, rej }));
  }
  on(h) { this.handlers.push(h); }
}

async function newPage(cdp) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const s = (m, p) => cdp.send(m, p, sessionId);
  const page = { sessionId, targetId, s, console: [], exceptions: [] };
  cdp.on((msg) => {
    if (msg.sessionId !== sessionId) return;
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      page.exceptions.push((d.exception && d.exception.description) || d.text);
    } else if (msg.method === 'Runtime.consoleAPICalled') {
      page.console.push(msg.params.type + ': ' + msg.params.args.map((a) => a.value !== undefined ? a.value : a.description).join(' '));
    } else if (msg.method === 'Log.entryAdded') {
      page.console.push('log ' + msg.params.entry.level + ': ' + msg.params.entry.text + (msg.params.entry.url ? ' ' + msg.params.entry.url : ''));
    }
  });
  await s('Runtime.enable'); await s('Page.enable'); await s('Log.enable');
  await s('Emulation.setTimezoneOverride', { timezoneId: 'UTC' });
  return page;
}

async function evalValue(page, expr) {
  const r = await page.s('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception ? r.exceptionDetails.exception.description : r.exceptionDetails.text);
  return r.result.value;
}

async function load(page, url) {
  page.console.length = 0; page.exceptions.length = 0;
  await page.s('Page.navigate', { url });
  const t0 = Date.now();
  for (;;) {
    let done = false;
    try { done = await evalValue(page, '!!(window.berrry && window.berrry.done)'); } catch { done = false; }
    if (done) return;
    if (Date.now() - t0 > opt.timeout) throw new Error('timeout loading ' + url);
    await sleep(50);
  }
}

const b64png = (dataUrl) => Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64');
function writeRecords(p, records) {
  writeFileSync(p, records.length ? '[\n' + records.map((r) => JSON.stringify(r)).join(',\n') + '\n]\n' : '[]\n');
}

async function runCase(page, base, file) {
  const name = caseName(file);
  const dir = join(opt.out, name);
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const rel = '/' + relative(ROOT, file).split('/').map(encodeURIComponent).join('/');
  if (!rel.startsWith('/hosts/web/')) throw new Error(`${name}: timelines must live under hosts/web/ to be served`);
  const qs = 'tl=' + encodeURIComponent(rel) + (opt.extra ? '&' + opt.extra : '');
  // Tier 0: dev/apidump@full at the case's geometry and caps.
  const tl = JSON.parse(await (await fetch(base + rel)).text());
  const g = Object.assign({ w: 600, h: 800, dpi: 160 }, tl.geometry || {});
  const apiTl = { v: 1, spec: 'app.apidump@full', geometry: g, cadence: tl.cadence, panel: tl.panel, caps: tl.caps, seed: tl.seed, clock: tl.clock, events: [] };
  await load(page, base + '/?tl=' + encodeURIComponent('data:application/json,' + encodeURIComponent(JSON.stringify(apiTl))));
  const apiRes = await evalValue(page, 'window.berrry.result && window.berrry.result.api');
  if (apiRes) writeFileSync(join(dir, 'api.json'), JSON.stringify(apiRes, null, 1) + '\n');

  await load(page, base + '/?' + qs);
  const r = await evalValue(page, 'window.berrry.result');
  const err = await evalValue(page, 'window.berrry.error');
  if (!r) throw new Error(`${name}: no result (${err || 'unknown'}) ${page.exceptions.join(' | ')}`);
  writeFileSync(join(dir, 'calls.jsonl'), r.calls.join('\n') + (r.calls.length ? '\n' : ''));
  writeRecords(join(dir, 'zones.json'), r.zones);
  writeRecords(join(dir, 'scene.json'), r.scene);
  writeFileSync(join(dir, 'state.json'), JSON.stringify(r.state, null, 1) + '\n');
  const errors = r.errors.concat(page.exceptions.map((e) => 'page: ' + e));
  writeFileSync(join(dir, 'errors.json'), JSON.stringify(errors, null, 1) + '\n');
  writeFileSync(join(dir, 'log.txt'), r.log + page.console.map((l) => 'console ' + l + '\n').join(''));
  writeFileSync(join(dir, 'frame.png'), b64png(r.frame));
  if (r.frames.length) {
    mkdirSync(join(dir, 'frames'), { recursive: true });
    r.frames.forEach((f, i) => writeFileSync(join(dir, 'frames', `e${String(i).padStart(3, '0')}.png`), b64png(f)));
  }
  const frames = (r.calls.length ? JSON.parse(r.calls[r.calls.length - 1]).f : 0);
  console.log(`${errors.length ? 'ERR ' : 'ok  '} ${name}  ${r.calls.length} calls  frames=${frames}${errors.length ? '  ' + errors[0] : ''}`);
  return errors.length === 0;
}

// Wrap the live loop's tick (render + layer frame + GL + present) and time it.
function perfProbe(sec) {
  return `(async () => {
    const h = window.berrry.host, x = window.berrry.appGL, orig = h.liveTick;
    const ts = [], g0 = x ? Object.assign({}, x.stats) : null;
    let frames = 0;
    const present = h.present;
    let presentMs = 0;
    h.present = function () { frames++; const t = performance.now(); try { return present.apply(this, arguments); } finally { presentMs += performance.now() - t; } };
    h.liveTick = function () { const t = performance.now(); const r = orig.apply(this, arguments); ts.push(performance.now() - t); return r; };
    // where a tick goes: app GL, compositor, present, JS render
    const part = {}, wrap = (obj, name, label) => {
      const fn = obj && obj[name];
      if (typeof fn !== 'function') return () => {};
      part[label] = 0;
      obj[name] = function () { const t = performance.now(); try { return fn.apply(this, arguments); } finally { part[label] += performance.now() - t; } };
      return () => { obj[name] = fn; };
    };
    const e = h.L && h.L.e;
    const undo = [wrap(e, 'runAppGL', 'gl'), wrap(e, 'composeDamage', 'composite'), wrap(h, 'tlRender', 'render')];
    const t0 = performance.now();
    await new Promise((r) => setTimeout(r, ${sec * 1000}));
    const span = performance.now() - t0;
    h.liveTick = orig; h.present = present; undo.forEach((u) => u());
    ts.sort((a, b) => a - b);
    const q = (p) => ts.length ? +ts[Math.min(ts.length - 1, Math.floor(p * ts.length))].toFixed(2) : 0;
    const g = x ? x.stats : null, nb = g ? g.batches - g0.batches : 0;
    return { appGl: !!x, ticks: ts.length, presented: frames, fps: +(frames * 1000 / span).toFixed(1),
             tickMs: { p50: q(0.5), p95: q(0.95), max: q(1) },
             avgMs: Object.assign(Object.fromEntries(Object.entries(part).map(([k, v]) => [k, ts.length ? +(v / ts.length).toFixed(2) : 0])),
                                  { present: ts.length ? +(presentMs / ts.length).toFixed(2) : 0 }),
             gl: g ? { batches: nb, avgMs: nb ? +((g.ms - g0.ms) / nb).toFixed(2) : 0,
                       readbackAvgMs: nb ? +((g.readMs - g0.readMs) / nb).toFixed(2) : 0 } : null };
  })()`;
}

async function runSpec(page, base) {
  const q = new URLSearchParams({ spec: opt.spec, w: String(opt.w), h: String(opt.h), color: String(opt.color), zoom: '1' });
  if (opt.dpi) q.set('dpi', String(opt.dpi));
  if (opt.cadence) q.set('cadence', opt.cadence);
  await page.s('Emulation.setDeviceMetricsOverride', { width: opt.w + 40, height: opt.h + 40, deviceScaleFactor: 1, mobile: false });
  await load(page, base + '/?' + q.toString() + (opt.extra ? '&' + opt.extra : ''));
  await sleep(opt.wait);
  const url = await evalValue(page, "document.getElementById('screen').toDataURL('image/png')");
  if (opt.perf > 0) console.log('perf ' + opt.spec + ' ' + JSON.stringify(await evalValue(page, perfProbe(opt.perf))));
  const logs = await evalValue(page, 'window.berrry.logs');
  const err = await evalValue(page, 'window.berrry.error');
  if (opt.shot) { mkdirSync(dirname(opt.shot), { recursive: true }); writeFileSync(opt.shot, b64png(url)); }
  const bad = (logs || []).filter((l) => /^JS exception|Cannot find module|cannot find module/.test(l)).concat(page.exceptions, err ? [err] : []);
  console.log(`${bad.length ? 'ERR ' : 'ok  '} ${opt.spec}${opt.shot ? '  -> ' + opt.shot : ''}`);
  for (const l of bad) console.log('   ' + l.split('\n').slice(0, 4).join('\n   '));
  for (const l of page.console.filter((l) => /^(error|warning)|log error/.test(l))) console.log('   console ' + l);
  return bad.length === 0;
}

async function main() {
  const { srv, base } = await startServer();
  const chrome = await launchChrome();
  let ok = true;
  try {
    const cdp = new CDP(chrome.ws);
    await cdp.open();
    const page = await newPage(cdp);
    if (opt.spec) ok = await runSpec(page, base);
    else {
      mkdirSync(opt.out, { recursive: true });
      for (const f of timelineFiles(cases)) {
        try { if (!(await runCase(page, base, f))) ok = false; }
        catch (e) { console.log(`FAIL ${caseName(f)}: ${e.message}`); ok = false; }
      }
    }
  } finally {
    chrome.proc.kill('SIGKILL');
    srv.close();
    if (!opt.keep) { await sleep(300); try { rmSync(chrome.dir, { recursive: true, force: true }); } catch {} }
  }
  process.exit(ok ? 0 : 1);
}
main().catch((e) => { console.error(e.stack || e.message); process.exit(2); });
