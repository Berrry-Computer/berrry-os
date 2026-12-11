#!/usr/bin/env node
// Extract the files a Bun standalone executable embeds (its /$bunfs/root/ tree: assets imported with
// `with { type: "file" }`, and in a JS build the modules themselves), so raised code can read them:
// raise.mjs's prelude maps /$bunfs/ paths given to node:fs / node:fs/promises onto this directory when
// BUNAOT_BUNFS (or globalThis.__bunAotBunfs) names it.
//
//   node tools/bun-aot/bunfs.mjs <binary> <outdir>      writes <outdir>/root/..., <outdir>/names.json
//
// names.json = every record's name in table order and its content length (a `bun compile` (--aot) build keeps
// module records with names only: their code is the compiled program). Layout as scripts/unpack-claude.js:
// src/StandaloneModuleGraph.zig, a 32-byte Offsets struct before the "\n---- Bun! ----\n" trailer, 52-byte
// CompiledModuleGraphFile records ({off u32, len u32} x 6: name, contents, sourcemap, bytecode, module_info,
// bytecode_origin_path; then 4 bytes), offsets from a blob start probed near trailer - byte_count.
// The output of a third-party binary is that binary's content: keep it where its other derived files live.
import fs from 'fs';
import path from 'path';

const TRAILER = Buffer.from('\n---- Bun! ----\n');

export function moduleTable(buf) {
  const t = buf.lastIndexOf(TRAILER);
  if (t < 0) return null;
  const o = t - 32;
  const byteCount = Number(buf.readBigUInt64LE(o));
  const modOff = buf.readUInt32LE(o + 8), modLen = buf.readUInt32LE(o + 12), entry = buf.readUInt32LE(o + 16), flags = buf.readUInt32LE(o + 28);
  if (modLen % 52 !== 0) return null;
  let base = -1;
  for (let k = -64; k <= 64 && base < 0; k++) {
    const s = t - byteCount + k;
    if (s < 0 || s + modOff + 8 > buf.length) continue;
    const no = buf.readUInt32LE(s + modOff), nl = buf.readUInt32LE(s + modOff + 4);
    if (nl > 0 && nl < 4096 && buf.toString('latin1', s + no, s + no + 6) === '/$bunf') base = s;
  }
  if (base < 0) return null;
  const sub = (p) => { const off = buf.readUInt32LE(p), len = buf.readUInt32LE(p + 4); return buf.subarray(base + off, base + off + len); };
  const files = [];
  for (let i = 0; i < modLen / 52; i++) { const r = base + modOff + i * 52; files.push({ name: sub(r).toString('utf8'), contents: sub(r + 8) }); }
  return { files, entry, flags };
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1].endsWith('bunfs.mjs')) {
  const [, , bin, out] = process.argv;
  if (!bin || !out) { console.error('usage: node bunfs.mjs <binary> <outdir>'); process.exit(1); }
  const tab = moduleTable(fs.readFileSync(bin));
  if (!tab) { console.error('bunfs: no Bun standalone module table'); process.exit(2); }
  let n = 0, bytes = 0;
  for (const f of tab.files) {
    if (!f.name.startsWith('/$bunfs/') || !f.contents.length) continue;
    const rel = f.name.slice('/$bunfs/'.length);
    if (!rel || rel.split('/').includes('..')) continue;
    const dest = path.join(out, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, f.contents);
    n++; bytes += f.contents.length;
  }
  fs.writeFileSync(path.join(out, 'names.json'), JSON.stringify({ entry: tab.entry, flags: tab.flags, files: tab.files.map((f) => [f.name, f.contents.length]) }));
  console.log(`bunfs: ${tab.files.length} records, ${n} files with contents (${(bytes / 1048576).toFixed(1)} MB) -> ${out}`);
}
