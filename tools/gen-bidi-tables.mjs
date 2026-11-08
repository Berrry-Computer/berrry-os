#!/usr/bin/env node
// Generate engine/bidi_tables.h from the Unicode Character Database.
//
//     node tools/gen-bidi-tables.mjs <ucd-dir> > engine/bidi_tables.h
//
// <ucd-dir> holds DerivedBidiClass.txt (from ucd/extracted/), BidiBrackets.txt
// and UnicodeData.txt of one Unicode version, e.g. from
// https://www.unicode.org/Public/17.0.0/ucd/. The data files are not kept in
// the repo; only this script and its output are.
//
// Output:
//   - Bidi_Class for every code point as a three-stage table of bytes, with the @missing
//     defaults of DerivedBidiClass.txt applied to unassigned code points.
//   - Bidi_Paired_Bracket(_Type) as a sorted array for a binary search; each
//     entry carries a key that is equal for an opener and its closer, folded
//     through canonical singleton decompositions (U+2329 ~ U+3008), as BD16
//     asks.
import fs from 'node:fs';

const CLASSES = ['L', 'R', 'AL', 'EN', 'ES', 'ET', 'AN', 'CS', 'NSM', 'BN', 'B', 'S',
  'WS', 'ON', 'LRE', 'LRO', 'RLE', 'RLO', 'PDF', 'LRI', 'RLI', 'FSI', 'PDI'];
const LONG = {
  Left_To_Right: 'L', Right_To_Left: 'R', Arabic_Letter: 'AL',
  European_Number: 'EN', European_Separator: 'ES',
  European_Terminator: 'ET', Arabic_Number: 'AN',
  Common_Separator: 'CS', Nonspacing_Mark: 'NSM',
  Boundary_Neutral: 'BN', Paragraph_Separator: 'B',
  Segment_Separator: 'S', White_Space: 'WS', Other_Neutral: 'ON',
  Left_To_Right_Embedding: 'LRE', Left_To_Right_Override: 'LRO',
  Right_To_Left_Embedding: 'RLE', Right_To_Left_Override: 'RLO',
  Pop_Directional_Format: 'PDF', Left_To_Right_Isolate: 'LRI',
  Right_To_Left_Isolate: 'RLI', First_Strong_Isolate: 'FSI',
  Pop_Directional_Isolate: 'PDI',
};
const NCP = 0x110000;

function die(msg) {
  process.stderr.write(msg + '\n');
  process.exit(1);
}

function classIndex(name) {
  const v = CLASSES.indexOf(name);
  if (v < 0) die(`unknown Bidi_Class ${name}`);
  return v;
}

function rng(s) {
  const [a, b] = s.trim().split('..');
  return [parseInt(a, 16), parseInt(b || a, 16)];
}

const lines = (file) => fs.readFileSync(file, 'utf8').split(/\r?\n/);
const stripComment = (ln) => ln.split('#', 1)[0].trim();

function main(ucd) {
  const cls = new Uint8Array(NCP);
  const derived = lines(ucd + '/DerivedBidiClass.txt');
  let version = null;
  for (const ln of derived) {
    let m = /^# DerivedBidiClass-(\d+\.\d+\.\d+)\.txt/.exec(ln);
    if (m) version = m[1];
    m = /^# @missing: ([0-9A-F.]+); (\w+)/.exec(ln);
    if (m) {
      const [a, b] = rng(m[1]);
      cls.fill(classIndex(LONG[m[2]]), a, b + 1);
    }
  }
  for (let ln of derived) {
    ln = stripComment(ln);
    if (!ln) continue;
    const [r, v] = ln.split(';').map((x) => x.trim());
    const [a, b] = rng(r);
    cls.fill(classIndex(v), a, b + 1);
  }
  if (!version) die('no version line in DerivedBidiClass.txt');

  // Three-stage table: stage3 holds deduplicated blocks of 1 << lo classes,
  // stage2 deduplicated runs of 1 << mid block numbers, stage1 one run per
  // 1 << (lo + mid) code points. Pick the split with the fewest bytes.
  // Maps keep insertion order, so a block's value is also its output index.
  const dedup = (map, arr) => {
    const k = arr.join(',');
    let i = map.get(k);
    if (i === undefined) { i = map.size; map.set(k, i); }
    return i;
  };
  let best = null;
  for (let lo = 3; lo < 8; lo++) {
    const b3 = new Map(), i2 = [];
    for (let i = 0; i < NCP; i += 1 << lo) i2.push(dedup(b3, cls.subarray(i, i + (1 << lo))));
    if (b3.size > 256) continue;
    for (let mid = 2; mid < 9; mid++) {
      const b2 = new Map(), i1 = [];
      for (let i = 0; i < i2.length; i += 1 << mid) i1.push(dedup(b2, i2.slice(i, i + (1 << mid))));
      if (b2.size > 256) continue;
      const size = i1.length + b2.size * (1 << mid) + b3.size * (1 << lo);
      if (best === null || size < best.size) best = { size, lo, mid, i1, b2, b3 };
    }
  }
  const { size, lo, mid, i1, b2, b3 } = best;

  // Canonical singleton decompositions, for bracket equivalence.
  const canon = new Map();
  for (const ln of lines(ucd + '/UnicodeData.txt')) {
    if (!ln) continue;
    const p = ln.split(';');
    const d = p[5];
    if (d && !d.startsWith('<') && !d.includes(' ')) canon.set(parseInt(p[0], 16), parseInt(d, 16));
  }
  const brackets = [];
  for (let ln of lines(ucd + '/BidiBrackets.txt')) {
    ln = stripComment(ln);
    if (!ln) continue;
    let [c, pair, t] = ln.split(';').map((x) => x.trim());
    c = parseInt(c, 16);
    pair = parseInt(pair, 16);
    // opener: key = canonical closer; closer: key = canonical self
    const key = t === 'o' ? (canon.get(pair) ?? pair) : (canon.get(c) ?? c);
    brackets.push([c, key, t === 'o' ? 1 : 2]);
  }
  brackets.sort((x, y) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2]);
  if (brackets.some(([c, k]) => c > 0xFFFF || k > 0xFFFF)) die('bracket outside the BMP: widen bidi_brackets');

  const out = [];
  const w = (s) => out.push(s);
  const hex4 = (n) => n.toString(16).toUpperCase().padStart(4, '0');
  w('/* engine/bidi_tables.h -- generated by tools/gen-bidi-tables.mjs from the');
  w(` * Unicode ${version} data files (DerivedBidiClass.txt, BidiBrackets.txt,`);
  w(' * UnicodeData.txt; Unicode License v3, see NOTICE.md). Do not edit. */');
  w(`#define BIDI_UNICODE_VERSION "${version}"`);
  w(`#define BIDI_SHIFT_LO ${lo}`);
  w(`#define BIDI_SHIFT_MID ${mid}`);
  w(`/* ${size} bytes of class data: ${i1.length} + ${b2.size} x ${1 << mid} + ${b3.size} x ${1 << lo} */`);
  for (const [name, rows] of [['bidi_stage1', [i1]],
    ['bidi_stage2', [...b2.keys()].map((k) => k.split(','))],
    ['bidi_stage3', [...b3.keys()].map((k) => k.split(','))]]) {
    const total = rows.reduce((n, r) => n + r.length, 0);
    w(`static const uint8_t ${name}[${total}] = {`);
    for (const r of rows) {
      for (let i = 0; i < r.length; i += 32) w('    ' + r.slice(i, i + 32).join(',') + ',');
    }
    w('};');
  }
  w('/* Paired brackets: code point, match key, 1 = open / 2 = close. */');
  w(`static const struct { uint16_t cp, key; uint8_t type; } bidi_brackets[${brackets.length}] = {`);
  for (const [c, k, t] of brackets) w(`    {0x${hex4(c)}, 0x${hex4(k)}, ${t}},`);
  w('};');
  process.stdout.write(out.join('\n') + '\n');
}

if (process.argv.length !== 3) {
  die('usage: node tools/gen-bidi-tables.mjs <ucd-dir> > engine/bidi_tables.h');
}
main(process.argv[2]);
