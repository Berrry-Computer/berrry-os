// _camera.js -- the camera provider (architecture layer 4).
//
// Widgets never touch env.jni or env.camera; they pick a session from here:
//
//   var Camera = require('_camera');
//   Camera.backend(env)    'native' | 'camera2' | null
//   Camera.available(env)  backend(env) !== null
//
// 'native' (iOS, hosts/ios/CameraController.m): the host owns the preview, the
//   still capture and a QR detector; JS hands it a rect and reads status():
//     Camera.native.start/stop/status/setRect/capture/flip/flash/exposure/
//                   focus/directory(env, ...)
//
// 'camera2' (Android): Camera2 through env.jni. Frames come back to JS as
//   luma (the widget blits them), stills are written to /sdcard/DCIM/Camera.
//     Camera.photoSession()  app.camera: preview + full-res JPEG reader,
//                            flash precapture, lens flip, EV, tap-to-focus
//     Camera.scanSession()   app.qrscan: preview reader only, AF_MODE_AUTO,
//                            size fallback; also wraps the native backend so
//                            the scanner has one state machine on both
//   Each call returns a fresh session; a widget keeps one in a module var so
//   a reload of that widget starts clean, exactly as when this code lived in
//   the widget. The Camera2 code is the code that used to be in app.camera and
//   app.qrscan, moved here unchanged.
//
// Kindle: backend() is null; widgets draw drawUnavailable().

var Android = require('_android');

function nativeCamera(env) { return !!(env && env.camera); }
function backend(env) {
  if (nativeCamera(env)) return 'native';
  if (hasJni(env, 'camera')) return 'camera2';
  return null;
}
function available(env) { return backend(env) !== null; }

// ---- app pause / resume -------------------------------------------------------
// Home, an app switch or screen-off pauses the Android activity without
// destroying the widget, so a Camera2 session would keep the sensor held
// (blocking other camera apps, draining the battery). The host emits
// __bus 'app_pause' / 'app_resume' (APP_CMD_PAUSE / APP_CMD_RESUME in
// hosts/android/jni/host_android.c). On pause every session that holds hardware tears
// down; ensureOpen is a no-op until resume, and the widget's next render
// re-opens (the same path a re-navigation after Back takes).
var _paused = false;
var _pauseHooks = [];
function onAppPause(fn) { if (_pauseHooks.indexOf(fn) < 0) _pauseHooks.push(fn); }
if (typeof __bus !== 'undefined') {
  __bus.on('app_pause', function() {
    _paused = true;
    for (var i = 0; i < _pauseHooks.length; i++) {
      try { _pauseHooks[i](); } catch (e) {}
    }
  });
  __bus.on('app_resume', function() { _paused = false; });
}

// ---- native host camera (env.camera) -----------------------------------------

var native = {
  start: function(env) { return env.camera.start(); },
  stop: function(env) { return env.camera.stop(); },
  status: function(env) { return env.camera.status() || {}; },
  setRect: function(env, x, y, w, h) { return env.camera.setRect(x, y, w, h); },
  capture: function(env, bw) { return env.camera.capture(!!bw); },
  flip: function(env) { return env.camera.flip(); },
  flash: function(env, on) { return env.camera.flash(on); },
  exposure: function(env, ev) { return env.camera.exposure(ev); },
  focus: function(env, x, y) { return env.camera.focus(x, y); },
  directory: function(env) { return env.camera.directory(); }
};

// ---- Camera2 photo session (app.camera) --------------------------------------

function photoSession() {
  var W = 600;          // preview size — matches screen for 1:1 blit
  var H = 800;
  var YUV_420_888 = 35;
  var TEMPLATE_PREVIEW = 1;
  var TEMPLATE_STILL_CAPTURE = 2;
  var JPEG_FORMAT = 256;        // ImageFormat.JPEG
  // Full-res still: a dedicated JPEG ImageReader is added to the session so a
  // still capture saves a real photo, not the preview-res frame. 1920x1080 is a
  // near-universally supported JPEG size; if the device can't do preview+JPEG
  // together the session config falls back to preview-only (see onConfigureFailed)
  // and capture uses the legacy preview-frame path — so this never bricks capture.
  // TODO: query StreamConfigurationMap for the true max JPEG size + set
  // JPEG_ORIENTATION so saved files are tagged portrait.
  var JPEG_W = 1920, JPEG_H = 1080;

  var _stridebuf = null;   // raw strided buffer read straight from the Y plane
  var _rotated = null;     // rotated luma in display orientation
  var _previewLuma = null; // tone-mapped luma for e-ink preview
  var _displayLuma = null; // last accepted luma frame shown on screen
  var _previewChroma = null;
  var _uPlane = {}, _vPlane = {};
  var _hist = null;        // reused 256-bin histogram for preview tone mapping
  var _lastPreviewAt = 0;
  var _lastFrameGrabAt = 0;
  var _lastSharpness = 0;
  var _focusScanUntil = 0;
  var _stableFrames = 0;
  var _camW = 0, _camH = 0;
  var _rowStride = 0;
  var _rotW = 0, _rotH = 0;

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
  var _captureCb = null;  // CaptureCallback on the repeating request; reads AE state
  var _aeStateKey = null; // cached CaptureResult.CONTROL_AE_STATE key handle
  var _lastAeState = -1;  // most recent CONTROL_AE_STATE (0..5), -1 unknown
  var _flashSeq = 'idle'; // 'idle' | 'metering' | 'capturing' — flash-photo state machine
  var _flashDeadline = 0; // epoch ms timeout fallback for AE convergence
  var _started = false;  // guards the one-shot open sequence; reset on teardown
  // Bumped by every teardown. The open sequence is a chain of async JNI
  // callbacks; a teardown in the middle of it (app_pause, Back, lens flip)
  // releases the handles the rest of the chain would use. Each step captures
  // _gen and a callback from an older generation stops there, instead of
  // calling into a released handle ("callSync: invalid handle") or wiring a
  // stale object into the next session.
  var _gen = 0;
  function stale(g, env, what) {
    if (g === _gen) return false;
    if (env && what) env.log('camera: dropped stale ' + what + ' callback');
    return true;
  }

  // Full-res capture (best-effort; null/disabled => fall back to preview save).
  var _jpegReader = null;
  var _jpegSurface = null;
  var _jpegCb = null;
  var _jpegDisabled = false;   // set true if preview+JPEG session config fails
  var _capturing = false;
  var _pendingJpegOrientation = 90;

  // Session options live in the caller's env.state: lens (written back on a
  // flip / when out of range) and ev. The widget's own UI state (timer,
  // reticle, toasts, flash toggle) stays in the widget.
  var _camCount = 1;       // how many lenses (from getCameraIdList); >1 => show Flip
  var _sensorOrientation = 90;  // logged for diagnostics; preview/full-res output is display-oriented below
  var _permCheckAt = 0;
  var _permChecking = false;
  var _retryOpenAt = 0;

  var STEP_EV = 4, MAX_EV = 12;
  var PREVIEW_TIMER_MS = 700;
  var FOCUS_TIMER_MS = 180;
  var STABLE_TIMER_MS = 3500;
  var FRAME_DIFF_THRESHOLD = 7.0;
  var PIXEL_DEADBAND = 14;
  var PIXEL_FAST_CHANGE = 48;

  function setStatus(env, msg) {
    _statusMsg = msg;
    env.log('camera: ' + msg);
  }
  function fail(env, msg) { _state = 'error'; setStatus(env, msg); }

  function activeFrameInterval(now) {
    return (_focusScanUntil && now < _focusScanUntil) ? FOCUS_TIMER_MS : PREVIEW_TIMER_MS;
  }

  function schedulePreviewTimer(env) {
    env.timer(_stableFrames >= 2 ? STABLE_TIMER_MS : PREVIEW_TIMER_MS);
  }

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

  // Kick off the camera open exactly once per live session. Called from init
  // and from the top of render so a re-navigation (which reuses the still-alive
  // singleton slot and skips init) re-opens after a Back teardown.
  function ensureOpen(env) {
    if (_started || _paused) return;
    _started = true;
    _pauseEnv = env;
    onAppPause(onPause);
    open(env);
  }

  // App paused: release the sensor (only if this session holds it; a pending
  // permission dialog also pauses the activity and must not be torn down).
  var _pauseEnv = null;
  function onPause() {
    if (!_pauseEnv || !_started || !(_device || _session || _bg)) return;
    _pauseEnv.log('camera: app paused, releasing the camera');
    close(_pauseEnv);
  }

  function open(env) {
    var g = _gen;
    trackOrientation(env, true);
    var activity = env.jni.getActivity();
    Android.hasCameraPermission(env, activity, function(ok) {
      if (stale(g, env, 'permission')) return;
      if (!ok) {
        _state = 'no_perm';
        setStatus(env, 'requesting permission');
        Android.requestCameraPermission(env, activity, false, function() {
          _permCheckAt = Date.now() + 500;
          setStatus(env, 'waiting for camera permission');
          env.timer(500);
        });
        return;
      }
      startBackgroundThread(env, function() { openCamera(env); });
    });
  }

  function pollPermissionRetry(env, now) {
    if (_state !== 'no_perm' || _permChecking || now < _permCheckAt) return;
    _permChecking = true;
    Android.hasCameraPermission(env, env.jni.getActivity(), function(ok) {
      _permChecking = false;
      if (ok) {
        _state = 'init';
        _started = false;
        _permCheckAt = 0;
        ensureOpen(env);
      } else {
        _permCheckAt = Date.now() + 700;
        env.timer(700);
      }
    });
  }

  function scheduleOpenRetry(env, msg, delayMs) {
    teardown(env);
    _started = false;
    _state = 'error';
    _statusMsg = msg;
    _retryOpenAt = Date.now() + delayMs;
    env.timer(delayMs);
  }

  function pollOpenRetry(env, now) {
    if (_state !== 'error' || !_retryOpenAt || now < _retryOpenAt) return;
    _retryOpenAt = 0;
    _state = 'init';
    setStatus(env, 'reopening camera');
    ensureOpen(env);
  }

  function startBackgroundThread(env, done) {
    var g = _gen;
    env.jni.findClass('android/os/HandlerThread', function(err, cls) {
      if (stale(g, env, 'HandlerThread')) { if (cls > 0) env.jni.release(cls); return; }
      if (err || cls < 0) { fail(env, 'HandlerThread cls'); return; }
      env.jni.newObject(cls, '(Ljava/lang/String;)V', ['vibe-cam'], function(e2, ht) {
        env.jni.release(cls);
        if (stale(g, env, 'HandlerThread ctor')) { if (ht > 0) env.jni.release(ht); return; }
        if (e2 || ht < 0) { fail(env, 'HandlerThread ctor'); return; }
        _bg = ht;
        env.jni.call(_bg, 'start', '()V', [], function() {
          if (stale(g, env, 'HandlerThread.start')) return;
          var looper = env.jni.callSync(_bg, 'getLooper', '()Landroid/os/Looper;', []);
          if (!looper || looper < 0) { fail(env, 'getLooper'); return; }
          env.jni.findClass('android/os/Handler', function(e4, hcls) {
            if (stale(g, env, 'Handler')) { env.jni.release(looper); if (hcls > 0) env.jni.release(hcls); return; }
            if (e4 || hcls < 0) { env.jni.release(looper); fail(env, 'Handler cls'); return; }
            env.jni.newObject(hcls, '(Landroid/os/Looper;)V', [looper], function(e5, h) {
              env.jni.release(hcls);
              env.jni.release(looper);
              if (stale(g, env, 'Handler ctor')) { if (h > 0) env.jni.release(h); return; }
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
    var g = _gen;
    env.jni.getService('camera', function(err, cm) {
      if (stale(g, env, 'CameraManager')) { if (cm > 0) env.jni.release(cm); return; }
      if (err || cm < 0) { fail(env, 'CameraManager'); return; }
      _cm = cm;
      // Count lenses so the header only shows Flip when a 2nd camera exists.
      // We address lenses by index string ("0" back, "1" front) rather than
      // reading the id strings out of the array — a count is all the UI needs.
      env.jni.call(_cm, 'getCameraIdList', '()[Ljava/lang/String;', [], function(eL, arr) {
        if (stale(g, env, 'getCameraIdList')) { if (arr > 0) env.jni.release(arr); return; }
        if (!eL && arr >= 0) { _camCount = env.jni.getArrayLength(arr) || 1; env.jni.release(arr); }
        var s = env.state || {};
        if (s.lens === undefined || s.lens >= _camCount) s.lens = 0;
        var camId = '' + s.lens;
        setStatus(env, 'opening camera ' + camId);
        // Open immediately. Read SENSOR_ORIENTATION best-effort in the background
        // so full-res JPEGs get tagged upright; a failure here must NOT block the
        // open (default 90 is correct for typical back sensors).
        openWithId(env, camId);
        try { readSensorOrientation(env, camId); } catch (e) { env.log('camera: sensor read threw ' + e); }
      });
    });
  }

  // _cm.getCameraCharacteristics(camId).get(SENSOR_ORIENTATION) -> int, stored in
  // _sensorOrientation (default 90 if anything fails). Fire-and-forget; logs which
  // step fails so a JNI hiccup is debuggable without blocking capture.
  function readSensorOrientation(env, camId) {
    _sensorOrientation = 90;
    env.jni.call(_cm, 'getCameraCharacteristics',
      '(Ljava/lang/String;)Landroid/hardware/camera2/CameraCharacteristics;',
      [camId], function(e1, chars) {
        if (e1 || !chars || chars < 0) { env.log('camera: chars err ' + e1); return; }
        env.jni.getStaticField('android/hardware/camera2/CameraCharacteristics',
          'SENSOR_ORIENTATION', 'Landroid/hardware/camera2/CameraCharacteristics$Key;',
          function(e2, keyH) {
            if (e2 || !keyH || keyH < 0) { env.log('camera: orient key err ' + e2); env.jni.release(chars); return; }
            env.jni.call(chars, 'get',
              '(Landroid/hardware/camera2/CameraCharacteristics$Key;)Ljava/lang/Object;',
              [keyH], function(e3, intObj) {
                env.jni.release(keyH);
                if (e3 || !intObj || intObj < 0) { env.log('camera: orient get err ' + e3); env.jni.release(chars); return; }
                var v = env.jni.callSync(intObj, 'intValue', '()I', []);
                if (typeof v === 'number' && v >= 0) _sensorOrientation = v;
                env.jni.release(intObj);
                env.jni.release(chars);
                env.log('camera: sensor orientation ' + _sensorOrientation);
              });
          });
      });
  }

  function openWithId(env, camId) {
      var g = _gen;
      env.jni.callStatic('android/media/ImageReader', 'newInstance',
        '(IIII)Landroid/media/ImageReader;', [W, H, YUV_420_888, 2],
        function(e1, reader) {
          if (stale(g, env, 'ImageReader')) { if (reader > 0) env.jni.release(reader); return; }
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
              if (stale(g, env, 'setOnImageAvailableListener')) return;
              env.jni.call(_reader, 'getSurface', '()Landroid/view/Surface;', [],
                function(e2, surface) {
                  if (stale(g, env, 'getSurface')) { if (surface > 0) env.jni.release(surface); return; }
                  if (e2 || surface < 0) { fail(env, 'getSurface'); return; }
                  _surface = surface;
                  // Best-effort full-res JPEG reader, then open the device.
                  createJpegReader(env, function() { openDevice(env, camId); });
                });
            });
        });
  }

  // Best-effort full-res JPEG ImageReader. Calls done() regardless — on any
  // failure it leaves _jpegReader null so capture falls back to preview save.
  function createJpegReader(env, done) {
    var g = _gen;
    env.jni.callStatic('android/media/ImageReader', 'newInstance',
      '(IIII)Landroid/media/ImageReader;', [JPEG_W, JPEG_H, JPEG_FORMAT, 1],
      function(e1, reader) {
        if (stale(g, env, 'jpeg ImageReader')) { if (reader > 0) env.jni.release(reader); return; }
        if (e1 || reader < 0) { env.log('camera: no jpeg reader (' + e1 + ')'); done(); return; }
        _jpegReader = reader;
        _jpegCb = env.jni.createProxy(
          'android/media/ImageReader$OnImageAvailableListener',
          function(method, args) { releaseArgs(env, args); onJpegAvailable(env); });
        if (_jpegCb < 0) { _jpegReader = releaseHandle(env, _jpegReader); done(); return; }
        env.jni.call(_jpegReader, 'setOnImageAvailableListener',
          '(Landroid/media/ImageReader$OnImageAvailableListener;Landroid/os/Handler;)V',
          [_jpegCb, _handler], function() {
            if (stale(g, env, 'jpeg listener')) return;
            env.jni.call(_jpegReader, 'getSurface', '()Landroid/view/Surface;', [],
              function(e2, surface) {
                if (stale(g, env, 'jpeg getSurface')) { if (surface > 0) env.jni.release(surface); return; }
                if (e2 || surface < 0) {
                  _jpegCb = releaseHandle(env, _jpegCb);
                  _jpegReader = releaseHandle(env, _jpegReader);
                  done(); return;
                }
                _jpegSurface = surface;
                env.log('camera: jpeg reader ' + JPEG_W + 'x' + JPEG_H);
                done();
              });
          });
      });
  }

  function openDevice(env, camId) {
    var g = _gen;
    var cb = _stateCb = env.jni.createProxy(
      'android/hardware/camera2/CameraDevice$StateCallback',
      function(m, a) { onCameraStateEvent(env, m, a, g); });
    if (_stateCb < 0) { fail(env, 'stateCb proxy'); return; }

    _state = 'opening';
    env.jni.call(_cm, 'openCamera',
      '(Ljava/lang/String;Landroid/hardware/camera2/CameraDevice$StateCallback;Landroid/os/Handler;)V',
      [camId, _stateCb, _handler], function(e3) {
        if (e3 && _stateCb === cb) fail(env, 'openCamera: ' + e3);
      });
  }

  function onCameraStateEvent(env, method, args, g) {
    if (stale(g, env, 'CameraDevice ' + method)) {
      // A device that opened after its session was torn down would hold the
      // sensor with nothing left to close it.
      if (method === 'onOpened' && args && args[0] > 0) {
        try { env.jni.callSync(args[0], 'close', '()V', []); } catch (e) {}
      }
      releaseArgs(env, args);
      return;
    }
    if (method === 'onOpened') {
      _device = args[0];
      for (var i = 1; i < args.length; i++) releaseArgs(env, [args[i]]);
      configureSession(env);
    } else if (method === 'onDisconnected' || method === 'onError') {
      var msg = 'camera ' + method + (args[1] !== undefined ? ' code=' + args[1] : '');
      if (!_device && args[0]) _device = args[0];
      for (var j = 1; j < args.length; j++) releaseArgs(env, [args[j]]);
      if (method === 'onError') scheduleOpenRetry(env, msg + ' - retrying', 1200);
      else fail(env, msg);
    } else {
      releaseArgs(env, args);
    }
  }

  function configureSession(env) {
    setStatus(env, 'building preview session');
    _state = 'configuring';
    var g = _gen;

    env.jni.call(_device, 'createCaptureRequest',
      '(I)Landroid/hardware/camera2/CaptureRequest$Builder;',
      [TEMPLATE_PREVIEW], function(e1, builder) {
        if (stale(g, env, 'createCaptureRequest')) { if (builder > 0) env.jni.release(builder); return; }
        if (e1 || builder < 0) { fail(env, 'createCaptureRequest'); return; }
        _reqBuilder = builder;

        env.jni.call(_reqBuilder, 'addTarget', '(Landroid/view/Surface;)V',
          [_surface], function() {
            if (stale(g, env, 'addTarget')) return;
            // Session surfaces: preview + (full-res JPEG when available). Only
            // the preview surface is a target of the repeating preview request;
            // the JPEG surface is used by the one-shot still capture.
            // newObject needs a class HANDLE (not a name string) — resolve via
            // findClass first, like every other newObject in this file.
            env.jni.findClass('java/util/ArrayList', function(eC, alCls) {
              if (stale(g, env, 'ArrayList')) { if (alCls > 0) env.jni.release(alCls); return; }
              if (eC || alCls < 0) { fail(env, 'ArrayList cls'); return; }
              env.jni.newObject(alCls, '()V', [], function(eL, list) {
              env.jni.release(alCls);
              if (stale(g, env, 'ArrayList ctor')) { if (list > 0) env.jni.release(list); return; }
              if (eL || list < 0) { fail(env, 'ArrayList'); return; }

              function finish() {
                if (stale(g, env, 'session list')) { env.jni.release(list); return; }
                _sessionCb = env.jni.createProxy(
                  'android/hardware/camera2/CameraCaptureSession$StateCallback',
                  function(m, a) { onSessionStateEvent(env, m, a, g); });
                if (_sessionCb < 0) { env.jni.release(list); fail(env, 'sessionCb proxy'); return; }

                env.jni.call(_device, 'createCaptureSession',
                  '(Ljava/util/List;Landroid/hardware/camera2/CameraCaptureSession$StateCallback;Landroid/os/Handler;)V',
                  [list, _sessionCb, _handler], function(e3) {
                    env.jni.release(list);
                    if (e3 && !stale(g)) fail(env, 'createCaptureSession: ' + e3);
                  });
              }

              env.jni.call(list, 'add', '(Ljava/lang/Object;)Z', [_surface], function() {
                if (_jpegSurface && !_jpegDisabled) {
                  env.jni.call(list, 'add', '(Ljava/lang/Object;)Z', [_jpegSurface],
                    function() { finish(); });
                } else {
                  finish();
                }
              });
              });
            });
          });
      });
  }

  function onSessionStateEvent(env, method, args, g) {
    if (stale(g, env, 'session ' + method)) {
      if (method === 'onConfigured' && args && args[0] > 0) {
        try { env.jni.callSync(args[0], 'close', '()V', []); } catch (e) {}
      }
      releaseArgs(env, args);
      return;
    }
    if (method === 'onConfigured') {
      _session = args[0];
      for (var i = 1; i < args.length; i++) releaseArgs(env, [args[i]]);
      // Resolve the AE-state result key + a CaptureCallback so the flash sequence
      // can watch AE convergence, then push EV and start frames.
      ensureFlashWatcher(env, function() {
        if (stale(g, env, 'AE key')) return;
        applyControls(env, function() {
          if (stale(g, env, 'first repeating request')) return;
          _state = 'live';
          setStatus(env, 'live');
          schedulePreviewTimer(env);
        });
      });
    } else if (method === 'onConfigureFailed') {
      releaseArgs(env, args);
      if (_jpegSurface && !_jpegDisabled) {
        // The device likely can't run preview + full-res JPEG together. Drop the
        // JPEG surface and retry preview-only; capture falls back to preview save.
        _jpegDisabled = true;
        _sessionCb = releaseHandle(env, _sessionCb);
        env.log('camera: preview+jpeg session failed, retrying preview-only');
        configureSession(env);
      } else {
        fail(env, 'session configure failed');
      }
    } else {
      releaseArgs(env, args);
    }
  }

  // ---- live controls: exposure + torch ----------------------------------------

  // (Re)build the repeating preview request from _reqBuilder's current state and
  // start it flowing. Used at first configure and after any control change.
  function applyRepeating(env, done) {
    if (!_session || !_reqBuilder) { if (done) done(); return; }
    env.jni.call(_reqBuilder, 'build',
      '()Landroid/hardware/camera2/CaptureRequest;', [], function(e1, req) {
        if (e1 || req < 0) { fail(env, 'build request'); return; }
        env.jni.call(_session, 'setRepeatingRequest',
          '(Landroid/hardware/camera2/CaptureRequest;Landroid/hardware/camera2/CameraCaptureSession$CaptureCallback;Landroid/os/Handler;)I',
          [req, _captureCb, _handler], function(e2) {
            env.jni.release(req);
            if (e2) { env.log('camera: setRepeatingRequest err ' + e2); fail(env, 'setRepeatingRequest: ' + e2); return; }
            if (done) done();
          });
      });
  }

  // builder.set(CaptureRequest.<field>, Integer.valueOf(value)). The key is a
  // static CaptureRequest$Key field; the value must be boxed for the Object param.
  function setRequestKey(env, builder, fieldName, valueInt, done) {
    if (!builder) { if (done) done(); return; }
    env.jni.getStaticField('android/hardware/camera2/CaptureRequest', fieldName,
      'Landroid/hardware/camera2/CaptureRequest$Key;', function(e1, keyH) {
        if (e1 || !keyH || keyH < 0) { if (done) done(); return; }
        env.jni.callStatic('java/lang/Integer', 'valueOf', '(I)Ljava/lang/Integer;',
          [valueInt], function(e2, intH) {
            if (e2 || !intH || intH < 0) { env.jni.release(keyH); if (done) done(); return; }
            env.jni.call(builder, 'set',
              '(Landroid/hardware/camera2/CaptureRequest$Key;Ljava/lang/Object;)V',
              [keyH, intH], function() {
                env.jni.release(keyH); env.jni.release(intH);
                if (done) done();
              });
          });
      });
  }

  function readDeviceOrientation(env) {
    var act = env.jni.getActivity ? env.jni.getActivity() : -1;
    if (!act || act < 0) return 0;
    var d = 0;
    try {
      d = env.jni.callSync(act, 'getDeviceOrientationDegrees', '()I', []);
    } catch (e) {
      d = 0;
    }
    env.jni.release(act);
    d = Math.round((d || 0) / 90) * 90;
    return ((d % 360) + 360) % 360;
  }

  // The activity's orientation listener runs only while a photo session is
  // open (an older APK keeps it on and has no setter: the call just fails).
  function trackOrientation(env, on) {
    var act = env.jni.getActivity ? env.jni.getActivity() : -1;
    if (!act || act < 0) return;
    try {
      env.jni.callSync(act, 'setOrientationTracking', '(Z)V', [!!on]);
    } catch (e) {}
    env.jni.release(act);
  }

  function captureJpegOrientation(env) {
    var d = readDeviceOrientation(env);
    return (env.state && env.state.lens)
      ? (90 - d + 360) % 360
      : (90 + d) % 360;
  }

  // Apply EV compensation to the builder, then restart the repeating request.
  function applyControls(env, done) {
    var ev = (env.state && env.state.ev) || 0;
    setRequestKey(env, _reqBuilder, 'CONTROL_AE_EXPOSURE_COMPENSATION', ev, function() {
      applyRepeating(env, done);
    });
  }

  // Fire a one-shot AE precapture trigger on the preview builder. This is the
  // piece the stock MediaTek camera uses (sendAePreTriggerCaptureRequest ->
  // CONTROL_AE_PRECAPTURE_TRIGGER_START): the HAL ignores a cold FLASH_MODE_TORCH
  // but honors it once an AE precapture cycle is running. We set START on a single
  // capture(), then reset the builder key to IDLE so the repeating request doesn't
  // re-trigger every frame.
  function sendPrecaptureTrigger(env, done) {
    if (!_session || !_reqBuilder) { if (done) done(); return; }
    setRequestKey(env, _reqBuilder, 'CONTROL_AE_PRECAPTURE_TRIGGER', 1, function() {
      env.jni.call(_reqBuilder, 'build', '()Landroid/hardware/camera2/CaptureRequest;', [],
        function(e1, req) {
          if (e1 || req < 0) { env.log('camera: precap build err ' + e1); if (done) done(); return; }
          env.jni.call(_session, 'capture',
            '(Landroid/hardware/camera2/CaptureRequest;Landroid/hardware/camera2/CameraCaptureSession$CaptureCallback;Landroid/os/Handler;)I',
            [req, null, _handler], function(e2) {
              env.jni.release(req);
              if (e2) env.log('camera: precap capture err ' + e2);
              else env.log('camera: precap trigger sent');
              // Reset to IDLE so the ongoing repeating request stops re-triggering.
              setRequestKey(env, _reqBuilder, 'CONTROL_AE_PRECAPTURE_TRIGGER', 0,
                function() { if (done) done(); });
            });
        });
    });
  }

  // ---- flash photo (stock-MediaTek-style AE precapture sequence) --------------
  //
  // This HW won't light the LED from a repeating preview request at all; the flash
  // only fires during a real still capture, and only after an AE precapture cycle
  // has converged. So a flash shot is a state machine, mirroring the stock app:
  //   1. set CONTROL_AE_MODE=ON_ALWAYS_FLASH on the preview, restart repeating
  //   2. fire CONTROL_AE_PRECAPTURE_TRIGGER=START (sendPrecaptureTrigger)
  //   3. _captureCb reads CONTROL_AE_STATE off every result frame
  //   4. once AE is CONVERGED/FLASH_REQUIRED/LOCKED (or we time out), fire the
  //      still capture — the HAL fires the flash for that frame
  //   5. afterwards reset AE_MODE=ON and restart the plain preview
  // The render loop (driven by the 100ms timer) advances steps 3->4 on the main
  // thread so we never start a capture from the JNI callback thread.

  // CONTROL_AE_STATE values we treat as "ready to shoot".
  function aeReady(s) { return s === 2 /*CONVERGED*/ || s === 3 /*LOCKED*/ || s === 4 /*FLASH_REQUIRED*/; }

  // Build the CaptureCallback proxy + resolve the AE-state result key once.
  function ensureFlashWatcher(env, done) {
    if (_captureCb && _aeStateKey) { if (done) done(); return; }
    if (!_captureCb) {
      _captureCb = env.jni.createProxy(
        'android/hardware/camera2/CameraCaptureSession$CaptureCallback',
        function(method, args) { onPreviewResult(env, method, args); });
      if (_captureCb < 0) { _captureCb = null; env.log('camera: captureCb proxy failed'); }
    }
    env.jni.getStaticField('android/hardware/camera2/CaptureResult', 'CONTROL_AE_STATE',
      'Landroid/hardware/camera2/CaptureResult$Key;', function(e, keyH) {
        if (!e && keyH && keyH >= 0) _aeStateKey = keyH;
        else env.log('camera: AE_STATE key err ' + e);
        if (done) done();
      });
  }

  // CaptureCallback dispatch. Fires every frame on the JNI worker thread. Only
  // reads AE state while a flash shot is metering; always frees the *object* arg
  // handles for the method. CRITICAL: primitive args (timestamp/frameNumber/seqId)
  // arrive as JS number VALUES, not handles — releasing one would alias and free a
  // live handle slot (handles are small sequential indices). So release per-method.
  function onPreviewResult(env, method, args) {
    if (!args) return;
    if (method === 'onCaptureCompleted' && _flashSeq === 'metering' && _aeStateKey && args.length >= 3) {
      var result = args[2];
      if (typeof result === 'number' && result >= 0) {
        var intObj = env.jni.callSync(result, 'get',
          '(Landroid/hardware/camera2/CaptureResult$Key;)Ljava/lang/Object;', [_aeStateKey]);
        if (typeof intObj === 'number' && intObj >= 0) {
          var v = env.jni.callSync(intObj, 'intValue', '()I', []);
          env.jni.release(intObj);
          if (typeof v === 'number') _lastAeState = v;
        }
      }
    }
    // How many leading args are object handles for this callback method:
    //  started(session,request,long,long)=2  progressed/completed/failed/
    //  bufferLost(session,request,obj,...)=3  sequence*(session,int,long)=1
    var objCount;
    switch (method) {
      case 'onCaptureStarted': objCount = 2; break;
      case 'onCaptureProgressed':
      case 'onCaptureCompleted':
      case 'onCaptureFailed':
      case 'onCaptureBufferLost': objCount = 3; break;
      case 'onCaptureSequenceCompleted':
      case 'onCaptureSequenceAborted': objCount = 1; break;
      default: objCount = args.length; break;
    }
    for (var i = 0; i < objCount && i < args.length; i++) {
      var a = args[i];
      if (typeof a === 'number' && a > 0) env.jni.release(a);
    }
  }

  // Kick off a flash shot: enable always-flash AE on the preview, trigger
  // precapture, and arm the metering state. saveSnapshot routes here when flash
  // is on and the JPEG path is available.
  function beginFlashCapture(env) {
    _flashSeq = 'metering';
    _lastAeState = -1;
    _flashDeadline = Date.now() + 1500;  // stock app's "go to capture immediately" fallback
    setStatus(env, 'flash…');
    setRequestKey(env, _reqBuilder, 'CONTROL_AE_MODE', 3 /*ON_ALWAYS_FLASH*/, function() {
      applyRepeating(env, function() { sendPrecaptureTrigger(env); });
    });
    env.timer(FOCUS_TIMER_MS);  // poll faster while metering
  }

  // Called from render each frame: if metering is done (AE ready or timed out),
  // fire the still capture once.
  function pumpFlashCapture(env) {
    if (_flashSeq !== 'metering') return;
    if (aeReady(_lastAeState) || Date.now() > _flashDeadline) {
      env.log('camera: flash metering done aeState=' + _lastAeState + ' -> capture');
      _flashSeq = 'capturing';
      saveFullRes(env);
    }
  }

  // Restore plain preview after a flash shot completes (called from onJpegAvailable).
  function endFlashCapture(env) {
    if (_flashSeq === 'idle') return;
    _flashSeq = 'idle';
    setRequestKey(env, _reqBuilder, 'CONTROL_AE_MODE', 1 /*ON*/, function() {
      applyRepeating(env);
    });
    schedulePreviewTimer(env);
  }

  // ---- lens flip --------------------------------------------------------------

  // Tear the camera down and re-open on the next lens. The singleton slot
  // survives, so we drive a manual teardown + open rather than destroy/init.
  // Returns false when there is no second lens (nothing happened).
  function switchLens(env) {
    if (_camCount < 2) return false;
    env.state.lens = ((env.state.lens || 0) + 1) % _camCount;
    teardown(env);
    _started = true;
    open(env);
    return true;
  }

  // ---- focus ------------------------------------------------------------------

  // Tap-to-focus: fire a one-shot AF trigger
  // (CONTROL_AF_TRIGGER START), then reset the trigger to IDLE so the repeating
  // preview request doesn't re-trigger every frame. No metering region — this
  // just re-runs the AF cycle, which is what a tap should do here.
  // (The widget draws the reticle.)
  function triggerFocus(env) {
    if (_state !== 'live' || !_session || !_reqBuilder) return;
    setRequestKey(env, _reqBuilder, 'CONTROL_AF_TRIGGER', 1, function() {
      env.jni.call(_reqBuilder, 'build',
        '()Landroid/hardware/camera2/CaptureRequest;', [], function(e1, req) {
          if (e1 || req < 0) { setRequestKey(env, _reqBuilder, 'CONTROL_AF_TRIGGER', 0, function(){}); return; }
          env.jni.call(_session, 'capture',
            '(Landroid/hardware/camera2/CaptureRequest;Landroid/hardware/camera2/CameraCaptureSession$CaptureCallback;Landroid/os/Handler;)I',
            [req, null, _handler], function() {
              env.jni.release(req);
              setRequestKey(env, _reqBuilder, 'CONTROL_AF_TRIGGER', 0, function(){});
            });
        });
    });
  }

  // ---- per-frame --------------------------------------------------------------

  function readChromaPlane(jni, planes, index, width, height, out) {
    var plane = jni.callStaticSync('java/lang/reflect/Array', 'get',
      '(Ljava/lang/Object;I)Ljava/lang/Object;', [planes, index]);
    if (!(plane > 0)) return false;
    var buffer;
    try {
      out.rowStride = jni.callSync(plane, 'getRowStride', '()I', []);
      out.pixelStride = jni.callSync(plane, 'getPixelStride', '()I', []);
      if (!(out.pixelStride > 0) || out.rowStride < (width - 1) * out.pixelStride + 1) return false;
      buffer = jni.callSync(plane, 'getBuffer', '()Ljava/nio/ByteBuffer;', []);
      if (!(buffer > 0)) return false;
      // The final row can omit padding, including the unused byte of an
      // interleaved UV pair. Only require bytes we actually sample.
      var need = (height - 1) * out.rowStride + (width - 1) * out.pixelStride + 1;
      if (!out.data || out.data.length !== need) out.data = new Uint8Array(need);
      return jni.readBuffer(buffer, out.data) === need;
    } finally {
      if (buffer > 0) jni.release(buffer);
      jni.release(plane);
    }
  }

  function grabFrame(env, wantChroma) {
    if (_state !== 'live' || !_reader) return false;
    var now = Date.now();
    var interval = activeFrameInterval(now);
    if (_lastFrameGrabAt && now - _lastFrameGrabAt < interval) return false;
    var img = env.jni.callSync(_reader, 'acquireLatestImage',
      '()Landroid/media/Image;', []);
    if (!img || img < 0) return false;
    _lastFrameGrabAt = now;

    var planes = env.jni.callSync(img, 'getPlanes',
      '()[Landroid/media/Image$Plane;', []);
    if (!planes || planes < 0) {
      env.jni.callSync(img, 'close', '()V', []);
      env.jni.release(img);
      return false;
    }
    // Image.Plane[] is a Java array; java.lang.reflect.Array.get is the
    // simplest sync element accessor (env.jni.getArrayElement is async).
    var yPlane = env.jni.callStaticSync('java/lang/reflect/Array', 'get',
      '(Ljava/lang/Object;I)Ljava/lang/Object;', [planes, 0]);
    if (!yPlane || yPlane < 0) {
      env.jni.release(planes);
      env.jni.callSync(img, 'close', '()V', []);
      env.jni.release(img);
      return false;
    }

    var buf = env.jni.callSync(yPlane, 'getBuffer',
      '()Ljava/nio/ByteBuffer;', []);
    if (!buf || buf < 0) {
      env.jni.release(yPlane);
      env.jni.release(planes);
      env.jni.callSync(img, 'close', '()V', []);
      env.jni.release(img);
      return false;
    }

    // Discover actual frame geometry once. The camera ignores our requested
    // size when not exactly supported; rowStride is typically padded to a
    // multiple of 16/64. The Y plane's pixel stride for YUV_420_888 is 1.
    if (!_camW) {
      _camW = env.jni.callSync(img, 'getWidth',  '()I', []);
      _camH = env.jni.callSync(img, 'getHeight', '()I', []);
      _rowStride = env.jni.callSync(yPlane, 'getRowStride', '()I', []);
      if (_rowStride < _camW) _rowStride = _camW;
      // Back-camera sensor is landscape; rotating 90° CW makes (sw, sh) →
      // (sh, sw) on screen, which is the portrait view we want.
      _rotW = _camH;
      _rotH = _camW;
      env.log('camera: ' + _camW + 'x' + _camH + ' stride=' + _rowStride +
              ' → ' + _rotW + 'x' + _rotH);
    }

    var need = _rowStride * _camH;
    if (!_stridebuf || _stridebuf.length < need) _stridebuf = new Uint8Array(need);
    env.jni.readBuffer(buf, _stridebuf);

    // Back lens: 90° CW rotation, src(x,y) → dst row=x, col=sh-1-y.
    // Front lens sensor is mounted 180° from the back, so the same transform
    // comes out upside down; flip the output row (sw-1-x) to make it upright,
    // which also gives the conventional mirrored selfie preview.
    var rn = _rotW * _rotH;
    if (!_rotated || _rotated.length < rn) _rotated = new Uint8Array(rn);
    if (!_previewLuma || _previewLuma.length < rn) _previewLuma = new Uint8Array(rn);
    if (!_hist) _hist = new Uint32Array(256);
    for (var hi = 0; hi < 256; hi++) _hist[hi] = 0;
    var rstride = _rowStride;
    var sw = _camW, sh = _camH;
    var rotW = _rotW;
    var front = !!(env.state && env.state.lens);
    _previewChroma = null;
    if (wantChroma) {
      try {
        var cw = Math.ceil(sw / 2), ch = Math.ceil(sh / 2);
        if (readChromaPlane(env.jni, planes, 1, cw, ch, _uPlane) &&
            readChromaPlane(env.jni, planes, 2, cw, ch, _vPlane)) {
          _previewChroma = { u: _uPlane, v: _vPlane, front: front };
        }
      } catch (e) {
        // A luma-only preview is still usable if the host can't read chroma.
      }
    }
    for (var y = 0; y < sh; y++) {
      var srcRow = y * rstride;
      var dstCol = sh - 1 - y;
      for (var x = 0; x < sw; x++) {
        var outRow = front ? (sw - 1 - x) : x;
        var v = _stridebuf[srcRow + x];
        _rotated[outRow * rotW + dstCol] = v;
        _hist[v]++;
      }
    }
    toneMapPreview(_rotated, _previewLuma, rn, _hist);

    env.jni.release(buf);
    env.jni.release(yPlane);
    env.jni.release(planes);
    env.jni.callSync(img, 'close', '()V', []);
    env.jni.release(img);
    return true;
  }

  function toneMapPreview(src, dst, len, hist) {
    var lowMark = Math.floor(len * 0.015);
    var highMark = Math.floor(len * 0.985);
    var acc = 0, lo = 0, hi = 255;
    for (var i = 0; i < 256; i++) {
      acc += hist[i];
      if (acc >= lowMark) { lo = i; break; }
    }
    acc = 0;
    for (var j = 0; j < 256; j++) {
      acc += hist[j];
      if (acc >= highMark) { hi = j; break; }
    }

    if (hi - lo < 64) {
      var mid = Math.floor((hi + lo) / 2);
      lo = Math.max(0, mid - 48);
      hi = Math.min(255, mid + 48);
    }
    var span = Math.max(1, hi - lo);
    for (var p = 0; p < len; p++) {
      var v = ((src[p] - lo) * 255) / span;
      if (v < 0) v = 0;
      else if (v > 255) v = 255;
      dst[p] = v;
    }
  }

  function previewSharpness(buf, w, h) {
    if (!buf || w < 3 || h < 3) return 0;
    var stepX = Math.max(2, Math.floor(w / 80));
    var stepY = Math.max(2, Math.floor(h / 100));
    var sum = 0, count = 0;
    for (var y = stepY; y < h - stepY; y += stepY) {
      var row = y * w;
      for (var x = stepX; x < w - stepX; x += stepX) {
        var c = buf[row + x];
        var gx = Math.abs(buf[row + x + stepX] - buf[row + x - stepX]);
        var gy = Math.abs(buf[row + x + stepY * w] - buf[row + x - stepY * w]);
        sum += gx + gy + Math.abs(c - ((buf[row + x - stepX] + buf[row + x + stepX] + buf[row + x - stepY * w] + buf[row + x + stepY * w]) >> 2));
        count++;
      }
    }
    return count ? sum / count : 0;
  }

  function acceptPreviewFrame(force) {
    if (!_previewLuma || !_rotW || !_rotH) return false;
    var len = _rotW * _rotH;
    if (!_displayLuma || _displayLuma.length < len) {
      _displayLuma = new Uint8Array(len);
      force = true;
    }
    var sharp = previewSharpness(_previewLuma, _rotW, _rotH);
    var diff = force ? 999 : previewDiff(_previewLuma, _displayLuma, _rotW, _rotH);
    var now = Date.now();
    var focusing = now < _focusScanUntil;
    var changed = diff >= FRAME_DIFF_THRESHOLD;

    if (force) {
      _displayLuma.set(_previewLuma.subarray(0, len));
      _lastSharpness = sharp;
      _lastPreviewAt = now;
      _stableFrames = 0;
      return true;
    }

    var changedPixels = temporalUpdateLuma(_previewLuma, _displayLuma, len, focusing, false);
    var accepted = changedPixels > Math.max(24, len * 0.002);
    if (accepted || changed || (focusing && sharp >= _lastSharpness * 1.05) || now - _lastPreviewAt > STABLE_TIMER_MS * 2) {
      if (changedPixels > 0) temporalUpdateLuma(_previewLuma, _displayLuma, len, focusing, true);
      _lastSharpness = sharp;
      _lastPreviewAt = now;
      _stableFrames = accepted || changed ? 0 : _stableFrames + 1;
      return accepted || changedPixels > 0;
    }
    _stableFrames++;
    return false;
  }

  function temporalUpdateLuma(src, dst, len, focusing, apply) {
    var deadband = focusing ? Math.floor(PIXEL_DEADBAND * 0.65) : PIXEL_DEADBAND;
    var changed = 0;
    for (var i = 0; i < len; i++) {
      var cur = dst[i];
      var target = src[i];
      var delta = target - cur;
      var ad = delta < 0 ? -delta : delta;
      if (ad < deadband) continue;

      var next;
      if (ad >= PIXEL_FAST_CHANGE || focusing) {
        next = target;
      } else {
        next = cur + (delta > 0 ? Math.max(deadband, delta >> 1) : Math.min(-deadband, delta >> 1));
      }
      if (next < 0) next = 0;
      else if (next > 255) next = 255;
      if (next !== cur) {
        if (apply) dst[i] = next;
        changed++;
      }
    }
    return changed;
  }

  function previewDiff(a, b, w, h) {
    if (!a || !b || w < 1 || h < 1) return 999;
    var stepX = Math.max(3, Math.floor(w / 80));
    var stepY = Math.max(3, Math.floor(h / 100));
    var sum = 0, count = 0;
    for (var y = 0; y < h; y += stepY) {
      var row = y * w;
      for (var x = 0; x < w; x += stepX) {
        sum += Math.abs(a[row + x] - b[row + x]);
        count++;
      }
    }
    return count ? sum / count : 999;
  }

  // Capture entry point. Prefer a full-res still via the JPEG ImageReader; fall
  // back to the preview-frame save when the JPEG path isn't available.
  // flashOn: the widget's Flash toggle (back lens only).
  function saveSnapshot(env, flashOn) {
    if (_state !== 'live') return;
    if (_flashSeq !== 'idle') return;
    // B&W save goes through the preview path (we control the chroma bytes there);
    // the full-res JPEG reader only yields color.
    var bw = !!(env.state && env.state.bw);
    var jpegPath = !bw && _jpegReader && _jpegSurface && !_jpegDisabled && _session && !_capturing;
    if (jpegPath && flashOn && _flashSeq === 'idle') {
      // Flash shot: meter with the precapture sequence first, then saveFullRes.
      beginFlashCapture(env);
    } else if (jpegPath) {
      saveFullRes(env);
    } else {
      savePreviewSnapshot(env, bw);
    }
  }

  // Full-res still: build a STILL_CAPTURE request targeting the JPEG surface and
  // fire a one-shot capture. The image lands in onJpegAvailable (the JPEG reader's
  // listener), which writes the already-encoded bytes to disk.
  function saveFullRes(env) {
    _capturing = true;
    setStatus(env, 'capturing…');
    var jpegOrientation = captureJpegOrientation(env);
    _pendingJpegOrientation = jpegOrientation;
    env.jni.call(_device, 'createCaptureRequest',
      '(I)Landroid/hardware/camera2/CaptureRequest$Builder;',
      [TEMPLATE_STILL_CAPTURE], function(e1, builder) {
        if (e1 || builder < 0) { _capturing = false; if (_flashSeq !== 'idle') endFlashCapture(env); savePreviewSnapshot(env); return; }
        // During a flash shot AE is already converged from the precapture cycle;
        // ON_ALWAYS_FLASH (3) on the still makes the HAL fire the main flash for it.
        var flashShot = _flashSeq === 'capturing';
        maybeSetAeFlash(env, builder, flashShot, function() {
        // Capture orientation follows how the user is holding the phone, even
        // though the app UI itself is locked portrait.
        setRequestKey(env, builder, 'JPEG_ORIENTATION', jpegOrientation, function() {
        env.jni.call(builder, 'addTarget', '(Landroid/view/Surface;)V', [_jpegSurface], function() {
          env.jni.call(builder, 'build', '()Landroid/hardware/camera2/CaptureRequest;', [],
            function(e2, req) {
              env.jni.release(builder);
              if (e2 || req < 0) { _capturing = false; if (_flashSeq !== 'idle') endFlashCapture(env); savePreviewSnapshot(env); return; }
              env.jni.call(_session, 'capture',
                '(Landroid/hardware/camera2/CaptureRequest;Landroid/hardware/camera2/CameraCaptureSession$CaptureCallback;Landroid/os/Handler;)I',
                [req, null, _handler], function(e3) {
                  env.jni.release(req);
                  if (e3) { _capturing = false; setStatus(env, 'capture failed'); if (_flashSeq !== 'idle') endFlashCapture(env); }
                });
            });
        });
        });
        });
      });
  }

  // Conditionally set CONTROL_AE_MODE=ON_ALWAYS_FLASH on a capture builder.
  function maybeSetAeFlash(env, builder, on, done) {
    if (!on) { if (done) done(); return; }
    setRequestKey(env, builder, 'CONTROL_AE_MODE', 3, done);
  }

  function exifOrientationValue(degrees) {
    degrees = ((degrees % 360) + 360) % 360;
    if (degrees === 90) return '6';
    if (degrees === 180) return '3';
    if (degrees === 270) return '8';
    return '1';
  }

  function tagJpegOrientation(env, path, degrees) {
    var value = exifOrientationValue(degrees);
    env.jni.findClass('android/media/ExifInterface', function(e1, cls) {
      if (e1 || !cls || cls < 0) { env.log('camera: exif class err ' + e1); return; }
      env.jni.newObject(cls, '(Ljava/lang/String;)V', [path], function(e2, exif) {
        env.jni.release(cls);
        if (e2 || !exif || exif < 0) { env.log('camera: exif ctor err ' + e2); return; }
        env.jni.call(exif, 'setAttribute',
          '(Ljava/lang/String;Ljava/lang/String;)V',
          ['Orientation', value], function(e3) {
            if (e3) { env.log('camera: exif set err ' + e3); env.jni.release(exif); return; }
            env.jni.call(exif, 'saveAttributes', '()V', [], function(e4) {
              if (e4) env.log('camera: exif save err ' + e4);
              env.jni.release(exif);
            });
          });
      });
    });
  }

  // JPEG reader listener: read the encoded bytes (single plane) and write them.
  function onJpegAvailable(env) {
    var img = env.jni.callSync(_jpegReader, 'acquireLatestImage',
                               '()Landroid/media/Image;', []);
    if (!img || img < 0) {
      _capturing = false;
      if (_flashSeq !== 'idle') endFlashCapture(env);
      return;
    }
    var planes = env.jni.callSync(img, 'getPlanes', '()[Landroid/media/Image$Plane;', []);
    var plane = env.jni.callStaticSync('java/lang/reflect/Array', 'get',
                '(Ljava/lang/Object;I)Ljava/lang/Object;', [planes, 0]);
    var buf = env.jni.callSync(plane, 'getBuffer', '()Ljava/nio/ByteBuffer;', []);
    var len = env.jni.callSync(buf, 'remaining', '()I', []);
    var ok = false, name = '';
    if (len > 0) {
      var jpeg = new Uint8Array(len);
      env.jni.readBuffer(buf, jpeg);
      name = 'IMG_' + Date.now() + '.jpg';
      var outPath = '/sdcard/DCIM/Camera/' + name;
      var wrote = env.fs.writeBytes(outPath, jpeg);
      ok = wrote > 0;
      if (ok) tagJpegOrientation(env, outPath, _pendingJpegOrientation);
    }
    env.jni.release(buf);
    env.jni.release(plane);
    env.jni.release(planes);
    env.jni.callSync(img, 'close', '()V', []);
    env.jni.release(img);
    _capturing = false;
    setStatus(env, ok ? 'saved ' + name : 'capture: write failed');
    if (_flashSeq !== 'idle') endFlashCapture(env);  // restore plain preview
  }

  // Save a color JPEG of the current scene to /sdcard/DCIM/Camera/.
  // Acquires a fresh YUV_420_888 image, reads all three planes (Y + U + V),
  // de-strides + rotates each 90° CW into portrait orientation, packs into an
  // NV21 byte[] (Y followed by interleaved VU at half resolution), and hands
  // it to android.graphics.YuvImage.compressToJpeg.
  function savePreviewSnapshot(env, bw) {
    if (_state !== 'live' || !_reader) return;
    setStatus(env, 'capturing…');

    var img = env.jni.callSync(_reader, 'acquireLatestImage',
                               '()Landroid/media/Image;', []);
    if (!img || img < 0) { setStatus(env, 'capture: no image'); return; }

    var planes = env.jni.callSync(img, 'getPlanes',
                                  '()[Landroid/media/Image$Plane;', []);
    var camW = env.jni.callSync(img, 'getWidth',  '()I', []);
    var camH = env.jni.callSync(img, 'getHeight', '()I', []);
    var chW = camW >> 1, chH = camH >> 1;

    var Yp = env.jni.callStaticSync('java/lang/reflect/Array', 'get',
             '(Ljava/lang/Object;I)Ljava/lang/Object;', [planes, 0]);
    var Up = env.jni.callStaticSync('java/lang/reflect/Array', 'get',
             '(Ljava/lang/Object;I)Ljava/lang/Object;', [planes, 1]);
    var Vp = env.jni.callStaticSync('java/lang/reflect/Array', 'get',
             '(Ljava/lang/Object;I)Ljava/lang/Object;', [planes, 2]);

    var yRS = env.jni.callSync(Yp, 'getRowStride',   '()I', []);
    var uRS = env.jni.callSync(Up, 'getRowStride',   '()I', []);
    var vRS = env.jni.callSync(Vp, 'getRowStride',   '()I', []);
    var uPS = env.jni.callSync(Up, 'getPixelStride', '()I', []);
    var vPS = env.jni.callSync(Vp, 'getPixelStride', '()I', []);

    var Yb = env.jni.callSync(Yp, 'getBuffer', '()Ljava/nio/ByteBuffer;', []);
    var Ub = env.jni.callSync(Up, 'getBuffer', '()Ljava/nio/ByteBuffer;', []);
    var Vb = env.jni.callSync(Vp, 'getBuffer', '()Ljava/nio/ByteBuffer;', []);

    // Over-alloc by pixelStride so the last row's tail byte (semi-planar
    // chroma) is in bounds.
    var yBuf = new Uint8Array(yRS * camH);
    var uBuf = new Uint8Array(uRS * chH + uPS);
    var vBuf = new Uint8Array(vRS * chH + vPS);
    env.jni.readBuffer(Yb, yBuf);
    env.jni.readBuffer(Ub, uBuf);
    env.jni.readBuffer(Vb, vBuf);

    env.jni.release(Yb); env.jni.release(Ub); env.jni.release(Vb);
    env.jni.release(Yp); env.jni.release(Up); env.jni.release(Vp);
    env.jni.release(planes);
    env.jni.callSync(img, 'close', '()V', []);
    env.jni.release(img);

    // Portrait dims after 90° CW rotation, rounded down to even for YuvImage.
    var w = camH & ~1, h = camW & ~1;
    var outChW = w >> 1, outChH = h >> 1;
    var ySize = w * h;
    var nv21Len = ySize + 2 * outChW * outChH;
    var nv21 = new Uint8Array(nv21Len);

    // Y: rotated(rx, ry) ← src(sx, sy) where sx = ry, sy = camH - 1 - rx.
    // Matches grabFrame's rotation so the saved file matches the preview; front
    // lens flips the output row (h-1-ry) to stay upright, same as the preview.
    var front = !!(env.state && env.state.lens);
    for (var ry = 0; ry < h; ry++) {
      var sx = ry;
      var rowBase = (front ? (h - 1 - ry) : ry) * w;
      for (var rx = 0; rx < w; rx++) {
        var sy = camH - 1 - rx;
        nv21[rowBase + rx] = yBuf[sy * yRS + sx];
      }
    }

    // Chroma at half-res, same rotation, interleaved as VU per NV21.
    // Output chroma row width in bytes = outChW * 2 = w.
    var cBase = ySize;
    for (var cry = 0; cry < outChH; cry++) {
      var csx = cry;
      if (csx >= chW) continue;
      var crowBase = cBase + (front ? (outChH - 1 - cry) : cry) * w;
      for (var crx = 0; crx < outChW; crx++) {
        var csy = chH - 1 - crx;
        if (csy < 0) continue;
        var off = crowBase + crx * 2;
        nv21[off]     = vBuf[csy * vRS + csx * vPS];   // V first in NV21
        nv21[off + 1] = uBuf[csy * uRS + csx * uPS];
      }
    }

    // B&W: flatten chroma to neutral (128) so the saved JPEG is grayscale,
    // matching the e-ink preview.
    if (bw) { for (var ci = ySize; ci < nv21Len; ci++) nv21[ci] = 128; }

    env.jni.newArray('byte', nv21Len, function(err, byteArr) {
      if (err || byteArr < 0) { setStatus(env, 'capture: alloc failed'); return; }
      env.jni.writeBuffer(byteArr, nv21);

      env.jni.findClass('android/graphics/YuvImage', function(e1, yiCls) {
        if (e1 || yiCls < 0) { env.jni.release(byteArr); setStatus(env, 'capture: YuvImage'); return; }
        // YuvImage(byte[] yuv, int format=NV21(17), int w, int h, int[] strides=null)
        env.jni.newObject(yiCls, '([BIII[I)V', [byteArr, 17, w, h, null], function(e2, yuv) {
          env.jni.release(yiCls);
          env.jni.release(byteArr);
          if (e2 || yuv < 0) { setStatus(env, 'capture: YuvImage ctor'); return; }

          env.jni.findClass('java/io/ByteArrayOutputStream', function(e3, baosCls) {
            if (e3 || baosCls < 0) { env.jni.release(yuv); setStatus(env, 'capture: baos'); return; }
            env.jni.newObject(baosCls, '()V', [], function(e4, baos) {
              env.jni.release(baosCls);
              if (e4 || baos < 0) { env.jni.release(yuv); setStatus(env, 'capture: baos ctor'); return; }
              env.jni.findClass('android/graphics/Rect', function(e5, rectCls) {
                if (e5 || rectCls < 0) { env.jni.release(yuv); env.jni.release(baos); setStatus(env, 'capture: rect'); return; }
                env.jni.newObject(rectCls, '(IIII)V', [0, 0, w, h], function(e6, rect) {
                  env.jni.release(rectCls);
                  if (e6 || rect < 0) { env.jni.release(yuv); env.jni.release(baos); setStatus(env, 'capture: rect ctor'); return; }
                  env.jni.call(yuv, 'compressToJpeg',
                    '(Landroid/graphics/Rect;ILjava/io/OutputStream;)Z',
                    [rect, 90, baos], function(e7, ok) {
                      env.jni.release(rect);
                      env.jni.release(yuv);
                      if (e7 || !ok) { env.jni.release(baos); setStatus(env, 'capture: compress'); return; }
                      env.jni.call(baos, 'toByteArray', '()[B', [], function(e8, jbytes) {
                        env.jni.release(baos);
                        if (e8 || jbytes < 0) { setStatus(env, 'capture: toByteArray'); return; }
                        var len = env.jni.getArrayLength(jbytes);
                        if (len <= 0) { env.jni.release(jbytes); setStatus(env, 'capture: empty jpeg'); return; }
                        var jpeg = new Uint8Array(len);
                        env.jni.readBuffer(jbytes, jpeg);
                        env.jni.release(jbytes);
                        var name = 'IMG_' + Date.now() + '.jpg';
                        var wrote = env.fs.writeBytes('/sdcard/DCIM/Camera/' + name, jpeg);
                        setStatus(env, wrote > 0 ? 'saved ' + name + ' (' + wrote + 'b)'
                                                 : 'capture: write failed');
                      });
                    });
                });
              });
            });
          });
        });
      });
    });
  }

  // Full hardware teardown that keeps the widget (and UI prefs) alive — shared by
  // destroy (on Back) and switchLens (on lens flip).
  function teardown(env) {
    _gen++;
    trackOrientation(env, false);
    // callSync (not async call) so release happens AFTER the JNI call sees
    // the handle. Otherwise we race: release frees the global ref before
    // the worker thread dereferences it → SIGSEGV in do_instance_call.
    if (_session) { try { env.jni.callSync(_session, 'close', '()V', []); } catch(e){} _session = releaseHandle(env, _session); }
    if (_device)  { try { env.jni.callSync(_device,  'close', '()V', []); } catch(e){} _device  = releaseHandle(env, _device); }
    if (_reader)  { try { env.jni.callSync(_reader,  'close', '()V', []); } catch(e){} _reader  = releaseHandle(env, _reader); }
    if (_jpegReader) { try { env.jni.callSync(_jpegReader, 'close', '()V', []); } catch(e){} _jpegReader = releaseHandle(env, _jpegReader); }
    if (_bg)      { try { env.jni.callSync(_bg, 'quitSafely', '()Z', []); } catch(e){} _bg      = releaseHandle(env, _bg); }
    _surface    = releaseHandle(env, _surface);
    _jpegSurface = releaseHandle(env, _jpegSurface);
    _reqBuilder = releaseHandle(env, _reqBuilder);
    _handler    = releaseHandle(env, _handler);
    _cm         = releaseHandle(env, _cm);
    _stateCb    = releaseHandle(env, _stateCb);   // also clears JS cb slot
    _sessionCb  = releaseHandle(env, _sessionCb);
    _availCb    = releaseHandle(env, _availCb);
    _jpegCb     = releaseHandle(env, _jpegCb);
    _captureCb  = releaseHandle(env, _captureCb);
    _aeStateKey = releaseHandle(env, _aeStateKey);
    _camW = _camH = _rowStride = _rotW = _rotH = 0;
    _stridebuf = null; _rotated = null; _previewLuma = null; _displayLuma = null; _hist = null;
    _previewChroma = null; _uPlane = {}; _vPlane = {};
    _lastPreviewAt = 0; _lastFrameGrabAt = 0; _lastSharpness = 0; _focusScanUntil = 0; _stableFrames = 0;
    _jpegDisabled = false; _capturing = false; _pendingJpegOrientation = 90;
    _flashSeq = 'idle'; _lastAeState = -1; _flashDeadline = 0;
    _permCheckAt = 0; _permChecking = false;
    _retryOpenAt = 0;
    _state = 'init';
  }

  // ---- session surface (what app.camera calls) --------------------------------

  // Back / destroy: release the hardware and allow ensureOpen to re-open on the
  // next visit.
  function close(env) {
    teardown(env);
    _started = false;
  }

  // Render-time housekeeping, in the order app.camera's render always ran it.
  function tick(env, now) {
    if (_focusScanUntil && now >= _focusScanUntil) {
      _focusScanUntil = 0;
      schedulePreviewTimer(env);
    }
    pollPermissionRetry(env, now);
    pollOpenRetry(env, now);
    // Advance an in-flight flash shot (AE metering -> still capture).
    pumpFlashCapture(env);
  }

  // grabFrame refreshes _rotated in place; it returns false on ticks where no
  // NEW image is ready yet (2-buffer reader pulled at ~10Hz). The last good
  // frame stays in preview() so the screen doesn't flicker between pulls.
  function pullFrame(env, wantChroma) {
    var gotFrame = grabFrame(env, wantChroma);
    if (gotFrame) {
      acceptPreviewFrame(!_displayLuma);
      if (!_focusScanUntil) schedulePreviewTimer(env);
    }
    return gotFrame;
  }

  // Tap-to-focus: scan faster for a moment while AF settles, then trigger it.
  function focus(env) {
    _focusScanUntil = Date.now() + 1200;
    _lastSharpness = 0;
    env.timer(FOCUS_TIMER_MS);
    triggerFocus(env);
  }

  return {
    STEP_EV: STEP_EV,
    MAX_EV: MAX_EV,
    ensureOpen: ensureOpen,
    open: open,                 // retry the permission flow after a denial
    close: close,
    tick: tick,
    pullFrame: pullFrame,
    // Size of the preview luma, [w, h]; the 600x800 request until the first
    // frame reports the real geometry.
    frameSize: function() { return [_rotW || W, _rotH || H]; },
    preview: function() { return _displayLuma || _previewLuma || _rotated; },
    previewChroma: function() { return _previewChroma; },
    state: function() { return _state; },        // init|no_perm|opening|configuring|live|error
    statusMsg: function() { return _statusMsg; },
    camCount: function() { return _camCount; },
    switchLens: switchLens,
    applyControls: applyControls, // after env.state.ev changed
    focus: focus,
    capture: saveSnapshot         // (env, flashOn)
  };
}

// ---- scanner session (app.qrscan) ---------------------------------------------

function scanSession() {
  // Preferred stream sizes; a session that won't configure falls back to the
  // next. 640x480 is the YUV size every Camera2 device supports.
  var SIZES = [[1280, 960], [640, 480]];
  var YUV_420_888 = 35;
  var TEMPLATE_PREVIEW = 1;

  var _state = 'init';   // init | no_perm | opening | configuring | live | error
  var _statusMsg = '';
  var _started = false;
  var _bg = null, _handler = null, _cm = null, _reader = null, _surface = null;
  var _device = null, _session = null, _reqBuilder = null;
  var _stateCb = null, _sessionCb = null, _availCb = null;
  var _permCheckAt = 0, _permChecking = false;

  var _camW = 0, _camH = 0, _rowStride = 0;
  var _stridebuf = null;   // raw strided Y plane
  var _luma = null;        // compact camW*camH luma (decoder input)
  var _sizeIdx = 0;
  var _lastGrabAt = 0;
  var _afBusy = false, _lastAfAt = 0;

  // ---- handles ----------------------------------------------------------------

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
  // Long-lived handles are pinned to bare ints: a GC wrapper kept in a module
  // var can still be finalized after a hot reload swaps the module, freeing a
  // slot the new instance has since been handed (seen as 'invalid handle').
  function pin(env, h) {
    return (h && typeof h === 'object' && env.jni.pin) ? env.jni.pin(h) : h;
  }
  function setStatus(env, msg) { _statusMsg = msg; env.log('qrscan: ' + msg); }
  function fail(env, msg) { _state = 'error'; setStatus(env, 'Camera error: ' + msg); }
  // ---- Camera2 open (see photoSession for the long-form commentary) -----------

  function ensureOpen(env) {
    if (_started || _paused) return;
    _started = true;
    if (nativeCamera(env)) { native.start(env); return; }
    _pauseEnv = env;
    onAppPause(onPause);
    open(env);
  }

  // App paused: release the sensor (see photoSession's onPause).
  var _pauseEnv = null;
  function onPause() {
    if (!_pauseEnv || !_started || !(_device || _session || _bg)) return;
    _pauseEnv.log('qrscan: app paused, releasing the camera');
    teardown(_pauseEnv);
  }

  function open(env) {
    var activity = env.jni.getActivity();
    Android.hasCameraPermission(env, activity, function(ok) {
      if (!ok) {
        _state = 'no_perm';
        setStatus(env, 'Allow camera access to scan');
        Android.requestCameraPermission(env, activity, false, function() {
          _permCheckAt = Date.now() + 500;
        });
        return;
      }
      _state = 'opening';
      setStatus(env, 'Starting camera...');
      startBackgroundThread(env, function() { openCamera(env); });
    });
  }

  function pollPermission(env, now) {
    if (_state !== 'no_perm' || _permChecking || !_permCheckAt || now < _permCheckAt) return;
    _permChecking = true;
    Android.hasCameraPermission(env, env.jni.getActivity(), function(ok) {
      _permChecking = false;
      if (ok) { _permCheckAt = 0; _started = false; _state = 'init'; ensureOpen(env); }
      else _permCheckAt = Date.now() + 700;
    });
  }

  function startBackgroundThread(env, done) {
    env.jni.findClass('android/os/HandlerThread', function(err, cls) {
      if (err || cls < 0) { fail(env, 'HandlerThread cls'); return; }
      env.jni.newObject(cls, '(Ljava/lang/String;)V', ['vibe-qr'], function(e2, ht) {
        env.jni.release(cls);
        if (e2 || ht < 0) { fail(env, 'HandlerThread ctor'); return; }
        _bg = pin(env, ht);
        env.jni.call(_bg, 'start', '()V', [], function() {
          var looper = env.jni.callSync(_bg, 'getLooper', '()Landroid/os/Looper;', []);
          if (!looper || looper < 0) { fail(env, 'getLooper'); return; }
          env.jni.findClass('android/os/Handler', function(e4, hcls) {
            if (e4 || hcls < 0) { env.jni.release(looper); fail(env, 'Handler cls'); return; }
            env.jni.newObject(hcls, '(Landroid/os/Looper;)V', [looper], function(e5, h) {
              env.jni.release(hcls);
              env.jni.release(looper);
              if (e5 || h < 0) { fail(env, 'Handler ctor'); return; }
              _handler = pin(env, h);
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
      _cm = pin(env, cm);
      env.jni.callStatic('android/media/ImageReader', 'newInstance',
        '(IIII)Landroid/media/ImageReader;', [SIZES[_sizeIdx][0], SIZES[_sizeIdx][1], YUV_420_888, 2],
        function(e1, reader) {
          if (e1 || reader < 0) { fail(env, 'ImageReader: ' + e1); return; }
          _reader = pin(env, reader);
          // No-op listener: we poll acquireLatestImage. Release per-frame args.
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
                  _surface = pin(env, surface);
                  openDevice(env, '0');
                });
            });
        });
    });
  }

  function openDevice(env, camId) {
    _stateCb = env.jni.createProxy(
      'android/hardware/camera2/CameraDevice$StateCallback',
      function(m, a) {
        if (m === 'onOpened') {
          _device = pin(env, a[0]);
          for (var i = 1; i < a.length; i++) releaseArgs(env, [a[i]]);
          configureSession(env);
        } else if (m === 'onDisconnected' || m === 'onError') {
          if (!_device && a[0]) _device = a[0];
          for (var j = 1; j < a.length; j++) releaseArgs(env, [a[j]]);
          fail(env, 'Camera unavailable (' + m + ')');
        } else {
          releaseArgs(env, a);
        }
      });
    if (_stateCb < 0) { fail(env, 'stateCb proxy'); return; }
    env.jni.call(_cm, 'openCamera',
      '(Ljava/lang/String;Landroid/hardware/camera2/CameraDevice$StateCallback;Landroid/os/Handler;)V',
      [camId, _stateCb, _handler], function(e3) {
        if (e3) fail(env, 'openCamera: ' + e3);
      });
  }

  function configureSession(env) {
    _state = 'configuring';
    env.jni.call(_device, 'createCaptureRequest',
      '(I)Landroid/hardware/camera2/CaptureRequest$Builder;',
      [TEMPLATE_PREVIEW], function(e1, builder) {
        if (e1 || builder < 0) { fail(env, 'createCaptureRequest'); return; }
        _reqBuilder = pin(env, builder);
        env.jni.call(_reqBuilder, 'addTarget', '(Landroid/view/Surface;)V', [_surface], function() {
          env.jni.findClass('java/util/ArrayList', function(eC, alCls) {
            if (eC || alCls < 0) { fail(env, 'ArrayList cls'); return; }
            env.jni.newObject(alCls, '()V', [], function(eL, list) {
              env.jni.release(alCls);
              if (eL || list < 0) { fail(env, 'ArrayList'); return; }
              env.jni.call(list, 'add', '(Ljava/lang/Object;)Z', [_surface], function() {
                _sessionCb = env.jni.createProxy(
                  'android/hardware/camera2/CameraCaptureSession$StateCallback',
                  function(m, a) { onSessionEvent(env, m, a); });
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
        });
      });
  }

  function onSessionEvent(env, method, args) {
    if (method === 'onConfigured') {
      _session = pin(env, args[0]);
      for (var i = 1; i < args.length; i++) releaseArgs(env, [args[i]]);
      // AF_MODE_AUTO (1) + a re-trigger every few seconds (and on tap), the
      // ZXing approach: continuous-picture AF tends to settle on the background
      // and never pull in a code held close to the lens.
      setRequestKey(env, _reqBuilder, 'CONTROL_AF_MODE', 1, function() {
        env.jni.call(_reqBuilder, 'build', '()Landroid/hardware/camera2/CaptureRequest;', [],
          function(e1, req) {
            if (e1 || req < 0) { fail(env, 'build request'); return; }
            env.jni.call(_session, 'setRepeatingRequest',
              '(Landroid/hardware/camera2/CaptureRequest;Landroid/hardware/camera2/CameraCaptureSession$CaptureCallback;Landroid/os/Handler;)I',
              [req, null, _handler], function(e2) {
                env.jni.release(req);
                if (e2) { fail(env, 'setRepeatingRequest: ' + e2); return; }
                _state = 'live';
                setStatus(env, 'live');
                triggerFocus(env);
              });
          });
      });
    } else if (method === 'onConfigureFailed') {
      releaseArgs(env, args);
      if (_sizeIdx < SIZES.length - 1) {
        _sizeIdx++;
        env.log('qrscan: session failed, retrying at ' + SIZES[_sizeIdx].join('x'));
        teardown(env);
        ensureOpen(env);
      } else {
        fail(env, 'Camera session failed');
      }
    } else {
      releaseArgs(env, args);
    }
  }

  // One-shot AF sweep: CANCEL any locked scan, then START a fresh one, then put
  // the builder's trigger back to IDLE so the repeating request doesn't re-fire.
  function oneShot(env, trigger, done) {
    setRequestKey(env, _reqBuilder, 'CONTROL_AF_TRIGGER', trigger, function() {
      if (!_session || !_reqBuilder) { done(); return; }
      env.jni.call(_reqBuilder, 'build', '()Landroid/hardware/camera2/CaptureRequest;', [],
        function(e1, req) {
          if (e1 || req < 0 || !_session) { done(); return; }
          env.jni.call(_session, 'capture',
            '(Landroid/hardware/camera2/CaptureRequest;Landroid/hardware/camera2/CameraCaptureSession$CaptureCallback;Landroid/os/Handler;)I',
            [req, null, _handler], function() { env.jni.release(req); done(); });
        });
    });
  }

  // touch: the tap that asked for focus ({x, y}), if any. The native host
  // focuses on that point; Camera2 re-runs a whole AF sweep.
  function triggerFocus(env, touch) {
    if (nativeCamera(env)) {
      if (touch) native.focus(env, touch.x, touch.y);
      return;
    }
    if (_afBusy || _state !== 'live' || !_session) return;
    _afBusy = true;
    _lastAfAt = Date.now();
    oneShot(env, 2 /*CANCEL*/, function() {
      oneShot(env, 1 /*START*/, function() {
        setRequestKey(env, _reqBuilder, 'CONTROL_AF_TRIGGER', 0, function() { _afBusy = false; });
      });
    });
  }

  function setRequestKey(env, builder, fieldName, valueInt, done) {
    env.jni.getStaticField('android/hardware/camera2/CaptureRequest', fieldName,
      'Landroid/hardware/camera2/CaptureRequest$Key;', function(e1, keyH) {
        if (e1 || !keyH || keyH < 0) { done(); return; }
        env.jni.callStatic('java/lang/Integer', 'valueOf', '(I)Ljava/lang/Integer;',
          [valueInt], function(e2, intH) {
            if (e2 || !intH || intH < 0) { env.jni.release(keyH); done(); return; }
            env.jni.call(builder, 'set',
              '(Landroid/hardware/camera2/CaptureRequest$Key;Ljava/lang/Object;)V',
              [keyH, intH], function() {
                env.jni.release(keyH); env.jni.release(intH);
                done();
              });
          });
      });
  }

  function teardown(env) {
    if (nativeCamera(env)) { native.stop(env); _state = 'init'; _started = false; return; }
    // callSync so the close lands before the handle is released (see app.camera).
    if (_session) { try { env.jni.callSync(_session, 'close', '()V', []); } catch (e) {} _session = releaseHandle(env, _session); }
    if (_device)  { try { env.jni.callSync(_device,  'close', '()V', []); } catch (e) {} _device  = releaseHandle(env, _device); }
    if (_reader)  { try { env.jni.callSync(_reader,  'close', '()V', []); } catch (e) {} _reader  = releaseHandle(env, _reader); }
    if (_bg)      { try { env.jni.callSync(_bg, 'quitSafely', '()Z', []); } catch (e) {} _bg      = releaseHandle(env, _bg); }
    _surface    = releaseHandle(env, _surface);
    _reqBuilder = releaseHandle(env, _reqBuilder);
    _handler    = releaseHandle(env, _handler);
    _cm         = releaseHandle(env, _cm);
    _stateCb    = releaseHandle(env, _stateCb);
    _sessionCb  = releaseHandle(env, _sessionCb);
    _availCb    = releaseHandle(env, _availCb);
    _camW = _camH = _rowStride = 0;
    _stridebuf = null; _luma = null;
    _lastGrabAt = 0;
    _permCheckAt = 0; _permChecking = false;
    _afBusy = false; _lastAfAt = 0;
    _state = 'init';
    _started = false;
  }

  // ---- per-frame: grab Y plane, build viewfinder, decode ----------------------

  function grabFrame(env) {
    if (_state !== 'live' || !_reader) return false;
    var img = env.jni.callSync(_reader, 'acquireLatestImage', '()Landroid/media/Image;', []);
    if (!img || img < 0) return false;
    var planes = env.jni.callSync(img, 'getPlanes', '()[Landroid/media/Image$Plane;', []);
    var yPlane = (planes && planes > 0)
      ? env.jni.callStaticSync('java/lang/reflect/Array', 'get',
          '(Ljava/lang/Object;I)Ljava/lang/Object;', [planes, 0])
      : -1;
    var buf = (yPlane && yPlane > 0)
      ? env.jni.callSync(yPlane, 'getBuffer', '()Ljava/nio/ByteBuffer;', [])
      : -1;
    var ok = false;
    if (buf && buf > 0) {
      if (!_camW) {
        _camW = env.jni.callSync(img, 'getWidth', '()I', []);
        _camH = env.jni.callSync(img, 'getHeight', '()I', []);
        _rowStride = env.jni.callSync(yPlane, 'getRowStride', '()I', []);
        if (_rowStride < _camW) _rowStride = _camW;
        env.log('qrscan: frame ' + _camW + 'x' + _camH + ' stride=' + _rowStride);
      }
      var need = _rowStride * _camH;
      if (!_stridebuf || _stridebuf.length < need) _stridebuf = new Uint8Array(need);
      env.jni.readBuffer(buf, _stridebuf);
      var n = _camW * _camH;
      if (!_luma || _luma.length !== n) _luma = new Uint8Array(n);
      if (_rowStride === _camW) _luma.set(_stridebuf.subarray(0, n));
      else for (var y = 0; y < _camH; y++)
        _luma.set(_stridebuf.subarray(y * _rowStride, y * _rowStride + _camW), y * _camW);
      ok = true;
    }
    releaseHandle(env, buf);
    releaseHandle(env, yPlane);
    releaseHandle(env, planes);
    env.jni.callSync(img, 'close', '()V', []);
    env.jni.release(img);
    return ok;
  }

  // Native hosts: map camera.status() onto the Camera2 states so the scanner
  // has one state machine. Returns the decoded payload when the host's own QR
  // detector found one ('' otherwise); the caller then stops the session.
  function syncNative(env) {
    var st = native.status(env);
    if (st.qr) return st.qr;
    if (st.state === 'idle') { _started = false; ensureOpen(env); }
    if (st.state === 'ready') { _state = 'live'; _statusMsg = ''; }
    else if (st.state === 'permission') { _state = 'no_perm'; _statusMsg = 'Allow camera access to scan'; }
    else if (st.state === 'error' || st.state === 'interrupted') {
      _state = 'error'; _statusMsg = st.error || 'Camera unavailable';
    } else { _state = 'opening'; _statusMsg = 'Starting camera...'; }
    return '';
  }

  return {
    start: ensureOpen,
    stop: teardown,
    // The host composites the preview itself (and decodes QR itself): there
    // are no frames in JS, only a rect to hand over and status to poll.
    nativePreview: function(env) { return nativeCamera(env); },
    syncNative: syncNative,
    setRect: function(env, x, y, w, h) { native.setRect(env, x, y, w, h); },
    pollPermission: function(env, now) { if (!nativeCamera(env)) pollPermission(env, now); },
    // Camera2 cadence: true (and stamped) when `ms` has passed since the last
    // grab of this session; a teardown resets it.
    grabDue: function(now, ms) {
      if (now - _lastGrabAt < ms) return false;
      _lastGrabAt = now;
      return true;
    },
    grab: grabFrame,            // Camera2: copy the latest Y plane; true on success
    frame: function() { return { data: _luma, w: _camW, h: _camH }; },
    focus: triggerFocus,        // (env, touch)
    lastAfAt: function() { return _lastAfAt; },
    state: function() { return _state; },        // init|no_perm|opening|configuring|live|error
    statusMsg: function() { return _statusMsg; }
  };
}

module.exports = {
  backend: backend,
  available: available,
  native: native,
  photoSession: photoSession,
  scanSession: scanSession
};
