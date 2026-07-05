// Grilling helper: meat doneness target temperatures (°F + °C) for beef & pork,
// plus a continuous flip metronome — it counts up and ticks once each minute,
// double-ticking every `flipSec` seconds (adjustable in 30s steps) as the cue
// to flip the meat. It never stops on its own. Ticks play on STREAM_MUSIC so
// they mix over / on top of
// whatever the Radio app is playing — you hear them while listening to radio.
// E-ink: black-on-white, big readable rows.

// ── Audio: pure-JS PCM tick synth -> Android AudioTrack via the JNI bridge ──
// Same approach as apps/media/chords: build 16-bit mono PCM in JS, copy into a
// Java byte[] (env.jni.writeBuffer), feed one reused MODE_STREAM track. Using
// STREAM_MUSIC means the tick mixes with the FM radio audio instead of ducking
// or replacing it, so it's audible "over the radio".
var SR = 44100;
var STREAM_MUSIC = 3, CH_MONO = 4, PCM16 = 2, MODE_STREAM = 1;

// Module-level handles (NOT env.cache — the active widget is null inside async
// JNI callbacks, so a cache write there silently no-ops). Cleaned in destroy().
var _atClass = null, _tickTrack = null;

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

// A beep with a fundamental + octave harmonic (fatter/louder), exponentially
// decayed with a short tail fade so the note-off doesn't pop. Lower `decay` +
// longer `durSec` = a longer-sustaining, louder-sounding tone.
function addClick(buf, startFrame, freq, amp, decay, durSec) {
  var dur = Math.round(SR * durSec);
  var end = Math.min(buf.length, startFrame + dur);
  var fade = Math.round(SR * 0.012);             // 12ms release fade
  for (var f = startFrame; f < end; f++) {
    var t = (f - startFrame) / SR;
    var envd = Math.exp(-decay * t);
    var rel = (end - f) < fade ? (end - f) / fade : 1;
    var w = Math.sin(2 * Math.PI * freq * t) + 0.35 * Math.sin(2 * Math.PI * freq * 2 * t);
    buf[f] += w * envd * rel * amp;
  }
}

// Build a buffer of `count` beeps. 1 = minute progress tick (short, crisp);
// 2 = flip cue (loud + long double beep); 3 = finished chime. Peaks near full
// scale are intentional — a touch of clip makes the flip cue cut through radio.
function renderTicks(count) {
  var loud = count >= 2;                          // flip / done are the emphatic cues
  var amp    = loud ? 0.92 : 0.6;
  var decay  = loud ? 3    : 45;                  // slow decay -> long sustain
  var durSec = loud ? 0.6  : 0.05;               // flip beep sustains ~0.6s
  var gap    = Math.round(SR * (loud ? 0.72 : 0.15));
  var freq   = count >= 3 ? 2500 : (loud ? 2000 : 2000);
  var frames = gap * count + Math.round(SR * (durSec + 0.06));
  var buf = new Float32Array(frames);
  for (var i = 0; i < count; i++) addClick(buf, i * gap, freq, amp, decay, durSec);
  return floatToPcm16(buf);
}

function withAudioTrackClass(env, cb) {
  if (_atClass != null) { cb(_atClass); return; }
  if (!env.jni) return;
  env.jni.findClass('android/media/AudioTrack', function(e, clsH) {
    if (e || clsH == null) { env.log('grill audio findClass: ' + e); return; }
    _atClass = clsH;
    cb(clsH);
  });
}

function withTickTrack(env, cb) {
  if (_tickTrack != null) { cb(_tickTrack); return; }
  withAudioTrackClass(env, function(clsH) {
    env.jni.callStatic('android/media/AudioTrack', 'getMinBufferSize', '(III)I',
      [SR, CH_MONO, PCM16], function(eM, minBuf) {
        var buf = Math.max((minBuf | 0) || 8192, 8192);
        env.jni.newObject(clsH, '(IIIIII)V',
          [STREAM_MUSIC, SR, CH_MONO, PCM16, buf, MODE_STREAM], function(e, tr) {
            if (e || tr == null) { env.log('grill tick track: ' + e); return; }
            _tickTrack = tr;
            cb(tr);
          });
      });
  });
}

// Play a one-shot PCM buffer through the reused streaming track.
function playPcm(env, u8) {
  var n = u8.length;
  withTickTrack(env, function(tr) {
    env.jni.call(tr, 'pause', '()V', [], function() {
      env.jni.call(tr, 'flush', '()V', [], function() {
        env.jni.call(tr, 'play', '()V', [], function() {
          env.jni.newArray('byte', n, function(e, ba) {
            if (e || ba == null) { env.log('grill newArray: ' + e); return; }
            env.jni.writeBuffer(ba, u8);
            env.jni.call(tr, 'write', '([BII)I', [ba, 0, n], function(e3) {
              if (e3) env.log('grill write: ' + e3);
              env.jni.release(ba);
            });
          });
        });
      });
    });
  });
}

function playTicks(env, count) { playPcm(env, renderTicks(count)); }

function audioStop(env) {
  if (_tickTrack == null) return;
  var h = _tickTrack;
  _tickTrack = null;
  env.jni.call(h, 'pause', '()V', [], function() {});
  env.jni.call(h, 'release', '()V', [], function() { env.jni.release(h); });
}

// ── Doneness data. °F is authoritative; °C is rounded. ──────────────────────
var MEATS = {
  beef: {
    label: 'Beef (steak)',
    rows: [
      { name: 'Rare',        f: 125 },
      { name: 'Medium-rare', f: 130 },
      { name: 'Medium',      f: 140 },
      { name: 'Medium-well', f: 150 },
      { name: 'Well done',   f: 160 }
    ],
    note: 'USDA safe min 145°F, rest 3 min. Ground beef 160°F.'
  },
  pork: {
    label: 'Pork (chops/roast)',
    rows: [
      { name: 'Medium-rare', f: 145 },
      { name: 'Medium',      f: 150 },
      { name: 'Well done',   f: 160 },
      { name: 'Ground pork', f: 160 }
    ],
    note: 'USDA safe min 145°F, rest 3 min. Ground pork 160°F.'
  }
};

function cFromF(f) { return Math.round((f - 32) * 5 / 9); }

function fmtTimer(ms) {
  if (ms < 0) ms = 0;
  var s = Math.round(ms / 1000);
  var m = Math.floor(s / 60);
  s = s % 60;
  return pad2(m) + ':' + pad2(s);
}

module.exports = {
  name: 'app.grill',
  params: {},

  init(env) {
    initState(env, {
      meat: 'beef', running: false, startedAt: null, accum: 0,
      lastMin: 0, lastFlip: 0, flipSec: 120, sound: true
    });
  },

  render(ctx, env) {
    var W = env.w, H = env.h, s = env.state;

    if (handleBack(env)) return;

    var meat = MEATS[s.meat] ? s.meat : 'beef';

    // --- controls ---
    if (env.input.hit === 'sound') s.sound = !s.sound;
    if (env.input.hit === 'tab:beef') { s.meat = 'beef'; meat = 'beef'; }
    else if (env.input.hit === 'tab:pork') { s.meat = 'pork'; meat = 'pork'; }

    // Flip interval (how often to double-tick "flip now") — 30-second steps.
    if (env.input.hit === 'flip-') s.flipSec = Math.max(30, s.flipSec - 30);
    else if (env.input.hit === 'flip+') s.flipSec = Math.min(1800, s.flipSec + 30);

    if (env.input.hit === 'startstop' || env.input.key === 'Enter') {
      if (s.running) {
        s.accum += Date.now() - s.startedAt;   // bank elapsed, pause
        s.running = false; s.startedAt = null;
        env.cancelTimers();
      } else {
        s.running = true;
        s.startedAt = Date.now();
        env.timer(1000);
      }
    } else if (env.input.hit === 'reset') {
      s.running = false; s.startedAt = null;
      s.accum = 0; s.lastMin = 0; s.lastFlip = 0;
      env.cancelTimers();
    }

    // --- continuous count-up + metronome ticks ---
    // Double tick every `flipSec` seconds (the cue to flip); single tick each
    // minute in between as a progress beat. When a flip lands on a minute the
    // double wins. Never stops on its own — it's a metronome, not a timer.
    var elapsed = s.accum + (s.running ? Date.now() - s.startedAt : 0);
    if (s.running) {
      var flips = Math.floor(elapsed / (s.flipSec * 1000));
      var mins = Math.floor(elapsed / 60000);
      if (flips > s.lastFlip) { if (s.sound) playTicks(env, 2); }
      else if (mins > s.lastMin) { if (s.sound) playTicks(env, 1); }
      s.lastFlip = flips;
      s.lastMin = mins;
      env.timer(1000);
    }

    // ---------------- draw ----------------
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    var y = drawHeader(ctx, env, 'Grill', {
      action: { label: s.sound ? 'Sound On' : 'Muted', id: 'sound', filled: s.sound }
    });
    y += GAP;

    // meat tabs
    var tabH = 50;
    var tabW = Math.floor((W - PAD * 2 - GAP) / 2);
    ctx.setFont(FONT.section);
    drawButton(ctx, env, 'Beef', PAD, y, tabW, tabH, 'tab:beef', { filled: meat === 'beef' });
    drawButton(ctx, env, 'Pork', PAD + tabW + GAP, y, tabW, tabH, 'tab:pork', { filled: meat === 'pork' });
    y += tabH + GAP;

    ctx.setColor('#000000');
    ctx.setFont(FONT.small);
    ctx.fillText(MEATS[meat].label + ' — target internal temp', PAD, y);
    y += FONT.small + GAP;

    // Lay the timer block out from the BOTTOM up (device usable height is ~755,
    // not 800, so a fixed top-anchored block overflows). These y's anchor to H.
    var bh = 46;
    var srTop = H - PAD - bh;                // Start/Stop + Reset row
    var adjTop = srTop - GAP - bh;           // Flip -/+ row
    var infoTop = adjTop - GAP - FONT.small; // "flip every / next flip" line
    var heroTop = infoTop - 4 - FONT.hero;   // elapsed count-up
    var timerRuleY = heroTop - GAP;          // separator above the block

    var noteH = FONT.label + GAP;
    var tableBottom = timerRuleY - noteH - GAP;

    var fCol = W - PAD - 150;
    var cCol = W - PAD - 70;
    ctx.setFont(FONT.small);
    ctx.fillText('°F', fCol, y);
    ctx.fillText('°C', cCol, y);
    y += FONT.small + 4;
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + GAP;

    var rows = MEATS[meat].rows;
    var rowH = Math.max(48, Math.floor((tableBottom - y - GAP) / rows.length));
    for (var i = 0; i < rows.length; i++) {
      var ry = y + i * rowH;
      var mid = ry + Math.floor((rowH - FONT.section) / 2);
      ctx.setColor('#000000');
      ctx.setFont(FONT.body);
      ctx.fillText(rows[i].name, PAD, mid + (FONT.section - FONT.body) / 2);
      ctx.setFont(FONT.section);
      ctx.fillText('' + rows[i].f, fCol, mid);
      ctx.fillText('' + cFromF(rows[i].f), cCol, mid);
      ctx.setColor('#CCCCCC');
      ctx.fillRect(PAD, ry + rowH - 1, W - PAD * 2, 1);
    }

    // note
    var ny = tableBottom + GAP;
    ctx.setColor('#000000');
    ctx.setFont(FONT.label);
    var noteLines = wrapText(ctx, MEATS[meat].note, W - PAD * 2);
    ctx.fillText(noteLines[0], PAD, ny);

    // timer block (anchored bottom-up above) — continuous flip metronome
    ctx.setColor('#000000');
    ctx.fillRect(PAD, timerRuleY, W - PAD * 2, RULE);

    // elapsed count-up
    ctx.setFont(FONT.hero);
    centerText(ctx, fmtTimer(elapsed), heroTop, W);

    // flip status: interval + time until the next flip cue
    var flipMs = s.flipSec * 1000;
    var nextFlipMs = (Math.floor(elapsed / flipMs) + 1) * flipMs - elapsed;
    ctx.setFont(FONT.small);
    var info = 'Flip every ' + fmtTimer(flipMs) +
      (s.running ? '  ·  next flip in ' + fmtTimer(nextFlipMs) : '');
    centerText(ctx, info, infoTop, W);

    // flip-interval adjust (30-second steps)
    var bw = Math.floor((W - PAD * 2 - GAP * 2) / 3);
    ctx.setFont(FONT.section);
    drawButton(ctx, env, '-', PAD, adjTop, bw, bh, 'flip-', {});
    ctx.setFont(FONT.body);
    var lbl = 'Flip ' + fmtTimer(flipMs);
    var lm = ctx.measureText(lbl);
    ctx.setColor('#000000');
    ctx.fillText(lbl, PAD + bw + GAP + Math.floor((bw - lm.width) / 2), adjTop + Math.floor((bh - lm.height) / 2));
    ctx.setFont(FONT.section);
    drawButton(ctx, env, '+', PAD + (bw + GAP) * 2, adjTop, bw, bh, 'flip+', {});

    var bw2 = Math.floor((W - PAD * 2 - GAP) / 2);
    ctx.setFont(FONT.section);
    drawButton(ctx, env, s.running ? 'Stop' : 'Start', PAD, srTop, bw2, bh, 'startstop', { filled: !s.running });
    drawButton(ctx, env, 'Reset', PAD + bw2 + GAP, srTop, bw2, bh, 'reset', {});
  },

  destroy(env) {
    env.cancelTimers();
    audioStop(env);
  }
};
