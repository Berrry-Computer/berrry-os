#!/usr/bin/env node
// Cross-check arm64-decode.mjs against a reference disassembler.
//
//   node decode-check.mjs CORPUS.tsv [--addr 0x100000] [--show N]
//
// CORPUS.tsv: one instruction per line, "<word hex>\t<mnemonic>\t<operands>",
// as printed by the reference (Capstone, or llvm-objdump converted to that
// shape) for each word disassembled at --addr. Reports coverage (decoded vs
// .unknown), mismatches grouped by mnemonic, and the first N examples.
import { readFileSync } from 'node:fs';
import { decode, format } from './arm64-decode.mjs';

const args = process.argv.slice(2);
const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const base = Number(opt('--addr', '0x100000'));
const show = Number(opt('--show', 20));
const lines = readFileSync(args[0], 'utf8').split('\n').filter(Boolean);
let n = 0, unknown = 0, refUnknown = 0, bad = 0;
const badBy = new Map(), unkBy = new Map(), ex = [];
for (const ln of lines) {
  const [wh, rm, ro] = ln.split('\t');
  const ins = decode(parseInt(wh, 16), base);
  n++;
  const ref = rm === '?' ? '.unknown' : (ro ? rm + ' ' + ro : rm);
  const got = format(ins);
  if (rm === '?') refUnknown++;
  if (ins.mnemonic === '.unknown') { unknown++; unkBy.set(rm, (unkBy.get(rm) || 0) + 1); }
  if (got !== ref) {
    bad++;
    badBy.set(rm, (badBy.get(rm) || 0) + 1);
    if (ex.length < show) ex.push(`${wh}  ref: ${ref}\n          got: ${got}`);
  }
}
console.log(JSON.stringify({ words: n, decoded: n - unknown, unknown, ref_unknown: refUnknown, mismatches: bad,
  coverage_pct: +(100 * (n - unknown) / n).toFixed(4), unknown_by_ref_mnemonic: Object.fromEntries(unkBy),
  mismatches_by_mnemonic: Object.fromEntries(badBy) }, null, 1));
for (const e of ex) console.log(e);
process.exit(bad ? 1 : 0);
