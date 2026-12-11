#!/usr/bin/env node
// Multi-touch input for an Android device over adb, no root, nothing installed.
//
// `adb shell input` drives one finger only (`motionevent` has no POINTER_DOWN),
// and writing /dev/input/event* with sendevent is blocked by SELinux. The stock
// `/system/bin/uinput` tool (Android's CTS input tool) is allowed: it registers a
// virtual multi-touch screen through /dev/uinput (the shell uid is in its group)
// and injects raw evdev frames. InputReader maps it onto display 0 as a DIRECT
// touchscreen, so apps see real fingers: POINTER_DOWN, pinches, held drags. The
// device disappears when the script ends.
//
//   touch.mjs pinch CX CY FROM TO [--ms 450] [--vertical]
//       two fingers FROM px apart -> TO px apart about (CX, CY);
//       TO > FROM spreads (zoom in), TO < FROM pinches (zoom out);
//       --pause-ms N holds the fingers still halfway for N ms, then goes on
//       (the app redraws on the pause, so the second half runs on a busy app)
//   touch.mjs drag X0 Y0 X1 Y1 [--ms 300] [--hold-ms 0]
//       one finger; --hold-ms keeps it down at (X1, Y1) before lifting;
//       --still-ms N holds it still at (X0, Y0) first, --ease-in starts the
//       motion slowly (quadratic), like a finger that picks up speed
//   touch.mjs two X0 Y0 X1 Y1 X2 Y2 [--ms 300] [--hold-ms 0]
//       finger 1 drags (X0, Y0) -> (X1, Y1) and stays; finger 2 then lands
//       at (X2, Y2); both stay --hold-ms and lift (steer + fire on a pad)
//   touch.mjs tap X Y [--count 2] [--gap-ms 120] [--ms 60]
//       COUNT taps (2 = a double tap), each held MS, GAP-MS apart
//   touch.mjs tap2 X0 Y0 X1 Y1 [--ms 80]
//       two fingers land and lift together (a two-finger tap)
//   touch.mjs ... --shot out.png [--shot-at MS]
//       screenshot while the gesture runs: MS after the fingers land
//       (default: the moment the motion stops, i.e. mid-hold)
//   touch.mjs ... --dump        print the uinput JSON instead of running it
//   touch.mjs ... --trace       evplay path: print "T <CLOCK_MONOTONIC ns>" per
//       frame written, to line frames up with SurfaceFlinger --latency
//
// No `uinput` tool (Android 8.1, e.g. the Nexus 5X): on a userdebug build the
// shell uid can write the real touchscreen node, so the same frames are played
// into it by evplay (tools/android/evplay.c, built once with the NDK into
// build/tools/ and pushed to /data/local/tmp).
//
// Device: ANDROID_SERIAL or -s SERIAL. Coordinates are screen pixels; the axis
// range comes from `wm size`.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, openSync, closeSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const EV_SYN = 0, EV_KEY = 1, EV_ABS = 3;
const BTN_TOUCH = 330;
const ABS_MT_SLOT = 47, ABS_MT_POSITION_X = 53, ABS_MT_POSITION_Y = 54, ABS_MT_TRACKING_ID = 57;
const INPUT_PROP_DIRECT = 1;
const FRAME_MS = 8;       // ~120 Hz, like a real panel
const SETUP_MS = 1200;    // InputReader needs the device added before the first frame
const REMOTE = '/data/local/tmp/berrry-touch.jsonl';
const ABS_MT_TOUCH_MAJOR = 48, ABS_MT_PRESSURE = 58;
const EVPLAY = '/data/local/tmp/berrry-evplay';
const HERE = new URL('.', import.meta.url).pathname;

function die(msg) {
  process.stderr.write('touch.mjs: ' + msg + '\n');
  process.exit(2);
}

function usage() {
  process.stderr.write(USAGE);
  process.exit(2);
}

var USAGE = `usage:
  touch.mjs [-s SERIAL] pinch CX CY FROM TO [--vertical] [--ms N] [--pause-ms N] [--hold-ms N] [--shot F] [--shot-at MS] [--dump]
  touch.mjs [-s SERIAL] drag X0 Y0 X1 Y1 [--ms N] [--still-ms N] [--ease-in] [--hold-ms N] [--shot F] [--shot-at MS] [--trace] [--dump]
  touch.mjs [-s SERIAL] two X0 Y0 X1 Y1 X2 Y2 [--ms N] [--hold-ms N] [--shot F] [--shot-at MS] [--dump]
  touch.mjs [-s SERIAL] tap X Y [--count N] [--gap-ms N] [--ms N] [--dump]
  touch.mjs [-s SERIAL] tap2 X0 Y0 X1 Y1 [--ms N] [--dump]
`;

function parseArgs(argv) {
  const a = { serial: process.env.ANDROID_SERIAL || null, holdMs: 0, vertical: false, dump: false,
              shot: null, shotAt: null, ms: null, count: 1, gapMs: 120, pauseMs: 0, pos: [],
              stillMs: 0, easeIn: false, trace: false };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    const next = () => (i + 1 < argv.length ? argv[++i] : die('missing value for ' + v));
    if (v === '-s') a.serial = next();
    else if (v === '--ms') a.ms = Number(next());
    else if (v === '--hold-ms') a.holdMs = Number(next());
    else if (v === '--count') a.count = Number(next());
    else if (v === '--pause-ms') a.pauseMs = Number(next());
    else if (v === '--gap-ms') a.gapMs = Number(next());
    else if (v === '--shot') a.shot = next();
    else if (v === '--shot-at') a.shotAt = Number(next());
    else if (v === '--vertical') a.vertical = true;
    else if (v === '--still-ms') a.stillMs = Number(next());
    else if (v === '--ease-in') a.easeIn = true;
    else if (v === '--trace') a.trace = true;
    else if (v === '--dump') a.dump = true;
    else if (v === '-h' || v === '--help') usage();
    else if (v.startsWith('--')) die('unknown option ' + v);
    else a.pos.push(v);
  }
  a.cmd = a.pos.shift();
  const nargs = { pinch: 4, drag: 4, two: 6, tap: 2, tap2: 4 }[a.cmd];
  if (!nargs || a.pos.length !== nargs) usage();
  const n = a.pos.map(Number);
  if (n.some(Number.isNaN)) die('coordinates must be numbers');
  if (a.cmd === 'pinch') [a.cx, a.cy, a.from, a.to] = n;
  else [a.x0, a.y0, a.x1, a.y1, a.x2, a.y2] = n;
  if (a.ms == null) a.ms = { pinch: 450, tap: 60, tap2: 80 }[a.cmd] || 300;
  return a;
}

function adb(serial, args, opts = {}) {
  return spawnSync('adb', (serial ? ['-s', serial] : []).concat(args), opts);
}

function screenSize(serial) {
  const out = adb(serial, ['shell', 'wm', 'size'], { encoding: 'utf8' }).stdout || '';
  let size = null;
  for (const line of out.split('\n')) {        // "Override size" wins over "Physical size"
    const m = /size:\s*(\d+)x(\d+)/.exec(line);
    if (m) size = [Number(m[1]), Number(m[2])];
  }
  if (!size) die('cannot read screen size: ' + out.trim());
  return size;
}

class Script {
  constructor(w, h) {
    this.lines = [];
    this.t = 0;
    this.down = new Set();
    const axis = (code, max) => ({ code, info: { value: 0, minimum: 0, maximum: max, fuzz: 0, flat: 0, resolution: 0 } });
    this.emit({
      id: 1, command: 'register', name: 'berrry-touch', vid: 0x18d1, pid: 0xbe77, bus: 'usb',
      configuration: [
        { type: 'UI_SET_EVBIT', data: [EV_KEY, EV_ABS] },
        { type: 'UI_SET_KEYBIT', data: [BTN_TOUCH] },
        { type: 'UI_SET_ABSBIT', data: [ABS_MT_SLOT, ABS_MT_POSITION_X, ABS_MT_POSITION_Y, ABS_MT_TRACKING_ID] },
        { type: 'UI_SET_PROPBIT', data: [INPUT_PROP_DIRECT] }],
      abs_info: [axis(ABS_MT_SLOT, 9), axis(ABS_MT_POSITION_X, w - 1),
                 axis(ABS_MT_POSITION_Y, h - 1), axis(ABS_MT_TRACKING_ID, 65535)]
    });
    this.delay(SETUP_MS);
    this.touchAt = this.t;
  }

  emit(obj) { this.lines.push(JSON.stringify(obj)); }

  delay(ms) {
    ms = Math.round(ms);
    if (ms > 0) {
      this.emit({ id: 1, command: 'delay', duration: ms });
      this.t += ms;
    }
  }

  // points: Map slot -> [x, y] for every finger down this frame; a slot
  // missing from it lifts.
  frame(points) {
    const ev = [];
    const slots = [...points.keys()].sort((a, b) => a - b);
    for (const slot of slots) {
      const [x, y] = points.get(slot);
      ev.push(EV_ABS, ABS_MT_SLOT, slot);
      if (!this.down.has(slot)) ev.push(EV_ABS, ABS_MT_TRACKING_ID, 100 + slot);
      ev.push(EV_ABS, ABS_MT_POSITION_X, Math.round(x), EV_ABS, ABS_MT_POSITION_Y, Math.round(y));
    }
    for (const slot of [...this.down].sort((a, b) => a - b))
      if (!points.has(slot)) ev.push(EV_ABS, ABS_MT_SLOT, slot, EV_ABS, ABS_MT_TRACKING_ID, -1);
    if (!this.down.size && points.size) ev.push(EV_KEY, BTN_TOUCH, 1);
    if (this.down.size && !points.size) ev.push(EV_KEY, BTN_TOUCH, 0);
    ev.push(EV_SYN, 0, 0);
    this.down = new Set(points.keys());
    this.emit({ id: 1, command: 'inject', events: ev });
  }

  // pointsAt(f) -> Map for f in 0..1, played over ms.
  path(pointsAt, ms) {
    const steps = Math.max(1, Math.floor(ms / FRAME_MS));
    this.frame(pointsAt(0));
    for (let i = 1; i <= steps; i++) {
      this.delay(ms / steps);
      this.frame(pointsAt(i / steps));
    }
  }
}

function build(a, w, h) {
  const s = new Script(w, h);
  if (a.cmd === 'tap' || a.cmd === 'tap2') {
    const pts = a.cmd === 'tap' ? new Map([[0, [a.x0, a.y0]]])
                                : new Map([[0, [a.x0, a.y0]], [1, [a.x1, a.y1]]]);
    for (let i = 0; i < Math.max(1, a.count); i++) {
      if (i) s.delay(a.gapMs);
      s.frame(pts);
      s.delay(a.ms);
      s.frame(new Map());
    }
    const movedAt = s.t;
    s.delay(300);
    return { script: s, movedAt };
  }
  const at = a.cmd === 'pinch'
    ? f => {
        const d = (a.from + (a.to - a.from) * f) / 2;
        return a.vertical
          ? new Map([[0, [a.cx, a.cy - d]], [1, [a.cx, a.cy + d]]])
          : new Map([[0, [a.cx - d, a.cy]], [1, [a.cx + d, a.cy]]]);
      }
    : f => {
        if (a.easeIn) f = f * f;
        return new Map([[0, [a.x0 + (a.x1 - a.x0) * f, a.y0 + (a.y1 - a.y0) * f]]]);
      };
  if (a.stillMs > 0 && a.cmd !== 'pinch') {
    s.frame(at(0));
    s.delay(a.stillMs);
  }
  if (a.cmd === 'pinch' && a.pauseMs > 0) {
    s.path(f => at(f / 2), a.ms / 2);
    s.delay(a.pauseMs);
    s.path(f => at(0.5 + f / 2), a.ms / 2);
  } else s.path(at, a.ms);
  if (a.cmd === 'two') {
    s.delay(100);
    s.frame(new Map([[0, [a.x1, a.y1]], [1, [a.x2, a.y2]]]));
  }
  const movedAt = s.t;
  s.delay(a.holdMs);
  s.frame(new Map());
  s.delay(300);           // let the UP drain before the device is removed
  return { script: s, movedAt };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// The device's own touchscreen node: the first with INPUT_PROP_DIRECT and MT X.
function touchNode(serial) {
  const out = adb(serial, ['shell', 'getevent', '-pl'], { encoding: 'utf8' }).stdout || '';
  let dev = null;
  for (const block of out.split(/^add device \d+: /m).slice(1)) {
    if (/ABS_MT_POSITION_X/.test(block) && /INPUT_PROP_DIRECT/.test(block)) { dev = block.split(/\s/)[0]; break; }
  }
  return dev;
}

function evplayBinary() {
  const out = join(HERE, '../../build/tools/evplay');
  try { if (statSync(out).mtimeMs >= statSync(join(HERE, 'evplay.c')).mtimeMs) return out; } catch (e) {}
  const sdk = process.env.ANDROID_HOME || join(process.env.HOME, 'Library/Android/sdk');
  const ndk = process.env.ANDROID_NDK_HOME || join(sdk, 'ndk/28.0.13004108');
  const cc = join(ndk, 'toolchains/llvm/prebuilt/darwin-x86_64/bin/aarch64-linux-android27-clang');
  mkdirSync(join(HERE, '../../build/tools'), { recursive: true });
  const r = spawnSync(cc, ['-O2', '-o', out, join(HERE, 'evplay.c')], { stdio: 'inherit' });
  if (r.status !== 0) die('cannot build evplay with ' + cc);
  return out;
}

// uinput JSONL -> evplay script for a real node: drop the register, add the
// pressure/size a panel reports with each new finger.
function evplayScript(lines) {
  // Lift anything an interrupted run left down first. The kernel drops an
  // event that repeats a value it holds, so on a clean node this is one empty
  // SYN; on a stuck one (BTN_TOUCH still 1, a slot still tracked) the next
  // gesture's BTN_TOUCH 1 was swallowed and the app never saw the finger.
  const out = [];
  for (let slot = 9; slot >= 0; slot--)
    out.push('e 3 ' + ABS_MT_SLOT + ' ' + slot, 'e 3 ' + ABS_MT_TRACKING_ID + ' -1');
  out.push('e 1 ' + BTN_TOUCH + ' 0', 'e 0 0 0');
  for (const l of lines) {
    const o = JSON.parse(l);
    if (o.command === 'delay') out.push('d ' + o.duration);
    if (o.command !== 'inject') continue;
    for (let i = 0; i < o.events.length; i += 3) {
      const [t, c, v] = o.events.slice(i, i + 3);
      out.push('e ' + t + ' ' + c + ' ' + v);
      if (t === EV_ABS && c === ABS_MT_TRACKING_ID && v >= 0)
        out.push('e 3 ' + ABS_MT_PRESSURE + ' 60', 'e 3 ' + ABS_MT_TOUCH_MAJOR + ' 6');
    }
  }
  return out.join('\n') + '\n';
}

let movedAtShift = 0;

async function main() {
  const a = parseArgs(process.argv.slice(2));
  const [w, h] = a.dump ? [1084, 2412] : screenSize(a.serial);
  const { script, movedAt } = build(a, w, h);
  let text = script.lines.join('\n') + '\n';
  if (a.dump) {
    process.stdout.write(text);
    return;
  }
  let remoteCmd = 'uinput - < ' + REMOTE;
  const hasUinput = (adb(a.serial, ['shell', 'command -v uinput'], { encoding: 'utf8' }).stdout || '').trim();
  if (!hasUinput) {
    const node = touchNode(a.serial);
    if (!node) die('no uinput tool and no writable touchscreen node on the device');
    const bin = evplayBinary();
    if (adb(a.serial, ['push', bin, EVPLAY], { stdio: ['ignore', 'ignore', 'inherit'] }).status !== 0) die('adb push evplay failed');
    adb(a.serial, ['shell', 'chmod 755 ' + EVPLAY]);
    // The uinput timeline starts with SETUP_MS of device registration; a real node needs none.
    script.lines = script.lines.filter(l => !l.includes('"register"'));
    script.lines.shift();
    script.touchAt = 0;
    movedAtShift = SETUP_MS;
    text = evplayScript(script.lines);
    remoteCmd = (a.trace ? 'EVPLAY_TRACE=1 ' : '') + EVPLAY + ' ' + node + ' < ' + REMOTE;
  }
  const dir = mkdtempSync(join(tmpdir(), 'berrry-touch-'));
  const local = join(dir, 'touch.jsonl');
  try {
    writeFileSync(local, text);
    const push = adb(a.serial, ['push', local, REMOTE], { stdio: ['ignore', 'ignore', 'inherit'] });
    if (push.status !== 0) die('adb push failed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const proc = spawn('adb', (a.serial ? ['-s', a.serial] : []).concat(['shell', remoteCmd]),
                     { stdio: 'inherit' });
  const done = new Promise(r => proc.on('exit', code => r(code == null ? 1 : code)));
  if (a.shot) {
    const at = script.touchAt + (a.shotAt != null ? a.shotAt
                                 : movedAt - movedAtShift - script.touchAt + Math.min(a.holdMs, 400) / 2);
    await sleep(at);
    const fd = openSync(a.shot, 'w');
    try {
      const cap = adb(a.serial, ['exec-out', 'screencap', '-p'], { stdio: ['ignore', fd, 'inherit'] });
      if (cap.status !== 0) die('screencap failed');
    } finally {
      closeSync(fd);
    }
  }
  process.exit(await done);
}

main();
