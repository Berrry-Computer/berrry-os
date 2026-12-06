// Boot build/baremetal/disk.img in js-dos's WebAssembly DOSBox-X under Node
// (no browser, no window); run by tools/baremetal/run-jsdos.sh.
//
//   node jsdos-run.cjs EMULATORS_DIST DISK.IMG SECONDS OUT_PREFIX MEM_MB
//
// Writes OUT_PREFIX-<sec>.png every 30 s and OUT_PREFIX.png at the end
// (raw RGB frames, converted by `magick`). Guest RAM above 256 MB traps
// (RuntimeError: unreachable) in the 8.5.3 build.
const fs = require('fs');
const { execFileSync } = require('child_process');
const [dist, img, secs, out, mem] = process.argv.slice(2);
// emulators.js is a browser bundle: it wants window and its listeners.
globalThis.window = globalThis;
globalThis.addEventListener = globalThis.addEventListener || (() => {});
globalThis.removeEventListener = globalThis.removeEventListener || (() => {});
require(dist + '/emulators.js');
const emu = globalThis.emulators;
emu.pathPrefix = dist + '/';
// Same machine as run-dosbox.sh, minus what the wasm build lacks: no dynamic
// core, no NE2000/slirp, no Bochs port E9 log (so no --fbdump).
const conf = `[sdl]
output=surface
[dosbox]
machine=svga_s3
memsize=${mem}
fastbioslogo=true
startbanner=false
[cpu]
core=normal
cputype=pentium_iii
cycles=max
[video]
vmemsize=8
[autoexec]
imgmount 2 disk.img -t hdd -fs none
boot c:
`;
const t0 = Date.now();
const ms = () => Date.now() - t0;
let w = 0, h = 0, last = null, frames = 0;
function save(file) {
  if (!last) return;
  const fmt = last.length === w * h * 4 ? 'rgba' : 'rgb';
  execFileSync('magick', ['-size', `${w}x${h}`, '-depth', '8', `${fmt}:-`, file], { input: last });
  console.log(`[${ms()}] ${file} (${frames} frames)`);
}
emu.dosboxXNode([{ dosboxConf: conf, jsdosConf: { version: '8' } },
                 { path: 'disk.img', contents: new Uint8Array(fs.readFileSync(img)) }])
  .then((ci) => {
    const ev = ci.events();
    ev.onStdout((m) => { if (m.trim()) console.log(`[${ms()}] ${m.trim()}`); });
    ev.onFrameSize((W, H) => { w = W; h = H; console.log(`[${ms()}] frame ${W}x${H}`); });
    ev.onFrame((rgb, rgba) => { frames++; last = rgba || rgb; });
    setInterval(() => save(`${out}-${Math.round(ms() / 1000)}.png`), 30000);
    setTimeout(() => { save(`${out}.png`); process.exit(0); }, secs * 1000);
  })
  .catch((e) => { console.error('js-dos start failed:', e); process.exit(1); });
