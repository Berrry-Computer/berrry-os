// _sound.js -- Lighthouse's two sounds: a foghorn (a new wave, a wreck) and a
// harbor chime (a boat docked), each rendered once by env.midi (engine/midi.c,
// TinySoundFont) into a short PCM buffer and handed to _tone's playOnce.
//
// Cost: one SoundFont load on the first sound, then ~1.4 s of 44.1 kHz mono
// per sound (62k frames: one midi.render call per note edge and one int16
// conversion loop). Nothing streams, nothing pumps.
//
// Degrades silently: no env.midi / midiSynth / audio / PCM output, or no
// SoundFont on disk (the same list synthwave uses) -> play() does nothing.

var Tone = require('_tone');

var SR = 44100;
var FONTS = ['synthwave/soundfont.sf2', 'wine/midi/GeneralUser-GS.sf2', 'midi/TimGM6mb.sf2'];
var S = { id: 0, out: null, tried: false, why: 'off' };

function findFont(env) {
  if (!env.fs || !env.fs.stat) return null;
  for (var i = 0; i < FONTS.length; i++) {
    var st = null;
    try { st = env.fs.stat(FONTS[i]); } catch (e) { st = null; }
    if (st && !st.isDir && st.size > 100000) return VIBE_DATA + '/' + FONTS[i];
  }
  return null;
}

function ready(env) {
  if (S.tried) return S.id > 0 && !!S.out;
  S.tried = true;
  if (!env.midi || typeof env.midi.load !== 'function') { S.why = 'no env.midi'; return false; }
  if (!hostSupports(env, 'midiSynth')) { S.why = 'no midiSynth'; return false; }
  if (!hostSupports(env, 'audio')) { S.why = 'no audio'; return false; }
  var out = Tone.stream({ sampleRate: SR, tag: 'lighthouse' });
  if (!out.available(env)) { S.why = 'no PCM output'; return false; }
  var path = findFont(env);
  if (!path) { S.why = 'no SoundFont'; return false; }
  var id = 0;
  try { id = env.midi.load(path) | 0; } catch (e) { id = 0; }
  if (id <= 0) { S.why = 'SoundFont failed'; return false; }
  S.id = id; S.out = out; S.why = 'ready';
  return true;
}

// notes: [ch, program, key, velocity, onSec, offSec]; secs: buffer length.
function render(env, notes, secs) {
  var frames = Math.round(SR * secs), buf = new Float32Array(frames);
  var m = env.midi, id = S.id, edges = [];
  m.reset(id);
  for (var i = 0; i < notes.length; i++) {
    var n = notes[i];
    m.send(id, 0xC0 | n[0], n[1], 0);
    m.send(id, 0xB0 | n[0], 7, 112);
    m.send(id, 0xB0 | n[0], 91, 70);
    edges.push([Math.round(n[4] * SR), 0x90 | n[0], n[2], n[3]]);
    edges.push([Math.round(n[5] * SR), 0x80 | n[0], n[2], 0]);
  }
  edges.sort(function (a, b) { return a[0] - b[0]; });
  var at = 0;
  for (var e = 0; e <= edges.length; e++) {
    var next = e < edges.length ? Math.min(frames, edges[e][0]) : frames;
    if (next > at) { m.render(id, buf, at, next - at); at = next; }
    if (e < edges.length) m.send(id, edges[e][1], edges[e][2], edges[e][3]);
  }
  var u8 = new Uint8Array(frames * 2), i16 = new Int16Array(u8.buffer);
  for (var k = 0; k < frames; k++) {
    var v = buf[k] * 0.85;
    i16[k] = v > 1 ? 32767 : v < -1 ? -32768 : Math.round(v * 32767);
  }
  return u8;
}

var SOUNDS = {
  // tuba + bassoon an octave apart, one long low blast
  horn: { secs: 1.6, notes: [[0, 58, 31, 120, 0, 1.15], [1, 70, 43, 96, 0.02, 1.1]] },
  // tubular bells, a falling fourth
  chime: { secs: 1.5, notes: [[2, 14, 81, 100, 0, 0.6], [2, 14, 76, 92, 0.22, 1.0]] }
};

module.exports = {
  play: function (env, name) {
    var s = SOUNDS[name];
    if (!s || !ready(env)) return false;
    try {
      S.out.playOnce(env, render(env, s.notes, s.secs), null, function (err) { S.why = 'output: ' + err; });
    } catch (e) { S.why = 'error: ' + e; return false; }
    return true;
  },
  status: function () { return S.why; },
  stop: function (env) { if (S.out) { try { S.out.stop(env); } catch (e) {} } }
};
