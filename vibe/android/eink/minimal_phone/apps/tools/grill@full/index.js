// Grilling helper: meat doneness target temperatures (°F + °C) for beef & pork,
// plus a continuous flip metronome — it counts up and ticks once each minute,
// double-ticking every `flipSec` seconds (adjustable in 30s steps) as the cue
// to flip the meat. It never stops on its own. Ticks play on STREAM_MUSIC so
// they mix over / on top of
// whatever the Radio app is playing — you hear them while listening to radio.
// E-ink: black-on-white, big readable rows.

// ── Audio: pure-JS PCM tick synth -> lib/_tone.js ─────────────────────────
// Same approach as apps/media/chords: build 16-bit mono PCM in JS and feed one
// reused stream. `mix: true` keeps the tick on a backend that mixes over the
// FM radio instead of ducking or replacing it (Android's STREAM_MUSIC
// AudioTrack), so it's audible "over the radio"; a host stream that would
// pause other audio is not used, and there the metronome stays visual.
var SR = 44100;
var Tone = require('_tone');
var _out = Tone.stream({ sampleRate: SR, minBufferBytes: 8192, tag: 'grill', mix: true });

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

function playTicks(env, count) {
  // No mixing PCM output (Kindle, iOS) — the metronome stays visual.
  if (!_out.available(env)) return;
  _out.playOnce(env, renderTicks(count));
}

function audioStop(env) {
  _out.release(env);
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

function grillButtonH(env) {
  return Math.max(FONT.body + PAD, uiTouchSize(env, 52, { min: 48, max: 68 }));
}

function grillBottomPad(env) {
  return uiFooterBottomPad(env);
}

function centerInSpan(ctx, text, span, y) {
  var t = truncateText(ctx, text, span.w);
  var m = ctx.measureText(t);
  ctx.fillText(t, span.x + Math.floor((span.w - m.width) / 2), y);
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

  // Input is handled here; render() is draw-only.
  onInput(events, env) {
    return eachInputEvent(env, events, function(env) {
      if (handleBack(env)) return true;
      var s = env.state;
      var input = env.input || {};
      var hit = input.hit;

      if (hit === 'sound') { s.sound = !s.sound; return true; }
      if (hit === 'tab:beef') { s.meat = 'beef'; return true; }
      if (hit === 'tab:pork') { s.meat = 'pork'; return true; }

      // Flip interval (how often to double-tick "flip now") — 30-second steps.
      if (hit === 'flip-') { s.flipSec = Math.max(30, s.flipSec - 30); return true; }
      if (hit === 'flip+') { s.flipSec = Math.min(1800, s.flipSec + 30); return true; }

      if (hit === 'startstop' || input.key === 'Enter') {
        if (s.running) {
          s.accum += Date.now() - s.startedAt;   // bank elapsed, pause
          s.running = false; s.startedAt = null;
          env.cancelTimers();
        } else {
          s.running = true;
          s.startedAt = Date.now();
          env.timer(1000);
        }
        return true;
      }
      if (hit === 'reset') {
        s.running = false; s.startedAt = null;
        s.accum = 0; s.lastMin = 0; s.lastFlip = 0;
        env.cancelTimers();
        return true;
      }
      return false;
    });
  },

  // Retained tree (uiTreeMode): header card, the doneness table card (changes
  // with the meat) and the metronome card (repaints each second while it
  // runs). Without a layer engine render() paints the same tree.
  layout(env) { return uiTreeMode(env) ? grillTree(env) : null; },

  render(ctx, env) {
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, grillTree(env));
  },

  destroy(env) {
    env.cancelTimers();
    audioStop(env);
  }
};

function grillTree(env) {
  var W = env.w, H = env.h, s = env.state;

  var meat = MEATS[s.meat] ? s.meat : 'beef';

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

  // Where there is no tick output (Kindle) the toggle only ever promised a
  // sound that could not play, so drop it and say so — the timer itself
  // still works as a visual metronome.
  var caps = env.capabilities || {};
  var hasAudio = caps.audio !== false;
  var hopts = hasAudio
    ? { action: { label: s.sound ? 'Sound on' : 'Muted', id: 'sound', filled: s.sound } }
    : { action: { label: 'Silent', id: null } };
  var top = uiHeaderSlots(env, 'Grill', hopts).top;

  // Lay the timer block out from the bottom up using the shared safe-area
  // helpers. The current rounded display needs a larger bottom inset, while
  // 600x800 e-ink still gets compact rows.
  var footerInset = uiFooterHorizontalInset(env);
  var footerW = Math.max(1, W - footerInset * 2);
  var bh = grillButtonH(env);
  var srTop = H - grillBottomPad(env) - bh; // Start/Stop + Reset row
  var adjTop = srTop - GAP - bh;            // Flip -/+ row
  var infoTop = adjTop - GAP - FONT.small; // "flip every / next flip" line
  var heroTop = infoTop - 4 - FONT.hero;   // elapsed count-up
  var timerRuleY = heroTop - GAP;          // separator above the block

  var table = ui.canvas({
    key: 'table', x: 0, y: top, w: W, h: timerRuleY - top, origin: 'widget', zones: true,
    deps: [W, H, meat], transition: _UI_CUT,
    draw: function(ctx) {
      ctx.setColor('#FFFFFF');
      ctx.fillRect(0, top, W, timerRuleY - top);
      ctx.setColor('#000000');
      var y = top;
      // meat tabs: joined keys, the current one on (round 4 drawSegmented)
      var tabH = grillButtonH(env);
      drawSegmented(ctx, env, ['Beef', 'Pork'], PAD, y, W - PAD * 2, tabH,
                    meat === 'pork' ? 1 : 0, ['tab:beef', 'tab:pork']);
      y += tabH + GAP;

      ctx.setColor('#000000');
      ctx.setFont(FONT.small);
      ctx.fillText(truncateText(ctx, MEATS[meat].label + ' - target internal temp', W - PAD * 2), PAD, y);
      y += FONT.small + GAP;

      var noteMaxW = W - PAD * 2;
      ctx.setFont(FONT.label);
      var noteLines = wrapText(ctx, MEATS[meat].note, noteMaxW);
      if (noteLines.length > 2) noteLines = [noteLines[0], truncateText(ctx, noteLines.slice(1).join(' '), noteMaxW)];
      var noteH = noteLines.length * (FONT.label + 2);
      var tableBottom = timerRuleY - noteH - GAP * 2;

      var tempW = uiTouchSize(env, 90, { min: 72, max: 116 });
      var tableCols = layoutX(PAD, W - PAD * 2).split([-1, tempW, tempW], GAP);
      // Column heads: a caps section label, the units as plain captions; no
      // extra rule (round 4: the header's is the one rule).
      y += GAP;
      sectionLabel(ctx, env, 'Doneness', y);
      ctx.setFont(FONT.small);
      centerInSpan(ctx, '°F', tableCols[1], y);
      centerInSpan(ctx, '°C', tableCols[2], y);
      y += FONT.label + GAP;

      var rows = MEATS[meat].rows;
      var rowH = Math.max(48, Math.floor((tableBottom - y - GAP) / rows.length));
      for (var i = 0; i < rows.length; i++) {
        var ry = y + i * rowH;
        var mid = ry + Math.floor((rowH - FONT.section) / 2);
        ctx.setColor('#000000');
        ctx.setFont(FONT.body);
        ctx.fillText(truncateText(ctx, rows[i].name, tableCols[0].w), tableCols[0].x, mid + (FONT.section - FONT.body) / 2);
        ctx.setFont(FONT.section, 'bold');   // the row's key numbers
        centerInSpan(ctx, '' + rows[i].f, tableCols[1], mid);
        centerInSpan(ctx, '' + cFromF(rows[i].f), tableCols[2], mid);
        ctx.setColor('#CCCCCC');
        ctx.fillRect(PAD, ry + rowH - 1, W - PAD * 2, 1);
      }

      // note
      var ny = tableBottom + GAP;
      ctx.setColor('#000000');
      ctx.setFont(FONT.label);
      for (var ni = 0; ni < noteLines.length; ni++) {
        ctx.fillText(noteLines[ni], PAD, ny + ni * (FONT.label + 2));
      }
    }
  }).enter({ opacity: 1, scale: 1 });

  // timer block (anchored bottom-up above) — continuous flip metronome
  var flipMs = s.flipSec * 1000;
  var nextFlipMs = (Math.floor(elapsed / flipMs) + 1) * flipMs - elapsed;
  var info = 'Flip every ' + fmtTimer(flipMs) +
    (s.running ? '  ·  next flip in ' + fmtTimer(nextFlipMs) : '');
  var elapsedText = fmtTimer(elapsed);
  var timer = ui.canvas({
    key: 'timer', x: 0, y: timerRuleY, w: W, h: H - timerRuleY, origin: 'widget', zones: true,
    deps: [W, H, elapsedText, info, !!s.running, s.flipSec], transition: _UI_CUT,
    draw: function(ctx) {
      ctx.setColor('#FFFFFF');
      ctx.fillRect(0, timerRuleY, W, H - timerRuleY);
      ctx.setColor('#000000');
      ctx.fillRect(PAD, timerRuleY, W - PAD * 2, RULE);

      // elapsed count-up
      ctx.setFont(FONT.hero, 'bold');
      centerText(ctx, elapsedText, heroTop, W);

      // flip status: interval + time until the next flip cue
      ctx.setFont(FONT.small);
      centerText(ctx, info, infoTop, W);

      // flip-interval adjust (30-second steps)
      var sideW = Math.min(uiTouchSize(env, 132, { min: 96, max: 172 }), Math.floor((footerW - GAP * 2) * 0.3));
      var adjustCols = layoutX(footerInset, footerW).split([sideW, -1, sideW], GAP);
      drawButton(ctx, env, '−', adjustCols[0].x, adjTop, adjustCols[0].w, bh, 'flip-', { size: FONT.title });
      ctx.setFont(FONT.body);
      var lbl = 'Flip ' + fmtTimer(flipMs);
      ctx.setColor('#000000');
      centerInSpan(ctx, lbl, adjustCols[1], adjTop + Math.floor((bh - FONT.body) / 2));
      drawButton(ctx, env, '+', adjustCols[2].x, adjTop, adjustCols[2].w, bh, 'flip+', { size: FONT.title });

      var actionCols = layoutX(footerInset, footerW).cols(2, GAP);
      drawButton(ctx, env, s.running ? 'Stop' : 'Start', actionCols[0].x, srTop, actionCols[0].w, bh, 'startstop', { filled: !s.running, size: FONT.body });
      drawButton(ctx, env, 'Reset', actionCols[1].x, srTop, actionCols[1].w, bh, 'reset', { size: FONT.body });
    }
  }).enter({ opacity: 1, scale: 1 });

  return ui.zstack({ key: 'grill' }, [ui.header(env, 'Grill', hopts), table, timer]);
}
