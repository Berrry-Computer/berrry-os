// gps-ir-es.cjs -- GLSL ES 3.00 compile + link check for the device profile.
//
// gps-ir-test --es-out DIR writes our profile-0 (GLSL ES 3.00) program for
// every accepted case as DIR/<id>.vs + DIR/<id>.fs. There is no
// glslangValidator on the Mac, so this compiles them with a real ES 3.00
// front end instead: WebGL2 in headless Chrome (puppeteer, taken from an
// upstream wine-assembly checkout's node_modules; ANGLE validates ES 3.00
// strictly before translating).
//
//   node tools/wine/gps-ir-es.cjs --upstream build/wa-src-ir DIR
//
// Prints compiled/linked counts and every failure's info log; exit 1 on any.
'use strict';
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
let upstream = null, dir = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--upstream') upstream = args[++i];
  else dir = args[i];
}
if (!upstream || !dir) { console.error('usage: gps-ir-es.cjs --upstream WA_CHECKOUT DIR'); process.exit(2); }
const puppeteer = require(path.resolve(upstream, 'node_modules/puppeteer'));

const ids = fs.readdirSync(dir).filter((f) => f.endsWith('.fs')).map((f) => f.slice(0, -3)).sort();
const progs = ids.map((id) => ({ id, vs: fs.readFileSync(path.join(dir, id + '.vs'), 'utf8'), fs: fs.readFileSync(path.join(dir, id + '.fs'), 'utf8') }));

(async () => {
  // CHROME=<binary> overrides; otherwise puppeteer's own (or any cached) build
  let executablePath = process.env.CHROME;
  if (!executablePath) {
    const cache = path.join(require('os').homedir(), '.cache/puppeteer/chrome');
    try {
      for (const d of fs.readdirSync(cache).sort().reverse()) {
        const cand = path.join(cache, d, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
        if (fs.existsSync(cand)) { executablePath = cand; break; }
      }
    } catch (_) {}
  }
  const browser = await puppeteer.launch({ headless: true, executablePath, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const page = await browser.newPage();
  await page.setContent('<canvas id=c width=8 height=8></canvas>');
  const out = { vs: 0, fs: 0, link: 0, fail: [] };
  const CHUNK = 100;
  for (let i = 0; i < progs.length; i += CHUNK) {
    const r = await page.evaluate((list) => {
      const gl = document.getElementById('c').getContext('webgl2');
      if (!gl) return { error: 'no webgl2' };
      const res = [];
      for (const p of list) {
        const one = { id: p.id, vs: false, fs: false, link: false, log: '' };
        const mk = (type, src) => {
          const s = gl.createShader(type);
          gl.shaderSource(s, src);
          gl.compileShader(s);
          if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) { one.log += (type === gl.VERTEX_SHADER ? 'VS: ' : 'FS: ') + gl.getShaderInfoLog(s); gl.deleteShader(s); return null; }
          return s;
        };
        const v = mk(gl.VERTEX_SHADER, p.vs), f = mk(gl.FRAGMENT_SHADER, p.fs);
        one.vs = !!v; one.fs = !!f;
        if (v && f) {
          const pr = gl.createProgram();
          gl.attachShader(pr, v); gl.attachShader(pr, f);
          gl.linkProgram(pr);
          one.link = !!gl.getProgramParameter(pr, gl.LINK_STATUS);
          if (!one.link) one.log += 'LINK: ' + gl.getProgramInfoLog(pr);
          gl.deleteProgram(pr);
        }
        if (v) gl.deleteShader(v);
        if (f) gl.deleteShader(f);
        res.push(one);
      }
      return { res, renderer: gl.getParameter(gl.VERSION) + ' / ' + gl.getParameter(gl.SHADING_LANGUAGE_VERSION) };
    }, progs.slice(i, i + CHUNK));
    if (r.error) { console.error(r.error); process.exit(2); }
    if (i === 0) console.log(r.renderer);
    for (const one of r.res) {
      out.vs += one.vs; out.fs += one.fs; out.link += one.link;
      if (!one.link) out.fail.push(one);
    }
  }
  await browser.close();
  for (const f of out.fail) console.log(`${f.id}: ${f.log.trim()}`);
  console.log(`programs ${progs.length}: vertex compiled ${out.vs}, fragment compiled ${out.fs}, linked ${out.link}, failed ${out.fail.length}`);
  process.exit(out.fail.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
