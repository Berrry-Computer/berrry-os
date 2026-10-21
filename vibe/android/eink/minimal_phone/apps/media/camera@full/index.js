// app.camera -- the camera UI. The camera itself is the layer-4 provider
// lib/_camera.js; this file never touches a host camera API.
//
//   Camera.backend(env) === 'camera2' (Android): a photoSession() streams the
//     preview to JS as luma, which this file blits full-bleed under floating
//     chips (flip, flash, EV, timer, B&W, gallery thumbnail, shutter).
//   'native' (iOS): the host composites the preview itself; the simpler
//     button layout in _native_camera.js drives it.
//   null (Kindle): drawUnavailable.

var Camera = require('_camera');

var _cam = Camera.photoSession();
var STEP_EV = _cam.STEP_EV, MAX_EV = _cam.MAX_EV;

// UI / UX state (prefs live in env.state: lens, timerSec, bw, ev).
var _flashOn = false;    // flash fires on still capture (back lens); HW has no preview torch
var _countdownEnd = 0;   // epoch ms the self-timer fires at (0 = idle)
var _flashUntil = 0;     // epoch ms to keep the shutter blink visible until
var _lastShot = null;    // path of newest photo for the corner thumbnail
var _lastSavedMsg = '';  // de-dupes the post-save thumbnail rescan
var _focusAt = null;        // {x,y,until} tap-to-focus reticle
var _savedToastUntil = 0;   // epoch ms to keep the "Saved" chip visible until

function nativeUi(env) { return Camera.backend(env) === 'native'; }
function camera2(env) { return Camera.backend(env) === 'camera2'; }

function resetUi() {
  _flashOn = false; _countdownEnd = 0; _flashUntil = 0;
  _focusAt = null; _savedToastUntil = 0;
}

// Tear the camera down and re-open on the next lens.
function switchLens(env) {
  if (_cam.camCount() < 2) return;
  resetUi();
  _cam.switchLens(env);
}

// Shutter entry point: honor the self-timer, else fire immediately.
function triggerShutter(env) {
  if (_cam.state() !== 'live' || _countdownEnd) return;
  var t = (env.state && env.state.timerSec) || 0;
  if (t > 0) _countdownEnd = Date.now() + t * 1000;
  else fireCapture(env);
}

function fireCapture(env) {
  _flashUntil = Date.now() + 160;   // brief dark blink as shutter feedback
  _cam.capture(env, _flashOn);
}

// Tap-to-focus: a reticle at the tap point; the session re-runs AF.
function triggerFocus(env, lx, ly) {
  _focusAt = { x: lx, y: ly, until: Date.now() + 900 };
  _cam.focus(env);
}

// Newest jpg in the camera roll, for the corner thumbnail. One readdir+stat
// pass; called at init and once after each save.
function scanThumb(env) {
  var entries = env.fs.readDirStat('/sdcard/DCIM/Camera');
  if (!entries) return;
  var best = null, bestM = -1;
  for (var i = 0; i < entries.length; i++) {
    var e = entries[i];
    if (e.isDir) continue;
    var n = e.name.toLowerCase();
    if (n.indexOf('.jpg') < 0 && n.indexOf('.jpeg') < 0) continue;
    var m = e.mtime || 0;
    if (m > bestM) { bestM = m; best = e.name; }
  }
  if (best) _lastShot = '/sdcard/DCIM/Camera/' + best;
}

// ---- widget surface ---------------------------------------------------------

function init(env) {
  if (nativeUi(env)) return require('./_native_camera.js').init(env);
  if (!camera2(env)) return;   // no Camera2 without JNI
  initState(env, { lens: 0, timerSec: 0, bw: false, ev: 0 });
  scanThumb(env);
  _cam.ensureOpen(env);
}

function destroy(env) {
  if (nativeUi(env)) return require('./_native_camera.js').destroy(env);
  if (!camera2(env)) return;
  _cam.close(env);   // allows ensureOpen to re-open on re-navigation
  resetUi();
}

// Floating control chip: a black-bordered white pill (or solid black when
// active/pressed) that stays legible over the live preview. drawButton can't be
// used here — it's transparent-interior and min-48px tall. Pass id=null for a
// non-interactive label chip (e.g. the EV value readout).
function chip(ctx, env, label, x, y, w, h, id, active) {
  // Round 4: square key with a plain 2px edge on a white plate; on = black.
  var inv = active || (id && env.input.pressed === id);
  var edgeW = uiLine(env, 2);
  ctx.setColor('#000000');
  ctx.fillRect(x, y, w, h);                          // edge + active fill
  if (!inv) {
    ctx.setColor('#ffffff');
    ctx.fillRect(x + edgeW, y + edgeW, w - 2 * edgeW, h - 2 * edgeW);
  }
  ctx.setColor(inv ? '#ffffff' : '#000000');
  ctx.setFont(FONT.body, active ? 'bold' : undefined);
  var pad = uiSize(12, env, { min: 12, max: 20 });
  var text = truncateText(ctx, label, w - pad * 2);
  var m = ctx.measureText(text);
  ctx.fillText(text, x + Math.floor((w - m.width) / 2), y + Math.floor((h - m.height) / 2));
  ctx.setColor('#000000');
  if (id) {
    var hitSlop = uiSize(10, env, { min: 10, max: 18 });
    env.hitZone(x - hitSlop, y - hitSlop, w + hitSlop * 2, h + hitSlop * 2, id);
  }
}

function chipWidth(ctx, env, label, minW) {
  ctx.setFont(FONT.body);
  var pad = uiSize(16, env, { min: 16, max: 26 });
  var m = ctx.measureText(label);
  return Math.max(uiTouchSize(env, minW || 64, { min: minW || 64, max: 180 }), m.width + pad * 2);
}

function fittedChipWidths(ctx, env, labels, preferred, available, gap) {
  ctx.setFont(FONT.body);
  var textPad = uiSize(12, env, { min: 12, max: 20 }) * 2;
  var minTouch = uiSize(48, env, { min: 44, max: 56 });
  var minWidths = [];
  var total = gap * Math.max(0, labels.length - 1);
  var minTotal = gap * Math.max(0, labels.length - 1);
  for (var i = 0; i < labels.length; i++) {
    minWidths[i] = Math.max(minTouch, ctx.measureText(labels[i]).width + textPad);
    total += preferred[i];
    minTotal += minWidths[i];
  }
  if (total <= available) return preferred;
  if (minTotal >= available) {
    var tight = [], used = 0;
    for (var ti = 0; ti < minWidths.length; ti++) {
      tight[ti] = Math.max(1, Math.floor((available * minWidths[ti]) / minTotal));
      used += tight[ti];
    }
    if (tight.length) tight[tight.length - 1] += Math.max(0, available - used);
    return tight;
  }

  var overflow = total - available;
  var shrinkable = total - minTotal;
  var fitted = [];
  var fittedTotal = 0;
  for (var j = 0; j < preferred.length; j++) {
    var shrink = Math.round(overflow * (preferred[j] - minWidths[j]) / shrinkable);
    fitted[j] = Math.max(minWidths[j], preferred[j] - shrink);
    fittedTotal += fitted[j];
  }
  if (fitted.length && fittedTotal > available) fitted[fitted.length - 1] -= fittedTotal - available;
  return fitted;
}

function render(ctx, env) {
  if (nativeUi(env)) return require('./_native_camera.js').render(ctx, env);
  if (!camera2(env)) {
    drawUnavailable(ctx, env, 'Camera', 'This device has no camera.');
    return;
  }
  // Re-open after a Back teardown: the singleton slot survives navigation,
  // so init() won't run again — render is the only re-entry point.
  _cam.ensureOpen(env);

  var s = env.state;
  var now = Date.now();
  _cam.tick(env, now);
  // Lay out from env.w/env.h (the canvas is ~755 tall, not 800) so the bottom
  // bar never falls under the screen inset.
  var LW = env.w, LH = env.h;

  // ---- full-bleed preview (cover: fill the screen, crop the overflow) ----
  // fb_blit_luma clips to the framebuffer, so an oversized dst rect is safe.
  ctx.clear('#ffffff');
  var fsz = _cam.frameSize();
  var sw = fsz[0], sh = fsz[1];
  var aspect = sw / sh;
  var draw_w, draw_h;
  if (aspect < LW / LH) { draw_w = LW; draw_h = LW / aspect; }   // match width
  else { draw_h = LH; draw_w = LH * aspect; }                    // match height
  var draw_x = (LW - draw_w) / 2;
  var draw_y = (LH - draw_h) / 2;
  // onInput has no layout of its own; publish the preview rect it needs for
  // the tap-to-focus fallback point.
  env.cache('_previewRect', [draw_x, draw_y, draw_w, draw_h]);

  // pullFrame keeps the last good frame, so the preview doesn't flicker to
  // status text between pulls.
  _cam.pullFrame(env);
  var preview = _cam.preview();
  var camState = _cam.state();
  var live = camState === 'live' && preview;
  if (live) {
    ctx.blitLuma(preview, sw, sh, draw_x, draw_y, draw_w, draw_h, { dither: 'bayer', levels: 16 });
  } else {
    ctx.setColor('#000000'); ctx.setFont(FONT.body);
    centerText(ctx, _cam.statusMsg() || camState, LH / 2, LW);
  }

  // Control geometry (chips float over the image).
  var edge = PAD;
  var chipH = Math.min(uiTouchSize(env, 64, { min: 64, max: 88 }), Math.max(54, Math.floor(LH * 0.085)));
  var topY = uiSize(20, env, { min: 20, max: 34 });
  var controlGap = Math.min(uiSize(14, env, { min: 14, max: 24 }), Math.max(8, Math.floor(LW * 0.025)));
  var sr = Math.floor(Math.min(uiTouchSize(env, 112, { min: 112, max: 148 }), Math.max(90, Math.floor(Math.min(LW, LH) * 0.22))) / 2);
  var shutterPad = uiSize(20, env, { min: 20, max: 30 });
  var bottomPad = Math.max(uiFooterBottomPad(env), uiSize(40, env, { min: 36, max: 64 }));
  var scx = Math.floor(LW / 2);
  var scy = LH - bottomPad - sr;                  // shutter
  var setY = scy - sr - shutterPad - chipH;       // settings row sits above it

  // Tap-to-focus zone: only the central band between the top and bottom
  // controls, so chip taps never get swallowed by it.
  if (live) {
    var fzTop = topY + chipH + 8, fzBot = setY - 8;
    env.hitZone(0, fzTop, LW, fzBot - fzTop, 'focus_preview');
  }

  // ---- top floating chips: Back (left); Flip + Torch (right) ----
  var backW = chipWidth(ctx, env, 'Back', 104);
  var topRight = [];
  chip(ctx, env, 'Back', edge, topY, backW, chipH, 'back_btn');
  if (_cam.camCount() > 1) {
    var flipLabel = s.lens ? 'Front' : 'Rear';
    topRight.push({ label: flipLabel, id: 'flip', w: chipWidth(ctx, env, flipLabel, 104), active: false });
  }
  if (!s.lens) {
    topRight.push({ label: 'Flash', id: 'torch', w: chipWidth(ctx, env, 'Flash', 112), active: _flashOn });
  }
  if (topRight.length) {
    var topLabels = [], topPref = [];
    for (var tri = 0; tri < topRight.length; tri++) { topLabels.push(topRight[tri].label); topPref.push(topRight[tri].w); }
    var topAvail = Math.max(1, LW - edge * 3 - backW);
    var topFit = fittedChipWidths(ctx, env, topLabels, topPref, topAvail, controlGap);
    var rEdge = LW - edge;
    for (var tr = topRight.length - 1; tr >= 0; tr--) {
      rEdge -= topFit[tr];
      chip(ctx, env, topRight[tr].label, rEdge, topY, topFit[tr], chipH, topRight[tr].id, topRight[tr].active);
      rEdge -= controlGap;
    }
  }

  // ---- settings row: EV stepper (left) + Timer / B&W (right) ----
  var evSteps = Math.round((s.ev || 0) / STEP_EV);     // notches, not raw units
  var evVal = (evSteps > 0 ? '+' : '') + evSteps;
  var evDnW = chipWidth(ctx, env, 'EV-', 88);
  var evValW = chipWidth(ctx, env, evVal, 72);
  var evUpW = chipWidth(ctx, env, 'EV+', 88);
  var timerLabel = s.timerSec ? s.timerSec + 's' : 'Timer';
  var timerW = chipWidth(ctx, env, timerLabel, 112);
  var bwW = chipWidth(ctx, env, 'B&W', 96);
  var settingLabels = ['EV-', evVal, 'EV+', timerLabel, 'B&W'];
  var settingPref = [evDnW, evValW, evUpW, timerW, bwW];
  var settingGapTotal = controlGap * 4 + edge * 2;
  var settingFit = fittedChipWidths(ctx, env, settingLabels, settingPref, LW - settingGapTotal, controlGap);
  evDnW = settingFit[0]; evValW = settingFit[1]; evUpW = settingFit[2];
  timerW = settingFit[3]; bwW = settingFit[4];
  var evCols = layoutX(edge, evDnW + evValW + evUpW + controlGap * 2).split([evDnW, evValW, evUpW], controlGap);
  chip(ctx, env, 'EV-', evCols[0].x, setY, evCols[0].w, chipH, 'evdn');
  chip(ctx, env, evVal, evCols[1].x, setY, evCols[1].w, chipH, null);    // readout, non-interactive
  chip(ctx, env, 'EV+', evCols[2].x, setY, evCols[2].w, chipH, 'evup');
  var rightCols = layoutX(LW - edge - timerW - bwW - controlGap, timerW + bwW + controlGap).split([timerW, bwW], controlGap);
  chip(ctx, env, timerLabel, rightCols[0].x, setY, rightCols[0].w, chipH, 'timer', !!s.timerSec);
  chip(ctx, env, 'B&W', rightCols[1].x, setY, rightCols[1].w, chipH, 'bw', !!s.bw);

  // ---- thumbnail (left) -> Gallery ----
  var th = uiTouchSize(env, 76, { min: 76, max: 112 });
  var tx = edge, ty = Math.floor(scy - th / 2);
  ctx.setColor('#ffffff'); ctx.fillRect(tx - 3, ty - 3, th + 6, th + 6);
  ctx.setColor('#000000'); ctx.setLineWidth(uiLine(env, 2)); ctx.strokeRect(tx, ty, th, th); ctx.setLineWidth(1);
  if (_lastShot) {
    ctx.clip(tx + 2, ty + 2, th - 4, th - 4);
    env.image(_lastShot, tx + 2, ty + 2, th - 4, th - 4);
    ctx.unclip();
  }
  env.hitZone(tx - 3, ty - 3, th + 6, th + 6, 'open_gallery');

  // ---- shutter (center): disc with a white halo so it reads over any image ----
  ctx.setColor('#ffffff'); ctx.fillCircle(scx, scy, sr + 6);
  ctx.setColor('#000000'); ctx.fillCircle(scx, scy, sr);
  ctx.setColor('#ffffff'); ctx.fillCircle(scx, scy, sr - 6);
  ctx.setColor('#000000'); ctx.fillCircle(scx, scy, sr - 13);
  env.hitZone(scx - sr - 6, scy - sr - 6, (sr + 6) * 2, (sr + 6) * 2, 'shutter');

  // ---- overlays ----
  // Self-timer countdown: big number over screen center; fire at zero.
  if (_countdownEnd) {
    if (now >= _countdownEnd) { _countdownEnd = 0; fireCapture(env); }
    else {
      var countdownFont = uiSize(96, env, { min: 96, max: 140 });
      ctx.setColor('#000000'); ctx.setFont(countdownFont);
      centerText(ctx, '' + Math.ceil((_countdownEnd - now) / 1000), LH / 2 - countdownFont / 2, LW);
    }
  }

  // Tap-to-focus reticle at the tap point.
  if (_focusAt) {
    if (now < _focusAt.until) {
      ctx.setColor('#000000'); ctx.setLineWidth(RULE);
      var fr = uiSize(26, env, { min: 26, max: 42 });
      ctx.strokeRect(_focusAt.x - fr, _focusAt.y - fr, fr * 2, fr * 2);
      env.timeout(80);
    } else { _focusAt = null; }
  }

  // "Saved" confirmation chip near the top-center (the thumbnail swap is easy
  // to miss on a full-bleed preview).
  if (_savedToastUntil) {
    if (now < _savedToastUntil) {
      ctx.setFont(FONT.body, 'bold');
      var savedM = ctx.measureText('Saved');
      var pw = savedM.width + uiSize(28, env, { min: 28, max: 44 });
      var ph = uiTouchSize(env, 36, { min: 36, max: 52 });
      var px = (LW - pw) / 2, py = topY + chipH + 14;
      ctx.setColor('#000000'); ctx.fillRect(px, py, pw, ph);
      ctx.setColor('#ffffff'); ctx.fillText('Saved', px + Math.floor((pw - savedM.width) / 2), py + Math.floor((ph - savedM.height) / 2));
      ctx.setColor('#000000');
      env.timeout(150);
    } else { _savedToastUntil = 0; }
  }

  // Shutter feedback: brief full-screen dark blink, self-clearing. Drawn last
  // so it flashes over everything.
  if (_flashUntil) {
    if (now < _flashUntil) {
      ctx.setColor('#000000'); ctx.fillRect(0, 0, LW, LH);
      env.timeout(60);
    } else { _flashUntil = 0; }
  }

  // Refresh the thumbnail exactly once per successful save.
  var statusMsg = _cam.statusMsg();
  if (statusMsg.indexOf('saved') === 0 && statusMsg !== _lastSavedMsg) {
    _lastSavedMsg = statusMsg;
    _savedToastUntil = Date.now() + 1200;
    scanThumb(env);
  }

}

function onInput(events, env) {
  if (nativeUi(env)) return require('./_native_camera.js').onInput(events, env);
  if (!camera2(env)) return false;
  return eachInputEvent(env, events, function(env) {
    var s = env.state;
    var hit = env.input.hit;
    var camState = _cam.state();

    // Back: release the camera BEFORE popping nav. The slot is a singleton and
    // survives navigation, so without this the CameraDevice stays open in the
    // background until Android forcibly disables it (onError code=3). No
    // drawHeader here, so handle the back chip + hardware/Escape keys directly.
    // The chip is registered as 'back_btn' so the runtime recognises a tap on
    // it as a Back like any header chevron. The event stays UNCLAIMED so the
    // runtime pops the nav stack by itself; calling env.back() here as well
    // would pop two screens.
    if (hit === 'back_btn' || env.input.key === 'Escape' || env.input.key === 'Back') {
      destroy(env);
      return true;
    }

    if (hit === 'flip') { switchLens(env); return true; }
    if (hit === 'open_gallery') { env.navigate('app.gallery@full()'); return true; }
    if (hit === 'torch' && camState === 'live') { _flashOn = !_flashOn; return true; }
    if (hit === 'timer') { s.timerSec = s.timerSec === 0 ? 3 : (s.timerSec === 3 ? 10 : 0); return true; }
    if (hit === 'bw') { s.bw = !s.bw; return true; }
    if (hit === 'evup' && camState === 'live') { s.ev = Math.min(MAX_EV, (s.ev || 0) + STEP_EV); _cam.applyControls(env); return true; }
    if (hit === 'evdn' && camState === 'live') { s.ev = Math.max(-MAX_EV, (s.ev || 0) - STEP_EV); _cam.applyControls(env); return true; }
    if (hit === 'focus_preview' && camState === 'live') {
      var pr = env.cache('_previewRect') || [0, 0, env.w, env.h];
      var tfx = (env.input.touch && env.input.touch.x) || (pr[0] + pr[2] / 2);
      var tfy = (env.input.touch && env.input.touch.y) || (pr[1] + pr[3] / 2);
      triggerFocus(env, tfx, tfy);
      return true;
    }
    if (hit === 'shutter' && camState === 'live') { triggerShutter(env); return true; }
    // Volume key shutter (active once the native build forwards VOLUME_* to JS).
    if ((env.input.key === 'VolumeDown' || env.input.key === 'VolumeUp') && camState === 'live') {
      triggerShutter(env);
      return true;
    }

    // Tap anywhere retries the permission flow after a denial.
    if (camState === 'no_perm' && env.input.touch && env.input.touch.type === 'up'
        && hit !== 'back_btn') {
      _cam.open(env);
      return true;
    }

    return false;
  });
}

module.exports = { init: init, onInput: onInput, render: render, destroy: destroy };
