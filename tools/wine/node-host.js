#!/usr/bin/env node
// Run lib/_wine.js (the Berrry wine host core) under Node with a V8
// WebAssembly instance. This is the reference the native wasm2c build is
// compared against, and the V8 column of the benchmark in docs/berrry-wine.md.
//
//   node tools/wine/node-host.js --wasm build/wine/wa-unshared.wasm \
//        --exe /path/ski32.exe --seconds 5 --png out.png
//
// --png needs no npm package: a tiny stored-deflate PNG writer is inlined.
// --blocks N: run until the guest has executed N blocks instead of --seconds,
// without composing in between, and print the process CPU (the fixed-work
// counterpart of the runner's benchBlocks param, docs/berrry-wine.md).
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const args = process.argv.slice(2);
const arg = (k, d) => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : d; };
const has = k => args.includes('--' + k);

// The engine resolves bare '_wine*' names from os/lib (_wine.js itself
// requires _wine_ordinals and others): do the same before loading it.
{
  const Module = require('module');
  const libDir = path.join(__dirname, '../../os/lib');
  const origResolve = Module._resolveFilename;
  Module._resolveFilename = function (req, ...rest) {
    if (/^_wine/.test(req)) return path.join(libDir, req + '.js');
    return origResolve.call(this, req, ...rest);
  };
}
const Wine = require(path.join(__dirname, '../../os/lib/_wine.js'));

function writePng(file, w, h, rgba) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * w * 4, w * 4).copy(raw, y * (w * 4 + 1) + 1);
  }
  const crcTable = new Int32Array(256).map((_, n) => {
    let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c;
  });
  const crc = b => { let c = -1; for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; };
  const chunk = (t, d) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(d.length);
    const td = Buffer.concat([Buffer.from(t), d]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  fs.writeFileSync(file, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
}

const ring = [];
process.on('exit', () => { if (ring.length) console.log('[node-host] last imports:\n  ' + ring.join('\n  ')); });
async function main() {
  const wasmPath = arg('wasm', 'build/wine/wa-unshared.wasm');
  let exePath = arg('exe');
  const seconds = +arg('seconds', '5');
  const bytes = fs.readFileSync(wasmPath);
  const module = new WebAssembly.Module(bytes);
  const importNames = WebAssembly.Module.imports(module).filter(i => i.kind === 'function').map(i => i.name);
  const memImport = WebAssembly.Module.imports(module).find(i => i.kind === 'memory');
  const memory = new WebAssembly.Memory({ initial: 8192, maximum: 8192 });
  const exeDir = exePath ? path.dirname(exePath) : '.';
  // The emulator rasterises text from Win98 bitmap .FON strikes it opens as
  // C:\WINDOWS\FONTS\*.FON; wine-assembly ships them in fonts/.
  const fontDir = arg('fonts', path.join(__dirname, '../../build/wine/fonts'));
  // --app <id>: a catalog program as app.wine@full runs it (lib/_wine_apps.js
  // reader, the web's loadable-DLL rule and the app's DLLs), from the cache
  // tools/wine/fetch-apps.js fills (--data, default build/wine/data).
  let appReader = null, appOpts = {};
  if (arg('app')) {
    global.isNetError = () => true; global.netErrorText = () => '';
    const dataDir = path.resolve(arg('data', path.join(__dirname, '../../build/wine/data')));
    const fsEnv = { fs: {
      readBytes: p => { try { return new Uint8Array(fs.readFileSync(path.join(dataDir, p))); } catch (e) { return null; } },
      read: p => { try { return fs.readFileSync(path.join(dataDir, p), 'utf8'); } catch (e) { return null; } },
      stat: p => { try { const st = fs.statSync(path.join(dataDir, p)); return { size: st.size, isDir: st.isDirectory() }; } catch (e) { return null; } },
      readDirStat: p => { try { return fs.readdirSync(path.join(dataDir, p), { withFileTypes: true }).map(d => ({ name: d.name, isDir: d.isDirectory(), size: d.isDirectory() ? 0 : fs.statSync(path.join(dataDir, p, d.name)).size })); } catch (e) { return null; } },
    } };
    const libDir = path.join(__dirname, '../../os/lib');
    const WineApps = require(path.join(libDir, '_wine_apps.js'));
    const a = WineApps.app(arg('app'));
    if (!a || !a.files) throw new Error('no catalog program ' + arg('app'));
    appReader = WineApps.fileReader(fsEnv, a);
    appOpts = { loadable: WineApps.catalog.loadable, dlls: WineApps.dlls(a),
      exe: path.join(dataDir, WineApps.localOf(a, a.exe)) };
  }
  const w = Wine.create({
    importNames, loadable: appOpts.loadable, dlls: appOpts.dlls,
    verbose: has('verbose'), apiLog: has('api-log'),
    // --screen WxH: the guest desktop size the app would give it (820x1180 on an iPad)
    screenW: +(arg('screen', '640x480').split('x')[0]), screenH: +(arg('screen', '640x480').split('x')[1]),
    log: m => console.log(m),
    readFile: appReader || ((base) => {
      for (const dir of [exeDir, fontDir]) {
        if (!dir || !fs.existsSync(dir)) continue;
        const hit = fs.readdirSync(dir).find(f => f.toUpperCase() === base.toUpperCase());
        if (hit) return new Uint8Array(fs.readFileSync(path.join(dir, hit)));
      }
      return null;
    }),
    instantiate: imports => {
      const wrapped = {};
      for (const [k, f] of Object.entries(imports)) {
        wrapped[k] = has('trace') ? (...a) => {
          ring.push(k + '(' + a.map(v => typeof v === 'number' ? (v >>> 0).toString(16) : v).join(',') + ')');
          if (ring.length > 40) ring.shift();
          return f(...a);
        } : f;
      }
      const inst = new WebAssembly.Instance(module, { host: Object.assign({ memory }, wrapped) });
      return { exports: inst.exports, buffer: memory.buffer };
    },
  });
  void memImport;
  if (appOpts.exe) exePath = appOpts.exe;
  const exe = new Uint8Array(fs.readFileSync(exePath));
  w.loadExe(exe, path.basename(exePath).toUpperCase());
  const t0 = Date.now();
  const clicks = (arg('click', '') || '').split(';').filter(Boolean)
    .map(s => s.split(',').map((v, i) => i < 3 ? Number(v) : v));
  let frames = 0;
  const benchBlocks = +arg('blocks', '0');
  while ((benchBlocks ? w.stats.blocks < benchBlocks : Date.now() - t0 < seconds * 1000) && !w.exited && !w.fatal) {
    let idle = false;
    try { idle = w.run(16); } catch (err) {
      const e = w.exports, hx = v => '0x' + (v >>> 0).toString(16);
      console.log(`[node-host] fault ${err.message} eip=${hx(e.get_eip())} prev=${hx(e.get_dbg_prev_eip())} ` +
        `prev2=${hx(e.get_dbg_prev2_eip())} esp=${hx(e.get_esp())} eax=${hx(e.get_eax())} after ${Date.now() - t0}ms`);
      throw err;
    }
    const el = (Date.now() - t0) / 1000;
    // --click "t,x,y[,op];..." -- op d/m/u = pointer down/move/up, r = right
    // click, k = key (x = VK code, y = char), a = the same with Alt held,
    // s = WM_SYSCOMMAND x to the main window, default = a tap (down + up).
    while (clicks.length && clicks[0][0] <= el) {
      const [, x, y, op] = clicks.shift();
      if (op === 'd') w.pointerDown(x, y, 1);
      else if (op === 'm') w.pointerMove(x, y);
      else if (op === 'u') w.pointerUp(x, y, 1);
      else if (op === 'r') { w.pointerDown(x, y, 2); w.pointerUp(x, y, 2); }
      else if (op === 'k') { w.key(x, true, y); w.key(x, false, 0); }
      else if (op === 'a') { w.key(x, true, y, true); w.key(x, false, 0, true); }
      else if (op === 's') { const m = w.mainWindow(); if (m) w.sysCommand(m.hwnd, x); }
      else { w.pointerDown(x, y, 1); w.pointerUp(x, y, 1); }
    }
    if (benchBlocks) { if (idle) await new Promise(r => setImmediate(r)); continue; }
    w.compose(); frames++;
    if (idle) await new Promise(r => setTimeout(r, 4));
  }
  if (benchBlocks) {
    const cu = process.cpuUsage();
    console.log(`[node-host] bench blocks=${w.stats.blocks} wall-ms=${Date.now() - t0} guest-run-ms=${w.stats.ms} ` +
      `runs=${w.stats.runs} cpu-user-ms=${Math.round(cu.user / 1000)} cpu-sys-ms=${Math.round(cu.system / 1000)}`);
  }
  const f = w.compose();
  console.log(`[node-host] ${seconds}s: runs=${w.stats.runs} blocks=${w.stats.blocks} ` +
    `guest-ms=${w.stats.ms} frames=${frames} fatal=${w.fatal || '-'} exited=${w.exited}`);
  console.log('[node-host] stubs hit: ' + Object.keys(w.stubsHit).join(' '));
  console.log('[node-host] windows: ' + Object.values(w.windows).map(x =>
    `0x${(x.hwnd >>> 0).toString(16)}${x.child ? 'c' : ''}${x.visible ? 'v' : ''}${x.minimized ? 'm' : ''} ${x.x},${x.y} ${x.w}x${x.h} s=${x.surface.toString(16)}${x.ddSurface ? ' dd=' + x.ddSurface.toString(16) : ''}`).join(' | '));
  if (has('png')) { writePng(arg('png'), f.width, f.height, f.data); console.log('[node-host] wrote ' + arg('png')); }
}
main().catch(e => { console.error(e); process.exit(1); });
