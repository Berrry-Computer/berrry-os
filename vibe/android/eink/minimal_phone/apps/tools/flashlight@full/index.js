var Android = require('_android');

var _torchInitStarted = false;
var _torchReady = false;
var _torchStatus = 'Starting';
var _cameraManager = 0;
var _cameraId = null;
var _appliedBrightness = null;

function initTorch(env) {
  if (env.light) {
    var status = env.light.status() || {};
    _torchReady = !!status.available;
    _torchStatus = _torchReady ? 'Ready' : 'No torch on this device';
    return;
  }
  if (_torchInitStarted || !env.jni) return;
  _torchInitStarted = true;
  _torchStatus = 'Starting';

  var activity = env.jni.getActivity();
  Android.hasCameraPermission(env, activity, function(ok) {
    if (!ok) {
      _torchStatus = 'Needs camera permission';
      Android.requestCameraPermission(env, activity, false, function() {
        _torchInitStarted = false;
        env.timer(500);
      });
      return;
    }

    env.jni.getService('camera', function(err, handle) {
      if (err || !handle) {
        _torchStatus = 'Camera unavailable';
        env.log('flashlight: CameraManager error ' + err);
        return;
      }
      _cameraManager = handle;
      selectFlashCamera(env);
    });
  });
}

function selectFlashCamera(env) {
  env.jni.call(_cameraManager, 'getCameraIdList', '()[Ljava/lang/String;', [], function(err, arrHandle) {
    if (err || !arrHandle) {
      _torchStatus = 'No camera list';
      env.log('flashlight: getCameraIdList error ' + err);
      env.timer(10);
      return;
    }
    var n = env.jni.getArrayLength(arrHandle) || 0;
    if (!n) {
      env.jni.release(arrHandle);
      _torchStatus = 'No cameras found';
      env.timer(10);
      return;
    }

    env.jni.getArrayElement(arrHandle, 0, function(e2, id) {
      env.jni.release(arrHandle);
      if (e2 || !id) {
        _torchStatus = 'No camera id';
        env.log('flashlight: getArrayElement error ' + e2);
        env.timer(10);
        return;
      }
      _cameraId = id;
      _torchReady = true;
      _torchStatus = 'Ready';
      env.log('flashlight: selected camera ' + id);
      env.timer(10);
    });
  });
}

function setTorch(env, on, cb) {
  cb = cb || function() {};
  if (env.light) {
    var status = env.light.torch(on);
    cb(status.error || null);
    env.timer(500);
    return;
  }
  if (!_cameraManager || !_cameraId) {
    _torchStatus = _torchInitStarted ? 'Starting' : 'Not ready';
    initTorch(env);
    cb('not ready');
    return;
  }
  env.jni.call(_cameraManager, 'setTorchMode', '(Ljava/lang/String;Z)V', [_cameraId, on], function(err) {
    if (err) {
      _torchStatus = 'Torch failed';
      env.log('flashlight: setTorchMode(' + _cameraId + ', ' + on + ') error ' + err);
      cb(err);
      env.timer(10);
      return;
    }
    _torchStatus = on ? 'On' : 'Ready';
    cb(null);
    env.timer(10);
  });
}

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

  ctx.setColor('#FFFFFF');
  ctx.fillCircle(cx, cy, Math.round(19 * scale));
  ctx.setColor('#000000');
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
  var titleFont = uiSize(FONT.title, env, { max: FONT.title * 2 });
  var bodyFont = uiSize(FONT.body, env, { max: FONT.body * 2 });
  var smallFont = uiSize(FONT.small, env, { max: FONT.small * 2 });

  ctx.clear('#FFFFFF');
  ctx.setColor('#000000');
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

function applyScreenBrightness(env, level) {
  if (env.light) { env.light.brightness(level); return; }
  if (!env.jni || _appliedBrightness === level) return;
  _appliedBrightness = level;
  var activity = env.jni.getActivity();
  env.jni.call(activity, 'setScreenBrightnessLevel', '(F)V', [level], function(err) {
    if (err) env.log('flashlight: brightness error ' + err);
  });
}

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
  if (!_torchReady) {
    s.torchError = env.light ? _torchStatus : 'Torch is still starting';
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

function torchStatusText(s) {
  if (s.torchError) return s.torchError;
  if (s.torchOn) return 'Torch on';
  return _torchReady ? 'Ready' : _torchStatus;
}

function drawScreenLightRow(ctx, env, x, y, w, h) {
  var pressed = pressing(env, x, y, w, h);
  if (pressed) {
    ctx.fillRect(x, y, w, h);
    ctx.setColor('#FFFFFF');
  } else {
    ctx.setLineWidth(uiControlStroke(env));
    ctx.strokeRect(x, y, w, h);
    ctx.setLineWidth(1);
  }

  ctx.setFont(FONT.body);
  var label = 'Screen light';
  var lm = ctx.measureText(label);
  ctx.fillText(label, x + PAD, y + Math.floor((h - lm.height) / 2));

  var chipW = Math.max(96, Math.floor(w * 0.2));
  var chipH = Math.max(42, h - GAP * 2);
  var chipX = x + w - PAD - chipW;
  var chipY = y + Math.floor((h - chipH) / 2);
  if (!pressed) {
    ctx.setLineWidth(uiControlStroke(env));
    ctx.strokeRect(chipX, chipY, chipW, chipH);
    ctx.setLineWidth(1);
  }
  ctx.setFont(FONT.small);
  var pct = Math.round(((env.state && env.state.screenBrightness) || 1) * 100) + '%';
  var pm = ctx.measureText(pct);
  ctx.fillText(pct, chipX + Math.floor((chipW - pm.width) / 2), chipY + Math.floor((chipH - pm.height) / 2));

  if (pressed) ctx.setColor('#000000');
  env.hitZone(x, y, w, h, 'screen_toggle');
}

function renderMain(ctx, env) {
  var w = env.w;
  var h = env.h;
  var s = env.state;

  ctx.clear('#FFFFFF');
  ctx.setColor('#000000');

  var top = drawHeader(ctx, env, 'Flashlight');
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

  ctx.setFont(FONT.title);
  centerText(ctx, s.torchOn ? 'TORCH ON' : 'TORCH OFF', statusY, w);
  ctx.setFont(FONT.small);
  centerText(ctx, torchStatusText(s), statusY + FONT.title + GAP, w);

  ctx.setFont(FONT.body);
  drawButton(ctx, env, s.torchOn ? 'TURN OFF' : 'TURN ON', btnX, primaryY, btnW, btnH, 'toggle', { filled: s.torchOn });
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

  render(ctx, env) {
    ensureKeyboardHidden(env);

    var s = env.state;
    if (env.light) {
      var status = env.light.status() || {};
      _torchReady = !!status.available;
      s.torchOn = !!status.on;
      s.torchError = status.error || '';
      _torchStatus = status.pending ? 'Waiting for permission' : (_torchReady ? 'Ready' : 'No torch on this device');
    }

    if (s.screenOn) {
      applyScreenBrightness(env, s.screenBrightness == null ? 1 : s.screenBrightness);
      drawScreenLight(ctx, env);
      return;
    }

    renderMain(ctx, env);
  },

  destroy(env) {
    if (env.state.screenOn) applyScreenBrightness(env, -1);
    if (env.state.torchOn) setTorch(env, false);
    env.cancelTimers();
  }
};
