// Page boot: read the URL, load fonts and the widget tree, start one app.
//
//   /?spec=app.clock@full()&w=600&h=800&cadence=ink      interactive
//     dpi=N scale=S color=0|1 caps=<profile>|host params=<json> state=<json>
//     cacheShared=<json> zoom=N (CSS size multiplier, display only)
//     gl=0|1 app GL on WebGL2 (default: on when a WebGL2 context comes up;
//     off in conformance runs, where the C runner has no GL either)
//   /?tl=/hosts/web/conform/cases/clock.timeline.json           conformance run
//     plays the timeline on the virtual clock with the call trace on and
//     publishes window.berrry.result (tools/conform/run-web.mjs reads it)
//
// window.berrry (both modes): {ready: Promise, host, done, result, error}

import { Modules, fetchTextSync } from './modules.js';
import { Fonts } from './fonts.js';
import { Host } from './engine.js';
import { AppGL } from './gl.js';

const q = new URLSearchParams(location.search);
const B = window.berrry = { done: false, result: null, error: null, logs: [] };
const json = (s, d) => { if (s == null || s === '') return d; try { return JSON.parse(s); } catch { return d; } };

function capsProfile(name, appGl) {
  if (name === 'host' || name == null) name = 'web';
  const c = typeof name === 'object' ? name : json(fetchTextSync('/hosts/web/conform/caps/' + name + '.json'), {});
  // Retained layers (layers.js + layers_env.js) follow the profile; app GL
  // is true only when a WebGL2 context came up (gl.js); no MIDI synth yet.
  return Object.assign({ layers: true }, c, { web: true, appGl: !!appGl, opengl: false, midiSynth: false });
}

async function main() {
  const tlUrl = q.get('tl');
  const tl = tlUrl ? json(fetchTextSync(tlUrl), null) : null;
  if (tlUrl && !tl) throw new Error('cannot read timeline ' + tlUrl);
  const g = Object.assign({ w: 600, h: 800, dpi: 160 }, tl ? tl.geometry || {} : {});
  const num = (k, d) => (q.has(k) && q.get(k) !== '' ? +q.get(k) : d);
  const W = num('w', tl ? g.w : 600), H = num('h', tl ? g.h : 800);
  const cadence = q.get('cadence') || (tl ? tl.cadence || 'ink' : (W === 600 && H === 800 ? 'ink' : 'vsync'));
  const color = q.has('color') ? q.get('color') !== '0' : !tl;
  const spec = tl ? tl.spec : (q.get('spec') || 'app.home.launcher@full+scroll(columns~int)');
  const wantGl = q.has('gl') ? q.get('gl') !== '0' : !tl;
  const appGL = wantGl ? AppGL.create((l) => { B.logs.push(l); console.log('[berrry]', l); }) : null;
  B.appGL = appGL;
  const caps = capsProfile(tl ? (tl.caps === undefined ? 'web' : tl.caps) : (q.get('caps') || 'web'), appGL);
  const baseDir = tlUrl ? tlUrl.slice(0, tlUrl.lastIndexOf('/') + 1) : '';
  let state = json(q.get('state'), undefined);
  if (tl && tl.state !== undefined) state = typeof tl.state === 'string' ? json(fetchTextSync(baseDir + tl.state), {}) : tl.state;

  const canvas = document.getElementById('screen');
  canvas.width = W; canvas.height = H;
  const zoom = num('zoom', 0);
  const fit = () => {
    const z = zoom > 0 ? zoom : Math.min(1, (innerWidth - 16) / W, (innerHeight - 16) / H);
    canvas.style.width = Math.floor(W * z) + 'px'; canvas.style.height = Math.floor(H * z) + 'px';
  };
  fit(); addEventListener('resize', fit);

  const modules = new Modules('/m/');
  const fonts = new Fonts('/fonts/');
  await Promise.all([modules.loadTree(), fonts.load()]);

  const conform = tl ? { seed: tl.seed === undefined ? 1 : tl.seed, start: (tl.clock && tl.clock.start) || 1780000000000 } : null;
  const host = B.host = new Host({ modules, fonts, w: W, h: H, dpi: tl ? g.dpi : num('dpi', 0), scale: tl ? g.scale : num('scale', 0),
    cadence, color, caps, appGL, panel: tl ? tl.panel || 'eink' : q.get('panel'), platform: tl ? tl.platform : null, conform, trace: !!tl, interactive: !tl, virtualClock: !!tl, canvas,
    log: (l) => { B.logs.push(l); if (!tl) console.log('[berrry]', l); }, quietConsole: !!tl });
  const ok = host.boot(spec, { params: tl ? tl.params : json(q.get('params'), undefined), state,
                               cacheShared: tl ? tl.cacheShared : json(q.get('cacheShared'), undefined) });
  document.title = spec + ' - Berrry web host';
  if (!ok) { B.error = 'boot failed'; finish(host, tl); return; }
  if (tl) {
    const frames = [];
    host.runTimeline(tl, () => { if (tl.frames === 'each') { host.present(); frames.push(canvas.toDataURL('image/png')); } });
    host.present();
    B.frames = frames;
    finish(host, tl);
    return;
  }
  host.startLive();
  wireInput(host, canvas);
  B.done = true;
}

function finish(host, tl) {
  const log = host.logLines.join('\n') + (host.logLines.length ? '\n' : '');
  const errors = [];
  for (const line of log.split('\n')) {
    let m;
    if ((m = /^JS exception: (.*)$/.exec(line))) errors.push(m[1]);
    else if ((m = /(require missing.*|cannot find module.*|Cannot find module.*)$/.exec(line))) errors.push(m[1]);
    else if ((m = /^widget error: (.*)$/.exec(line))) errors.push(m[1]);
  }
  let state = null;
  try { state = host.env ? JSON.parse(JSON.stringify(host.dumpState())) : null; } catch (e) { state = null; }
  const apiLine = host.logLines.find(l => l.includes('APIDUMP {'));
  B.result = { calls: host.calls, zones: host.zoneRecs.map(s => JSON.parse(s)), scene: host.sceneRecs.map(s => JSON.parse(s)),
    state, errors, log, api: apiLine ? JSON.parse(apiLine.slice(apiLine.indexOf('{'))) : null,
    frame: document.getElementById('screen').toDataURL('image/png'), frames: B.frames || [] };
  B.done = true;
}

function wireInput(host, canvas) {
  const pt = (e) => {
    const r = canvas.getBoundingClientRect();
    return [Math.floor((e.clientX - r.left) * canvas.width / r.width), Math.floor((e.clientY - r.top) * canvas.height / r.height)];
  };
  let down = null;
  canvas.addEventListener('pointerdown', (e) => {
    if (down !== null) return;
    down = e.pointerId; canvas.setPointerCapture(e.pointerId);
    const [x, y] = pt(e); host.touchDown(x, y); e.preventDefault();
  });
  canvas.addEventListener('pointermove', (e) => { if (e.pointerId !== down) return; const [x, y] = pt(e); host.touchMove(x, y); });
  canvas.addEventListener('pointerup', (e) => { if (e.pointerId !== down) return; down = null; const [x, y] = pt(e); host.touchUp(x, y); });
  canvas.addEventListener('pointercancel', (e) => { if (e.pointerId !== down) return; down = null; host.touchCancel(); });
  addEventListener('keydown', (e) => {
    if (e.metaKey && e.key !== 'Backspace') return;            // leave browser shortcuts alone
    if (host.key(e)) e.preventDefault();
  });
}

B.ready = main().catch((e) => {
  B.error = String(e && e.stack || e);
  console.error(e);
  B.done = true;
});
