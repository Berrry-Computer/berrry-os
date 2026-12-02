// Guitar tuner. Captures mic through lib/_mic.js (AudioRecord / env.microphone),
// runs YIN pitch detection on a sliding window, snaps to the nearest standard
// guitar string and shows cents-off on a needle meter.

var SR     = 22050;     // sample rate
var WIN    = 2048;      // analysis window in samples (~93 ms)
var BUFSZ  = WIN * 2 * 4; // OS-side ring buffer (PCM_16BIT, 4 windows)

// Standard guitar tuning, low → high
var STRINGS = [
  { name: 'E2', midi: 40, freq:  82.4069 },
  { name: 'A2', midi: 45, freq: 110.0000 },
  { name: 'D3', midi: 50, freq: 146.8324 },
  { name: 'G3', midi: 55, freq: 195.9977 },
  { name: 'B3', midi: 59, freq: 246.9417 },
  { name: 'E4', midi: 64, freq: 329.6276 },
];
var NOTE = ['C','C#','D','D#','E','F','F#','G','G#','A','A#','B'];

// Microphone session (lib/_mic.js): AudioRecord on Android, env.microphone
// on iOS. Kept in a module var so a widget reload starts a fresh one.
var Mic = require('_mic');
var _mic = Mic.listener({ sampleRate: SR, window: WIN, bufferBytes: BUFSZ, tag: 'tuner' });

// Latest detection
var _freq    = 0;        // Hz, 0 = no detection
var _clarity = 0;        // 0..1, YIN confidence
var _rms     = 0;        // window RMS
var _lastHit = 0;        // last ms with a valid detection

function micAvailable(env) { return Mic.available(env); }

// One window per frame. A window with no pitch keeps the last reading; it
// goes stale (and the display blanks) 1.2s after the last real hit.
function pumpAudio(env) {
  var w = _mic.read(env);
  if (!w) return;
  var s = w.samples, n = w.length;
  var sum = 0;
  for (var i = 0; i < n; i++) sum += s[i] * s[i];
  _rms = Math.sqrt(sum / n);
  if (_rms < 0.008) { _freq = 0; _clarity = 0; return; }
  var p = yin(s, n, w.sampleRate);
  if (p.freq > 0) {
    _freq = p.freq;
    _clarity = p.clarity;
    _lastHit = Date.now();
  }
}

// YIN pitch detection — simplified: difference function +
// cumulative mean normalized + absolute-threshold + parabolic interp.
function yin(buf, n, sr) {
  var maxLag = (sr / 70) | 0;   // ~315 (covers low E2 with margin)
  var minLag = (sr / 500) | 0;  // ~44  (covers up to ~500 Hz, well above E4)
  if (maxLag > (n >> 1)) maxLag = n >> 1;

  var d = new Float32Array(maxLag + 1);
  for (var tau = minLag; tau <= maxLag; tau++) {
    var sum = 0;
    var lim = n - tau;
    for (var i = 0; i < lim; i++) {
      var diff = buf[i] - buf[i + tau];
      sum += diff * diff;
    }
    d[tau] = sum;
  }

  // Cumulative mean normalized
  var cmnd = new Float32Array(maxLag + 1);
  cmnd[0] = 1;
  var running = 0;
  for (var t = minLag; t <= maxLag; t++) {
    running += d[t];
    cmnd[t] = running > 0 ? d[t] * (t - minLag + 1) / running : 1;
  }

  // First local min below threshold
  var thr = 0.15;
  var tauEst = -1;
  for (var t2 = minLag + 1; t2 < maxLag; t2++) {
    if (cmnd[t2] < thr) {
      while (t2 + 1 < maxLag && cmnd[t2 + 1] < cmnd[t2]) t2++;
      tauEst = t2;
      break;
    }
  }
  if (tauEst < 0) return { freq: 0, clarity: 0 };

  // Parabolic interpolation
  var x0 = tauEst - 1, x2 = tauEst + 1;
  var s0 = cmnd[x0], s1 = cmnd[tauEst], s2 = cmnd[x2];
  var betterTau = tauEst;
  var denom = (s0 + s2 - 2 * s1);
  if (denom > 1e-9) betterTau = tauEst + 0.5 * (s0 - s2) / denom;

  return { freq: sr / betterTau, clarity: 1 - cmnd[tauEst] };
}

function noteFromFreq(f) {
  if (f <= 0) return null;
  var n = 12 * Math.log(f / 440) / Math.LN2 + 69;
  var nearest = Math.round(n);
  var cents = (n - nearest) * 100;
  var oct = Math.floor(nearest / 12) - 1;
  var name = NOTE[((nearest % 12) + 12) % 12];
  return { midi: nearest, name: name, octave: oct, cents: cents };
}

function nearestStringIdx(midi) {
  var best = 0, dBest = 1e9;
  for (var i = 0; i < STRINGS.length; i++) {
    var d = Math.abs(STRINGS[i].midi - midi);
    if (d < dBest) { dBest = d; best = i; }
  }
  return best;
}

module.exports = {
  name: 'app.tuner',
  params: {},

  init: function(env) {
    initState(env, { selectedStringMode: 'auto' }); // 'auto' or string index 0..5
    if (!micAvailable(env)) return;
    _freq = 0; _lastHit = 0;
    _mic.open(env);
  },

  // Input lives here; render() is draw-only so the 150ms audio timer never
  // re-applies a string selection.
  onInput: function(events, env) {
    return eachInputEvent(env, events, function(env) {
      var s = env.state;
      if (handleBack(env)) return true;
      if (!micAvailable(env)) return false;

      if (_mic.canRetry(env) && env.input.hit === 'mic_retry') { _mic.retry(env); return true; }
      var k = env.input.key;
      var hit = env.input.hit;
      var before = s.selectedStringMode;
      if (k === '`' || k === '0') s.selectedStringMode = 'auto';
      if (hit === 'mode_auto') s.selectedStringMode = 'auto';
      for (var i = 0; i < 6; i++) {
        if (k === String(i + 1) || hit === 'str_' + i) s.selectedStringMode = i;
      }
      return s.selectedStringMode !== before;
    });
  },

  // Retained tree (uiTreeMode): header, note readout, needle meter, status
  // line and string row as separate cards, so a 150ms audio tick repaints
  // only what the new reading changed. Without a layer engine render()
  // paints the same tree.
  layout: function(env) { return uiTreeMode(env) ? tunerTree(env) : null; },

  render: function(ctx, env) {
    // No capture backend (Kindle) means no mic at all. Bail before starting
    // the 150ms timer.
    if (!micAvailable(env)) {
      drawUnavailable(ctx, env, 'Tuner', 'The tuner needs microphone audio capture, which this device does not provide.');
      return;
    }
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, tunerTree(env));
  },

  destroy: function(env) {
    _mic.close(env);
    env.cancelTimers();
    _freq = 0;
    _clarity = 0;
    _rms = 0;
  }
};

function tunerTree(env) {
  if (!micAvailable(env)) return null;
  _mic.tick(env);
  pumpAudio(env);
  env.timer(!layersAnimate(env) ? 1000 : 150);

  var w = env.w, h = env.h, s = env.state;
  var pressed = env.input.pressed || null;  // lint-render-input: allow
  var kids = [ui.header(env, 'Tuner')];
  var y = uiHeaderHeight(env);

  var stale = (Date.now() - _lastHit) > 1200;
  var note = stale ? null : noteFromFreq(_freq);

  // Target string (auto = nearest detected, or manual override)
  var targetIdx;
  if (s.selectedStringMode === 'auto') {
    targetIdx = note ? nearestStringIdx(note.midi) : -1;
  } else {
    targetIdx = s.selectedStringMode;
  }

  // ===== Big note display =====
  // Every offset here used to be a pixel literal tuned for 600x800 (font 120,
  // +70/+130/+158, meter at y+290). Under dpi-scaled fonts the meter's scale
  // labels and the status line landed on each other, and the note itself
  // stayed small while everything around it grew. Stack it instead.
  var bigY = y + GAP;
  var bigFS = Math.round(FONT.jumbo * 1.4);
  var nameStr = note ? note.name : '--';
  var octave = note ? note.octave : null;
  var hz = _freq > 0 ? _freq.toFixed(1) + ' Hz' : '— Hz';
  var meterY = bigY + bigFS + GAP + FONT.body + Math.round(GAP / 2) + FONT.small + GAP * 2;
  kids.push(ui.canvas({
    key: 'note', x: 0, y: y, w: w, h: meterY - 6 - y, origin: 'widget', transition: _UI_CUT,
    deps: [w, y, nameStr, octave, hz, targetIdx],
    draw: function(ctx) {
      ctx.setColor('#000000');
      ctx.setFont(bigFS, 'bold');
      var nm = ctx.measureText(nameStr);
      var octaveW = FONT.title;
      var noteX = Math.round((w - nm.width - octaveW) / 2);
      ctx.fillText(nameStr, noteX, bigY);
      if (note) {
        ctx.setFont(FONT.title);
        ctx.fillText(String(octave), noteX + nm.width + Math.round(GAP / 2),
                     bigY + bigFS - FONT.title);
      }
      var stackY = bigY + bigFS + GAP;

      // Frequency readout
      ctx.setFont(FONT.body);
      centerText(ctx, hz, stackY, w);
      stackY += FONT.body + Math.round(GAP / 2);

      // Target line: target string name + freq
      if (targetIdx >= 0) {
        ctx.setFont(FONT.small);
        var tgt = STRINGS[targetIdx];
        centerText(ctx, 'Target ' + tgt.name + ' · ' + tgt.freq.toFixed(1) + ' Hz', stackY, w);
      }
    }
  }).enter({ opacity: 1, scale: 1 }));

  // ===== Cents needle meter =====
  var meterX = PAD + GAP * 2;
  var meterW = w - 2 * (PAD + GAP * 2);
  var meterH = Math.max(70, Math.round(bigFS * 0.55));
  var midX = meterX + meterW / 2;

  // Needle
  var displayCents = 0;
  var haveCents = false;
  if (note && targetIdx >= 0) {
    // Compute cents from TARGET, not from nearest semitone — so a flat
    // E2 at 80 Hz reads as e.g. -50 cents, not +95 from D#2.
    var tgt2 = STRINGS[targetIdx];
    displayCents = 1200 * Math.log(_freq / tgt2.freq) / Math.LN2;
    if (displayCents > 100) displayCents = 100;
    if (displayCents < -100) displayCents = -100;
    haveCents = true;
  }
  var nx = 0;
  if (haveCents) {
    var clamped = displayCents;
    if (clamped > 50) clamped = 50;
    if (clamped < -50) clamped = -50;
    nx = meterX + meterW * (clamped + 50) / 100;
  }
  var statusY = meterY + meterH + Math.round(GAP / 2) + FONT.small + GAP;
  kids.push(ui.canvas({
    key: 'meter', x: 0, y: meterY - 6, w: w, h: statusY - (meterY - 6), origin: 'widget', transition: _UI_CUT,
    deps: [w, meterY, meterH, haveCents, haveCents ? Math.round(nx * 4) : 0],
    // The card is translated, and a translated ctx rounds fractional rect and
    // text edges where the plain frame truncated them: fl() truncates first,
    // so the meter lands on the same pixels (lines keep their fractions).
    draw: function(ctx) {
      var fl = Math.floor;
      ctx.setColor('#000000');
      // Frame: a plain 2px edge (round 4)
      ctx.setLineWidth(uiLine(env, 2));
      ctx.strokeRect(meterX, meterY, meterW, meterH);
      // Tick marks at -50, -25, 0, +25, +50
      var ticks = [-50, -25, 0, 25, 50];
      ctx.setFont(FONT.small);
      for (var ti = 0; ti < ticks.length; ti++) {
        var tx = meterX + meterW * (ticks[ti] + 50) / 100;
        var th = (ticks[ti] === 0) ? meterH : meterH / 3;
        ctx.drawLine(tx, meterY, tx, meterY + th);
        var lbl = (ticks[ti] > 0 ? '+' : '') + ticks[ti];
        var lm = ctx.measureText(lbl);
        ctx.fillText(lbl, fl(tx - lm.width / 2), meterY + meterH + Math.round(GAP / 2));
      }
      // In-tune dead-zone band (±5 cents) — light gray
      var dzW = meterW * 10 / 100;
      ctx.setColor('#DDDDDD');
      ctx.fillRect(fl(midX - dzW / 2), meterY + 2, fl(dzW), meterH - 4);
      ctx.setColor('#000000');
      // Re-draw center line over the band
      ctx.setLineWidth(RULE);
      ctx.drawLine(midX, meterY, midX, meterY + meterH);

      if (haveCents) {
        ctx.setLineWidth(4);
        ctx.drawLine(nx, meterY - 6, nx, meterY + meterH + 6);
        ctx.fillPolygon([nx - 6, meterY - 6, nx + 6, meterY - 6, nx, meterY + 4]);
        ctx.setLineWidth(RULE);
      }
    }
  }).enter({ opacity: 1, scale: 1 }));

  // Status line under the meter
  var status, bold = false;
  var err = _mic.error(), perm = _mic.permState();
  if (err) status = err;
  else if (perm === 'requesting' || perm === 'unknown') status = 'Tap Allow on the mic prompt';
  else if (perm === 'checking') status = 'Checking permission...';
  else if (perm === 'denied') status = 'Mic permission denied';
  else if (!_mic.running()) status = 'Starting mic...';
  else if (stale) status = 'Play a string';
  else if (haveCents && Math.abs(displayCents) <= 5) { status = 'In tune'; bold = true; }
  else if (haveCents && displayCents < 0) status = 'Flat — tighten';
  else if (haveCents && displayCents > 0) status = 'Sharp — loosen';
  else status = '';
  var retry = !!(_mic.canRetry(env) && err);

  // ===== String row =====
  // Anchored off the real text heights: 90/22px from the bottom was two
  // lines' worth at 210dpi and less than one at 420dpi, where the mode hint
  // fell off the bottom of the screen entirely.
  var mc = env._ctx;
  mc.save();
  mc.setFont(FONT.small);
  var hintH = mc.measureText('Mg').height;
  mc.restore();
  var hintY = h - hintH - GAP * 2;
  // Round 4: the six strings are joined plain keys, the target one on.
  var keyH = Math.max(48, uiPx(env, 56));
  var strY = hintY - keyH - GAP * 2;

  kids.push(ui.canvas({
    key: 'status', x: 0, y: statusY, w: w, h: Math.max(1, strY - statusY), origin: 'widget', zones: true,
    transition: _UI_CUT, deps: [w, statusY, strY, status, bold, retry, pressed === 'mic_retry'],
    draw: function(ctx) {
      ctx.setColor('#000000');
      ctx.setFont(FONT.body, bold ? 'bold' : undefined);
      centerText(ctx, status, statusY, w);
      if (retry) {
        var retryY = meterY + meterH + FONT.small + FONT.body + GAP * 3;
        drawButton(ctx, env, 'Retry microphone', PAD, retryY, w - PAD * 2, FONT.body + PAD, 'mic_retry');
      }
    }
  }).enter({ opacity: 1, scale: 1 }));

  var mode = s.selectedStringMode;
  kids.push(ui.canvas({
    key: 'strings', x: 0, y: strY, w: w, h: h - strY, origin: 'widget', zones: true,
    transition: _UI_CUT, deps: [w, h, strY, hintY, keyH, targetIdx, mode, pressed],
    draw: function(ctx) {
      ctx.setColor('#000000');
      var strLabels = [];
      for (var si = 0; si < 6; si++) strLabels.push(STRINGS[si].name);
      ctx.setLineWidth(1);
      drawSegmented(ctx, env, strLabels, PAD, strY, w - PAD * 2, keyH, targetIdx, 'str_');

      // Mode hint
      ctx.setFont(FONT.small);
      var modeTxt = (mode === 'auto')
        ? 'Auto (1-6 to lock, ` for auto)'
        : 'Locked to ' + STRINGS[mode].name + '  (` for auto)';
      centerText(ctx, modeTxt, hintY, w);
      env.hitZone(0, hintY - GAP, w, hintH + GAP * 2, 'mode_auto');
    }
  }).enter({ opacity: 1, scale: 1 }));

  return ui.zstack({ key: 'tuner' }, kids);
}
