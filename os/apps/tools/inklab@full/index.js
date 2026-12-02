// app.inklab@full - tune how the engine turns its raster into e-ink gray
// (env.inkTune), live, with a test card above the controls:
//
//   Text      glyph edge darkening (coverage gamma); thin text on e-ink fades
//   Gamma     curve on the final gray, > 1 darkens midtones
//   Contrast  stretch around mid-gray
//   Color     luma (brightness only), hue (each hue gets its own gray level)
//             or pattern (each hue gets a texture), with a strength
//   Dither    ordered dither to the panel's 16 grays
//
// Every change applies at once (a full refresh). Save writes
// vibe/data/ink_tune.json, which the engine applies at startup; Reset goes back
// to the identity (bytes as before tuning existed). The test card is drawn
// every render, so it always shows the current settings.

var FILE = 'ink_tune.json';
var DEFAULTS = { text: 1, gamma: 1, contrast: 1, color: 'luma', strength: 1, dither: false, levels: 16 };
var COLORS = ['luma', 'hue', 'pattern'];
var STEPS = [
  { key: 'text', label: 'Text', step: 0.1, min: 0.5, max: 3 },
  { key: 'gamma', label: 'Gamma', step: 0.1, min: 0.5, max: 2.5 },
  { key: 'contrast', label: 'Contrast', step: 0.1, min: 0.5, max: 2.5 },
  { key: 'strength', label: 'Strength', step: 0.1, min: 0, max: 1 }
];

function fmt(v) { return (Math.round(v * 10) / 10).toFixed(1); }

function apply(env, t) {
  env.inkTune(t);
  env.state.tune = env.inkTune();
}

function savedTune(env) {
  var raw = env.fs.read(FILE);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}

function same(a, b) {
  for (var k in DEFAULTS) if (String(a[k]) !== String(b[k])) return false;
  return true;
}

// ---- test card ---------------------------------------------------------------

function hsl(h) {
  var i = Math.floor(h * 6) % 6, t = h * 6 - Math.floor(h * 6);
  var u = Math.round(255 * t), d = 255 - u;
  var c = [[255, u, 0], [d, 255, 0], [0, 255, u], [0, d, 255], [u, 0, 255], [255, 0, d]][i];
  return '#' + c.map(function (v) { return (v < 16 ? '0' : '') + v.toString(16); }).join('');
}

function card(ctx, env, x, y, w, h) {
  var line = FONT.small + GAP;
  // Text at the sizes apps use, a thin line and a 2px rule.
  var ty = y, sizes = [12, 14, 18, 24];
  for (var i = 0; i < sizes.length; i++) {
    ctx.setFont(uiPx(env, sizes[i]));
    ctx.setColor('#000000');
    ctx.fillText(sizes[i] + 'px  The quick brown fox jumps 0123', x, ty, w);
    ty += uiPx(env, sizes[i]) + GAP;
  }
  ctx.fillRect(x, ty, w, 1);
  ctx.fillRect(x, ty + GAP, w, RULE);
  ty += GAP * 2 + RULE;

  // 16-step gray ramp and a smooth one (dither shows here).
  var rh = Math.max(uiPx(env, 24), Math.floor(h * 0.07));
  for (var s = 0; s < 16; s++) {
    var v = Math.round(s * 255 / 15).toString(16);
    ctx.setColor('#' + (v.length < 2 ? '0' + v : v).repeat(3));
    ctx.fillRect(x + Math.floor(s * w / 16), ty, Math.ceil(w / 16), rh);
  }
  ty += rh;
  for (var px = 0; px < w; px += 2) {
    var g = Math.round(px * 255 / w).toString(16);
    ctx.setColor('#' + (g.length < 2 ? '0' + g : g).repeat(3));
    ctx.fillRect(x + px, ty, 2, rh);
  }
  ctx.setColor('#000000');
  ctx.setLineWidth(1);
  ctx.strokeRect(x, ty - rh, w, rh * 2);
  ty += rh + GAP;

  // Hue ramp, then pairs of colors that share a brightness under luma.
  for (var k = 0; k < 24; k++) {
    ctx.setColor(hsl(k / 24));
    ctx.fillRect(x + Math.floor(k * w / 24), ty, Math.ceil(w / 24), rh);
  }
  ty += rh + GAP;
  var pairs = [['#FF0000', 'red'], ['#008000', 'green'], ['#0000FF', 'blue'],
               ['#808000', 'olive'], ['#FF00FF', 'magenta'], ['#00A0A0', 'teal']];
  var pw = Math.floor((w - GAP * (pairs.length - 1)) / pairs.length);
  ctx.setFont(FONT.small);
  for (var p = 0; p < pairs.length; p++) {
    var px0 = x + p * (pw + GAP);
    ctx.setColor(pairs[p][0]);
    ctx.fillRect(px0, ty, pw, rh * 2);
    ctx.setColor('#000000');
    ctx.fillText(pairs[p][1], px0, Math.floor(ty + rh * 2 + GAP / 2), pw);
  }
  return ty + rh * 2 + GAP + line - y;
}

// ---- controls ----------------------------------------------------------------

function stepper(ctx, env, row, t, x, y, w, h) {
  var bw = Math.max(uiPx(env, 72), h);
  ctx.setFont(FONT.body);
  ctx.setColor('#000000');
  // Whole pixels: a retained card draws under a translate, where a fractional
  // coordinate rounds instead of truncating.
  ctx.fillText(row.label, x, Math.floor(y + (h - FONT.body) / 2));
  ctx.setTextAlign('center');
  ctx.fillText(fmt(t[row.key]), Math.floor(x + w - bw * 1.5 - GAP), Math.floor(y + (h - FONT.body) / 2));
  ctx.setTextAlign('left');
  drawButton(ctx, env, '-', x + w - bw * 3 - GAP * 2, y, bw, h, 'dec_' + row.key);
  drawButton(ctx, env, '+', x + w - bw, y, bw, h, 'inc_' + row.key);
}

module.exports = {
  init: function (env) {
    if (!env.inkTune) return;
    env.state.tune = env.inkTune();
  },

  onInput: function (events, env) {
    if (!env.inkTune) return false;
    var s = env.state;
    return eachInputEvent(env, events, function (env) {
      var hit = env.input && env.input.hit;
      if (!hit) return false;
      var t = {};
      for (var k in s.tune) t[k] = s.tune[k];
      var m = /^(inc|dec)_(\w+)$/.exec(hit);
      if (m) {
        var row = STEPS.filter(function (r) { return r.key === m[2]; })[0];
        var v = t[row.key] + (m[1] === 'inc' ? row.step : -row.step);
        t[row.key] = Math.round(Math.max(row.min, Math.min(row.max, v)) * 10) / 10;
        apply(env, t);
        return true;
      }
      if (hit.indexOf('color') === 0) { t.color = COLORS[+hit.slice(5)]; apply(env, t); return true; }
      if (hit.indexOf('dither') === 0) { t.dither = hit === 'dither1'; apply(env, t); return true; }
      if (hit === 'reset') { apply(env, DEFAULTS); return true; }
      if (hit === 'revert') { apply(env, savedTune(env) || DEFAULTS); return true; }
      if (hit === 'save') {
        if (!env.fs.write(FILE, JSON.stringify(s.tune))) env.log('inklab: writing ' + FILE + ' failed');
        return true;
      }
      return false;
    });
  },

  // Retained tree (uiTreeMode): header card, the test card (repaints when the
  // tuning changes) and the controls card. Without a layer engine render()
  // paints the same tree.
  layout: function (env) { return env.inkTune && uiTreeMode(env) ? inkTree(env) : null; },

  render: function (ctx, env) {
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    if (!env.inkTune) {
      drawUnavailable(ctx, env, 'Ink Lab', 'This engine has no env.inkTune. Update the app.');
      return;
    }
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, inkTree(env));
  }
};

// card() only adds up fixed sizes, so a ctx that draws nothing gives its height.
var _noDraw = { setFont: function () {}, setColor: function () {}, fillText: function () {},
                fillRect: function () {}, setLineWidth: function () {}, strokeRect: function () {} };

function inkTree(env) {
  var s = env.state, t = s.tune;
  var W = env.w, H = env.h;
  var top = uiHeaderSlots(env, 'Ink Lab').top;
  var y0 = top + GAP;
  var x = PAD, w = W - PAD * 2;
  var rowH = uiPx(env, 64), segH = uiPx(env, 56), nRows = STEPS.length + 3;
  var controlsH = (rowH + GAP) * STEPS.length + (segH + GAP) * 3 + FONT.small + GAP * 2;
  var cardH = H - y0 - controlsH - PAD;
  // The test card has a natural height; on 600x800 it plus the controls at
  // full size overran the screen and Reset/Revert/Save fell off the bottom.
  // Then the rows give up height (to the touch floor) and the slack line.
  var cardNat = card(_noDraw, env, x, y0, w, cardH);
  var room = H - PAD - (y0 + cardNat);
  if (controlsH > room) {
    var r = Math.max(uiMinTouchPx(env), Math.floor((room - GAP * nRows) / nRows));
    rowH = Math.min(rowH, r); segH = Math.min(segH, r);
    controlsH = (rowH + GAP) * STEPS.length + (segH + GAP) * 3;
  }
  var cy = Math.max(y0 + cardNat, H - controlsH - PAD);
  var tuneKey = JSON.stringify(t);
  var saved = savedTune(env);
  var saveLabel = saved && same(saved, t) ? 'Saved' : 'Save';

  var test = ui.canvas({
    key: 'card', x: 0, y: top, w: W, h: cy - GAP - top, origin: 'widget', zones: true,
    deps: [W, H, tuneKey], transition: _UI_CUT,
    draw: function (ctx) {
      ctx.setColor('#FFFFFF');
      ctx.fillRect(0, top, W, cy - GAP - top);
      card(ctx, env, x, y0, w, cardH);
    }
  }).enter({ opacity: 1, scale: 1 });

  var controls = ui.canvas({
    key: 'controls', x: 0, y: cy - GAP, w: W, h: H - cy + GAP, origin: 'widget', zones: true,
    deps: [W, H, tuneKey, saveLabel], transition: _UI_CUT,
    draw: function (ctx) {
      ctx.setColor('#FFFFFF');
      ctx.fillRect(0, cy - GAP, W, H - cy + GAP);
      var y = cy;
      ctx.setColor('#000000');
      ctx.fillRect(x, y - GAP, w, RULE);
      for (var i = 0; i < STEPS.length; i++) {
        stepper(ctx, env, STEPS[i], t, x, y, w, rowH);
        y += rowH + GAP;
      }
      var lw = Math.floor(w * 0.3);
      ctx.setFont(FONT.body);
      ctx.fillText('Color', x, Math.floor(y + (segH - FONT.body) / 2));
      drawSegmented(ctx, env, ['Luma', 'Hue', 'Pattern'], x + lw, y, w - lw, segH, COLORS.indexOf(t.color), 'color');
      y += segH + GAP;
      ctx.setFont(FONT.body);
      ctx.fillText('Dither', x, Math.floor(y + (segH - FONT.body) / 2));
      drawSegmented(ctx, env, ['Off', '16 grays'], x + lw, y, w - lw, segH, t.dither ? 1 : 0, 'dither');
      y += segH + GAP;
      var bw = Math.floor((w - GAP * 2) / 3);
      ctx.setFont(FONT.body);
      drawButton(ctx, env, 'Reset', x, y, bw, segH, 'reset');
      drawButton(ctx, env, 'Revert', x + bw + GAP, y, bw, segH, 'revert');
      drawButton(ctx, env, saveLabel, x + (bw + GAP) * 2, y, w - (bw + GAP) * 2, segH, 'save', { filled: true });
    }
  }).enter({ opacity: 1, scale: 1 });

  // The tuning applies when pixels are drawn (glyph darkening), so the header
  // card is keyed by it too: a change repaints every card, like render did.
  return ui.zstack({ key: 'ink' }, [ui.header(env, 'Ink Lab', { key: 'hdr' + tuneHash(tuneKey) }), test, controls]);
}

function tuneHash(str) {
  var h = 0;
  for (var i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}
