// Chord progressions for jamming with friends (guitar + keys).
// Tap a progression to expand into real fingerings: guitar fret
// diagrams + the notes to press on keys.

// Guitar shapes, low-E -> high-e. -1 = muted (x), 0 = open, n = fret.
var SHAPES = {
  'G':     [3, 2, 0, 0, 0, 3],
  'D':     [-1, -1, 0, 2, 3, 2],
  'Em':    [0, 2, 2, 0, 0, 0],
  'C':     [-1, 3, 2, 0, 1, 0],
  'E':     [0, 2, 2, 1, 0, 0],
  'A':     [-1, 0, 2, 2, 2, 0],
  'B':     [-1, 2, 4, 4, 4, 2],
  'Em7':   [0, 2, 2, 0, 3, 0],
  'A7':    [-1, 0, 2, 0, 2, 0],
  'D7':    [-1, -1, 0, 2, 1, 2],
  'E7':    [0, 2, 0, 1, 0, 0],
  'Bm':    [-1, 2, 4, 4, 3, 2],
  'Cmaj7': [-1, 3, 2, 0, 0, 0],
  'Dm7':   [-1, -1, 0, 2, 1, 1],
  'G7':    [3, 2, 0, 0, 0, 1],
  'Am':    [-1, 0, 2, 2, 1, 0],
  'F':     [1, 3, 3, 2, 1, 1],
  'F#m':   [2, 4, 4, 2, 2, 2],
  'C#7':   [-1, 4, 3, 4, 2, -1], // compact four-finger voicing; fifth omitted
  'Eb':    [-1, -1, 1, 3, 4, 3],
  'Cm':    [-1, 3, 1, 0, 1, 3],
  'Gm':    [-1, -1, 0, 3, 3, 3],
  'Ab':    [4, 3, 1, 1, 1, 4]
};

// Keys: notes to press, root first.
var KEYS = {
  'G': 'G B D',     'D': 'D F# A',    'Em': 'E G B',     'C': 'C E G',
  'E': 'E G# B',    'A': 'A C# E',    'B': 'B D# F#',    'Em7': 'E G B D',
  'A7': 'A C# E G', 'D7': 'D F# A C', 'E7': 'E G# B D',  'Bm': 'B D F#',
  'Cmaj7': 'C E G B', 'Dm7': 'D F A C', 'G7': 'G B D F', 'Am': 'A C E',
  'F': 'F A C', 'F#m': 'F# A C#', 'C#7': 'C# E# G# B',
  'Eb': 'Eb G Bb', 'Cm': 'C Eb G', 'Gm': 'G Bb D', 'Ab': 'Ab C Eb'
};

var DIAG_W = 66;     // fret-grid width
var DIAG_GRID_H = 92;
var CELL_GAP = 10;

// ── Transpose / capo ──────────────────────────────────────────────────
// A capo at fret N (or transposing up N semitones) keeps the same fingered
// shapes but raises every sounding chord by N. We draw the original shapes
// and relabel the chord names + keys notes to concert pitch.
var NOTE_NAME = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
var NOTE_IDX = {
  'C': 0, 'C#': 1, 'Db': 1, 'D': 2, 'D#': 3, 'Eb': 3, 'E': 4, 'F': 5,
  'F#': 6, 'Gb': 6, 'G': 7, 'G#': 8, 'Ab': 8, 'A': 9, 'A#': 10, 'Bb': 10, 'B': 11,
  'E#': 5
};

function transposeNote(note, semi) {
  var i = NOTE_IDX[note];
  if (i == null) return note;
  return NOTE_NAME[((i + semi) % 12 + 12) % 12];
}
function transposeChord(name, semi) {
  if (!semi) return name;
  var m = /^([A-G][#b]?)(.*)$/.exec(name);
  if (!m) return name;
  return transposeNote(m[1], semi) + m[2];
}
function transposeNotes(str, semi) {
  if (!semi || !str) return str;
  return str.split(' ').map(function(n) { return transposeNote(n, semi); }).join(' ');
}

// ── Audio: pure-JS PCM synth -> lib/_tone.js ───────────────────────────────
// No native code: we build 16-bit mono PCM chunks in JS and feed one shared
// stream (a MODE_STREAM AudioTrack on Android, env.pcm on iOS).
var SR = 44100;
var AUDIO_VISUAL_OFFSET_MS = 120;
var DISPLAY_HIGHLIGHT_LEAD_MS = 180;

// Live playback state. These MUST be module-level vars, not env.cache:
// env.cache keys off the *active widget*, which is null inside async audio
// callbacks, so a cache write from a callback silently no-ops. Module vars
// persist across renders and are writable from callbacks (and destroy()
// cleans them on reload).
var _playToken = 0, _synth = null;
var _mixBuf = null, _pcmBuf = null;
var SYNTH_CHUNK_FRAMES = Math.round(SR * 0.06);
var SYNTH_PREBUFFER_CHUNKS = 2;
var LATE_WRITE_POLICY = 'urgent_refill';
var URGENT_LEAD_CHUNKS = 1.25;
var AUDIO_BUFFER_POOL = 6;
var STREAM_BUFFER_BYTES = SR;
var AUDIO_PERF_EVERY = 32;
var _audioPerf = null;
var WT_SIZE = 2048;
var _waveTables = null;
// env.midi.voices (engine/midi.c): the voice loop below in fixed-point C.
// 6.8 us per voice-frame in JS on bare metal under QEMU, so a strum (6
// strings, 1.6 s ring) took 8 s to render there; the phone does it in JS
// fine but takes the native loop too. Set from env in init/onInput.
var _native = null;
var _playHeadFrame = 0, _playHeadAtMs = 0;

var Tone = require('_tone');
var _out = Tone.stream({ sampleRate: SR, minBufferBytes: STREAM_BUFFER_BYTES,
                         pool: AUDIO_BUFFER_POOL, tag: 'audio', timing: true,
                         preferTrack: true });

function audioAvailable(env) {
  return !!env && _out.available(env);
}

function markAudioUnavailable(env, s) {
  if (!s) return;
  s.audioNoticeUntil = clockMs(env) + 2200;
}

function perfReset(mode) {
  _audioPerf = { chunks: 0, synthMs: 0, newArrayMs: 0, copyMs: 0, writeMs: 0, totalMs: 0,
                 maxSynth: 0, maxNewArray: 0, maxCopy: 0, maxWrite: 0, maxTotal: 0,
                 mode: mode || 'audio', startMs: 0, trackMs: 0, pauseMs: 0, flushMs: 0,
                 prebufferMs: 0, playMs: 0, firstWriteMs: 0, chunkMs: SYNTH_CHUNK_FRAMES * 1000 / SR,
                 playStartedMs: 0, lastWriteDoneMs: 0, maxWriteGap: 0, lateWrites: 0,
                 lowLeadWrites: 0, shortWrites: 0, shortWriteBytes: 0 };
}

function perfAdd(key, ms) {
  if (!_audioPerf) perfReset();
  _audioPerf[key + 'Ms'] += ms;
  var maxKey = 'max' + key.charAt(0).toUpperCase() + key.slice(1);
  if (ms > _audioPerf[maxKey]) _audioPerf[maxKey] = ms;
}

function perfChunk(env, totalMs) {
  if (!_audioPerf) perfReset();
  _audioPerf.chunks++;
  perfAdd('total', totalMs);
  var now = clockMs(env);
  if (!_audioPerf.firstWriteMs && _audioPerf.playStartedMs) _audioPerf.firstWriteMs = now - _audioPerf.playStartedMs;
  if (_audioPerf.lastWriteDoneMs) {
    var gap = now - _audioPerf.lastWriteDoneMs;
    if (gap > _audioPerf.maxWriteGap) _audioPerf.maxWriteGap = gap;
    if (gap > _audioPerf.chunkMs * 1.4) _audioPerf.lateWrites++;
  }
  _audioPerf.lastWriteDoneMs = now;
  if ((_audioPerf.chunks % AUDIO_PERF_EVERY) !== 0) return;
  var p = _audioPerf, n = p.chunks;
  var prefix = 'audio perf mode=' + p.mode + ' chunks=' + n;
  env.log(prefix +
    ' avg synth/new/copy/write/total=' +
    (p.synthMs / n).toFixed(1) + '/' +
    (p.newArrayMs / n).toFixed(1) + '/' +
    (p.copyMs / n).toFixed(1) + '/' +
    (p.writeMs / n).toFixed(1) + '/' +
    (p.totalMs / n).toFixed(1) + 'ms max=' +
    p.maxSynth.toFixed(1) + '/' + p.maxNewArray.toFixed(1) + '/' +
    p.maxCopy.toFixed(1) + '/' + p.maxWrite.toFixed(1) + '/' +
    p.maxTotal.toFixed(1) + 'ms writeGap max/late=' +
    p.maxWriteGap.toFixed(1) + '/' + p.lateWrites +
    ' lowLead=' + p.lowLeadWrites +
    ' short=' + p.shortWrites + '/' + p.shortWriteBytes);
  logPlaybackLead(env, prefix);
}

function perfStartup(env, label) {
  if (!_audioPerf) return;
  var p = _audioPerf;
  env.log('audio startup ' + label + ' mode=' + p.mode +
    ' track=' + p.trackMs.toFixed(1) +
    ' pause=' + p.pauseMs.toFixed(1) +
    ' flush=' + p.flushMs.toFixed(1) +
    ' prebuf=' + p.prebufferMs.toFixed(1) +
    ' play=' + p.playMs.toFixed(1) +
    ' firstWrite=' + p.firstWriteMs.toFixed(1) +
    'ms chunks=' + p.chunks);
}

function logPlaybackLead(env, prefix) {
  if (!_synth || _out.kind(env) !== 'track') return;
  var frame = _synth.frame;
  _out.head(env, function(e, head) {
    if (e || head == null) { env.log(prefix + ' playbackHead error=' + e); return; }
    _playHeadFrame = head | 0;
    _playHeadAtMs = clockMs(env);
    var leadMs = (frame - (head | 0)) * 1000 / SR;
    env.log(prefix + ' playbackHead=' + head + ' synthFrame=' + frame + ' lead=' + leadMs.toFixed(1) + 'ms voices=' + (_synth && _synth.voices ? _synth.voices.length : 0));
  });
}

function updatePlaybackHead(env) {
  _out.head(env, function(e, head) {
    if (!e && head != null) {
      _playHeadFrame = head | 0;
      _playHeadAtMs = clockMs(env);
    }
  });
}

function predictedAudibleFrame(nowMs) {
  if (!_playHeadAtMs) return null;
  var aheadMs = Math.max(0, nowMs - _playHeadAtMs) + DISPLAY_HIGHLIGHT_LEAD_MS;
  return _playHeadFrame + Math.round(SR * aheadMs / 1000);
}

function queueLeadChunks(nowMs) {
  if (!_synth || !_playHeadAtMs) return null;
  var audible = predictedAudibleFrame(nowMs);
  if (audible == null) return null;
  return (_synth.frame - audible) / SYNTH_CHUNK_FRAMES;
}

function noteFreq(note, octave) {
  var idx = NOTE_IDX[note];
  if (idx == null) return 0;
  var midi = 12 * (octave + 1) + idx;   // C4 = 60
  return 440 * Math.pow(2, (midi - 69) / 12);
}

function makeWaveTable(h2, h3) {
  var t = new Float32Array(WT_SIZE + 1);
  var peak = 0;
  for (var i = 0; i < WT_SIZE; i++) {
    var p = 2 * Math.PI * i / WT_SIZE;
    var v = Math.sin(p) + Math.sin(p * 2) * h2 + Math.sin(p * 3) * h3;
    t[i] = v;
    var a = v < 0 ? -v : v;
    if (a > peak) peak = a;
  }
  if (peak > 0) {
    for (var j = 0; j < WT_SIZE; j++) t[j] /= peak;
  }
  t[WT_SIZE] = t[0];
  return t;
}

function toInt16Table(t) {
  var o = new Int16Array(t.length);
  for (var i = 0; i < t.length; i++) o[i] = Math.round(t[i] * 32767);
  return o;
}

function waveTables() {
  if (_waveTables) return _waveTables;
  _waveTables = {
    warm: makeWaveTable(0.18, 0.08),
    bright: makeWaveTable(0.32, 0.18),
    muted: makeWaveTable(0.24, 0.10)
  };
  _waveTables.i16 = {
    warm: toInt16Table(_waveTables.warm),
    bright: toInt16Table(_waveTables.bright),
    muted: toInt16Table(_waveTables.muted)
  };
  return _waveTables;
}

function useNativeMix(env) {
  _native = env && env.midi && typeof env.midi.voices === 'function' ? env.midi : null;
}

// A voice's table: Float32 for the JS loop, Int16 for env.midi.voices.
function styleWave(style, muted) {
  var ring = styleValue(style, 'ring', 1.6);
  var decay = styleValue(style, 'decay', 3.5);
  var name = muted ? 'muted' : (ring < 1.0 || decay > 5.5) ? 'bright' : 'warm';
  var t = waveTables();
  return _native ? t.i16[name] : t[name];
}

function tableSample(table, phase) {
  var idx = phase | 0;
  var frac = phase - idx;
  return table[idx] + (table[idx + 1] - table[idx]) * frac;
}

// Add a plucked-ish decaying tone (fundamental + a couple harmonics) into buf.
function addTone(buf, startFrame, durFrames, freq, amp, decay) {
  if (!freq) return;
  if (decay == null) decay = 3.5;          // higher = faster (muted) decay
  var end = Math.min(buf.length, startFrame + durFrames);
  for (var f = startFrame; f < end; f++) {
    var t = (f - startFrame) / SR;
    var e = Math.exp(-decay * t);
    var s = Math.sin(2 * Math.PI * freq * t) * 0.6 +
            Math.sin(2 * Math.PI * freq * 2 * t) * 0.25 +
            Math.sin(2 * Math.PI * freq * 3 * t) * 0.15;
    buf[f] += s * e * amp;
  }
}

// Scale a float buffer so its peak hits `target` (keeps chords loud + safe).
function normalize(buf, target) {
  var peak = 0;
  for (var i = 0; i < buf.length; i++) {
    var a = buf[i] < 0 ? -buf[i] : buf[i];
    if (a > peak) peak = a;
  }
  if (peak > 0) {
    var g = target / peak;
    for (var j = 0; j < buf.length; j++) buf[j] *= g;
  }
}

function floatToPcm16(buf, reuse) {
  var need = buf.length * 2;
  var u8 = reuse && _pcmBuf && _pcmBuf.length === need ? _pcmBuf :
           reuse ? (_pcmBuf = new Uint8Array(need)) : new Uint8Array(need);
  for (var i = 0; i < buf.length; i++) {
    var v = buf[i];
    if (v > 1) v = 1; else if (v < -1) v = -1;
    var s = (v * 32767) | 0;
    u8[i * 2] = s & 0xff;
    u8[i * 2 + 1] = (s >> 8) & 0xff;
  }
  return u8;
}

// Voice a chord as ascending frequencies (root in baseOct, each next note kept
// above the previous), so a down-strum really runs low string -> high string.
function voiceChord(notes, baseOct) {
  var freqs = [], prevMidi = -999;
  for (var i = 0; i < notes.length; i++) {
    var idx = NOTE_IDX[notes[i]];
    if (idx == null) continue;
    var midi = 12 * (baseOct + 1) + idx;
    while (midi <= prevMidi) midi += 12;
    prevMidi = midi;
    freqs.push(440 * Math.pow(2, (midi - 69) / 12));
  }
  return freqs;
}

// Keep sounding strings and highlights faithful to the displayed fingering.
function guitarVoices(chord, capo) {
  var tuning = [40, 45, 50, 55, 59, 64], shape = SHAPES[chord], out = [];
  if (!shape) return out;
  for (var i = 0; i < shape.length; i++) {
    if (shape[i] >= 0) out.push({ string: i,
      freq: 440 * Math.pow(2, (tuning[i] + shape[i] + (capo || 0) - 69) / 12) });
  }
  return out;
}

function styleValue(style, key, fallback) {
  return style && style[key] != null ? style[key] : fallback;
}

function attackFrames(style, muted) {
  var ms = muted ? styleValue(style, 'mutedAttackMs', 2.0) : styleValue(style, 'attackMs', 4.0);
  return Math.max(1, Math.round(SR * ms / 1000));
}

// One strum at frame `at`. dir 'D' runs low->high, 'U' high->low. Muted strums
// are quieter, shorter and decay fast (the chunky off-beat chuck). `style`
// lets each genre feel different without needing recorded samples.
function strumChord(buf, at, freqs, dir, muted, style, accent) {
  var order = dir === 'U' ? freqs.slice().reverse() : freqs.slice();
  var stag = Math.round(SR * (muted ? styleValue(style, 'mutedStagger', 0.010)
                                      : styleValue(style, 'stagger', 0.020)));
  var ampBase = muted ? styleValue(style, 'mutedAmp', 0.34) : styleValue(style, 'amp', 0.6);
  var amp = (ampBase * (accent || 1)) / Math.sqrt(Math.max(1, order.length));
  var ring = muted ? Math.round(SR * styleValue(style, 'mutedRing', 0.18))
                   : Math.round(SR * styleValue(style, 'ring', 1.6));
  var decay = muted ? styleValue(style, 'mutedDecay', 14) : styleValue(style, 'decay', 3.5);
  for (var i = 0; i < order.length; i++) {
    addTone(buf, at + i * stag, ring, order[i], amp, decay);
  }
}

function patternSlotFrames(beatFrames, style, slot) {
  var eighth = beatFrames / 2;
  if (!style || !style.swing) return eighth;
  return eighth * ((slot % 2) === 0 ? style.swing : (2 - style.swing));
}

function slotAccent(style, slot) {
  var accents = style && style.accents;
  return accents ? (accents[slot % accents.length] || 1) : 1;
}

function chordNotes(chord, capo) {
  var raw = KEYS[chord] || '';
  return transposeNotes(raw, capo || 0).split(' ');
}

function chordRootFreq(chord, capo, octave) {
  var m = /^([A-G][#b]?)/.exec(transposeChord(chord, capo || 0));
  return m ? noteFreq(m[1], octave || 2) : 0;
}

function smoothEdges(buf, fadeMs) {
  var n = Math.min(buf.length >> 1, Math.max(1, Math.round(SR * (fadeMs || 0.008))));
  for (var i = 0; i < n; i++) {
    var gIn = i / n;
    var gOut = (n - i) / n;
    buf[i] *= gIn;
    buf[buf.length - 1 - i] *= gOut;
  }
}

function genreChordMs(bpm, beats) {
  return Math.round(((beats || 4) * 60 / (bpm || 90)) * 1000);
}

function touchChordBeats(prog) {
  return Math.min((prog.beats && prog.beats[0]) || 4, 4);
}

function playBeats(prog) {
  return prog.playBeats || prog.beats;
}

function clockMs(env) {
  if (typeof Date !== 'undefined' && Date.now) return Date.now();
  return Number(env.system.time);
}

function segmentMs(bpm, beats) {
  return Math.round(((beats || 4) * 60 / (bpm || 90)) * 1000);
}

function synthHeldFrames(syn, idx) {
  var beats = syn.beats;
  return Math.round(syn.beatFrames * ((beats && beats[idx]) || 4));
}

function synthCycleFrames(syn) {
  var total = 0;
  for (var i = 0; i < syn.prog.chords.length; i++) total += synthHeldFrames(syn, i);
  return total || synthHeldFrames(syn, 0);
}

function synthChordIdxAtFrame(syn, frame) {
  if (!syn || !syn.prog || !syn.prog.chords.length) return -1;
  var cycle = synthCycleFrames(syn);
  var pos = ((frame % cycle) + cycle) % cycle;
  var acc = 0;
  for (var i = 0; i < syn.prog.chords.length; i++) {
    acc += synthHeldFrames(syn, i);
    if (pos < acc) return i;
  }
  return 0;
}

function synthSetChordWindow(syn) {
  syn.chordEnd = syn.chordStart + synthHeldFrames(syn, syn.chordIdx);
}

function synthMake(prog, capo, bpm, page) {
  var syn = {
    prog: prog,
    page: page,
    capo: capo || 0,
    bpm: bpm || prog.bpm || 90,
    beatFrames: SR * (60 / (bpm || prog.bpm || 90)),
    beats: playBeats(prog),
    metroOn: false,
    nextBeat: 0,
    frame: 0,
    chordIdx: 0,
    chordStart: 0,
    chordEnd: 0,
    nextSlot: 0,
    slot: 0,
    arpIndex: 0,
    voices: [],
    visualEvents: []
  };
  synthSetChordWindow(syn);
  return syn;
}

function visualStringIndex(i, n, dir) {
  if (n <= 1) return dir === 'U' ? 5 : 0;
  var pos = Math.round(i * 5 / (n - 1));
  return dir === 'U' ? 5 - pos : pos;
}

function addVisualEvent(syn, atFrame, durFrames, chord, slot, stringIdx, kind) {
  if (!syn.visualEvents) syn.visualEvents = [];
  syn.visualEvents.push({
    start: atFrame,
    end: atFrame + Math.max(1, durFrames),
    chordIdx: syn.chordIdx,
    chord: chord,
    slot: slot,
    string: stringIdx,
    kind: kind || 'strum'
  });
}

function synthAddStrum(syn, atFrame, chord, slot, dir, muted) {
  var style = syn.prog.style;
  var order = guitarVoices(chord, syn.capo);
  if (dir === 'U') order.reverse();
  var stag = Math.round(SR * (muted ? styleValue(style, 'mutedStagger', 0.010)
                                      : styleValue(style, 'stagger', 0.020)));
  var ampBase = muted ? styleValue(style, 'mutedAmp', 0.34) : styleValue(style, 'amp', 0.6);
  var amp = (ampBase * slotAccent(style, slot)) / Math.sqrt(Math.max(1, order.length));
  var ring = muted ? Math.round(SR * styleValue(style, 'mutedRing', 0.18))
                   : Math.round(SR * styleValue(style, 'ring', 1.6));
  var decay = muted ? styleValue(style, 'mutedDecay', 14) : styleValue(style, 'decay', 3.5);
  var table = styleWave(style, muted);
  var envMul = Math.exp(-decay / SR);
  var attack = attackFrames(style, muted);
  for (var i = 0; i < order.length; i++) {
    var st = atFrame + i * stag;
    syn.voices.push({
      start: st,
      end: st + ring,
      phase: 0,
      step: order[i].freq * WT_SIZE / SR,
      env: 1,
      envMul: envMul,
      attack: attack,
      table: table,
      amp: amp
    });
    addVisualEvent(syn, st, Math.max(Math.round(SR * 0.12), stag * 2), chord, slot,
                   order[i].string, muted ? 'muted' : 'strum');
  }
}

function synthAddVoice(syn, atFrame, freq, amp, ringSec, decay, muted) {
  if (!freq) return;
  var style = syn.prog.style;
  var ring = Math.round(SR * ringSec);
  var attack = attackFrames(style, muted);
  syn.voices.push({
    start: atFrame,
    end: atFrame + ring,
    phase: 0,
    step: freq * WT_SIZE / SR,
    env: 1,
    envMul: Math.exp(-decay / SR),
    attack: attack,
    table: styleWave(style, muted),
    amp: amp
  });
}

function synthAddBass(syn, atFrame, chord, slot, fifth) {
  var style = syn.prog.style;
  var root = chordRootFreq(chord, syn.capo, 2);
  var freq = fifth ? root * 1.5 : root;
  var amp = styleValue(style, 'bassAmp', 0.42) * slotAccent(style, slot);
  synthAddVoice(syn, atFrame, freq, amp, styleValue(style, 'bassRing', 0.55),
                styleValue(style, 'bassDecay', 5.2), false);
  addVisualEvent(syn, atFrame, Math.round(SR * 0.16), chord, slot, fifth ? 1 : 0, 'bass');
}

function synthAddArp(syn, atFrame, chord, slot) {
  var style = syn.prog.style;
  var notes = chordNotes(chord, syn.capo);
  if (!notes.length) return;
  var seq = style.arpSeq || [0, 2, 1, 2, 0, 2, 1, 2];
  var idx = seq[syn.arpIndex++ % seq.length] % notes.length;
  var freq = voiceChord(notes, styleValue(style, 'arpOct', 4))[idx];
  synthAddVoice(syn, atFrame, freq, styleValue(style, 'arpAmp', 0.34) * slotAccent(style, slot),
                styleValue(style, 'arpRing', 0.9), styleValue(style, 'arpDecay', 3.2), false);
  addVisualEvent(syn, atFrame, Math.round(SR * 0.14), chord, slot,
                 visualStringIndex(idx, Math.max(2, notes.length), 'D'), 'arp');
}

function synthAddRiff(syn, atFrame, chord, slot) {
  var style = syn.prog.style;
  var riff = style.riff || [0, 3, 4, 7];
  var root = chordRootFreq(chord, syn.capo, styleValue(style, 'riffOct', 3));
  if (!root) return;
  var stepFrames = Math.round(syn.beatFrames * styleValue(style, 'riffStep', 0.18));
  for (var i = 0; i < riff.length; i++) {
    var freq = root * Math.pow(2, riff[i] / 12);
    var st = atFrame + i * stepFrames;
    synthAddVoice(syn, st, freq,
                  styleValue(style, 'riffAmp', 0.24) * slotAccent(style, slot),
                  styleValue(style, 'riffRing', 0.24), styleValue(style, 'riffDecay', 8.5), false);
    addVisualEvent(syn, st, Math.round(SR * 0.11), chord, slot, visualStringIndex(i, riff.length, 'D'), 'riff');
  }
}

function synthScheduleTo(syn, endFrame) {
  var pat = syn.prog.pattern || 'D-------';
  if (syn.stopFrame != null) endFrame = Math.min(endFrame, syn.stopFrame);
  while (Math.round(syn.nextSlot) < endFrame) {
    while (Math.round(syn.nextSlot) >= syn.chordEnd) {
      syn.chordIdx = (syn.chordIdx + 1) % syn.prog.chords.length;
      syn.chordStart = syn.chordEnd;
      synthSetChordWindow(syn);
      syn.nextSlot = syn.chordStart;
      syn.slot = 0;
      syn.arpIndex = 0;
    }
    var ch = pat.charAt(syn.slot % pat.length);
    if (ch !== '-' && ch !== ' ') {
      var chord = syn.prog.chords[syn.chordIdx];
      var at = Math.round(syn.nextSlot);
      if (ch === 'B') synthAddBass(syn, at, chord, syn.slot, false);
      else if (ch === 'F') synthAddBass(syn, at, chord, syn.slot, true);
      else if (ch === 'A') synthAddArp(syn, at, chord, syn.slot);
      else if (ch === 'R') synthAddRiff(syn, at, chord, syn.slot);
      else {
        var up = (ch === 'U' || ch === 'u');
        var muted = (ch === 'd' || ch === 'u' || ch === 'x');
        synthAddStrum(syn, at, chord, syn.slot, up ? 'U' : 'D', muted);
      }
    }
    syn.nextSlot += patternSlotFrames(syn.beatFrames, syn.prog.style, syn.slot);
    syn.slot++;
  }
}

function mixMetroClick(buf, offset) {
  var click = Math.round(SR * 0.026);
  for (var ci = 0; ci < click && offset + ci < buf.length; ci++) {
    var ct = ci / SR;
    var env = Math.exp(-85 * ct);
    var v = (Math.sin(2 * Math.PI * 2400 * ct) * 0.18 +
             Math.sin(2 * Math.PI * 5200 * ct) * 0.05) * env;
    if (ci < 4) v += 0.10 * (1 - ci / 4);
    buf[offset + ci] += v;
  }
}

// Native path: voices summed in C straight into PCM16, clicks added first.
// Same sum as the JS path below (x 0.72, clicks unscaled); it saturates at
// full scale instead of clamping at 0.98.
function addMetroClick16(pcm, offset) {
  var click = Math.round(SR * 0.026);
  for (var ci = 0; ci < click && offset + ci < pcm.length; ci++) {
    var ct = ci / SR;
    var v = (Math.sin(2 * Math.PI * 2400 * ct) * 0.18 +
             Math.sin(2 * Math.PI * 5200 * ct) * 0.05) * Math.exp(-85 * ct);
    if (ci < 4) v += 0.10 * (1 - ci / 4);
    var o = pcm[offset + ci] + Math.round(v * 32767);
    pcm[offset + ci] = o > 32767 ? 32767 : o < -32768 ? -32768 : o;
  }
}

function synthRenderNative(syn, start, end, clickOffsets, reuse) {
  var frames = end - start;
  var pcm = reuse && _pcmBuf && _pcmBuf.length === frames * 2 ? _pcmBuf :
            reuse ? (_pcmBuf = new Uint8Array(frames * 2)) : new Uint8Array(frames * 2);
  var pcm16 = new Int16Array(pcm.buffer, pcm.byteOffset, frames);
  pcm16.fill(0);
  if (clickOffsets) {
    for (var co = 0; co < clickOffsets.length; co++) addMetroClick16(pcm16, clickOffsets[co]);
  }
  _native.voices(pcm16, syn.voices, start, 0.72);
  var keep = [];
  for (var vi = 0; vi < syn.voices.length; vi++) {
    if (syn.voices[vi].end > end) keep.push(syn.voices[vi]);
  }
  syn.voices = keep;
  return pcm;
}

function synthRenderFrames(syn, frames, reuse) {
  var start = syn.frame, end = start + frames;
  if (!syn.clickOnly) synthScheduleTo(syn, end + Math.round(SR * 0.05));
  var buf = reuse && _mixBuf && _mixBuf.length === frames ? _mixBuf :
            reuse ? (_mixBuf = new Float32Array(frames)) : new Float32Array(frames);
  buf.fill(0);
  var clickOffsets = null;
  if (syn.metroOn) {
    while (syn.nextBeat < end) {
      if (syn.nextBeat >= start) {
        if (!clickOffsets) clickOffsets = [];
        clickOffsets.push(Math.round(syn.nextBeat - start));
      }
      syn.nextBeat += syn.beatFrames;
    }
  }
  if (_native) {
    var out = synthRenderNative(syn, start, end, clickOffsets, reuse);
    trimVisualEvents(syn, end);
    syn.frame = end;
    return out;
  }
  var keep = [];
  for (var vi = 0; vi < syn.voices.length; vi++) {
    var v = syn.voices[vi];
    if (v.end <= start) continue;
    if (v.start < end) {
      var from = Math.max(start, v.start);
      var to = Math.min(end, v.end);
      for (var f = from; f < to; f++) {
        var s = tableSample(v.table, v.phase);
        var age = f - v.start;
        var atk = v.attack && age < v.attack ? age / v.attack : 1;
        buf[f - start] += s * v.env * v.amp * atk;
        v.phase += v.step;
        if (v.phase >= WT_SIZE) v.phase -= WT_SIZE * ((v.phase / WT_SIZE) | 0);
        v.env *= v.envMul;
      }
    }
    if (v.end > end) keep.push(v);
  }
  syn.voices = keep;
  trimVisualEvents(syn, end);
  syn.frame = end;
  for (var i = 0; i < buf.length; i++) {
    buf[i] *= 0.72;
  }
  if (clickOffsets) {
    for (var co = 0; co < clickOffsets.length; co++) mixMetroClick(buf, clickOffsets[co]);
  }
  for (var ci2 = 0; ci2 < buf.length; ci2++) {
    if (buf[ci2] > 0.98) buf[ci2] = 0.98;
    else if (buf[ci2] < -0.98) buf[ci2] = -0.98;
  }
  return floatToPcm16(buf, reuse);
}

function trimVisualEvents(syn, end) {
  if (!syn.visualEvents || syn.visualEvents.length <= 256) return;
  var minFrame = end - Math.round(SR * 2);
  var evKeep = [];
  for (var ev = 0; ev < syn.visualEvents.length; ev++) {
    if (syn.visualEvents[ev].end >= minFrame) evKeep.push(syn.visualEvents[ev]);
  }
  syn.visualEvents = evKeep;
}

function synthRenderChunk(syn) {
  return synthRenderFrames(syn, SYNTH_CHUNK_FRAMES, true);
}

function writeStreamBytes(env, u8, cb, perf) {
  _out.write(env, u8, cb, {
    add: perf ? perfAdd : null,
    short: function(bytes) {
      if (!_audioPerf) return;
      _audioPerf.shortWrites++;
      _audioPerf.shortWriteBytes += bytes;
    },
    done: perf ? function() { perfChunk(env, clockMs(env) - perf.totalStart); } : null
  });
}

function setProgressionVisual(s, prog, page, idx, bpm, beats, startMs) {
  s.progOn = true;
  s.playSeq = prog.chords.slice();
  s.streamIdx = idx;
  s.playBounds = [segmentMs(bpm, beats)];
  s.playStart = startMs + AUDIO_VISUAL_OFFSET_MS;
  s.playUntil = s.playStart + s.playBounds[0];
  s.playingPage = page;
}

function progressionVisualState(s, nowMs) {
  if (!s.progOn || !_synth) return null;
  var frame = predictedAudibleFrame(nowMs);
  if (frame == null) return null;
  var syn = _synth;
  var idx = synthChordIdxAtFrame(syn, frame);
  if (idx < 0) return null;
  var chord = syn.prog.chords[idx];
  var strings = {};
  var events = syn.visualEvents || [];
  var window = Math.round(SR * 0.035);
  for (var i = 0; i < events.length; i++) {
    var ev = events[i];
    if (ev.chordIdx !== idx) continue;
    if (frame + window < ev.start || frame - window > ev.end) continue;
    if (!strings[ev.chord]) strings[ev.chord] = {};
    strings[ev.chord][ev.string] = true;
  }
  return {
    chord: chord,
    idx: idx,
    strings: strings,
    frame: frame
  };
}

function queueNativeSynth(env, s, token, mode) {
  var status = _out.start(env);
  function active() { return token === _playToken && _synth && (mode === 'metro' ? s.metroOn && !s.progOn : s.progOn); }
  function failed(error) {
    if (token !== _playToken) return;
    _playToken++; _synth = null; s.progOn = false; s.metroOn = false; s.streamIdx = null;
    _out.stop(env); markAudioUnavailable(env, s); env.log('PCM playback: ' + error);
  }
  if (!status.playing) { failed(status.error); return; }
  function refill() {
    if (!active()) return;
    var syn = _synth, idx = syn.chordIdx;
    var bytes = synthRenderChunk(syn);
    if (mode !== 'metro') setProgressionVisual(s, syn.prog, syn.page, idx, syn.bpm, (syn.beats && syn.beats[idx]) || 4, clockMs(env));
    _out.write(env, bytes, function() {
      if (!active()) return;
      updatePlaybackHead(env); refill();
    }, { fail: failed });
  }
  // Three 60ms chunks keep synthesis ahead of playback while bounding latency.
  refill(); refill(); refill();
  if (env.timeout) env.timeout(20);
}
function queueSynthChunk(env, s, token, first, mode) {
  if (_out.kind(env) === 'pcm') { queueNativeSynth(env, s, token, mode || 'progression'); return; }
  if (!audioAvailable(env)) return;
  if (token !== _playToken) return;
  var syn = _synth;
  if (!syn) return;
  mode = mode || 'progression';
  if (_audioPerf && !_audioPerf.startMs) _audioPerf.startMs = clockMs(env);

  var trackStart = clockMs(env);
  _out.open(env, function() {
    if (token !== _playToken) return;
    if (_audioPerf && !_audioPerf.trackMs) _audioPerf.trackMs = clockMs(env) - trackStart;
    function active() {
      return token === _playToken && _synth &&
        (mode === 'metro' ? (s.metroOn && !s.progOn) : s.progOn);
    }
    function writeNext() {
      if (!active()) return;
      var idx = syn.chordIdx;
      var heldBeats = (syn.beats && syn.beats[idx]) || 4;
      var totalStart = clockMs(env);
      var synthStart = totalStart;
      var u8 = synthRenderChunk(syn);
      perfAdd('synth', clockMs(env) - synthStart);
      if (mode === 'progression') {
        var startMs = clockMs(env);
        setProgressionVisual(s, syn.prog, syn.page, idx, syn.bpm, heldBeats, startMs);
        env.timeout(20);
      }
      writeStreamBytes(env, u8, function() {
        if (!active()) return;
        updatePlaybackHead(env);
        if (LATE_WRITE_POLICY === 'urgent_refill') {
          var lead = queueLeadChunks(clockMs(env));
          if (_audioPerf && lead != null && lead < URGENT_LEAD_CHUNKS) _audioPerf.lowLeadWrites++;
        }
        // Urgent refill policy: never wait/back off here. Keep synthesizing the
        // next chunk immediately so AudioTrack lead recovers as soon as writes unblock.
        writeNext();
      }, { totalStart: totalStart });
    }
    function prebuffer(n, cb) {
      if (!active()) return;
      if (n <= 0) { cb(); return; }
      var totalStart = clockMs(env);
      var synthStart = totalStart;
      var u8 = synthRenderChunk(syn);
      perfAdd('synth', clockMs(env) - synthStart);
      writeStreamBytes(env, u8, function() { prebuffer(n - 1, cb); }, { totalStart: totalStart });
    }
    if (first) {
      _out.reset(env, function() {
        var prebufferStart = clockMs(env);
        prebuffer(SYNTH_PREBUFFER_CHUNKS, function() {
          if (_audioPerf) _audioPerf.prebufferMs = clockMs(env) - prebufferStart;
          if (mode === 'progression') {
            var idx = syn.chordIdx;
            var heldBeats = (syn.beats && syn.beats[idx]) || 4;
            var startMs = clockMs(env);
            setProgressionVisual(s, syn.prog, syn.page, idx, syn.bpm, heldBeats, startMs);
          }
          var playStart = clockMs(env);
          _out.play(env, function() {
            if (_audioPerf) {
              _audioPerf.playMs = clockMs(env) - playStart;
              _audioPerf.playStartedMs = clockMs(env);
              _audioPerf.lastWriteDoneMs = 0;
              perfStartup(env, 'afterPlay');
            }
            updatePlaybackHead(env);
            writeNext();
          });
        });
      }, {
        pause: function(ms) { if (_audioPerf) _audioPerf.pauseMs = ms; },
        flush: function(ms) { if (_audioPerf) _audioPerf.flushMs = ms; }
      });
    } else {
      writeNext();
    }
  });
}

function startProgression(env, s, prog, page) {
  if (!audioAvailable(env)) {
    s.progOn = false;
    s.streamIdx = null;
    markAudioUnavailable(env, s);
    return;
  }
  _playToken++;
  perfReset('progression');
  _playHeadFrame = 0;
  _playHeadAtMs = 0;
  _synth = synthMake(prog, s.capo || 0, s.bpm || prog.bpm || 90, page);
  _synth.metroOn = !!s.metroOn;
  s.progOn = true;
  s.streamIdx = null;
  s.playingPage = page;
  queueSynthChunk(env, s, _playToken, true, 'progression');
}

function stopProgression(env, s) {
  _playToken++;
  _synth = null;
  _playHeadFrame = 0;
  _playHeadAtMs = 0;
  stopStream(env);
  s.progOn = false;
  s.streamIdx = null;
  s.playUntil = 0;
  if (s.metroOn && audioAvailable(env)) metroStart(env, s, s.bpm || 90);
}

// Play a one-shot PCM buffer through the shared stream (drops what is playing).
function audioPlay(env, u8, cb) {
  if (!audioAvailable(env)) {
    if (cb) cb();
    return;
  }
  var token = _playToken, pcm = _out.kind(env) === 'pcm';
  _out.playOnce(env, u8, function() {
    if (cb && (!pcm || token === _playToken)) cb();
  }, function(error) {
    if (token === _playToken) env.log('PCM playback: ' + error);
  });
}

// Silence the shared stream but keep it for reuse.
function stopStream(env) {
  _out.stop(env);
}

// ── Metronome: same streaming synth path, with no chord voices ─────────────
function metroStart(env, s, bpm) {
  if (!audioAvailable(env)) {
    s.metroOn = false;
    s.progOn = false;
    s.streamIdx = null;
    markAudioUnavailable(env, s);
    return;
  }
  _playToken++;
  perfReset('metro');
  var prog = { chords: [], pattern: '--------', style: {}, beats: [4], bpm: bpm || 90 };
  _synth = synthMake(prog, s.capo || 0, bpm || 90, s.page || 0);
  _synth.metroOn = true;
  _synth.clickOnly = true;
  s.metroOn = true;
  s.progOn = false;
  s.streamIdx = null;
  s.playUntil = 0;
  queueSynthChunk(env, s, _playToken, true, 'metro');
}

function metroSetTempo(env, s, bpm) {
  if (_synth && _synth.clickOnly && s.metroOn && !s.progOn) {
    var nbpm = bpm || 90;
    _synth.bpm = nbpm;
    _synth.beatFrames = SR * (60 / nbpm);
    _synth.page = s.page || 0;
    _synth.nextBeat = Math.round(Math.ceil(_synth.frame / _synth.beatFrames) * _synth.beatFrames);
    return;
  }
  metroStart(env, s, bpm);
}

function metroStop(env) {
  _playToken++;
  _synth = null;
  stopStream(env);
}

// Tear everything down (widget destroy).
function audioStop(env) {
  _synth = null;
  _playToken++;
  _out.release(env);
}

// Leaving the screen (Back): stop all sound and clear the playing state, so
// coming back shows Play, not a Stop for a progression that is gone.
function leaveScreen(env, s) {
  audioStop(env);
  s.progOn = false;
  s.metroOn = false;
  s.streamIdx = null;
  s.playUntil = 0;
}

// Strum a single chord using the selected progression's genre feel.
function renderChord(name, capo, bpm, pattern, style, beats) {
  var beatFrames = SR * (60 / (bpm || 90));
  var held = Math.round(beatFrames * (beats || 4));
  var tail = Math.max(styleValue(style, 'ring', 1.6), styleValue(style, 'mutedRing', 0.18),
                     styleValue(style, 'arpRing', 0.9), styleValue(style, 'bassRing', 0.55));
  var dur = held + Math.round(SR * (tail + 6 * styleValue(style, 'stagger', 0.02)));
  var prog = { chords: [name], pattern: pattern || 'D-------', style: style || {}, beats: [beats || 4], bpm: bpm || 90 };
  var syn = synthMake(prog, capo || 0, bpm || 90, 0);
  syn.stopFrame = held;
  return synthRenderFrames(syn, dur, false);
}

function startVisualChord(env, s, chord, bpm, beats) {
  _playToken++;
  _synth = null;
  s.progOn = false;
  s.streamIdx = null;
  var playMs = genreChordMs(bpm, beats);
  var start = clockMs(env);
  s.playSeq = [chord];
  s.playBounds = [playMs];
  s.playStart = start;
  s.playUntil = start + playMs;
  s.playingPage = s.page || 0;
  if (env.timeout) env.timeout(Math.min(playMs, 900));
  else if (env.timer) env.timer(Math.min(playMs, 900));
}

function openAudioFlowModal(env) {
  if (!env.cacheShared) return;
  env.cacheShared('_chordsFlowModal', {
    spec: 'app.mermaid@full()',
    params: { kind: 'chords_audio' }
  });
  env.cacheShared('_modalHdr', null);
  env.navigate('app.modal_host@full()', { k: '_chordsFlowModal' });
}

// Glanceable-from-a-distance text sizes for the diagrams. These are the
// upper caps (FONT scale tokens, already DPI-scaled natively); fitFont()
// shrinks toward the min only when a label would overflow its box.
var MARK_FS = FONT.body;     // x / o markers above the nut
var NAME_FS = FONT.hero;     // chord name under the grid (42)
var KEYS_FS = FONT.body;     // keys notes line (18)
var KEY_FS  = FONT.jumbo;    // key badge letter (64)

// Largest font in [minFS, maxFS] whose rendered width fits maxW.
// weight: optional 'bold'. Leaves the font set to the returned size.
function cellMarkH() { return MARK_FS + 4; }
function cellNameH() { return NAME_FS + 6; }
function cellKeysH() { return KEYS_FS + 4; }
function cellH() {
  return cellMarkH() + DIAG_GRID_H + cellNameH() + cellKeysH();
}

// Draw one chord: name, guitar fret diagram, keys notes. Box top-left (x,y).
// dw = fret-grid width, gridH = fret-grid height (both scale to fit).
// `name` keys the fingered shape; `semi` shifts the printed name + notes to
// concert pitch (capo), leaving the shape untouched.
// Pixel edges, truncated as the untransformed path does: a page canvas is
// translated, and there fractional edges round instead.
function fl(v) { return Math.floor(v); }

function drawChordCell(ctx, name, x, y, dw, gridH, semi, activeStrings) {
  var shape = SHAPES[name];
  var label = transposeChord(name, semi || 0);
  var markH = cellMarkH();
  var gridY = y + markH;
  if (dw == null) dw = DIAG_W;
  if (gridH == null) gridH = DIAG_GRID_H;
  var strings = 6, frets = 4;
  var colW = dw / (strings - 1);
  var rowH = gridH / frets;

  ctx.setColor(THEME.ink);

  // Strings (vertical)
  ctx.setLineWidth(RULE);
  for (var s = 0; s < strings; s++) {
    var sx = x + s * colW;
    ctx.drawLine(sx, gridY, sx, gridY + gridH);
  }
  // Nut (thick) + frets
  ctx.setLineWidth(RULE + 2);
  ctx.drawLine(x, gridY, x + dw, gridY);
  ctx.setLineWidth(RULE);
  for (var f = 1; f <= frets; f++) {
    var fy = gridY + f * rowH;
    ctx.drawLine(x, fy, x + dw, fy);
  }

  if (activeStrings) {
    ctx.setLineWidth(RULE + 4);
    for (var hs = 0; hs < strings; hs++) {
      if (!activeStrings[hs]) continue;
      var hx = x + hs * colW;
      ctx.drawLine(hx, gridY, hx, gridY + gridH);
      ctx.fillCircle(fl(hx), fl(gridY - Math.max(5, colW * 0.15)), fl(Math.max(3, colW * 0.10)));
    }
    ctx.setLineWidth(RULE);
  }

  // x / o markers above nut + finger dots
  ctx.setFont(MARK_FS);
  var dotR = Math.min(colW, rowH) * 0.40;
  for (var i = 0; i < strings; i++) {
    var fret = shape ? shape[i] : 0;
    var cx = x + i * colW;
    if (fret < 0) {
      var xm = ctx.measureText('x');
      ctx.fillText('x', fl(cx - xm.width / 2), fl(y));
    } else if (fret === 0) {
      var om = ctx.measureText('o');
      ctx.fillText('o', fl(cx - om.width / 2), fl(y));
    } else if (fret <= frets) {
      ctx.fillCircle(fl(cx), fl(gridY + (fret - 0.5) * rowH), fl(dotR));
    }
  }

  // Chord name (centered) + keys notes line below, each scaled to fill dw.
  var ny = gridY + gridH + 4;
  var nameFS = fitFont(ctx, label, dw, NAME_FS, FONT.title, 'bold');
  var lm = ctx.measureText(label);
  ctx.fillText(label, fl(x + (dw - lm.width) / 2), fl(ny));

  var keys = transposeNotes(KEYS[name] || '', semi || 0);
  if (keys) {
    var keysFS = fitFont(ctx, keys, dw, KEYS_FS, FONT.small);
    var kw = ctx.measureText(keys).width;
    ctx.fillText(keys, fl(x + (dw - kw) / 2), fl(ny + cellNameH()));
  }
}

function uniqueChords(chords) {
  var seen = {}, out = [];
  for (var i = 0; i < chords.length; i++) {
    if (!seen[chords[i]]) { seen[chords[i]] = 1; out.push(chords[i]); }
  }
  return out;
}

// bpm = the progression's natural tempo (becomes the default when selected).
// beats = beats held per chord (4 = one bar); omitted means one bar each.
// pattern = one bar of eighth slots:
// D/U strum, d/u/x muted, B root bass, F fifth bass, A arp note, R riff.
var PROGS = [
  {
    name: 'Easy Starter',
    key: 'G', bpm: 120, pattern: 'B-DU-AU-',   // folk strum with a picked color note
    style: { stagger: 0.022, ring: 1.9, decay: 3.0, amp: 0.58, bassAmp: 0.34, arpAmp: 0.24, arpRing: 0.8, accents: [1.18, 0.86, 1.0, 0.92, 0.78, 1.05, 0.86, 1.0] },
    chords: ['G', 'D', 'Em', 'C'],
    notes: 'I-V-vi-IV. Open chords, anthemic.'
  },
  {
    name: 'Classic Rock',
    key: 'E', bpm: 132, pattern: 'BDDUFDDU',    // bass/fifth anchors under driving eighths
    style: { stagger: 0.014, ring: 1.05, decay: 5.4, amp: 0.62, bassAmp: 0.4, bassRing: 0.34, mutedAmp: 0.4, accents: [1.28, 0.82, 1.05, 0.88, 1.18, 0.82, 1.0, 0.88] },
    chords: ['E', 'A', 'B', 'A'],
    notes: 'I-IV-V-IV. Endless loop, big chorus.'
  },
  {
    name: 'Funk Vamp',
    key: 'Em', bpm: 104, pattern: 'xdxUxdRu',   // scratches, stabs, tiny fill
    style: { stagger: 0.008, mutedStagger: 0.005, ring: 0.36, mutedRing: 0.10, decay: 10, mutedDecay: 26, amp: 0.5, mutedAmp: 0.42, riff: [0, 2, 3], riffStep: 0.13, riffAmp: 0.16, riffRing: 0.13, accents: [1.22, 0.62, 1.08, 0.64, 1.18, 0.62, 0.98, 0.64] },
    chords: ['Em7', 'A7'], beats: [8, 8],
    notes: 'Dorian. 2 bars each. Great for solos.'
  },
  {
    name: 'Bluesy Jam',
    key: 'A', bpm: 84, pattern: 'B-DRF-D-',     // shuffle comp with blues third riff
    style: { swing: 1.32, stagger: 0.018, ring: 1.15, decay: 4.8, amp: 0.56, bassAmp: 0.38, bassRing: 0.42, riff: [0, 3, 4, 7], riffStep: 0.16, riffAmp: 0.2, riffRing: 0.18, riffDecay: 9.5, accents: [1.28, 0.78, 1.0, 0.72, 1.18, 0.78, 1.0, 0.72] },
    chords: ['A7', 'D7', 'A7', 'E7', 'D7', 'A7'], beats: [16, 8, 8, 4, 4, 8],
    notes: '12-bar shuffle. Keys comp, guitar leads.'
  },
  {
    name: 'Singer-Songwriter',
    key: 'D', bpm: 112, pattern: 'B-DU-UDU',
    style: { stagger: 0.024, ring: 2.1, decay: 2.8, amp: 0.56, bassAmp: 0.32, accents: [1.12, 0.84, 0.96, 0.9, 0.78, 1.08, 0.86, 0.98] },
    chords: ['D', 'A', 'Bm', 'G'],
    notes: 'Everyone knows it. Capo 0.'
  },
  {
    name: 'Jazzy Turnaround',
    key: 'C', bpm: 120, pattern: 'B-D-',        // bass then compact comped stab
    style: { stagger: 0.006, ring: 0.58, decay: 8.5, amp: 0.5, bassAmp: 0.34, bassRing: 0.28, accents: [1.18, 0.7, 0.86, 0.72] },
    chords: ['Cmaj7', 'A7', 'Dm7', 'G7'], beats: [2, 2, 2, 2],
    notes: 'I-vi7-ii7-V7. Two beats each.'
  },
  {
    name: 'Moody Anthem',
    key: 'Am', bpm: 76, pattern: 'A-A-A-A-',    // slow broken chord pulse
    style: { stagger: 0.030, ring: 2.2, decay: 2.5, amp: 0.5, arpSeq: [0, 2, 1, 2, 0, 2, 1, 2], arpOct: 4, arpAmp: 0.36, arpRing: 1.15, arpDecay: 2.4, accents: [1.18, 0.82, 0.8, 0.82, 1.02, 0.78, 0.8, 0.78] },
    chords: ['Am', 'F', 'C', 'G'],
    notes: 'i-VI-III-VII in Am. Cinematic.'
  },
  {
    // Visions of Atlantis, "Master the Hurricane" (Pirates, 2022).
    // Generic practice arrangement; no verified recording-key/tuning claim.
    name: 'Master the Hurricane',
    key: 'Em', bpm: 100, pattern: 'B-DU-DUD',   // epic symphonic-metal anthem
    style: { stagger: 0.02, ring: 1.7, decay: 3.4, amp: 0.6, bassAmp: 0.42, bassRing: 0.5, arpAmp: 0.2, arpRing: 1.0, accents: [1.26, 0.84, 1.04, 0.9, 0.82, 1.06, 0.9, 1.0] },
    chords: ['Em', 'D', 'C', 'G'],
    notes: 'Visions of Atlantis. Em practice arrangement; recording riffs not transcribed.'
  },
  {
    // Metallica-inspired downpicking exercise, not the recorded riff chart.
    name: 'Master of Puppets',
    key: 'Em', bpm: 212, pattern: 'dddDdddD',   // relentless downpicked chug
    style: { stagger: 0.005, ring: 0.42, mutedRing: 0.07, decay: 10, mutedDecay: 26, amp: 0.62, bassAmp: 0.48, bassRing: 0.28, mutedAmp: 0.46, accents: [1.36, 0.66, 0.72, 1.1, 1.28, 0.66, 0.72, 1.06] },
    chords: ['Em', 'D', 'C', 'B'],
    notes: 'Metallica-inspired practice loop. Downpicked eighths; recording riffs not transcribed.'
  },
  {
    // Black Pumas, "Colors" ("All my favorite colors"). Simplified soul comp.
    // Chart: https://www.rendevuke.com/uploads/songs/Black%20Pumas%20-%20Colors_1064.pdf
    name: 'Colors',
    key: 'F#m', bpm: 90, pattern: 'B-DU-UDU',
    style: { stagger: 0.022, ring: 1.7, decay: 3.4, amp: 0.56, bassAmp: 0.34, accents: [1.12, 0.8, 1.0, 0.86, 0.8, 1.06, 0.86, 0.98] },
    chords: ['F#m', 'A', 'E', 'C#7', 'F#m'], beats: [8, 8, 4, 4, 8],
    notes: 'Black Pumas. All my favorite colors. 2-2-1-1-2 bars; simplified groove. E# = F on keys.'
  },
  {
    // Caamp: https://www.e-chords.com/chords/caamp/by-and-by
    // Open G shapes; capo 2 sounds in A. Simplified accompaniment.
    name: 'By and By',
    key: 'G', bpm: 100, pattern: 'D-D--UDU',
    style: { stagger: 0.018, ring: 1.35, decay: 4.0, amp: 0.54, accents: [1.12, 0.8, 1.05, 0.8, 0.8, 0.86, 1.0, 0.86] },
    chords: ['G', 'D', 'Em', 'C'], beats: [4, 4, 4, 4],
    notes: 'Caamp. Verse/chorus practice loop; 1 bar each. Set Capo to 2 for recording key A. Bridge next page.'
  },
  {
    name: 'By and By: bridge',
    key: 'G', bpm: 100, pattern: 'D-D--UDU',
    style: { stagger: 0.018, ring: 1.35, decay: 4.0, amp: 0.54, accents: [1.12, 0.8, 1.05, 0.8, 0.8, 0.86, 1.0, 0.86] },
    chords: ['Am', 'D', 'G', 'Em'], beats: [4, 4, 4, 4],
    notes: 'Caamp. Simplified bridge loop; 1 bar each. Finish Am-D-G. Capo 2 for recording key A.'
  },
  {
    // Pigeons Playing Ping Pong, "Hit The Ground Runnin'" (2025).
    // Opening four-chord phrase, looped for practice.
    // Chart: https://akkordov.net/akkordi/pigeons-playing-ping-pong/822008-hit-the-ground-runnin
    name: "Hit the Ground Runnin'",
    key: 'Eb', bpm: 95, pattern: 'D-xU-xU-',
    style: { stagger: 0.008, mutedStagger: 0.005, ring: 0.55, mutedRing: 0.10, decay: 7, mutedDecay: 24, amp: 0.5, mutedAmp: 0.3, accents: [1.12, 0.7, 0.8, 1.0, 0.86, 0.7, 0.8, 1.0] },
    chords: ['Eb', 'Cm', 'Gm', 'Ab'], beats: [4, 4, 4, 4],
    notes: 'Pigeons Playing Ping Pong. Opening phrase practice loop in Eb; 4 beats each. Approx. tempo and funk strum.'
  }
];

function measureFont(ctx, size, sample) {
  ctx.setFont(size);
  var m = ctx.measureText(sample || 'Ag');
  return Math.max(size, m.height || 0);
}

function rhythmLegend(pattern) {
  var labels = { D: 'D down', U: 'U up', d: 'd muted down', u: 'u muted up',
    x: 'x muted down', B: 'B bass', F: 'F fifth', A: 'A arpeggio', R: 'R fill', '-': '- rest' };
  var seen = {}, parts = [];
  for (var i = 0; i < pattern.length; i++) {
    var ch = pattern.charAt(i);
    if (!seen[ch] && labels[ch]) { seen[ch] = true; parts.push(labels[ch]); }
  }
  return parts.join(' / ');
}

// Draw one full progression page into the box at (x, y, w) with availH height.
// hlChord (optional) is the sounding chord — its diagram gets a frame; hlIdx
// (optional, -1 = none) is the index in the sequence to invert while playing.
function drawProgPage(ctx, env, p, x, y, w, availH, hlChord, hlIdx, playing, activeStringsByChord) {
  var bottom = y + availH;
  var capo = env.state.capo || 0;

  ctx.setColor(THEME.ink);

  // Key badge: responsive box with the (transposed) key letter scaled to fill.
  var badgeW = uiTouchSize(env, 116, { min: 100, max: 148 });
  var badgeH = uiTouchSize(env, 100, { min: 88, max: 128 });
  var bx = x, by = y;
  if (playing) {
    ctx.fillRect(fl(bx), fl(by), fl(badgeW), fl(badgeH));
    ctx.setColor(THEME.bg);
  } else {
    ctx.setLineWidth(uiLine(env, 2));
    ctx.strokeRect(fl(bx), fl(by), fl(badgeW), fl(badgeH));
    ctx.setLineWidth(1);
  }
  env.hitZone(bx, by, badgeW, badgeH, 'strum');
  var keyDisp = transposeChord(p.key, capo);
  var keyFS = Math.min(fitFont(ctx, keyDisp, badgeW - 20, KEY_FS, FONT.title, 'bold'),
                       badgeH - 18);
  var keyH = measureFont(ctx, keyFS, keyDisp);
  ctx.setFont(keyFS, 'bold');
  var km = ctx.measureText(keyDisp);
  ctx.fillText(keyDisp, fl(bx + (badgeW - km.width) / 2), fl(by + (badgeH - keyH) / 2));
  ctx.setColor(THEME.ink);

  // Right of the badge: name / chord sequence / notes as one block,
  // vertically centered against the badge so the tall key letter is balanced.
  // The notes wrap to as many lines as needed (no truncation).
  var tx = bx + badgeW + PAD;
  var tw = x + w - tx;
  var nameFS = FONT.heading;            // 28, bold: the page's title
  ctx.setFont(nameFS, 'bold');
  var nH = Math.max(nameFS, ctx.measureText(p.name).height || 0);
  var cH = measureFont(ctx, FONT.body, 'X');
  var noH = measureFont(ctx, FONT.small, 'X');
  var g = Math.max(6, Math.round(GAP * 0.9));
  ctx.setFont(FONT.small);
  var noteLines = wrapText(ctx, p.notes, tw);
  var notesH = noteLines.length * noH + (noteLines.length - 1) * 2;
  var blockH = nH + g + cH + g + notesH;
  var ty = by + Math.max(0, (badgeH - blockH) / 2);

  ctx.setFont(nameFS, 'bold');
  ctx.fillText(truncateText(ctx, p.name, tw), fl(tx), fl(ty));
  ty += nH + g;
  // Chord sequence drawn token-by-token so the sounding chord can invert.
  ctx.setFont(FONT.body);
  ctx.clip(fl(tx), fl(ty - 2), fl(tw), fl(cH + 4));
  var sx = tx, sep = '  -  ', sepW = ctx.measureText(sep).width;
  for (var si = 0; si < p.chords.length; si++) {
    var tok = transposeChord(p.chords[si], capo);
    var tokW = ctx.measureText(tok).width;
    if (si === hlIdx) {
      ctx.setColor(THEME.ink);
      ctx.fillRect(fl(sx - 3), fl(ty - 2), fl(tokW + 6), fl(cH + 2));
      ctx.setColor(THEME.bg); ctx.fillText(tok, fl(sx), fl(ty)); ctx.setColor(THEME.ink);
    } else {
      ctx.fillText(tok, fl(sx), fl(ty));
    }
    sx += tokW;
    if (si < p.chords.length - 1) { ctx.fillText(sep, fl(sx), fl(ty)); sx += sepW; }
  }
  ctx.unclip();
  ty += cH + g;
  ctx.setFont(FONT.small);
  for (var nl = 0; nl < noteLines.length; nl++) {
    ctx.fillText(noteLines[nl], fl(tx), fl(ty));
    ty += noH + 2;
  }

  // The fingerings start below the badge, or below the text if it runs longer.
  var detailY = Math.max(by + badgeH, ty) + Math.max(12, Math.round(GAP * 1.5));
  ctx.setFont(FONT.small);
  var rhythm = 'Eighths: ' + p.pattern.split('').join(' ') +
               (p.style && p.style.swing ? ' (shuffle)' : ' (straight)');
  var rhythmLines = wrapText(ctx, rhythm + '\n' + rhythmLegend(p.pattern), w);
  for (var rl = 0; rl < rhythmLines.length; rl++) {
    ctx.fillText(rhythmLines[rl], fl(x), fl(detailY));
    detailY += noH + 2;
  }
  detailY += GAP;

  // Row of guitar/keys fingerings, scaled to fill the remaining space.
  var uniq = uniqueChords(p.chords);
  var n = uniq.length;
  // The x/o markers are centred on the outer strings, so each diagram paints
  // half a glyph past its own grid on both sides. Without that in the gutter,
  // the last marker of one chord touches the first marker of the next.
  var gap = Math.max(CELL_GAP, GAP) + MARK_FS;
  // Width: fit n grids across, capped so a 2-chord vamp isn't grotesque.
  var dw = Math.min(170, (w - (n - 1) * gap) / n);
  // Height: fill from cellTop to the bottom, minus the text rows around the grid.
  var cellTop = detailY;
  var chrome = cellMarkH() + cellNameH() + cellKeysH();
  var gridH = Math.max(80, (bottom - cellTop) - chrome);
  var maxGridH = dw * 2.6;             // keep a sane fret aspect ratio
  if (gridH > maxGridH) {
    cellTop += (gridH - maxGridH) / 2; // center the block in the leftover space
    gridH = maxGridH;
  }
  var cellW = dw + gap;
  var totalW = n * dw + (n - 1) * gap;
  var startX = x + Math.max(0, (w - totalW) / 2);
  var cellFullH = cellMarkH() + gridH + cellNameH() + cellKeysH();
  for (var c = 0; c < n; c++) {
    var cellX = startX + c * cellW;
    // Highlight the sounding chord with a bold frame (drawn behind the cell).
    if (hlChord && uniq[c] === hlChord) {
      ctx.setColor(THEME.ink);
      ctx.setLineWidth(uiLine(env, 3));
      ctx.strokeRect(fl(cellX - GAP), fl(cellTop - GAP), fl(dw + GAP * 2), fl(cellFullH + GAP * 2));
      ctx.setLineWidth(1);
    }
    drawChordCell(ctx, uniq[c], cellX, cellTop, dw, gridH, capo,
                  activeStringsByChord && activeStringsByChord[uniq[c]]);
    // Touch a diagram to strum that chord.
    env.hitZone(cellX, cellTop, dw, cellFullH, 'play:' + uniq[c]);
  }
}

// Controls dropdown anchored under the header menu icon. A full-screen scrim
// (registered first, so the dropdown's own zones win) closes it on outside tap.
function drawControls(ctx, env, s, topY) {
  var w = env.w, h = env.h;
  var capo = s.capo || 0, bpm = s.bpm || 90;

  // Tap-anywhere-outside (and the menu icon) closes — last zone registered
  // wins, and the dropdown buttons below are registered after this.
  env.hitZone(0, 0, w, h, 'menu_scrim');

  var rowH = uiTouchSize(env, 60, { min: 52, max: 72 });
  var pad = GAP;
  var bw = uiTouchSize(env, 56, { min: 48, max: 66 });
  ctx.setFont(FONT.body);
  var labelW = ctx.measureText('Tempo').width;
  ctx.setFont(FONT.heading);
  var valueW = ctx.measureText('240 bpm').width + GAP * 2;
  var cw = Math.min(w - PAD * 2, Math.max(360, pad * 2 + labelW + GAP * 2 + bw * 2 + valueW));
  var ch = pad * 2 + rowH * 4 + GAP * 3;
  var cx = w - PAD - cw, cy = topY;

  ctx.setColor(THEME.bg); ctx.fillRect(fl(cx), fl(cy), fl(cw), fl(ch));
  ctx.setColor(THEME.ink); ctx.setLineWidth(uiLine(env, 2)); ctx.strokeRect(fl(cx), fl(cy), fl(cw), fl(ch)); ctx.setLineWidth(1);

  var ix = cx + pad, iw = cw - pad * 2;
  var ry = cy + pad;

  // Stepper row: label left, [-] value [+] right.
  function stepperRow(label, value, downId, upId) {
    ctx.setColor(THEME.ink); ctx.setFont(FONT.body);
    ctx.fillText(label, fl(ix), fl(midTextY(ctx, ry, rowH)));
    var vw = Math.max(1, Math.min(valueW, iw - labelW - GAP * 2 - bw * 2));
    var px = ix + iw - bw, vx = px - vw, mx = vx - bw;
    drawKey(ctx, env, '−', mx, ry, bw, rowH, downId, { size: FONT.heading });
    drawKey(ctx, env, '+', px, ry, bw, rowH, upId, { size: FONT.heading });
    ctx.setColor(THEME.ink);
    var vFS = fitFont(ctx, value, vw - 4, FONT.heading, FONT.small, 'bold');
    var vm = ctx.measureText(value);
    ctx.fillText(value, fl(vx + (vw - vm.width) / 2), fl(midTextY(ctx, ry, rowH)));
    ry += rowH + GAP;
  }

  stepperRow('Capo', capo ? ('' + capo) : 'Off', 'capo_down', 'capo_up');
  stepperRow('Tempo', bpm + ' bpm', 'bpm_down', 'bpm_up');

  ctx.setFont(FONT.body);
  drawButton(ctx, env, s.metroOn ? 'Stop metronome' : 'Start metronome',
             ix, ry, iw, rowH, 'metro', { filled: !!s.metroOn, size: FONT.body });
  ry += rowH + GAP;
  drawButton(ctx, env, s.progOn ? 'Stop progression' : 'Play progression',
             ix, ry, iw, rowH, 'menu_strum', { filled: !!s.progOn, size: FONT.body });
}

module.exports = {
  name: 'app.chords',
  params: {},

  init: function(env) {
    initState(env, { page: 0, capo: 0, bpm: 90, metroOn: false, menuOpen: false, progOn: false });
    useNativeMix(env);
  },

  // All input lives here, NOT in render(). render() runs an unbounded number of
  // times per input pulse -- the Kindle runner alone renders twice for a pager
  // tap and eight times for a stepper tap, and each pass re-applied every
  // `hit === ...` branch below. That is what "one tap skips two pages" was, and
  // the same multiplication silently moved tempo by 40bpm per tap. onInput is
  // called once per event and clears the pulse, so a step is a step.
  onInput: function(events, env) {
    var s = env.state;
    useNativeMix(env);
    return eachInputEvent(env, events, function(env) {
      var hit = env.input.hit, t = env.input.text;
      var canAudio = audioAvailable(env);

      // Back closes the menu instead of the screen, but only while it is open;
      // otherwise decline and let the runtime pop the nav stack. A popped app
      // singleton is kept alive, not destroyed (docs/architecture.md,
      // "Navigation, instances and state saves"), so destroy() never runs on
      // Back: silence the progression and the metronome here, or they keep
      // playing over whatever screen is underneath.
      if (backPressed(env)) {
        if (s.menuOpen) { s.menuOpen = false; return claimed(); }
        leaveScreen(env, s);
        return false;
      }

      var pageRes = pageListInput(env, {
        totalPages: PROGS.length, stateKey: 'page', wrap: false
      });
      if (pageRes.handled) return claimed(pageRes.repaint);

      // ── Controls input (menu dropdown + quick capo keys + touch-to-play) ──
      if (hit === 'menu') { s.menuOpen = !s.menuOpen; return claimed(); }
      else if (hit === 'flow') { openAudioFlowModal(env); return claimed(); }
      else if (hit === 'menu_scrim') { s.menuOpen = false; return claimed(); }
      if (hit === 'capo_up' || t === '+') { s.capo = Math.min(7, (s.capo || 0) + 1); return claimed(); }
      if (hit === 'capo_down' || t === '-') { s.capo = Math.max(0, (s.capo || 0) - 1); return claimed(); }

      var bpmChanged = false;
      if (hit === 'bpm_up') { s.bpm = Math.min(240, (s.bpm || 90) + 5); bpmChanged = true; }
      if (hit === 'bpm_down') { s.bpm = Math.max(40, (s.bpm || 90) - 5); bpmChanged = true; }

      if (hit === 'metro') {
        if (!canAudio) {
          s.metroOn = false;
          s.progOn = false;
          markAudioUnavailable(env, s);
        } else {
          s.metroOn = !s.metroOn;
          if (s.progOn && _synth) {
            _synth.metroOn = !!s.metroOn;
            if (_synth.metroOn) {
              _synth.nextBeat = Math.round(Math.ceil(_synth.frame / _synth.beatFrames) * _synth.beatFrames);
            }
          } else if (s.metroOn) metroStart(env, s, s.bpm || 90);
          else metroStop(env);
        }
        return claimed();
      } else if (bpmChanged && s.progOn) {
        if (canAudio) startProgression(env, s, PROGS[s.page || 0], s.page || 0);
        else { s.progOn = false; markAudioUnavailable(env, s); }
      } else if (bpmChanged && s.metroOn) {
        if (canAudio) metroSetTempo(env, s, s.bpm || 90);
        else { s.metroOn = false; markAudioUnavailable(env, s); }
      }
      if (bpmChanged) return claimed();

      // Play progression toggles to Stop while it's running.
      if (hit === 'strum' || hit === 'menu_strum') {
        if (s.progOn && _synth) { stopProgression(env, s); }
        else if (!canAudio) {
          markAudioUnavailable(env, s);
        } else {
          var pp = PROGS[s.page || 0];
          startProgression(env, s, pp, s.page || 0);
        }
        return claimed();
      }
      // Touch a chord diagram to strum just that chord. Kindle no-audio mode keeps
      // the diagram highlight as a visual-only strum.
      if (hit && hit.indexOf('play:') === 0) {
        _playToken++;
        _synth = null;
        var cn = hit.slice(5);
        var cp = PROGS[s.page || 0];
        var cbpm = s.bpm || cp.bpm || 90;
        var touchBeats = touchChordBeats(cp);
        if (!canAudio) {
          startVisualChord(env, s, cn, cbpm, touchBeats);
          markAudioUnavailable(env, s);
        } else {
          var renderStart = clockMs(env);
          var chordU8 = renderChord(cn, s.capo || 0, cbpm, cp.pattern, cp.style, touchBeats);
          var sampleView = new Int16Array(chordU8.buffer, chordU8.byteOffset, chordU8.length / 2);
          var samplePeak = 0;
          for (var pi = 0; pi < sampleView.length; pi++) samplePeak = Math.max(samplePeak, Math.abs(sampleView[pi]));
          env.log('audio one-shot render chord=' + cn + ' bytes=' + chordU8.length +
                  ' peak=' + samplePeak + ' native=' + !!_native +
                  ' ms=' + (clockMs(env) - renderStart).toFixed(1));
          var chordStart = clockMs(env);
          audioPlay(env, chordU8, function() {
            if (s.metroOn && !s.progOn) metroStart(env, s, s.bpm || cbpm || 90);
          });
          s.progOn = false;
          s.streamIdx = null;
          var playMs = genreChordMs(cbpm, touchBeats);
          s.playSeq = [cn]; s.playBounds = [playMs]; s.playStart = chordStart + AUDIO_VISUAL_OFFSET_MS;
          s.playUntil = s.playStart + playMs; s.playingPage = s.page || 0;
        }
        return claimed();
      }

      return false;
    });
  },

  // Retained tree (uiTreeMode): header, the "visual only" notice, one
  // progression per page as a ui.pageList, and the controls dropdown on top.
  // Without a layer engine render() paints the same tree.
  layout: function(env) { return uiTreeMode(env) ? chordsTree(env) : null; },

  render: function(ctx, env) {
    ctx.clear(THEME.bg);
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, chordsTree(env));
  },

  destroy: function(env) {
    audioStop(env);
    env.cancelTimers();
  }
};

function chordsTree(env) {
  var w = env.w, h = env.h, s = env.state;
  var pcmStatus = _out.status(env);
  if (pcmStatus) {
    if (_synth && !pcmStatus.playing) {
      _playToken++; _synth = null; s.progOn = false; s.metroOn = false; s.playUntil = 0;
    }
  }

  // Hot reload keeps env.state but resets module audio vars. If playback was
  // persisted as "on", the UI can otherwise stop a nonexistent synth instead
  // of starting a fresh one.
  if (s.progOn && !_synth) {
    s.progOn = false;
    s.streamIdx = null;
    s.playUntil = 0;
  }
  if (s.metroOn && !_synth && !s.progOn) {
    s.metroOn = false;
  }

  var nowMs = clockMs(env);

  // Which chord/string should be visible when the e-ink refresh lands?
  // Progressions use AudioTrack playback-head prediction; one-shots fall back
  // to the older wall-clock segment estimate because they are pre-rendered.
  var activeChord = null, activeIdx = -1, activeStringsByChord = null;
  var vis = progressionVisualState(s, nowMs);
  if (vis) {
    activeIdx = vis.idx;
    activeChord = vis.chord;
    activeStringsByChord = vis.strings;
    s.streamIdx = activeIdx;
    env.timeout(!layersAnimate(env) ? 1000 : 45);
  } else if (s.playUntil && nowMs < s.playUntil && s.playSeq && s.playBounds) {
    var el = Math.max(0, nowMs - s.playStart), idx = 0;
    while (idx < s.playBounds.length && el >= s.playBounds[idx]) idx++;
    if (idx < s.playSeq.length) { activeChord = s.playSeq[idx]; activeIdx = idx; }
    var nextB = s.playStart + (s.playBounds[idx] || (s.playUntil - s.playStart));
    env.timeout(Math.max(20, Math.min(nextB, s.playUntil) - nowMs + 5));
  } else if (s.playUntil) {
    s.playUntil = 0; s.playSeq = null;
  }

  // All settings live behind the header menu (filled while metronome runs).
  var hdr = ui.header(env, 'Chords',
    { actions: [{ id: 'menu', icon: 'menu', filled: !!s.metroOn }, { id: 'flow', label: 'Flow' }] });
  var y = uiHeaderHeight(env);
  var hdrY = y;
  var nodes = [hdr];
  if (s.audioNoticeUntil && nowMs < s.audioNoticeUntil) {
    var noticeY = y;
    nodes.push(ui.canvas({
      key: 'notice', x: 0, y: noticeY, w: w, h: FONT.small + GAP * 2,
      origin: 'widget', zones: true, transition: _UI_CUT, deps: [w, noticeY],
      draw: function(ctx) {
        ctx.setColor(THEME.ink);
        ctx.setFont(FONT.small);
        centerText(ctx, 'Visual only on Kindle', noticeY, w);
      }
    }).enter({ opacity: 1, scale: 1 }));
    y += FONT.small + GAP * 2;
    if (env.timeout) env.timeout(Math.min(800, s.audioNoticeUntil - nowMs + 20));
  }

  // One progression per page; the page control is the same compact footer
  // pager the home screen and terminal use, so the body above is free for
  // big diagrams.
  var pagerIndicatorH = uiCompactPagerHeight(env);
  var pagerH = pagerIndicatorH + GAP;
  var areaY = y;
  var areaH = h - areaY - pagerH;

  var page = Math.max(0, Math.min(PROGS.length - 1, s.page || 0));
  s.page = page;
  // Selecting a progression adopts its natural tempo (until manually changed).
  if (s.lastPage !== page) {
    s.lastPage = page;
    var np = PROGS[page];
    var nb = np.bpm;
    if (nb && nb !== s.bpm) {
      s.bpm = nb;
    }
    if (s.progOn) startProgression(env, s, np, page);
    else if (s.metroOn) metroSetTempo(env, s, s.bpm || nb || 90);   // keep the click in step
  }

  var capo = s.capo || 0;
  nodes.push(ui.pageList(env, {
    items: PROGS.length,
    y: areaY,
    h: areaH,
    rowH: areaH,           // one progression fills the page
    cols: 1,
    stateKey: 'page',
    wrap: false,
    // The compact footer pager, where render() drew it.
    indicator: { x: PAD, y: h - GAP - pagerIndicatorH, w: w - PAD * 2, h: pagerIndicatorH },
    // The sounding page repaints with the highlight; every page with the capo.
    version: function(p) {
      var onPage = (p === s.playingPage);
      return [capo, onPage ? [activeChord, s.progOn ? activeIdx : -1, !!s.progOn,
                              activeStringsByChord ? JSON.stringify(activeStringsByChord) : null] : null];
    },
    renderItem: function(i, ix, iy, cw, ctx) {
      var onPage = (i === s.playingPage);
      var hl = onPage ? activeChord : null;
      var hlIdx = (onPage && s.progOn) ? activeIdx : -1;  // sequence highlight
      drawProgPage(ctx, env, PROGS[i], ix + 4, iy + GAP, cw - 8, areaH - GAP * 2,
                   hl, hlIdx, onPage && s.progOn, onPage ? activeStringsByChord : null);
    }
  }));

  // Controls dropdown on top of everything, anchored under the header. It
  // spans the screen: its scrim zone closes it on an outside tap.
  if (s.menuOpen) {
    var pressed = env.input.pressed || null;  // lint-render-input: allow
    nodes.push(ui.canvas({
      key: 'menu', x: 0, y: 0, w: w, h: h, z: 30,
      origin: 'widget', zones: true, transition: _UI_CUT,
      deps: [w, h, hdrY, capo, s.bpm || 90, !!s.metroOn, !!s.progOn, pressed],
      draw: function(ctx) { drawControls(ctx, env, s, hdrY - GAP); }
    }).enter({ opacity: 1, scale: 1 }));
  }
  return ui.zstack({ key: 'chords' }, nodes);
}
