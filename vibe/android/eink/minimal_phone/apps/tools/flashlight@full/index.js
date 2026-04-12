var _torchReady = false;
var _cameraManager = 0;
var _cameraId = null;

function initTorch(env) {
  if (_torchReady) return;
  _torchReady = true;
  env.jni.getSystemService('camera', function(err, handle) {
    if (err || !handle) return;
    _cameraManager = handle;
    env.jni.call(handle, 'getCameraIdList', '()[Ljava/lang/String;', [], function(err2, arrHandle) {
      if (err2 || !arrHandle) return;
      env.jni.getArrayElement(arrHandle, 0, function(err3, id) {
        if (!err3 && id) _cameraId = id;
        env.jni.release(arrHandle);
      });
    });
  });
}

function setTorch(env, on) {
  if (!_cameraManager || !_cameraId) return;
  env.jni.call(_cameraManager, 'setTorchMode', '(Ljava/lang/String;Z)V', [_cameraId, on], function() {});
}

module.exports = {
  name: 'app.flashlight',
  params: {},

  init(env) {
    initState(env, { torchOn: false, screenOn: false });
    initTorch(env);
  },

  render(ctx, env) {
    if (handleBack(env)) return;

    var w = env.w;
    var h = env.h;
    var s = env.state;

    if (env.input.key === ' ' || env.input.hit === 'toggle') {
      s.torchOn = !s.torchOn;
      setTorch(env, s.torchOn);
    }
    if (env.input.key === 's' || env.input.key === 'S' || env.input.hit === 'screen_toggle') {
      s.screenOn = !s.screenOn;
    }

    if (s.screenOn) {
      ctx.clear('#FFFFFF');
      ctx.setColor('#000000');
      ctx.setFont(FONT.small);
      centerText(ctx, 'TAP or [S] to turn off screen light', h - PAD * 2, w);
      env.hitZone(0, 0, w, h, 'screen_toggle');
      return;
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'Flashlight');

    var cx = w / 2;
    var cy = h / 2 - 60;

    // Torch body
    ctx.fillRect(cx - 30, cy - 60, 60, 120);
    ctx.drawLine(cx - 30, cy - 60, cx - 60, cy - 140);
    ctx.drawLine(cx + 30, cy - 60, cx + 60, cy - 140);
    ctx.drawLine(cx - 60, cy - 140, cx + 60, cy - 140);

    if (s.torchOn) {
      for (var by = cy - 139; by < cy - 60; by += 3) {
        var t = (cy - 60 - by) / (cy - 60 - (cy - 140));
        var halfW = 30 + t * 30;
        ctx.drawLine(cx - halfW, by, cx + halfW, by);
      }
    }

    ctx.fillRect(cx - 20, cy + 60, 40, 15);

    // Power circle
    ctx.setColor('#FFFFFF');
    ctx.fillCircle(cx, cy, 18);
    ctx.setColor('#000000');
    ctx.drawCircle(cx, cy, 18);
    ctx.drawLine(cx, cy - 16, cx, cy - 4);
    ctx.drawCircle(cx, cy, 12);

    // Status
    ctx.setFont(FONT.title);
    centerText(ctx, s.torchOn ? 'TORCH ON' : 'TORCH OFF', cy + 100, w);

    // Toggle buttons
    var btnW = 200;
    var btnX = (w - btnW) / 2;
    var btnY = cy + 140;
    ctx.setFont(FONT.body);
    drawButton(ctx, env, s.torchOn ? 'Turn Off [Space]' : 'Turn On [Space]', btnX, btnY, btnW, 52, 'toggle', { filled: s.torchOn });

    btnY += 68;
    drawButton(ctx, env, 'Screen Light [S]', btnX, btnY, btnW, 52, 'screen_toggle', { filled: s.screenOn });

    env.hitZone(0, 0, w, h, 'toggle');
  },

  destroy(env) {
    if (env.state.torchOn) setTorch(env, false);
    env.cancelTimers();
  }
};
