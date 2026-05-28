// app.camera — in-app Camera2 preview rendered to e-ink via the new JNI
// bridge primitives (createProxy, callSync, readBuffer, blitLuma).
//
// Flow:
//   open() — request permission, openCamera (async via state proxy),
//            allocate ImageReader, build CaptureSession (async),
//            then setRepeatingRequest to start frames flowing.
//   render() — pull latest YUV_420_888 frame, copy Y plane, blit as luma.
//   destroy() — tear down session/device/reader/handler in reverse.
//
// Limitations: preview only. The capture button writes a PGM snapshot of
// the current Y plane to /sdcard/DCIM/; for real JPEGs use a separate
// ImageReader with JPEG format and ACTION_STILL_IMAGE_CAMERA fallback.

var Android = require('lib/_android');

var W = 600;          // preview size — matches screen for 1:1 blit
var H = 800;
var YUV_420_888 = 35;
var TEMPLATE_PREVIEW = 1;

var _luma = new Uint8Array(W * H);

// Persistent handles across renders (kept until destroy).
var _state = 'init';   // init | no_perm | opening | configuring | live | error
var _statusMsg = '';
var _bg = null;        // HandlerThread
var _handler = null;   // Handler bound to bg looper
var _cm = null;        // CameraManager
var _reader = null;    // ImageReader
var _surface = null;
var _device = null;
var _session = null;
var _reqBuilder = null;
var _stateCb = null;
var _sessionCb = null;
var _availCb = null;

function setStatus(env, msg) {
  _statusMsg = msg;
  env.log('camera: ' + msg);
}
function fail(env, msg) { _state = 'error'; setStatus(env, msg); }

// ---- handle housekeeping ----------------------------------------------------

// Object args from a proxy callback are handles JS owns. Anything we don't
// keep must be released or the handle table fills up under a frame-rate
// listener.
function releaseArgs(env, args) {
  if (!args) return;
  for (var i = 0; i < args.length; i++) {
    var a = args[i];
    if (typeof a === 'number' && a > 0) env.jni.release(a);
  }
}
function releaseHandle(env, h) {
  if (h && h > 0) env.jni.release(h);
  return null;
}

// ---- Camera2 open / configure -----------------------------------------------

function open(env) {
  var activity = env.jni.getActivity();
  Android.hasCameraPermission(env, activity, function(ok) {
    if (!ok) {
      _state = 'no_perm';
      setStatus(env, 'requesting permission');
      Android.requestCameraPermission(env, activity, false, function() {
        setStatus(env, 'tap to retry after granting permission');
      });
      return;
    }
    startBackgroundThread(env, function() { openCamera(env); });
  });
}

function startBackgroundThread(env, done) {
  env.jni.findClass('android/os/HandlerThread', function(err, cls) {
    if (err || cls < 0) { fail(env, 'HandlerThread cls'); return; }
    env.jni.newObject(cls, '(Ljava/lang/String;)V', ['vibe-cam'], function(e2, ht) {
      env.jni.release(cls);
      if (e2 || ht < 0) { fail(env, 'HandlerThread ctor'); return; }
      _bg = ht;
      env.jni.call(_bg, 'start', '()V', [], function() {
        var looper = env.jni.callSync(_bg, 'getLooper', '()Landroid/os/Looper;', []);
        if (!looper || looper < 0) { fail(env, 'getLooper'); return; }
        env.jni.findClass('android/os/Handler', function(e4, hcls) {
          if (e4 || hcls < 0) { env.jni.release(looper); fail(env, 'Handler cls'); return; }
          env.jni.newObject(hcls, '(Landroid/os/Looper;)V', [looper], function(e5, h) {
            env.jni.release(hcls);
            env.jni.release(looper);
            if (e5 || h < 0) { fail(env, 'Handler ctor'); return; }
            _handler = h;
            done();
          });
        });
      });
    });
  });
}

function openCamera(env) {
  env.jni.getService('camera', function(err, cm) {
    if (err || cm < 0) { fail(env, 'CameraManager'); return; }
    _cm = cm;

    // Default to camera id "0" (back lens on every device we target). The
    // doc-mentioned LENS_FACING walk needs more JNI ceremony; defer.
    var camId = '0';
    setStatus(env, 'opening camera ' + camId);

    env.jni.callStatic('android/media/ImageReader', 'newInstance',
      '(IIII)Landroid/media/ImageReader;', [W, H, YUV_420_888, 2],
      function(e1, reader) {
        if (e1 || reader < 0) { fail(env, 'newInstance: ' + e1); return; }
        _reader = reader;

        // No-op listener (we poll). Release any object args to avoid the
        // per-frame handle leak — onImageAvailable fires every frame.
        _availCb = env.jni.createProxy(
          'android/media/ImageReader$OnImageAvailableListener',
          function(method, args) { releaseArgs(env, args); });
        if (_availCb < 0) { fail(env, 'availCb proxy'); return; }

        env.jni.call(_reader, 'setOnImageAvailableListener',
          '(Landroid/media/ImageReader$OnImageAvailableListener;Landroid/os/Handler;)V',
          [_availCb, _handler], function() {
            env.jni.call(_reader, 'getSurface', '()Landroid/view/Surface;', [],
              function(e2, surface) {
                if (e2 || surface < 0) { fail(env, 'getSurface'); return; }
                _surface = surface;

                _stateCb = env.jni.createProxy(
                  'android/hardware/camera2/CameraDevice$StateCallback',
                  function(m, a) { onCameraStateEvent(env, m, a); });
                if (_stateCb < 0) { fail(env, 'stateCb proxy'); return; }

                _state = 'opening';
                env.jni.call(_cm, 'openCamera',
                  '(Ljava/lang/String;Landroid/hardware/camera2/CameraDevice$StateCallback;Landroid/os/Handler;)V',
                  [camId, _stateCb, _handler], function(e3) {
                    if (e3) fail(env, 'openCamera: ' + e3);
                  });
              });
          });
      });
  });
}

function onCameraStateEvent(env, method, args) {
  if (method === 'onOpened') {
    _device = args[0];
    for (var i = 1; i < args.length; i++) releaseArgs(env, [args[i]]);
    configureSession(env);
  } else if (method === 'onDisconnected' || method === 'onError') {
    fail(env, 'camera ' + method + (args[1] !== undefined ? ' code=' + args[1] : ''));
    if (!_device && args[0]) _device = args[0];
    for (var j = 1; j < args.length; j++) releaseArgs(env, [args[j]]);
  } else {
    releaseArgs(env, args);
  }
}

function configureSession(env) {
  setStatus(env, 'building preview session');
  _state = 'configuring';

  env.jni.call(_device, 'createCaptureRequest',
    '(I)Landroid/hardware/camera2/CaptureRequest$Builder;',
    [TEMPLATE_PREVIEW], function(e1, builder) {
      if (e1 || builder < 0) { fail(env, 'createCaptureRequest'); return; }
      _reqBuilder = builder;

      env.jni.call(_reqBuilder, 'addTarget', '(Landroid/view/Surface;)V',
        [_surface], function() {
          env.jni.callStatic('java/util/Collections', 'singletonList',
            '(Ljava/lang/Object;)Ljava/util/List;', [_surface],
            function(e2, list) {
              if (e2 || list < 0) { fail(env, 'singletonList'); return; }

              _sessionCb = env.jni.createProxy(
                'android/hardware/camera2/CameraCaptureSession$StateCallback',
                function(m, a) { onSessionStateEvent(env, m, a); });
              if (_sessionCb < 0) { env.jni.release(list); fail(env, 'sessionCb proxy'); return; }

              env.jni.call(_device, 'createCaptureSession',
                '(Ljava/util/List;Landroid/hardware/camera2/CameraCaptureSession$StateCallback;Landroid/os/Handler;)V',
                [list, _sessionCb, _handler], function(e3) {
                  env.jni.release(list);
                  if (e3) fail(env, 'createCaptureSession: ' + e3);
                });
            });
        });
    });
}

function onSessionStateEvent(env, method, args) {
  if (method === 'onConfigured') {
    _session = args[0];
    for (var i = 1; i < args.length; i++) releaseArgs(env, [args[i]]);

    env.jni.call(_reqBuilder, 'build',
      '()Landroid/hardware/camera2/CaptureRequest;', [], function(e1, req) {
        if (e1 || req < 0) { fail(env, 'build request'); return; }
        env.jni.call(_session, 'setRepeatingRequest',
          '(Landroid/hardware/camera2/CaptureRequest;Landroid/hardware/camera2/CameraCaptureSession$CaptureCallback;Landroid/os/Handler;)I',
          [req, null, _handler], function(e2) {
            env.jni.release(req);
            if (e2) { fail(env, 'setRepeatingRequest: ' + e2); return; }
            _state = 'live';
            setStatus(env, 'live');
            env.timer(100);  // ~10 Hz pull — e-ink can't refresh faster usefully
          });
      });
  } else if (method === 'onConfigureFailed') {
    fail(env, 'session configure failed');
    releaseArgs(env, args);
  } else {
    releaseArgs(env, args);
  }
}

// ---- per-frame --------------------------------------------------------------

function grabFrame(env) {
  if (_state !== 'live' || !_reader) return false;
  var img = env.jni.callSync(_reader, 'acquireLatestImage',
    '()Landroid/media/Image;', []);
  if (!img || img < 0) return false;

  var planes = env.jni.callSync(img, 'getPlanes',
    '()[Landroid/media/Image$Plane;', []);
  if (!planes || planes < 0) {
    env.jni.call(img, 'close', '()V', [], function() { env.jni.release(img); });
    return false;
  }
  // Image.Plane[] is a Java array; java.lang.reflect.Array.get is the
  // simplest sync element accessor (env.jni.getArrayElement is async).
  var yPlane = env.jni.callStaticSync('java/lang/reflect/Array', 'get',
    '(Ljava/lang/Object;I)Ljava/lang/Object;', [planes, 0]);
  if (!yPlane || yPlane < 0) {
    env.jni.release(planes);
    env.jni.call(img, 'close', '()V', [], function() { env.jni.release(img); });
    return false;
  }

  var buf = env.jni.callSync(yPlane, 'getBuffer',
    '()Ljava/nio/ByteBuffer;', []);
  if (!buf || buf < 0) {
    env.jni.release(yPlane);
    env.jni.release(planes);
    env.jni.call(img, 'close', '()V', [], function() { env.jni.release(img); });
    return false;
  }

  env.jni.readBuffer(buf, _luma);

  env.jni.release(buf);
  env.jni.release(yPlane);
  env.jni.release(planes);
  env.jni.call(img, 'close', '()V', [], function() { env.jni.release(img); });
  return true;
}

function saveSnapshot(env) {
  // Write current Y plane as a PGM (portable graymap). 480KB; OK on
  // shutter press. Filename includes timestamp so DCIM scanners see it.
  var name = 'vibe-' + Date.now() + '.pgm';
  var path = '/sdcard/DCIM/' + name;
  var chunk = [];
  for (var i = 0; i < _luma.length; i++) chunk.push(String.fromCharCode(_luma[i]));
  var body = 'P5\n' + W + ' ' + H + '\n255\n' + chunk.join('');
  env.fs.write(path, body);
  setStatus(env, 'saved ' + name);
}

// ---- widget surface ---------------------------------------------------------

function init(env) {
  open(env);
}

function destroy(env) {
  if (_session) { env.jni.call(_session, 'close', '()V', [], function(){}); _session = releaseHandle(env, _session); }
  if (_device)  { env.jni.call(_device,  'close', '()V', [], function(){}); _device  = releaseHandle(env, _device); }
  if (_reader)  { env.jni.call(_reader,  'close', '()V', [], function(){}); _reader  = releaseHandle(env, _reader); }
  if (_bg)      { env.jni.call(_bg, 'quitSafely', '()Z', [], function(){}); _bg      = releaseHandle(env, _bg); }
  _surface    = releaseHandle(env, _surface);
  _reqBuilder = releaseHandle(env, _reqBuilder);
  _handler    = releaseHandle(env, _handler);
  _cm         = releaseHandle(env, _cm);
  _stateCb    = releaseHandle(env, _stateCb);   // also clears JS cb slot
  _sessionCb  = releaseHandle(env, _sessionCb);
  _availCb    = releaseHandle(env, _availCb);
  _state = 'init';
}

function render(ctx, env) {
  ctx.clear('#ffffff');

  var dh = H - 80;  // leave room for status + buttons
  if (grabFrame(env)) {
    ctx.blitLuma(_luma, W, H, 0, 0, W, dh, { dither: 'atkinson' });
  } else {
    ctx.setColor('#000000');
    ctx.setFont(18);
    ctx.fillText(_statusMsg || _state, PAD, dh / 2);
  }

  ctx.setColor('#000000');
  ctx.fillRect(0, dh, W, 2);

  drawButton(ctx, env, 'Capture', PAD, dh + 10, 160, 60, 'cap_btn', { filled: true });
  drawButton(ctx, env, 'Back',    W - PAD - 100, dh + 10, 100, 60, 'back_btn');

  if (env.input.hit === 'cap_btn' && _state === 'live') {
    saveSnapshot(env);
  }
  if (handleBack(env)) return;

  // If permission is missing, tap anywhere retries.
  if (_state === 'no_perm' && env.input.touch && env.input.touch.type === 'up') {
    open(env);
  }
}

module.exports = { init: init, render: render, destroy: destroy };
