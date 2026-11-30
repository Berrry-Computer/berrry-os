// _music.js -- Synthwave Racer's soundtrack: a four-bar loop played by
// env.midi (engine/midi.c, TinySoundFont) into the host PCM stream (_tone.js,
// env.pcm). env.midi has no clock of its own (docs/berrry-wine.md, "The MIDI
// synth"): this file is the sequencer. Each pump() renders from what has been
// mixed up to what the output has played plus LEAD, sending every 16th note's
// messages at its exact output frame, so timing is sample accurate however
// irregular the pumps are. The game pumps once per sim step (60-170 ms apart),
// which LEAD covers with room to spare.
//
// The engine is one held low saw on channel 3 whose pitch bend follows the
// race speed (RPN bend range +-12 semitones).
//
// Degrades silently: no env.midi, no 'pcm' output (Kindle, the host runner),
// or no SoundFont on disk -> status() says why and nothing plays. The game
// never waits on any of this.

var Tone = require('_tone');

var SR = 44100, BPM = 112;
var STEP = SR * 60 / BPM / 4;          // frames per 16th note
var LEAD = Math.round(SR * 0.36);      // mix this far past the play head
var MAXF = SR;                          // one pump renders at most 1 s
// The SoundFonts other parts of Berrry fetch; the first one on disk wins.
var FONTS = ['synthwave/soundfont.sf2', 'wine/midi/GeneralUser-GS.sf2', 'midi/TimGM6mb.sf2'];

// A minor, i - VI - III - VII: Am F C G.
var CHORDS = [[57, 60, 64], [53, 57, 60], [55, 60, 64], [55, 59, 62]];
var ROOTS = [33, 29, 36, 31];
var ENGINE_NOTE = 33;

var M = {
  id: 0, out: null, on: false, why: 'off', sf: '',
  written: 0, step: 0, held: [], pad: [], speed: 6, buf: null
};

function findFont(env) {
  if (env.params && env.params.soundfont) return String(env.params.soundfont);
  if (!env.fs || !env.fs.stat) return null;
  for (var i = 0; i < FONTS.length; i++) {
    var st = null;
    try { st = env.fs.stat(FONTS[i]); } catch (e) { st = null; }
    if (st && !st.isDir && st.size > 100000) return VIBE_DATA + '/' + FONTS[i];
  }
  return null;
}

// Why there is no music, or null when there can be. Cheap: no file I/O
// once a synth is loaded.
function blocker(env) {
  if (!env.midi || typeof env.midi.load !== 'function') return 'no env.midi';
  if (!hostSupports(env, 'midiSynth')) return 'no midiSynth';
  if (!hostSupports(env, 'audio')) return 'no audio';
  if (!env.pcm) return 'no PCM output';
  if (!M.id && !findFont(env)) return 'no SoundFont';
  return null;
}

// The env of the call in progress (send() runs only inside start/pump/crash).
var _env = null;
function send(st, d1, d2) { if (M.id && _env) _env.midi.send(M.id, st, d1 || 0, d2 || 0); }

function setup() {
  var prog = [[0, 38, 104], [1, 89, 72], [2, 81, 52], [3, 81, 50]];
  for (var i = 0; i < prog.length; i++) {
    send(0xC0 | prog[i][0], prog[i][1]);
    send(0xB0 | prog[i][0], 7, prog[i][2]);
  }
  send(0xB1, 91, 90);                   // reverb on the pad
  send(0xB2, 91, 60);
  send(0xB9, 7, 100);
  // channel 3: pitch bend range 12 semitones (RPN 0), then RPN null
  send(0xB3, 101, 0); send(0xB3, 100, 0); send(0xB3, 6, 12); send(0xB3, 38, 0);
  send(0xB3, 101, 127); send(0xB3, 100, 127);
}

function bendFor(speed) {
  var semis = Math.max(-12, Math.min(12, (speed - 6) * 1.4 - 4));
  return Math.max(0, Math.min(16383, Math.round(8192 + semis / 12 * 8191)));
}

// Every message of 16th note n.
function events(n) {
  var s16 = n % 16, bar = Math.floor(n / 16) % 4, ch = CHORDS[bar];
  for (var i = 0; i < M.held.length; i++) send(0x80 | M.held[i][0], M.held[i][1], 0);
  M.held = [];
  function on(c, note, vel) { send(0x90 | c, note, vel); M.held.push([c, note]); }
  if (s16 === 0) {
    for (var p = 0; p < M.pad.length; p++) send(0x81, M.pad[p], 0);
    M.pad = ch.slice();
    for (var q = 0; q < ch.length; q++) send(0x91, ch[q], 62);
  }
  if (s16 % 2 === 0) on(0, ROOTS[bar] + (s16 % 4 === 2 ? 12 : 0), 100);
  on(2, ch[s16 % 3] + (s16 >= 8 ? 24 : 12), 58 + (s16 % 4 === 0 ? 16 : 0));
  if (s16 % 4 === 0) on(9, 36, 112);
  if (s16 === 4 || s16 === 12) on(9, 38, 100);
  if (s16 % 2 === 1) on(9, 42, 58);
  var b = bendFor(M.speed);
  send(0xE3, b & 127, b >> 7);
}

function played(env) {
  var st = M.out ? M.out.status(env) : null;
  return st && st.frames != null ? +st.frames : M.written;
}

function mixTo(env, target, tail) {
  var start = M.written, total = Math.min(MAXF, Math.max(0, Math.round(target - start)));
  if (total <= 0) return;
  if (!M.buf) M.buf = new Float32Array(MAXF);
  var buf = M.buf, off = 0;
  for (var z = 0; z < total; z++) buf[z] = 0;
  while (off < total) {
    var at = M.written + off, next = Math.round(M.step * STEP);
    if (!tail && next <= at) { events(M.step); M.step++; continue; }
    var n = tail ? total - off : Math.min(total - off, next - at);
    if (n <= 0) { M.step++; continue; }
    env.midi.render(M.id, buf, off, n);
    off += n;
  }
  M.written += total;
  var u8 = new Uint8Array(total * 2), i16 = new Int16Array(u8.buffer);
  for (var i = 0; i < total; i++) {
    var v = buf[i] * 0.9;
    i16[i] = v > 1 ? 32767 : v < -1 ? -32768 : Math.round(v * 32767);
  }
  M.out.write(env, u8, null, { fail: function (e) { M.on = false; M.why = 'output: ' + e; } });
}

module.exports = {
  // Begin playing at the given race speed. Returns true when music runs.
  start: function (env, speed) {
    _env = env;
    if (M.on) return true;
    var why = blocker(env);
    if (why) { M.why = why; return false; }
    if (!M.id) {
      var path = findFont(env), id = 0;
      try { id = env.midi.load(path) | 0; } catch (e) { id = 0; }
      if (id <= 0) { M.why = 'SoundFont failed: ' + ((env.midi.error && env.midi.error()) || path); return false; }
      M.id = id; M.sf = path.replace(/^.*\//, '');
    }
    if (!M.out) M.out = Tone.stream({ sampleRate: SR, tag: 'synthwave' });
    if (M.out.kind(env) !== 'pcm') { M.why = 'no PCM output'; return false; }
    var st = M.out.start(env) || {};
    if (!st.playing) { M.why = 'output: ' + (st.error || 'not playing'); return false; }
    env.midi.reset(M.id);
    M.held = []; M.pad = [];
    M.written = played(env);
    M.step = Math.ceil(M.written / STEP);
    M.speed = speed || 6;
    setup();
    send(0x93, ENGINE_NOTE, 92);
    M.on = true; M.why = 'playing';
    this.pump(env, speed);
    return true;
  },

  pump: function (env, speed) {
    _env = env;
    if (!M.on) return;
    if (speed != null) M.speed = speed;
    var p = played(env);
    if (M.written < p) {                 // starved (a stall): skip ahead
      M.written = Math.ceil(p);
      M.step = Math.max(M.step, Math.ceil(M.written / STEP));
    }
    mixTo(env, p + LEAD, false);
  },

  // Crash: everything off, one cymbal, and a second of tail mixed so it is
  // heard (no more pumps come once the race has stopped).
  crash: function (env) {
    _env = env;
    if (!M.on) return;
    for (var c = 0; c < 16; c++) send(0xB0 | c, 123, 0);
    send(0x99, 49, 120); send(0x99, 57, 100);
    var p = played(env);
    if (M.written < p) M.written = Math.ceil(p);
    mixTo(env, M.written + SR * 1.2, true);
    M.on = false; M.why = 'stopped';
  },

  stop: function (env) {
    _env = env;
    if (M.id) { try { env.midi.reset(M.id); } catch (e) {} }
    if (M.out && (M.on || M.why === 'stopped')) M.out.stop(env);
    M.on = false;
    if (M.why === 'playing' || M.why === 'stopped') M.why = 'off';
  },

  status: function (env) {
    if (M.on) return 'playing (' + M.sf + ')';
    var why = M.why !== 'off' && M.why !== 'stopped' ? M.why : blocker(env);
    return why || (M.sf ? 'ready (' + M.sf + ')' : 'ready');
  },

  // Could sound play here at all (for the header's sound toggle)?
  possible: function (env) { return !blocker(env); }
};
