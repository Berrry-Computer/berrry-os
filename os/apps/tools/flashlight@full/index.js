// Torch + screen brightness come from the layer-4 provider (lib/_light.js):
// CameraManager torch + Activity brightness on Android, env.light on iOS,
// nothing on the Kindle (the tile is gated by requires: ['flashlight']).
var Light = require('_light');
var _torch = Light.torch();

function initTorch(env) { _torch.init(env); }
function setTorch(env, on, cb) { _torch.set(env, on, cb); }

function drawTorchIcon(ctx, cx, cy, scale, on) {
  var topW = Math.round(120 * scale);
  var neckW = Math.round(60 * scale);
  var bodyW = Math.round(58 * scale);
  var bodyH = Math.round(118 * scale);
  var headH = Math.round(72 * scale);
  var baseH = Math.round(18 * scale);
  var lineW = Math.max(2, Math.round(3 * scale));

  ctx.setLineWidth(lineW);
  ctx.drawLine(cx - neckW / 2, cy - bodyH / 2, cx - topW / 2, cy - bodyH / 2 - headH);
  ctx.drawLine(cx + neckW / 2, cy - bodyH / 2, cx + topW / 2, cy - bodyH / 2 - headH);
  ctx.drawLine(cx - topW / 2, cy - bodyH / 2 - headH, cx + topW / 2, cy - bodyH / 2 - headH);
  if (on) {
    for (var y = cy - bodyH / 2 - headH + 2; y < cy - bodyH / 2; y += Math.max(4, Math.round(6 * scale))) {
      var t = (cy - bodyH / 2 - y) / headH;
      var halfW = neckW / 2 + t * ((topW - neckW) / 2);
      ctx.drawLine(cx - halfW, y, cx + halfW, y);
    }
  }

  ctx.fillRect(cx - bodyW / 2, cy - bodyH / 2, bodyW, bodyH);
  ctx.fillRect(cx - bodyW / 3, cy + bodyH / 2, bodyW * 2 / 3, baseH);

  ctx.setColor(THEME.bg);
  ctx.fillCircle(cx, cy, Math.round(19 * scale));
  ctx.setColor(THEME.ink);
  ctx.drawCircle(cx, cy, Math.round(19 * scale));
  ctx.drawLine(cx, cy - Math.round(16 * scale), cx, cy - Math.round(4 * scale));
  ctx.drawCircle(cx, cy, Math.round(12 * scale));
  ctx.setLineWidth(1);
}

function drawScreenLight(ctx, env) {
  var w = env.w, h = env.h;
  var s = env.state;
  var pct = Math.round((s.screenBrightness == null ? 1 : s.screenBrightness) * 100);
  // Sized from the device, not from 600x800: on the Kindle the old fixed
  // pixel sizes drew a control strip too small to tap.
  var panelW = Math.min(w - PAD * 2, Math.max(uiSize(520, env), Math.floor(w * 0.72)));
  var panelX = Math.floor((w - panelW) / 2);
  var btnH = uiTouchSize(env, 58);
  var panelY = h - PAD * 2 - btnH * 2 - GAP * 2;
  var smallW = Math.max(uiTouchSize(env, 76), Math.floor(panelW * 0.16));
  var exitW = Math.max(uiSize(130, env), Math.floor(panelW * 0.24));
  var meterW = panelW - smallW * 2 - exitW - GAP * 3;
  var titleFont = uiSize(FONT.title, env, { max: FONT.title * 2, px: true });
  var bodyFont = uiSize(FONT.body, env, { max: FONT.body * 2, px: true });
  var smallFont = uiSize(FONT.small, env, { max: FONT.small * 2, px: true });

  ctx.clear(THEME.bg);
  ctx.setColor(THEME.ink);
  env.hitZone(0, 0, w, h, 'screen_exit');

  ctx.setFont(titleFont);
  centerText(ctx, 'SCREEN LIGHT', Math.floor(h / 2) - titleFont, w);

  ctx.setFont(bodyFont);
  centerText(ctx, pct + '% brightness', Math.floor(h / 2) + GAP * 2, w);

  ctx.setFont(bodyFont);
  drawButton(ctx, env, '-', panelX, panelY, smallW, btnH, 'brightness_down');
  drawButton(ctx, env, pct + '%', panelX + smallW + GAP, panelY, meterW, btnH, null, { ghost: true });
  drawButton(ctx, env, '+', panelX + smallW + GAP + meterW + GAP, panelY, smallW, btnH, 'brightness_up');
  drawButton(ctx, env, 'Exit', panelX + smallW * 2 + meterW + GAP * 3, panelY, exitW, btnH, 'screen_exit');

  ctx.setFont(smallFont);
  centerText(ctx, 'S exits  -  arrows adjust', panelY + btnH + GAP * 2, w);
}

function ensureKeyboardHidden(env) {
  if (env.hideKeyboard) env.hideKeyboard();
}

function applyScreenBrightness(env, level) { Light.brightness(env, level); }

function enterScreenLight(env, s) {
  if (s.screenBrightness == null) s.screenBrightness = 1;
  s.screenOn = true;
  applyScreenBrightness(env, s.screenBrightness);
}

function exitScreenLight(env, s) {
  s.screenOn = false;
  applyScreenBrightness(env, -1);
}

function adjustScreenBrightness(env, s, delta) {
  var v = s.screenBrightness == null ? 1 : s.screenBrightness;
  v = clamp(Math.round((v + delta) * 10) / 10, 0.2, 1);
  s.screenBrightness = v;
  applyScreenBrightness(env, v);
}

function toggleTorch(env, s) {
  var next = !s.torchOn;
  s.torchError = '';
  var st = _torch.peek(env);
  if (!st.ready) {
    s.torchError = st.native ? st.text : 'Torch is still starting';
    initTorch(env);
    env.timer(500);
    return;
  }
  s.torchOn = next;
  setTorch(env, next, function(err) {
    if (err) {
      s.torchOn = false;
      s.torchError = 'Could not turn torch on';
    } else {
      s.torchError = '';
    }
  });
}

function torchStatusText(env, s) {
  if (s.torchError) return s.torchError;
  if (s.torchOn) return 'Torch on';
  var st = _torch.peek(env);
  return st.ready ? 'Ready' : st.text;
}

function drawScreenLightRow(ctx, env, x, y, w, h) {
  var pressed = pressing(env, x, y, w, h);
  if (pressed) {
    ctx.fillRect(x, y, w, h);
    ctx.setColor(THEME.bg);
  } else {
    ctx.setLineWidth(uiLine(env, 2));
    ctx.strokeRect(x, y, w, h);
    ctx.setLineWidth(1);
  }

  ctx.setFont(FONT.body);
  var label = 'Screen light';
  ctx.fillText(label, x + PAD, midTextY(ctx, y, h));

  // Round 4: no inner frame inside a key; the level is a plain caption on
  // the key's right edge.
  ctx.setFont(FONT.small);
  var pct = Math.round(((env.state && env.state.screenBrightness) || 1) * 100) + '%';
  var pm = ctx.measureText(pct);
  ctx.fillText(pct, x + w - PAD - pm.width, midTextY(ctx, y, h));

  if (pressed) ctx.setColor(THEME.ink);
  env.hitZone(x, y, w, h, 'screen_toggle');
}

// The torch screen below the header (the header is its own card).
function renderMain(ctx, env, top) {
  var w = env.w;
  var h = env.h;
  var s = env.state;

  ctx.setColor(THEME.bg);
  ctx.fillRect(0, top, w, h - top);
  ctx.setColor(THEME.ink);
  var contentTop = top + GAP * 4;
  var contentBottom = h - PAD - GAP;
  var btnH = Math.max(72, FONT.body + PAD * 2);
  var rowH = Math.max(62, FONT.body + PAD * 2);
  var btnW = Math.min(w - PAD * 2, Math.max(460, Math.floor(w * 0.68)));
  var btnX = Math.floor((w - btnW) / 2);
  var contentH = contentBottom - contentTop;
  var iconBaseH = 72 + 118 + 18;
  var iconScale = clamp((contentH * 0.34) / iconBaseH, 1.8, 3.25);
  var titleH = FONT.title;
  var statusH = FONT.small;
  var fixedH = GAP * 5 + titleH + statusH + btnH + rowH + GAP * 3;
  // On a short screen (600x800) the torch shrinks first; the buttons never
  // leave the screen.
  var iconRoom = contentH - fixedH;
  if (iconBaseH * iconScale > iconRoom) iconScale = Math.max(1.0, iconRoom / iconBaseH);
  var iconH = Math.round(iconBaseH * iconScale);
  var clusterH = iconH + fixedH;
  var clusterY = contentTop + Math.floor((contentBottom - contentTop - clusterH) / 2);
  if (clusterY < contentTop) clusterY = contentTop;

  var cy = clusterY + Math.floor(iconH / 2) + Math.round(18 * iconScale);
  var statusY = clusterY + iconH + GAP * 5;
  var primaryY = statusY + titleH + statusH + GAP * 3;
  var screenRowY = primaryY + btnH + GAP * 3;

  drawTorchIcon(ctx, Math.floor(w / 2), cy, iconScale, s.torchOn);

  ctx.setFont(FONT.title, 'bold');
  centerText(ctx, s.torchOn ? 'Torch on' : 'Torch off', statusY, w);
  ctx.setFont(FONT.small);
  centerText(ctx, torchStatusText(env, s), statusY + FONT.title + GAP, w);

  ctx.setFont(FONT.body);
  drawButton(ctx, env, s.torchOn ? 'Turn off' : 'Turn on', btnX, primaryY, btnW, btnH, 'toggle', { filled: s.torchOn, size: FONT.body, bold: true });
  drawScreenLightRow(ctx, env, btnX, screenRowY, btnW, rowH);

  env.hitZone(PAD, top, w - PAD * 2, Math.max(1, primaryY - top - GAP), 'toggle');
}

module.exports = {
  name: 'app.flashlight',
  params: {},

  init(env) {
    initState(env, { torchOn: false, screenOn: false, torchError: '', screenBrightness: 1 });
    env.state.torchOn = false;
    env.state.screenOn = false;
    ensureKeyboardHidden(env);
    initTorch(env);
  },

  // All input handled here; render() is draw-only. Toggling the torch or the
  // screen light from render() would re-fire on every timer tick / e-ink
  // repaint.
  onInput(events, env) {
    return eachInputEvent(env, events, function(env) {
      var s = env.state;
      var key = env.input.key;
      var hit = env.input.hit;

      if (s.screenOn) {
        // Screen light owns Back/Escape: it exits its own sub-mode, so it must
        // claim the event or the whole screen pops with it.
        if (key === 's' || key === 'S' || key === 'Back' || key === 'Escape' ||
            hit === 'screen_exit') {
          exitScreenLight(env, s);
          return (key === 'Back' || key === 'Escape') ? claimed(true) : true;
        }
        if (key === '+' || key === '=' || key === 'ArrowUp' || hit === 'brightness_up') {
          adjustScreenBrightness(env, s, 0.1);
          return true;
        }
        if (key === '-' || key === '_' || key === 'ArrowDown' || hit === 'brightness_down') {
          adjustScreenBrightness(env, s, -0.1);
          return true;
        }
        return false;
      }

      if (handleBack(env)) return true;

      var acted = false;
      if (key === ' ' || hit === 'toggle') { toggleTorch(env, s); acted = true; }
      if (key === 's' || key === 'S' || hit === 'screen_toggle') { enterScreenLight(env, s); acted = true; }
      return acted;
    });
  },

  // Retained tree (uiTreeMode): header card + the torch screen as one card,
  // or the screen light as one full-screen card. Without a layer engine
  // render() paints the same tree.
  layout(env) { return uiTreeMode(env) ? flashTree(env) : null; },

  render(ctx, env) {
    ctx.clear(THEME.bg);
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, flashTree(env));
  },

  destroy(env) {
    if (env.state.screenOn) applyScreenBrightness(env, -1);
    if (env.state.torchOn) setTorch(env, false);
    env.cancelTimers();
  }
};

function flashTree(env) {
  ensureKeyboardHidden(env);

  var s = env.state;
  var st = _torch.status(env);
  if (st.native) {
    s.torchOn = st.on;
    s.torchError = st.error;
  }
  var W = env.w, H = env.h;

  if (s.screenOn) {
    applyScreenBrightness(env, s.screenBrightness == null ? 1 : s.screenBrightness);
    return ui.zstack({ key: 'flash' }, [ui.canvas({
      key: 'screen', x: 0, y: 0, w: W, h: H, origin: 'widget', zones: true,
      deps: [W, H, s.screenBrightness == null ? 1 : s.screenBrightness], transition: _UI_CUT,
      draw: function(ctx) { drawScreenLight(ctx, env); }
    }).enter({ opacity: 1, scale: 1 })]);
  }

  var top = uiHeaderSlots(env, 'Flashlight').top;
  return ui.zstack({ key: 'flash' }, [ui.header(env, 'Flashlight'), ui.canvas({
    // From the top edge, under the header card: at (0, 0) the card draws
    // untranslated, so the torch's fractional coordinates truncate as before.
    key: 'main', x: 0, y: 0, w: W, h: H, origin: 'widget', zones: true,
    deps: [W, H, !!s.torchOn, torchStatusText(env, s), (env.state && env.state.screenBrightness) || 1],
    transition: _UI_CUT,
    draw: function(ctx) { renderMain(ctx, env, top); }
  }).enter({ opacity: 1, scale: 1 })]);
}
