// app.refreshlab@full - e-ink refresh-mode A/B test harness.
//
// Berry can't set the panel refresh mode (the minimal_refresh service is
// SELinux-gated, see docs/eink-refresh-service.md), so this is a test RIG, not
// a toggle: it draws a controlled animation at a fast redraw rate so you can
// watch how the panel behaves, and a button that opens the vendor QuickSettings
// where you actually flip DEFAULT/SLOW/HYBRID/ULTRA. Switch the mode there,
// come back, and compare the SAME animation under each mode.
//
// The fast env.timer is deliberate: on e-ink Berry normally sits static, but to
// observe refresh behaviour the panel has to be doing work.

var android = require('./_android.js');

var _frame = 0;
var _t0 = 0;

function fmtSecs(ms) { return (ms / 1000).toFixed(1) + 's'; }

module.exports = {
  name: 'app.refreshlab',

  init: function (env) {
    if (!hasJni(env)) return;            // Kindle / no-Android: no timers
    _frame = 0;
    _t0 = (env.system && env.system.time) ? +env.system.time : 0;
    env.timer(100);                      // ~10fps: fast enough to expose refresh
  },

  onInput: function (events, env) {
    if (!hasJni(env)) return false;
    return eachInputEvent(env, events, function (env) {
      if (handleBack(env)) return true;
      if (env.input.hit === 'open_qs') {
        android.launchApp(env, 'com.minimalcompany.quicksettings');
        return true;
      }
      return false;
    });
  },

  // Tree mode: header card + one card that repaints every tick (the frame
  // counter is its dep), so the panel sees the same pixel churn as before.
  layout: function (env) {
    if (!hasJni(env) || !uiTreeMode(env)) return null;
    _frame++;
    return labTree(env);
  },

  render: function (ctx, env) {
    ctx.clear('#FFFFFF');
    if (!hasJni(env)) {
      drawUnavailable(ctx, env, 'Refresh Lab', 'It tests the Android e-ink refresh modes.');
      return;
    }
    if (uiTreeMode(env)) return;
    _frame++;
    uiPaintTree(ctx, env, labTree(env));
  }
};

function labTree(env) {
  var W = env.w, H = env.h, top = uiHeaderHeight(env), frame = _frame;
  var now = (env.system && env.system.time) ? +env.system.time : 0;
  var pressed = env.input && env.input.pressed === 'open_qs';
  return ui.zstack({ key: 'lab' }, [
    ui.header(env, 'Refresh Lab'),
    ui.canvas({
      key: 'body', x: 0, y: 0, w: W, h: H, origin: 'widget', zones: true,
      deps: [W, H, top, frame, pressed], transition: _UI_CUT,
      draw: function (ctx) { drawLab(ctx, env, W, H, top, frame, now); }
    }).enter({ opacity: 1, scale: 1 })
  ]);
}

function drawLab(ctx, env, W, H, y, frame, now) {
  ctx.setColor('#000000');

  // --- 1. Sweeping vertical line (ghosting trail) ---
  var sweepTop = y + GAP;
  var sweepH = Math.max(80, Math.floor(H * 0.16));
  var margin = PAD;
  var span = W - margin * 2;
  // triangle wave 0..1..0 over a ~40-frame period
  var period = 40;
  var phase = (frame % period) / period;         // 0..1
  var tri = phase < 0.5 ? phase * 2 : (1 - phase) * 2;  // 0..1..0
  var lineX = margin + Math.floor(tri * (span - 4));
  ctx.fillRect(lineX, sweepTop, 4, sweepH);
  ctx.setFont(FONT.small);
  ctx.fillText('Sweep (ghost trail)', margin, sweepTop + sweepH + 2);

  // --- 2. Bouncing filled box (partial-refresh smear) ---
  var boxTop = sweepTop + sweepH + GAP * 3;
  var boxSize = Math.max(48, Math.floor(H * 0.09));
  var boxPeriod = 56;
  var bphase = (frame % boxPeriod) / boxPeriod;
  var btri = bphase < 0.5 ? bphase * 2 : (1 - bphase) * 2;
  var boxX = margin + Math.floor(btri * (span - boxSize));
  ctx.fillRect(boxX, boxTop, boxSize, boxSize);
  ctx.fillText('Bounce (smear)', margin, boxTop + boxSize + 2);

  // --- 3. Frame counter + elapsed ---
  var infoY = boxTop + boxSize + GAP * 4;
  ctx.setFont(FONT.body);
  ctx.fillText('Frames: ' + frame, margin, infoY);
  ctx.fillText('Elapsed: ' + fmtSecs(now - _t0), margin + Math.floor(span / 2), infoY);

  // --- 4. Toggling 2x2 checkerboard strip (gray handling per mode) ---
  var chkY = infoY + FONT.body + GAP * 2;
  var cell = Math.max(16, Math.floor(H * 0.03));
  var cols = Math.min(16, Math.floor(span / cell));
  var inv = (frame % 2) === 0;   // flip every frame
  for (var c = 0; c < cols; c++) {
    var on = ((c % 2) === 0) ? inv : !inv;
    if (on) ctx.fillRect(margin + c * cell, chkY, cell, cell);
  }
  ctx.setColor('#000000');
  ctx.setFont(FONT.small);
  ctx.fillText('Checker toggles each frame', margin, chkY + cell + 2);

  // --- Honest status + action button ---
  var btnH = Math.max(56, uiPx(env, 64));   // natural size on tall screens
  var btnY = H - btnH - PAD;
  ctx.setFont(FONT.small);
  ctx.setColor('#000000');
  centerText(ctx, "Set the mode in QuickSettings: Berry can't (SELinux-gated)",
    btnY - FONT.small - GAP, W);
  drawButton(ctx, env, 'Open refresh settings',
    margin, btnY, span, btnH, 'open_qs', { filled: true, size: FONT.body });
}
