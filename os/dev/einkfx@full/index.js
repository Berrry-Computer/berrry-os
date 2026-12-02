var FX = [
  { id: 'invert', label: 'Invert', frames: 8, ms: 140 },
  { id: 'blackout', label: 'Blackout', frames: 7, ms: 170 },
  { id: 'snow', label: 'Snow', frames: 10, ms: 120 },
  { id: 'wipe', label: 'Wipe', frames: 9, ms: 150 }
];

module.exports = {
  name: 'app.einkfx',
  params: {},

  init(env) {
    initState(env, {
      mode: 0,
      running: false,
      frame: 0,
      loops: 0
    });
  },

  render(ctx, env) {
    if (handleBack(env)) return;

    var s = env.state;
    if (s.mode == null) s.mode = 0;
    if (s.frame == null) s.frame = 0;
    if (s.loops == null) s.loops = 0;
    if (s.running == null) s.running = false;

    if (env.input.key === 'ArrowRight') s.mode = (s.mode + 1) % FX.length;
    if (env.input.key === 'ArrowLeft') s.mode = (s.mode + FX.length - 1) % FX.length;
    if (env.input.text >= '1' && env.input.text <= String(FX.length)) s.mode = parseInt(env.input.text) - 1;

    for (var i = 0; i < FX.length; i++) {
      if (env.input.hit === 'mode:' + i) {
        s.mode = i;
        startFx(env, s);
      }
    }

    if (env.input.hit === 'play' || env.input.key === 'Enter' || env.input.key === ' ') {
      startFx(env, s);
    }
    if (env.input.hit === 'stop' || env.input.text === 's') {
      s.running = false;
      s.frame = 0;
      env.cancelTimers();
    }

    var fx = FX[s.mode];
    if (s.running) {
      s.frame++;
      if (s.frame >= fx.frames) {
        s.frame = 0;
        s.loops++;
        if (s.loops >= 2) {
          s.running = false;
          s.frame = fx.frames;
          env.cancelTimers();
        }
      }
      if (s.running) env.timer(fx.ms);
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'E-Ink FX', {
      actions: [
        { label: 'Run', id: 'play', filled: true },
        { label: 'Stop', id: 'stop' }
      ]
    });

    // Real heights: drawButton grows a button to at least FONT.body + PAD,
    // so a hardcoded 50 overlapped the timeline on dense screens (A142).
    var tabH = modeTabH(), tlH = timelineH();
    var bottomH = tabH + GAP + tlH + GAP + (FONT.small + 4) * 3;
    var previewY = y;
    var previewH = env.h - y - bottomH - PAD;
    var previewMax = Math.max(120, env.h - y - tabH - tlH);
    previewH = clamp(previewH, 120, previewMax);
    drawPreview(ctx, env, fx, s.frame, previewY, previewH, s.running);
    y = previewY + previewH + GAP;

    drawModeTabs(ctx, env, s.mode, y, tabH);
    y += tabH + GAP;

    drawTimeline(ctx, env, fx, s.frame, y, s.running);
    y += tlH + GAP;

    ctx.setFont(FONT.small);
    var copy = fxCopy(fx.id);
    var lines = wrapText(ctx, copy, env.w - PAD * 2);
    for (var li = 0; li < lines.length && y < env.h - PAD; li++) {
      ctx.fillText(lines[li], PAD, y);
      y += FONT.small + 4;
    }
  },

  destroy(env) {
    env.cancelTimers();
  }
};

function startFx(env, s) {
  s.running = true;
  s.frame = -1;
  s.loops = 0;
  env.timer(40);
}

function drawPreview(ctx, env, fx, frame, y, h, running) {
  var x = PAD;
  var w = env.w - PAD * 2;
  ctx.strokeRect(x, y, w, h);
  ctx.clip(x + 1, y + 1, w - 2, h - 2);

  if (!running && frame >= fx.frames) {
    ctx.setColor('#FFFFFF');
    ctx.fillRect(x + 1, y + 1, w - 2, h - 2);
  } else if (fx.id === 'invert') drawInvert(ctx, x + 1, y + 1, w - 2, h - 2, frame);
  else if (fx.id === 'blackout') drawBlackout(ctx, x + 1, y + 1, w - 2, h - 2, frame);
  else if (fx.id === 'snow') drawSnow(ctx, x + 1, y + 1, w - 2, h - 2, frame);
  else drawWipe(ctx, x + 1, y + 1, w - 2, h - 2, frame);

  ctx.unclip();

  // The resting frame of an effect is its own picture (invert frame 0 really
  // does say BLACK ON WHITE), so the idle caption cannot sit in the middle of
  // the stage -- it landed straight on top of that text. Park it at the top of
  // the stage on a plate of its own.
  if (!running && frame === 0) {
    ctx.setFont(FONT.heading);
    var cap = fx.label + '  (Run)';
    var cm = ctx.measureText(cap);
    var capX = x + Math.floor((w - cm.width) / 2);
    var capY = y + GAP;
    ctx.setColor('#FFFFFF');
    ctx.fillRect(capX - GAP, capY - Math.round(GAP / 2), cm.width + GAP * 2, FONT.heading + GAP);
    ctx.setColor('#000000');
    ctx.fillText(cap, capX, capY);
  }
}

function drawInvert(ctx, x, y, w, h, frame) {
  var dark = frame % 2 === 1;
  ctx.setColor(dark ? '#000000' : '#FFFFFF');
  ctx.fillRect(x, y, w, h);
  ctx.setColor(dark ? '#FFFFFF' : '#000000');

  var cx = x + Math.floor(w / 2);
  var cy = y + Math.floor(h / 2);
  ctx.setFont(FONT.hero);
  centerText(ctx, dark ? 'WHITE ON BLACK' : 'BLACK ON WHITE', cy - FONT.hero, x + w);
  ctx.setLineWidth(5);
  ctx.drawCircle(cx, cy + 80, 52);
  ctx.fillRect(cx - 70, cy + 76, 140, 8);
  ctx.setLineWidth(1);
}

function drawBlackout(ctx, x, y, w, h, frame) {
  ctx.setColor('#FFFFFF');
  ctx.fillRect(x, y, w, h);
  var p = Math.min(1, frame / 3);
  var bh = Math.floor(h * p);
  ctx.setColor('#000000');
  ctx.fillRect(x, y, w, bh);
  if (frame >= 4) {
    ctx.setColor('#FFFFFF');
    var reveal = Math.floor(h * ((frame - 3) / 3));
    ctx.fillRect(x, y, w, reveal);
  }
  ctx.setFont(FONT.heading);
  ctx.setColor(frame >= 2 && frame <= 4 ? '#FFFFFF' : '#000000');
  centerText(ctx, 'FULL PANEL CLEAR', y + Math.floor(h / 2) - FONT.heading / 2, x + w);
}

function drawSnow(ctx, x, y, w, h, frame) {
  ctx.setColor('#FFFFFF');
  ctx.fillRect(x, y, w, h);
  ctx.setColor('#000000');
  var rng = rngFor(9001 + frame * 97);
  var block = 6;
  for (var py = y; py < y + h; py += block) {
    for (var px = x; px < x + w; px += block) {
      var n = rng();
      if (n < 0.24) ctx.fillRect(px, py, block, block);
      else if (n < 0.38) ctx.fillRect(px, py, block, Math.max(1, Math.floor(block / 2)));
    }
  }
  ctx.setColor(frame % 2 ? '#FFFFFF' : '#000000');
  ctx.setFont(FONT.heading);
  centerText(ctx, 'SNOW FRAME ' + (frame + 1), y + Math.floor(h / 2) - FONT.heading / 2, x + w);
}

function drawWipe(ctx, x, y, w, h, frame) {
  ctx.setColor('#FFFFFF');
  ctx.fillRect(x, y, w, h);
  drawTestCard(ctx, x, y, w, h);

  var pass = frame % 3;
  var p = (frame % 9) / 8;
  ctx.setColor(pass === 1 ? '#FFFFFF' : '#000000');
  var ww = Math.max(28, Math.floor(w * 0.18));
  var wx = x + Math.floor((w + ww) * p) - ww;
  ctx.fillRect(wx, y, ww, h);
  if (pass === 2) {
    ctx.setColor('#000000');
    fillStipple(ctx, x, y, w, h);
  }
}

function drawTestCard(ctx, x, y, w, h) {
  ctx.setColor('#000000');
  ctx.setLineWidth(4);
  ctx.drawLine(x + 20, y + 20, x + w - 20, y + h - 20);
  ctx.drawLine(x + w - 20, y + 20, x + 20, y + h - 20);
  ctx.setLineWidth(1);
  ctx.fillRect(x + 32, y + 32, 120, 80);
  ctx.strokeRect(x + w - 152, y + 32, 120, 80);
  fillHatch(ctx, x + 40, y + h - 120, 140, 70);
  fillStipple(ctx, x + w - 180, y + h - 120, 140, 70);
  ctx.setFont(FONT.body);
  centerText(ctx, 'ghosting target', y + Math.floor(h / 2) - FONT.body / 2, x + w);
}

function modeTabH() { return Math.max(50, FONT.body + PAD); }
function barH() { return Math.max(18, Math.round(FONT.small * 1.2)); }
function timelineH() { return FONT.small + GAP + barH(); }

function drawModeTabs(ctx, env, active, y, h) {
  var w = Math.floor((env.w - PAD * 2 - GAP * (FX.length - 1)) / FX.length);
  ctx.setFont(FONT.body);
  for (var i = 0; i < FX.length; i++) {
    var x = PAD + i * (w + GAP);
    drawButton(ctx, env, (i + 1) + ' ' + FX[i].label, x, y, w, h, 'mode:' + i, { filled: i === active });
  }
}

function drawTimeline(ctx, env, fx, frame, y, running) {
  var x = PAD;
  var w = env.w - PAD * 2;
  ctx.setFont(FONT.small);
  ctx.fillText((running ? 'running' : 'idle') + '  ' + fx.frames + ' frames at ' + fx.ms + 'ms', x, y);
  y += FONT.small + GAP;
  var gap = 5;
  var bw = Math.floor((w - gap * (fx.frames - 1)) / fx.frames);
  for (var i = 0; i < fx.frames; i++) {
    var bx = x + i * (bw + gap);
    if (i <= frame && running) ctx.fillRect(bx, y, bw, barH());
    else ctx.strokeRect(bx, y, bw, barH());
  }
}

function fxCopy(id) {
  if (id === 'invert') return 'Alternates exact black/white polarity. Useful as a quick ghosting reset and for high-attention transitions.';
  if (id === 'blackout') return 'Floods the panel black, then returns to white. This is the harsh but dependable clear pass.';
  if (id === 'snow') return 'A few random dither frames break up retained pixels without a single hard flash.';
  return 'A moving black/white bar plus stipple pass lets content clear in bands instead of all at once.';
}

function rngFor(seed) {
  var s = seed | 0;
  return function() {
    s = (s * 1664525 + 1013904223) | 0;
    return ((s >>> 0) % 10000) / 10000;
  };
}
