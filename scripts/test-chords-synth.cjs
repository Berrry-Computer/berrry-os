// Pure synth checks: no device audio or persisted widget state.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const Tone = require('../os/lib/_tone.js');
const android = { jni: {}, pcm: {} };
assert.equal(Tone.stream().kind(android), 'pcm');
assert.equal(Tone.stream({ preferTrack: true }).kind(android), 'track');
assert.equal(Tone.stream({ preferTrack: true }).kind({ pcm: {} }), 'pcm');
assert.equal(Tone.stream({ preferTrack: true }).kind({ capabilities: { audio: false } }), null);
const ctx = { module: { exports: {} }, FONT: { body: 18, hero: 42, title: 22 },
  require(name) { assert.equal(name, '_tone'); return { stream() { return {}; } }; } };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, '../os/apps/media/chords@full/index.js'), 'utf8'), ctx);
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-7, `${a} != ${b}`);
const midi = v => 69 + 12 * Math.log2(v.freq / 440);
assert.deepEqual(Array.from(ctx.guitarVoices('E', 0), midi).map(Math.round), [40, 47, 52, 56, 59, 64]);
assert.deepEqual(Array.from(ctx.guitarVoices('C#7', 0), v => v.string), [1, 2, 3, 4]);
for (const p of ctx.PROGS) for (const chord of p.chords) {
  const pitches = ctx.chordNotes(chord, 0).map(n => ctx.NOTE_IDX[n]);
  const voices = ctx.guitarVoices(chord, 0);
  for (const v of voices) assert.ok(pitches.includes(Math.round(midi(v)) % 12), chord);
  ctx.guitarVoices(chord, 2).forEach((v, i) => near(v.freq / voices[i].freq, 2 ** (2 / 12)));
}
const blues = ctx.PROGS.find(p => p.name === 'Bluesy Jam');
assert.equal(ctx.playBeats(blues).reduce((a, b) => a + b, 0), 48);
const arp = ctx.synthMake(ctx.PROGS.find(p => p.name === 'Moody Anthem'), 0, 76, 0);
ctx.synthScheduleTo(arp, ctx.synthHeldFrames(arp, 0));
const arpMidi = arp.voices.map(v => Math.round(69 + 12 * Math.log2(v.step * ctx.SR / ctx.WT_SIZE / 440)));
assert.deepEqual(Array.from(arpMidi), [69, 76, 72, 76]);
// Down/up strokes follow physical strings and omit muted strings.
for (const dir of ['D', 'U']) {
  const syn = ctx.synthMake(ctx.PROGS[0], 0, 120, 0);
  ctx.synthAddStrum(syn, 0, 'D', 0, dir, false);
  assert.deepEqual(Array.from(syn.visualEvents, e => e.string), dir === 'D' ? [2, 3, 4, 5] : [5, 4, 3, 2]);
}
// Capture attacks without mixing PCM: check all grooves over three cycles,
// including tempos whose eighth-note lengths are fractional sample frames.
let attacks = [];
for (const fn of ['synthAddStrum', 'synthAddBass', 'synthAddArp', 'synthAddRiff']) {
  const original = ctx[fn];
  ctx[fn] = (...args) => { attacks.push({ at: args[1], chord: args[2] }); return original(...args); };
}
for (const p of ctx.PROGS) for (const bpm of [40, 76, 90, 104, 212, 240]) {
  attacks = [];
  const syn = ctx.synthMake(p, 0, bpm, 0);
  const end = ctx.synthCycleFrames(syn) * 3;
  ctx.synthScheduleTo(syn, end);
  const expected = [];
  let start = 0;
  for (let cycle = 0; cycle < 3; cycle++) p.chords.forEach((chord, i) => {
    const beats = (ctx.playBeats(p) || [])[i] || 4;
    for (let slot = 0; slot < beats * 2; slot++) {
      if (!'- '.includes(p.pattern[slot % p.pattern.length])) {
        const swing = (p.style || {}).swing || 1;
        const offset = (Math.floor(slot / 2) + (slot % 2 ? swing / 2 : 0)) * syn.beatFrames;
        expected.push({ at: Math.round(start + offset), chord });
      }
    }
    start += Math.round(beats * syn.beatFrames);
  });
  assert.deepEqual(attacks, expected, `${p.name} at ${bpm} BPM`);
}
attacks = [];
const pcm = ctx.renderChord('E', 0, 120, 'D-------', {}, 4);
assert.equal(attacks.length, 1, 'one-shot must not restart during its release tail');
assert.ok(pcm.some(b => b !== 0), 'non-silent PCM');
assert.ok(pcm.slice(-100).every(b => b === 0), 'tail ends silently');
console.log('PASS: guitar pitches/capo, string order, arpeggio, 12-bar blues, all groove timings, one-shot tail');
