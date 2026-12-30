import { decode } from './arm64-decode.mjs';

const load = (i, dst, base, disp, index) => /^ldu?r$/.test(i?.mnemonic)
  && !i.writeback && i.ops[0].r === dst && i.ops[1].base?.r === base
  && (disp === undefined || i.ops[1].disp === disp)
  && i.ops[1].index?.r === index && !i.ops[1].amt;
const regs = (i, op, ...rs) => i?.mnemonic === op && i.ops.length === rs.length
  && rs.every((r, n) => i.ops[n].r === r);
const branch = (i, op, target) => i?.mnemonic === op && i.sem.br.target === target;
const addOffset = (i, d, s) => i?.mnemonic === 'add' && i.ops[0].r === d && i.ops[1].r === s && i.ops[2].t === 'imm'
  ? Number(i.ops[2].v) * 2 ** (i.ops[2].shift || 0) : NaN;
function branchTo(i, target) {
  const branch = decode(i.mnemonic === 'bl' ? 0x94000000 : 0x14000000, i.addr);
  branch.ops[0].v = target;
  branch.sem.br.target = target;
  return branch;
}

// AOTStubsClosures.cpp: the stub returns the closure number for a changed slim
// closure or a full closure of this instance. Other cells give noClosureNumber.
// The operand can be in any register, including in copies absent from the map.
function changedClosureRead(R, t) {
  if (R.img.formatVersion !== 5 || t < 0 || t + 84 > R.img.codeSize) return null;
  R.inlineChangedClosures ||= new Map();
  if (R.inlineChangedClosures.has(t)) return R.inlineChangedClosures.get(t);
  const at = (n) => decode(R.img.word(t + 4 * n), t + 4 * n);
  let r = null;
  const a = at(0);
  if (a.mnemonic === 'ldurb' && a.ops[0].r === 'w16' && a.ops[1].disp === R.desc.cell.typeByte) {
    const cell = a.ops[1].base.r, cmpType = (i, type) => i.mnemonic === 'cmp' && i.ops[0].r === 'w16' && i.ops[1].v === type;
    const miss = at(6), mask = at(16);
    if (cmpType(at(1), 99n) && branch(at(2), 'b.eq', t + 72) && at(3).word === a.word
      && cmpType(at(4), 38n) && branch(at(5), 'b.eq', t + 32)
      && miss.mnemonic === 'mov' && miss.ops[0].r === 'w0' && miss.ops[1].v === 0xffffffffn && at(7).mnemonic === 'ret'
      && load(at(8), 'w16', cell, 0) && load(at(9), 'x17', 'x26', -16) && regs(at(10), 'add', 'x16', 'x16', 'x17')
      && load(at(11), 'x16', 'x16', 48) && load(at(12), 'x17', 'x26', R.desc.instance.offset)
      && regs(at(13), 'cmp', 'x16', 'x17') && branch(at(14), 'b.ne', t + 24)
      && load(at(15), 'w0', cell, 36) && mask.mnemonic === 'and' && mask.ops[0].r === 'w0' && mask.ops[1].r === 'w0'
      && mask.ops[2].v === 0x3fffffn && at(17).mnemonic === 'ret'
      && load(at(18), 'x0', cell, 8) && load(at(19), 'w0', 'x0', -16) && at(20).mnemonic === 'ret') r = cell;
  }
  R.inlineChangedClosures.set(t, r);
  return r;
}

export function inlineStubReads(R, name, target) {
  if (/^NewSlimClosure(?:InFrame)?$/.test(name)) return R.slimCaptures(target);
  const n = /^NewSlimClosure(?:InFrame)?\.\w+\.n(\d+)(?:\.\w+)?$/.exec(name);
  if (n) return Array.from({ length: Number(n[1]) }, (_, k) => 'x' + (k + 2));
  if (R.img.formatVersion !== 5) return [];
  const m = /^NumberOfChangedClosure\((x\d+)\)$/.exec(name);
  const r = m?.[1] ?? (/^inline@/.test(name) ? changedClosureRead(R, target) : null);
  return r ? [r] : [];
}

export function inlineStubRule(R, name, { val, set, fail, target }) {
  if (R.img.formatVersion !== 5) return false;
  const m = /^NumberOfChangedClosure\((x\d+)\)$/.exec(name);
  const r = m?.[1] ?? (/^inline@/.test(name) ? changedClosureRead(R, target) : null);
  if (!r) return false;
  const v = val(r);
  if (v === null) fail('stub:NumberOfChangedClosure-operand');
  else set('x0', 'w', `($codeIdentity(${v}) === -1 ? -1 : $codeIdentity(${v}) & 0x3fffff)`);
  return true;
}

// AOT's parameter guard accepts a boxed string or undefined without changing
// representation. For a secondary entry with this shape, invoke the generic
// body on every input. The original guard and its fast body remain available to
// callers using the ordinary function entry.
function boxedGuardFallback(R, t) {
  if (!R.startSet.has(t - 16) || !R.startSet.has(t + 20)) return null;
  const at = (n) => decode(R.img.word(t + 4 * n), t + 4 * n);
  const [slow, undef, accept, reject, tag, imm, type, cmp, other] = Array.from({ length: 9 }, (_, n) => at(n - 4));
  const h = slow.sem.br?.target, r = tag.ops[0]?.r;
  if (slow.mnemonic !== 'b' || h === t - 16 || h === t + 20 || !R.startSet.has(h)
    || !regs(tag, 'tst', r, R.desc.registers.notCellMask) || !branch(imm, 'b.ne', t - 12)
    || undef.mnemonic !== 'cmp' || undef.ops[0].r !== r || undef.ops[1].v !== 10n
    || !branch(accept, 'b.eq', t + 20) || !branch(reject, 'b', t - 16)
    || type.mnemonic !== 'ldurb' || type.ops[1].base.r !== r || type.ops[1].disp !== R.desc.cell.typeByte
    || cmp.mnemonic !== 'cmp' || cmp.ops[0].r !== type.ops[0].r || cmp.ops[1].v !== BigInt(R.desc.cell.types.string)
    || !branch(other, 'b.ne', t - 16)) return null;
  return h;
}

// GlobalBinding is three words: a constant, a structure/lexical-epoch pair,
// and a location (absolute or butterfly-relative). The generated cache probe
// can always miss. Keep the existing runtime call and its control-flow edge.
function globalCacheMiss(R, ins, idx, k) {
  const hot = ins[k], check = ins[k + 1], value = hot.ops[0].r;
  if (check?.mnemonic !== 'cbz' || check.ops[0].r !== value || !value?.startsWith('x')) return null;
  const base = hot.ops[1].base?.r;
  if (!load(hot, value, base) || !base) return null;
  const row = addOffset(ins[k - 1], base, 'x26') + hot.ops[1].disp;
  if (!Number.isFinite(row)) return null;
  const cold = idx.get(check.sem.br.target);
  if (cold === undefined || cold + 13 >= ins.length) return null;
  const [global, structure, epoch, pack, high, low, filed, cmp, stale, location, butterfly, adjust, read, found, next] = ins.slice(cold, cold + 15);
  const g = global.ops[0]?.r, s = structure.ops[0]?.r, e = epoch.ops[0]?.r, record = high.ops[0]?.r, f = filed.ops[0]?.r;
  if (!g?.startsWith('x') || !s?.startsWith('w') || !e?.startsWith('w') || !record?.startsWith('x') || !f?.startsWith('x')) return null;
  const combined = 'x' + s.slice(1), epoch64 = 'x' + e.slice(1);
  const slow = stale.sem.br?.target, join = ins[k + 2]?.addr;
  if (!load(global, g, 'x26', R.desc.instance.offset) || !load(structure, s, g, 0) || !load(epoch, e, g)
    || !regs(pack, 'orr', combined, combined, epoch64) || pack.ops[2].shift !== 'lsl' || pack.ops[2].amt !== 32
    || addOffset(high, record, 'x26') + addOffset(low, record, record) !== row
    || !load(filed, f, record, 8) || !regs(cmp, 'cmp', combined, f) || stale.mnemonic !== 'b.ne'
    || !load(location, record, record, 16) || !load(butterfly, g, g, R.desc.cell.butterfly)
    || !regs(adjust, 'and', g, g, record) || adjust.ops[2].shift !== 'asr' || adjust.ops[2].amt !== 63
    || !load(read, value, record, 0, g) || !branch(found, 'cbnz', join) || found.ops[0].r !== value
    || (next?.addr !== slow && !branch(next, 'b', slow))) return null;
  let j = idx.get(slow);
  if (j === undefined || ins[j].mnemonic !== 'mov' || ins[j].ops[0].r !== 'x10' || ins[j].ops[1].t !== 'imm') return null;
  for (j++; ins[j]?.mnemonic === 'movk' && ins[j].ops[0].r === 'x10'; j++) { /* binding number */ }
  const call = ins[j++];
  if (call?.mnemonic !== 'bl' || !/^CallOperationPreservingRegisters.*->GetGlobal(?:Object)?Binding$/.test(R.stubName(call.sem.br.target))) return null;
  if (value !== 'x10' && !regs(ins[j++], 'mov', value, 'x10')) return null;
  if (ins[j]?.addr !== join && !branch(ins[j], 'b', join)) return null;
  return slow;
}

export function inlineIdioms(R, ins, idx) {
  if (R.img.formatVersion !== 5) return;
  for (let k = 1; k < ins.length; k++) {
    const i = ins[k];
    if (i.mnemonic === 'bl' && !R.startSet.has(i.sem.br.target)) {
      const slow = boxedGuardFallback(R, i.sem.br.target);
      if (slow !== null) ins[k] = branchTo(i, slow);
    } else if (i.mnemonic === 'ldr' || i.mnemonic === 'ldur') {
      const slow = globalCacheMiss(R, ins, idx, k);
      if (slow !== null) ins[k] = branchTo(i, slow);
    }
  }
}
