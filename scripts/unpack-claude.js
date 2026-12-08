#!/usr/bin/env node
// Unpack a Bun-compiled `claude` binary so agents/claude-node/launch.cjs can run
// it under plain node + bun-shim.js.
//
// Two layouts, detected automatically:
//   <= 2.1.2xx  one CJS bundle ("// @bun @bytecode @bun-cjs" wrapper) -> <out>/cli.js
//   2.1.28x+    ESM, code-split into ~2400 modules in Bun's standalone module
//               table                                                  -> <out>/bundle/
//
// Usage:
//   node scripts/unpack-claude.js <path-to-claude-binary> [<output-dir>]
//   (output defaults to agents/claude-node; launch.cjs picks bundle/ over cli.js)
//
// The bundle is written with its original '/$bunfs/root/' import paths;
// launch.cjs rewrites them to the real directory on first run.
const fs = require('fs');
const path = require('path');

const TRAILER = Buffer.from('\n---- Bun! ----\n');
const CJS_MARKER = '// @bun @bytecode @bun-cjs\n(function(exports, require, module, __filename, __dirname) {';

// Bun standalone layout (src/StandaloneModuleGraph.zig): the blob ends with a
// 32-byte Offsets struct and then the trailer.
//   Offsets = { byte_count u64, modules_ptr {off u32, len u32}, entry_point_id u32,
//               argv {off u32, len u32}, flags u32 }
//   modules_ptr -> array of 52-byte CompiledModuleGraphFile records:
//               6 x {off u32, len u32} (name, contents, sourcemap, bytecode,
//               module_info, bytecode_origin_path) + encoding, loader, format, side (u8 each)
// All offsets are relative to the blob start = trailer - byte_count - 32... the
// exact base varies by a few bytes between Bun versions, so it is probed.
function readModuleTable(buf) {
  const t = buf.lastIndexOf(TRAILER);
  if (t < 0) return null;
  const o = t - 32;
  const byteCount = Number(buf.readBigUInt64LE(o));
  const modOff = buf.readUInt32LE(o + 8), modLen = buf.readUInt32LE(o + 12);
  const entry = buf.readUInt32LE(o + 16);
  const flags = buf.readUInt32LE(o + 28);
  // Flags::HAS_COMPILED_PROGRAM (1 << 14, Bun 1.4.6+): built with `bun compile`
  // (= --compile --aot). The program is aarch64/x64 machine code in the .bun
  // section; module records keep only names (contents and bytecode are 0 bytes)
  // and there is no JS left to unpack. Claude Code 2.1.339+ ships this way.
  if (flags & (1 << 14)) {
    console.error('unpack-claude: this binary was built with Bun ahead-of-time compilation (`bun compile`,\n' +
      'Offsets.flags HAS_COMPILED_PROGRAM): the program is machine code, not JS. Nothing to unpack;\n' +
      'use Claude Code <= 2.1.337 (the last JS build).');
    process.exit(2);
  }
  if (modLen % 52 !== 0) throw new Error(`module table length ${modLen} is not a multiple of 52`);
  let base = -1;
  for (let k = -64; k <= 64; k++) {
    const s = t - byteCount + k;
    if (s < 0 || s + modOff + 8 > buf.length) continue;
    const no = buf.readUInt32LE(s + modOff), nl = buf.readUInt32LE(s + modOff + 4);
    if (nl > 0 && nl < 512 && buf.toString('latin1', s + no, s + no + 6) === '/$bunf') { base = s; break; }
  }
  if (base < 0) throw new Error('could not locate the standalone module table');
  const str = (p) => {
    const off = buf.readUInt32LE(p), len = buf.readUInt32LE(p + 4);
    return buf.subarray(base + off, base + off + len);
  };
  const mods = [];
  for (let i = 0; i < modLen / 52; i++) {
    const r = base + modOff + i * 52;
    mods.push({ name: str(r).toString('utf8'), contents: str(r + 8) });
  }
  return { mods, entry };
}

function findCjsBundle(buf) {
  // The marker appears several times (a cstring literal, the source, bytecode
  // copies); the source is the longest printable run starting with it.
  let best = { start: -1, end: -1 };
  for (let i = 0; ; ) {
    const hit = buf.indexOf(CJS_MARKER, i);
    if (hit < 0) break;
    let end = hit;
    while (end < buf.length) {
      const b = buf[end];
      if (!((b >= 32 && b < 127) || b === 9 || b === 10 || b === 13)) break;
      end++;
    }
    if (end - hit > best.end - best.start) best = { start: hit, end };
    i = hit + 1;
  }
  return best.start < 0 ? null : best;
}

const [, , src, outArg] = process.argv;
if (!src) {
  console.error('usage: node unpack-claude.js <path-to-claude-binary> [<output-dir>]');
  process.exit(1);
}
const out = outArg || path.join(__dirname, '..', 'vibe', 'claude-node');
fs.mkdirSync(out, { recursive: true });
const data = fs.readFileSync(src);

const table = readModuleTable(data);
const entryName = table && table.mods[table.entry] && table.mods[table.entry].name;
const entrySrc = entryName ? table.mods[table.entry].contents.toString('latin1', 0, 200) : '';

if (table && !entrySrc.includes('@bun-cjs')) {
  const dir = path.join(out, 'bundle');
  fs.rmSync(dir, { recursive: true, force: true });
  let n = 0, bytes = 0;
  for (const m of table.mods) {
    if (!m.name.startsWith('/$bunfs/root/')) continue;
    const rel = m.name.slice('/$bunfs/root/'.length);
    if (!rel || rel.includes('..')) continue;
    const dest = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, m.contents);
    n++; bytes += m.contents.length;
  }
  console.log(`esm bundle: ${n} modules, ${(bytes / 1048576).toFixed(1)} MB, entry ${entryName}`);
  console.log(`wrote: ${dir}`);
} else {
  const hit = findCjsBundle(data);
  if (!hit) throw new Error('no Bun module table and no CJS bundle marker: is this a Bun-compiled claude?');
  const cliPath = path.join(out, 'cli.js');
  fs.writeFileSync(cliPath, data.subarray(hit.start, hit.end));
  console.log(`cjs bundle: offset=${hit.start} size=${hit.end - hit.start}`);
  console.log(`wrote: ${cliPath}`);
}
console.log(`\nRun:  node -r ${path.join(out, 'bun-shim.js')} ${path.join(out, 'launch.cjs')} --version`);
