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
  'F':     [1, 3, 3, 2, 1, 1]
};

// Keys: notes to press, root first.
var KEYS = {
  'G': 'G B D',     'D': 'D F# A',    'Em': 'E G B',     'C': 'C E G',
  'E': 'E G# B',    'A': 'A C# E',    'B': 'B D# F#',    'Em7': 'E G B D',
  'A7': 'A C# E G', 'D7': 'D F# A C', 'E7': 'E G# B D',  'Bm': 'B D F#',
  'Cmaj7': 'C E G B', 'Dm7': 'D F A C', 'G7': 'G B D F', 'Am': 'A C E',
  'F': 'F A C'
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
  'F#': 6, 'Gb': 6, 'G': 7, 'G#': 8, 'Ab': 8, 'A': 9, 'A#': 10, 'Bb': 10, 'B': 11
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

// ── Audio: pure-JS PCM synth -> Android AudioTrack via the JNI bridge ──────
// No native code: we build a 16-bit mono PCM buffer in JS, bulk-copy it into a
// Java byte[] (env.jni.writeBuffer), then drive a MODE_STATIC AudioTrack.
var SR = 44100;
var STREAM_MUSIC = 3, CH_MONO = 4, PCM16 = 2, MODE_STATIC = 0, MODE_STREAM = 1;

// Live JNI handles. These MUST be module-level vars, not env.cache: env.cache
// keys off the *active widget*, which is null inside async JNI callbacks, so a
// cache write from a callback silently no-ops. Module vars persist across
// renders and are writable from callbacks (and destroy() cleans them on reload).
var _atClass = null, _metroTrack = null, _streamTrack = null;

function noteFreq(note, octave) {
  var idx = NOTE_IDX[note];
  if (idx == null) return 0;
  var midi = 12 * (octave + 1) + idx;   // C4 = 60
  return 440 * Math.pow(2, (midi - 69) / 12);
}

// Add a plucked-ish decaying tone (fundamental + a couple harmonics) into buf.
function addTone(buf, startFrame, durFrames, freq, amp) {
  if (!freq) return;
  var end = Math.min(buf.length, startFrame + durFrames);
  for (var f = startFrame; f < end; f++) {
    var t = (f - startFrame) / SR;
    var e = Math.exp(-3.5 * t);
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

function floatToPcm16(buf) {
  var u8 = new Uint8Array(buf.length * 2);
  for (var i = 0; i < buf.length; i++) {
    var v = buf[i];
    if (v > 1) v = 1; else if (v < -1) v = -1;
    var s = (v * 32767) | 0;
    u8[i * 2] = s & 0xff;
    u8[i * 2 + 1] = (s >> 8) & 0xff;
  }
  return u8;
}

// One metronome beat: short tick then silence to fill 60/bpm seconds (loops).
function renderBeat(bpm) {
  var frames = Math.round(SR * 60 / bpm);
  var buf = new Float32Array(frames);
  var click = Math.round(SR * 0.02);
  for (var i = 0; i < click; i++) {
    var t = i / SR;
    buf[i] = Math.sin(2 * Math.PI * 2000 * t) * Math.exp(-60 * t) * 0.3;
  }
  return floatToPcm16(buf);
}

// Strum one chord's notes into buf starting at frame `base`, ringing for dur.
function strumInto(buf, base, notes, durFrames) {
  var stag = Math.round(SR * 0.028);
  var amp = 0.55 / Math.sqrt(Math.max(1, notes.length));
  for (var ni = 0; ni < notes.length; ni++) {
    addTone(buf, base + ni * stag, durFrames - ni * stag, noteFreq(notes[ni], 3), amp);
  }
}

// Play the whole progression in time. Each chord is held for beats[i] beats
// (default 4 = one bar) and RE-STRUMMED every bar it's held — so a chord that
// spans several bars is struck once per bar, not left ringing the whole time.
function renderProgression(chords, capo, bpm, beats) {
  var beatFrames = SR * (60 / (bpm || 90));
  var barFrames = Math.round(beatFrames * 4);
  // Lay out strum events bar-by-bar across the whole progression.
  var events = [], pos = 0;
  for (var ci = 0; ci < chords.length; ci++) {
    var held = Math.round(beatFrames * ((beats && beats[ci]) || 4));
    var end = pos + held;
    var notes = transposeNotes(KEYS[chords[ci]] || '', capo).split(' ');
    for (var t = pos; t < end - 1; t += barFrames) {
      events.push({ at: t, dur: Math.min(barFrames, end - t), notes: notes });
    }
    pos = end;
  }
  var buf = new Float32Array(pos + Math.round(beatFrames * 2)); // ring-out tail
  for (var e = 0; e < events.length; e++) {
    // Ring a touch past the bar so strums overlap naturally, not hard-cut.
    strumInto(buf, events[e].at, events[e].notes,
              events[e].dur + Math.round(beatFrames));
  }
  normalize(buf, 0.92);   // chords ride loud, clearly above the metronome
  return floatToPcm16(buf);
}

// Resolve (and cache) the AudioTrack class handle, then call cb(classHandle).
function withAudioTrackClass(env, cb) {
  if (_atClass != null) { cb(_atClass); return; }
  env.jni.findClass('android/media/AudioTrack', function(e, clsH) {
    if (e || clsH == null) { env.log('audio findClass: ' + e); return; }
    _atClass = clsH;
    cb(clsH);
  });
}

// pause() + release() issued as INDEPENDENT tasks (not nested) so neither can
// block the other, and release() destroys the native track => guaranteed silence.
function releaseHandle(env, h) {
  if (h == null) return;
  env.jni.call(h, 'pause', '()V', [], function() {});
  env.jni.call(h, 'release', '()V', [], function() { env.jni.release(h); });
}

// ── One persistent streaming track for chords/progression ──────────────────
// Creating a fresh AudioTrack per tap leaks them — AudioFlinger caps live
// tracks (~32) and then every new track is born uninitialized + silent
// (status -12). So we keep ONE MODE_STREAM track, reuse it, and just feed it
// new PCM: pause -> flush (drop the old sound) -> play -> write.
function withStreamTrack(env, cb) {
  if (_streamTrack != null) { cb(_streamTrack); return; }
  withAudioTrackClass(env, function(clsH) {
    env.jni.callStatic('android/media/AudioTrack', 'getMinBufferSize', '(III)I',
      [SR, CH_MONO, PCM16], function(eM, minBuf) {
        var buf = Math.max((minBuf | 0) || 8192, 8192);
        env.jni.newObject(clsH, '(IIIIII)V',
          [STREAM_MUSIC, SR, CH_MONO, PCM16, buf, MODE_STREAM], function(e, tr) {
            if (e || tr == null) { env.log('audio stream track: ' + e); return; }
            _streamTrack = tr;
            cb(tr);
          });
      });
  });
}

// Play a one-shot PCM buffer through the shared streaming track.
function audioPlay(env, u8) {
  var n = u8.length;
  withStreamTrack(env, function(tr) {
    env.jni.call(tr, 'pause', '()V', [], function() {
      env.jni.call(tr, 'flush', '()V', [], function() {
        env.jni.call(tr, 'play', '()V', [], function() {
          env.jni.newArray('byte', n, function(e, ba) {
            if (e || ba == null) { env.log('audio newArray: ' + e); return; }
            env.jni.writeBuffer(ba, u8);
            // Blocking stream write feeds the track; returns as audio drains.
            env.jni.call(tr, 'write', '([BII)I', [ba, 0, n], function(e3, w2) {
              if (e3) env.log('audio write: ' + e3);
              else if (w2 != null && w2 < 0) env.log('audio write rc ' + w2);
              env.jni.release(ba);
            });
          });
        });
      });
    });
  });
}

// Silence the shared streaming track but keep it for reuse (pause + flush).
function stopStream(env) {
  if (_streamTrack == null) return;
  env.jni.call(_streamTrack, 'pause', '()V', [], function() {});
  env.jni.call(_streamTrack, 'flush', '()V', [], function() {});
}

// ── Metronome: a single looping MODE_STATIC track (also reused, no leak) ──
function metroStart(env, bpm) {
  metroStop(env);
  var u8 = renderBeat(bpm), n = u8.length;
  withAudioTrackClass(env, function(clsH) {
    env.jni.newArray('byte', n, function(e, ba) {
      if (e || ba == null) { env.log('metro newArray: ' + e); return; }
      env.jni.writeBuffer(ba, u8);
      env.jni.newObject(clsH, '(IIIIII)V',
        [STREAM_MUSIC, SR, CH_MONO, PCM16, n, MODE_STATIC], function(e2, tr) {
          if (e2 || tr == null) { env.log('metro track: ' + e2); env.jni.release(ba); return; }
          if (_metroTrack != null) releaseHandle(env, _metroTrack); // safety vs races
          _metroTrack = tr;
          env.jni.call(tr, 'write', '([BII)I', [ba, 0, n], function() {
            env.jni.call(tr, 'setLoopPoints', '(III)I', [0, (n / 2) | 0, -1], function() {
              env.jni.call(tr, 'play', '()V', [], function(e5) {
                if (e5) env.log('metro play: ' + e5);
                env.jni.release(ba);
              });
            });
          });
        });
    });
  });
}

function metroStop(env) {
  if (_metroTrack == null) return;
  var h = _metroTrack;
  _metroTrack = null;
  releaseHandle(env, h);
}

// Tear everything down (widget destroy).
function audioStop(env) {
  metroStop(env);
  if (_streamTrack != null) {
    var s = _streamTrack;
    _streamTrack = null;
    releaseHandle(env, s);
  }
}

// Strum a single chord (touch-to-play on a diagram) — fixed ring, tempo-free.
function renderChord(name, capo) {
  var dur = Math.round(SR * 1.8);
  var buf = new Float32Array(dur);
  strumInto(buf, 0, transposeNotes(KEYS[name] || '', capo).split(' '), dur);
  normalize(buf, 0.92);
  return floatToPcm16(buf);
}

// Glanceable-from-a-distance text sizes for the diagrams. These are the
// upper caps (FONT scale tokens, already DPI-scaled natively); fitFont()
// shrinks toward the min only when a label would overflow its box.
var MARK_FS = FONT.body;     // x / o markers above the nut
var NAME_FS = FONT.hero;     // chord name under the grid (42)
var KEYS_FS = FONT.section;  // keys notes line (20)
var KEY_FS  = FONT.jumbo;    // key badge letter (64)

// Largest font in [minFS, maxFS] whose rendered width fits maxW.
function fitFont(ctx, text, maxW, maxFS, minFS) {
  for (var fs = maxFS; fs > minFS; fs -= 2) {
    ctx.setFont(fs);
    if (ctx.measureText(text).width <= maxW) return fs;
  }
  return minFS;
}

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
function drawChordCell(ctx, name, x, y, dw, gridH, semi) {
  var shape = SHAPES[name];
  var label = transposeChord(name, semi || 0);
  var markH = cellMarkH();
  var gridY = y + markH;
  if (dw == null) dw = DIAG_W;
  if (gridH == null) gridH = DIAG_GRID_H;
  var strings = 6, frets = 4;
  var colW = dw / (strings - 1);
  var rowH = gridH / frets;

  ctx.setColor('#000000');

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

  // x / o markers above nut + finger dots
  ctx.setFont(MARK_FS);
  var dotR = Math.min(colW, rowH) * 0.40;
  for (var i = 0; i < strings; i++) {
    var fret = shape ? shape[i] : 0;
    var cx = x + i * colW;
    if (fret < 0) {
      var xm = ctx.measureText('x');
      ctx.fillText('x', cx - xm.width / 2, y);
    } else if (fret === 0) {
      var om = ctx.measureText('o');
      ctx.fillText('o', cx - om.width / 2, y);
    } else if (fret <= frets) {
      ctx.fillCircle(cx, gridY + (fret - 0.5) * rowH, dotR);
    }
  }

  // Chord name (centered) + keys notes line below, each scaled to fill dw.
  var ny = gridY + gridH + 4;
  var nameFS = fitFont(ctx, label, dw, NAME_FS, FONT.title);
  var lm = ctx.measureText(label);
  ctx.fillText(label, x + (dw - lm.width) / 2, ny);

  var keys = transposeNotes(KEYS[name] || '', semi || 0);
  if (keys) {
    var keysFS = fitFont(ctx, keys, dw, KEYS_FS, FONT.small);
    var kw = ctx.measureText(keys).width;
    ctx.fillText(keys, x + (dw - kw) / 2, ny + cellNameH());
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
var PROGS = [
  {
    name: 'Easy Starter',
    key: 'G', bpm: 120,
    chords: ['G', 'D', 'Em', 'C'],
    notes: 'I-V-vi-IV. Open chords, anthemic.'
  },
  {
    name: 'Classic Rock',
    key: 'E', bpm: 132,
    chords: ['E', 'A', 'B', 'A'],
    notes: 'I-IV-V-IV. Endless loop, big chorus.'
  },
  {
    name: 'Funk Vamp',
    key: 'Em', bpm: 104,
    chords: ['Em7', 'A7'], beats: [8, 8],
    notes: 'Dorian. 2 bars each. Great for solos.'
  },
  {
    name: 'Bluesy Jam',
    key: 'A', bpm: 84,
    chords: ['A7', 'D7', 'A7', 'E7', 'D7', 'A7'], beats: [16, 8, 8, 4, 4, 8],
    notes: '12-bar shuffle. Keys comp, guitar leads.'
  },
  {
    name: 'Singer-Songwriter',
    key: 'D', bpm: 112,
    chords: ['D', 'A', 'Bm', 'G'],
    notes: 'Everyone knows it. Capo 0.'
  },
  {
    name: 'Jazzy Turnaround',
    key: 'C', bpm: 120,
    chords: ['Cmaj7', 'A7', 'Dm7', 'G7'], beats: [2, 2, 2, 2],
    notes: 'ii-V-I, two beats each.'
  },
  {
    name: 'Moody Anthem',
    key: 'Am', bpm: 76,
    chords: ['Am', 'F', 'C', 'G'],
    notes: 'vi-IV-I-V. Cinematic.'
  }
];

function measureFont(ctx, size, sample) {
  ctx.setFont(size);
  var m = ctx.measureText(sample || 'Ag');
  return Math.max(size, m.height || 0);
}

// Draw one full progression page into the box at (x, y, w) with availH height.
// hlChord (optional) is the chord currently sounding — its diagram gets a frame.
function drawProgPage(ctx, env, p, x, y, w, availH, hlChord) {
  var bottom = y + availH;
  var capo = env.state.capo || 0;

  ctx.setColor('#000000');

  // Key badge: responsive box with the (transposed) key letter scaled to fill.
  var badgeW = uiTouchSize(env, 116, { min: 100, max: 148 });
  var badgeH = uiTouchSize(env, 100, { min: 88, max: 128 });
  var bx = x, by = y;
  ctx.setLineWidth(RULE);
  ctx.strokeRect(bx, by, badgeW, badgeH);
  var keyDisp = transposeChord(p.key, capo);
  var keyFS = Math.min(fitFont(ctx, keyDisp, badgeW - 20, KEY_FS, FONT.title),
                       badgeH - 18);
  ctx.setFont(keyFS);
  var keyH = measureFont(ctx, keyFS, keyDisp);
  var km = ctx.measureText(keyDisp);
  ctx.fillText(keyDisp, bx + (badgeW - km.width) / 2, by + (badgeH - keyH) / 2);

  // Right of the badge: name / chord sequence / notes as one block,
  // vertically centered against the badge so the tall key letter is balanced.
  // The notes wrap to as many lines as needed (no truncation).
  var tx = bx + badgeW + PAD;
  var tw = x + w - tx;
  var nameFS = FONT.heading;            // 28 — bigger title
  var nH = measureFont(ctx, nameFS, p.name);
  var cH = measureFont(ctx, FONT.body, 'X');
  var noH = measureFont(ctx, FONT.small, 'X');
  var g = Math.max(6, Math.round(GAP * 0.9));
  ctx.setFont(FONT.small);
  var noteLines = wrapText(ctx, p.notes, tw);
  var notesH = noteLines.length * noH + (noteLines.length - 1) * 2;
  var blockH = nH + g + cH + g + notesH;
  var ty = by + Math.max(0, (badgeH - blockH) / 2);

  var seq = p.chords.map(function(c) { return transposeChord(c, capo); }).join('  -  ');
  ctx.setFont(nameFS);
  ctx.fillText(truncateText(ctx, p.name, tw), tx, ty);
  ty += nH + g;
  ctx.setFont(FONT.body);
  ctx.fillText(truncateText(ctx, seq, tw), tx, ty);
  ty += cH + g;
  ctx.setFont(FONT.small);
  for (var nl = 0; nl < noteLines.length; nl++) {
    ctx.fillText(noteLines[nl], tx, ty);
    ty += noH + 2;
  }

  // The fingerings start below the badge, or below the text if it runs longer.
  var detailY = Math.max(by + badgeH, ty) + Math.max(12, Math.round(GAP * 1.5));

  // Row of guitar/keys fingerings, scaled to fill the remaining space.
  var uniq = uniqueChords(p.chords);
  var n = uniq.length;
  var gap = Math.max(CELL_GAP, GAP);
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
      ctx.setColor('#000000');
      ctx.setLineWidth(RULE + 3);
      ctx.strokeRect(cellX - GAP, cellTop - 6, dw + GAP * 2, cellFullH + 12);
      ctx.setLineWidth(1);
    }
    drawChordCell(ctx, uniq[c], cellX, cellTop, dw, gridH, capo);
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
  var cw = Math.min(360, w - PAD * 2);
  var ch = pad * 2 + rowH * 4 + GAP * 3;
  var cx = w - PAD - cw, cy = topY;

  ctx.setColor('#FFFFFF'); ctx.fillRect(cx, cy, cw, ch);
  ctx.setColor('#000000'); ctx.setLineWidth(RULE); ctx.strokeRect(cx, cy, cw, ch);

  var ix = cx + pad, iw = cw - pad * 2;
  var ry = cy + pad;

  // Stepper row: label left, [-] value [+] right.
  function stepperRow(label, value, downId, upId) {
    ctx.setColor('#000000'); ctx.setFont(FONT.body);
    ctx.fillText(label, ix, ry + (rowH - FONT.body) / 2);
    var bw = uiTouchSize(env, 56, { min: 48, max: 66 });
    var vw = 92;
    var px = ix + iw - bw, vx = px - vw, mx = vx - bw;
    ctx.setFont(FONT.heading);
    drawButton(ctx, env, '-', mx, ry, bw, rowH, downId);
    drawButton(ctx, env, '+', px, ry, bw, rowH, upId);
    ctx.setColor('#000000');
    var vFS = fitFont(ctx, value, vw - 4, FONT.heading, FONT.small);
    var vm = ctx.measureText(value);
    ctx.fillText(value, vx + (vw - vm.width) / 2, ry + (rowH - vFS) / 2);
    ry += rowH + GAP;
  }

  stepperRow('Capo', capo ? ('' + capo) : 'off', 'capo_down', 'capo_up');
  stepperRow('Tempo', bpm + ' bpm', 'bpm_down', 'bpm_up');

  drawButton(ctx, env, s.metroOn ? 'Stop metronome' : 'Start metronome',
             ix, ry, iw, rowH, 'metro', { filled: !!s.metroOn });
  ry += rowH + GAP;
  drawButton(ctx, env, s.progOn ? 'Stop progression' : 'Play progression',
             ix, ry, iw, rowH, 'strum', { filled: !!s.progOn });
}

module.exports = {
  name: 'app.chords',
  params: {},

  init: function(env) {
    initState(env, { page: 0, capo: 0, bpm: 90, metroOn: false, menuOpen: false, progOn: false });
  },

  render: function(ctx, env) {
    if (handleBack(env)) return;
    var w = env.w, h = env.h, s = env.state;
    var hit = env.input.hit, t = env.input.text;

    // ── Controls input (menu dropdown + quick capo keys + touch-to-play) ──
    if (hit === 'menu') s.menuOpen = !s.menuOpen;
    else if (hit === 'menu_scrim') s.menuOpen = false;
    if (hit === 'capo_up' || t === '+') s.capo = Math.min(7, (s.capo || 0) + 1);
    if (hit === 'capo_down' || t === '-') s.capo = Math.max(0, (s.capo || 0) - 1);

    var bpmChanged = false;
    if (hit === 'bpm_up') { s.bpm = Math.min(240, (s.bpm || 90) + 5); bpmChanged = true; }
    if (hit === 'bpm_down') { s.bpm = Math.max(40, (s.bpm || 90) - 5); bpmChanged = true; }

    if (hit === 'metro') {
      s.metroOn = !s.metroOn;
      if (s.metroOn) metroStart(env, s.bpm || 90);
      else metroStop(env);
    } else if (bpmChanged && s.metroOn) {
      metroStart(env, s.bpm || 90);   // restart at new tempo
    }

    var nowMs = Number(env.system.time);
    // Play progression toggles to Stop while it's running.
    if (hit === 'strum') {
      if (s.progOn) { stopStream(env); s.progOn = false; s.playUntil = 0; }
      else {
        var pp = PROGS[s.page || 0];
        var bpm = s.bpm || pp.bpm || 90;
        audioPlay(env, renderProgression(pp.chords, s.capo || 0, bpm, pp.beats));
        // Cumulative chord-end times (ms) for the highlight stepping.
        var bounds = [], acc = 0, beatMs = (60 / bpm) * 1000;
        for (var bi = 0; bi < pp.chords.length; bi++) {
          acc += ((pp.beats && pp.beats[bi]) || 4) * beatMs;
          bounds.push(acc);
        }
        s.progOn = true;
        s.playSeq = pp.chords.slice();
        s.playBounds = bounds;
        s.playStart = nowMs;
        s.playUntil = nowMs + acc + 400;
        s.playingPage = s.page || 0;
      }
    }
    // Touch a chord diagram to strum just that chord — auto-stops a progression
    // (audioPlay pause/flushes the shared track first).
    if (hit && hit.indexOf('play:') === 0) {
      var cn = hit.slice(5);
      audioPlay(env, renderChord(cn, s.capo || 0));
      s.progOn = false;
      s.playSeq = [cn]; s.playBounds = [1800]; s.playStart = nowMs;
      s.playUntil = nowMs + 1800; s.playingPage = s.page || 0;
    }

    // Which chord is sounding right now? Drives the playing highlight; wake at
    // the next chord boundary so the highlight steps in time.
    var activeChord = null;
    if (s.playUntil && nowMs < s.playUntil && s.playSeq && s.playBounds) {
      var el = nowMs - s.playStart, idx = 0;
      while (idx < s.playBounds.length && el >= s.playBounds[idx]) idx++;
      if (idx < s.playSeq.length) activeChord = s.playSeq[idx];
      var nextB = s.playStart + (s.playBounds[idx] || (s.playUntil - s.playStart));
      env.timeout(Math.max(30, Math.min(nextB, s.playUntil) - nowMs + 20));
    } else if (s.playUntil) {
      s.playUntil = 0; s.playSeq = null; s.progOn = false;
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    // All settings live behind the header menu (filled while metronome runs).
    var y = drawHeader(ctx, env, 'Chords',
      { actions: [{ id: 'menu', icon: 'menu', filled: !!s.metroOn }] });
    y += GAP * 2;

    // One progression per page; the page control is the same compact footer
    // pager the home screen and terminal use, so the body above is free for
    // big diagrams.
    var pagerIndicatorH = uiCompactPagerHeight(env);
    var pagerH = pagerIndicatorH + GAP;
    var areaY = y;
    var areaH = h - areaY - pagerH;

    var res = pageList(ctx, env, {
      items: PROGS.length,
      y: areaY,
      h: areaH,
      rowH: areaH,           // one progression fills the page
      cols: 1,
      stateKey: 'page',
      wrap: false,
      indicator: false,      // draw the matching compact pager ourselves
      renderItem: function(i, ix, iy, cw) {
        var hl = (i === s.playingPage) ? activeChord : null;
        drawProgPage(ctx, env, PROGS[i], ix + 4, iy + GAP, cw - 8, areaH - GAP * 2, hl);
      }
    });

    drawPageIndicator(ctx, env, res.page, res.totalPages, PAD,
                      h - GAP - pagerIndicatorH, w - PAD * 2, pagerIndicatorH);

    // Selecting a progression adopts its natural tempo (until manually changed).
    if (s.lastPage !== res.page) {
      s.lastPage = res.page;
      var nb = PROGS[res.page].bpm;
      if (nb && nb !== s.bpm) {
        s.bpm = nb;
        if (s.metroOn) metroStart(env, nb);   // keep the click in step
      }
    }

    // Controls dropdown on top of everything, anchored under the header.
    if (s.menuOpen) drawControls(ctx, env, s, y - GAP);
  },

  destroy: function(env) {
    audioStop(env);
    env.cancelTimers();
  }
};
