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
// Capture: the current grayscale frame is JPEG-encoded via YuvImage and
// written to /sdcard/DCIM/Camera/. (Full-res still capture via a JPEG
// ImageReader is future work; this saves the preview-resolution frame.)

var Android = require('_android');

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
var _started = false;  // guards the one-shot open sequence; reset on teardown

// Full-res capture (best-effort; null/disabled => fall back to preview save).
var _jpegReader = null;
var _jpegSurface = null;
var _jpegCb = null;
var _jpegDisabled = false;   // set true if preview+JPEG session config fails
var _capturing = false;
var _sensorOrientation = 90;  // queried from CameraCharacteristics; tags the JPEG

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

// Kick off the camera open exactly once per live session. Called from init
// and from the top of render so a re-navigation (which reuses the still-alive
// singleton slot and skips init) re-opens after a Back teardown.
function ensureOpen(env) {
  if (_started) return;
  _started = true;
  open(env);
}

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

    // Query sensor orientation + true max JPEG size before allocating the JPEG
    // reader. Best-effort: falls back to defaults (90°, 1920x1080) on failure.
    queryCameraInfo(env, camId, function() {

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
                // Best-effort full-res JPEG reader, then open the device.
                createJpegReader(env, function() { openDevice(env, camId); });
              });
          });
      });

    });  // queryCameraInfo
  });
}

// Read CameraCharacteristics: sensor orientation (for JPEG tagging) and the
// largest supported JPEG output size. Always calls done(); leaves defaults on
// any failure. Uses getStaticField for the CameraCharacteristics$Key constants.
function queryCameraInfo(env, camId, done) {
  env.jni.call(_cm, 'getCameraCharacteristics',
    '(Ljava/lang/String;)Landroid/hardware/camera2/CameraCharacteristics;',
    [camId], function(e1, chars) {
      if (e1 || chars < 0) { done(); return; }

      function readMaxJpeg() {
        env.jni.getStaticField('android/hardware/camera2/CameraCharacteristics',
          'SCALER_STREAM_CONFIGURATION_MAP',
          'Landroid/hardware/camera2/CameraCharacteristics$Key;', function(e2, mapKey) {
            if (e2 || mapKey < 0) { env.jni.release(chars); done(); return; }
            env.jni.call(chars, 'get',
              '(Landroid/hardware/camera2/CameraCharacteristics$Key;)Ljava/lang/Object;',
              [mapKey], function(e3, map) {
                env.jni.release(mapKey);
                if (e3 || map < 0) { env.jni.release(chars); done(); return; }
                env.jni.call(map, 'getOutputSizes', '(I)[Landroid/util/Size;',
                  [JPEG_FORMAT], function(e4, sizes) {
                    env.jni.release(map);
                    if (!e4 && sizes >= 0) {
                      pickMaxSize(env, sizes);
                      env.jni.release(sizes);
                    }
                    env.jni.release(chars);
                    done();
                  });
              });
          });
      }

      // Sensor orientation first (Integer-valued key), then the size map.
      env.jni.getStaticField('android/hardware/camera2/CameraCharacteristics',
        'SENSOR_ORIENTATION',
        'Landroid/hardware/camera2/CameraCharacteristics$Key;', function(e5, soKey) {
          if (e5 || soKey < 0) { readMaxJpeg(); return; }
          env.jni.call(chars, 'get',
            '(Landroid/hardware/camera2/CameraCharacteristics$Key;)Ljava/lang/Object;',
            [soKey], function(e6, soVal) {
              env.jni.release(soKey);
              if (!e6 && soVal >= 0) {
                var so = env.jni.callSync(soVal, 'intValue', '()I', []);
                if (typeof so === 'number') _sensorOrientation = so;
                env.jni.release(soVal);
              }
              readMaxJpeg();
            });
        });
    });
}

// Pick the largest-area Size from a Size[] handle into JPEG_W/JPEG_H.
function pickMaxSize(env, sizes) {
  var n = env.jni.getArrayLength(sizes);
  if (!n || n < 1) return;
  var bestArea = 0, bw = 0, bh = 0;
  for (var i = 0; i < n; i++) {
    var sz = env.jni.callStaticSync('java/lang/reflect/Array', 'get',
             '(Ljava/lang/Object;I)Ljava/lang/Object;', [sizes, i]);
    if (!sz || sz < 0) continue;
    var w = env.jni.callSync(sz, 'getWidth', '()I', []);
    var h = env.jni.callSync(sz, 'getHeight', '()I', []);
    env.jni.release(sz);
    if (w * h > bestArea) { bestArea = w * h; bw = w; bh = h; }
  }
  if (bw > 0 && bh > 0) {
    JPEG_W = bw; JPEG_H = bh;
    env.log('camera: max jpeg ' + bw + 'x' + bh + ', sensor ' + _sensorOrientation + '°');
  }
}

// Best-effort full-res JPEG ImageReader. Calls done() regardless — on any
// failure it leaves _jpegReader null so capture falls back to preview save.
function createJpegReader(env, done) {
  env.jni.callStatic('android/media/ImageReader', 'newInstance',
    '(IIII)Landroid/media/ImageReader;', [JPEG_W, JPEG_H, JPEG_FORMAT, 1],
    function(e1, reader) {
      if (e1 || reader < 0) { env.log('camera: no jpeg reader (' + e1 + ')'); done(); return; }
      _jpegReader = reader;
      _jpegCb = env.jni.createProxy(
        'android/media/ImageReader$OnImageAvailableListener',
        function(method, args) { releaseArgs(env, args); onJpegAvailable(env); });
      if (_jpegCb < 0) { _jpegReader = releaseHandle(env, _jpegReader); done(); return; }
      env.jni.call(_jpegReader, 'setOnImageAvailableListener',
        '(Landroid/media/ImageReader$OnImageAvailableListener;Landroid/os/Handler;)V',
        [_jpegCb, _handler], function() {
          env.jni.call(_jpegReader, 'getSurface', '()Landroid/view/Surface;', [],
            function(e2, surface) {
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
          // Session surfaces: preview + (full-res JPEG when available). Only
          // the preview surface is a target of the repeating preview request;
          // the JPEG surface is used by the one-shot still capture.
          env.jni.newObject('java/util/ArrayList', '()V', [], function(eL, list) {
            if (eL || list < 0) { fail(env, 'ArrayList'); return; }

            function finish() {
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

// ---- per-frame --------------------------------------------------------------

function grabFrame(env) {
  if (_state !== 'live' || !_reader) return false;
  var img = env.jni.callSync(_reader, 'acquireLatestImage',
    '()Landroid/media/Image;', []);
  if (!img || img < 0) return false;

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

  // 90° CW rotation: original (x, y) → rotated (sh-1-y, x). Destination
  // is _rotW × _rotH. ~480k pixel writes per frame — slow but fine at 10 Hz.
  var rn = _rotW * _rotH;
  if (!_rotated || _rotated.length < rn) _rotated = new Uint8Array(rn);
  var rstride = _rowStride;
  var sw = _camW, sh = _camH;
  var rotW = _rotW;
  for (var y = 0; y < sh; y++) {
    var srcRow = y * rstride;
    var dstCol = sh - 1 - y;
    for (var x = 0; x < sw; x++) {
      _rotated[x * rotW + dstCol] = _stridebuf[srcRow + x];
    }
  }

  env.jni.release(buf);
  env.jni.release(yPlane);
  env.jni.release(planes);
  env.jni.callSync(img, 'close', '()V', []);
  env.jni.release(img);
  return true;
}

// Capture entry point. Prefer a full-res still via the JPEG ImageReader; fall
// back to the preview-frame save when the JPEG path isn't available.
function saveSnapshot(env) {
  if (_state !== 'live') return;
  if (_jpegReader && _jpegSurface && !_jpegDisabled && _session && !_capturing) {
    saveFullRes(env);
  } else {
    savePreviewSnapshot(env);
  }
}

// Full-res still: build a STILL_CAPTURE request targeting the JPEG surface and
// fire a one-shot capture. The image lands in onJpegAvailable (the JPEG reader's
// listener), which writes the already-encoded bytes to disk.
function saveFullRes(env) {
  _capturing = true;
  setStatus(env, 'capturing…');
  env.jni.call(_device, 'createCaptureRequest',
    '(I)Landroid/hardware/camera2/CaptureRequest$Builder;',
    [TEMPLATE_STILL_CAPTURE], function(e1, builder) {
      if (e1 || builder < 0) { _capturing = false; savePreviewSnapshot(env); return; }

      function buildAndCapture() {
        env.jni.call(builder, 'build', '()Landroid/hardware/camera2/CaptureRequest;', [],
          function(e2, req) {
            env.jni.release(builder);
            if (e2 || req < 0) { _capturing = false; savePreviewSnapshot(env); return; }
            env.jni.call(_session, 'capture',
              '(Landroid/hardware/camera2/CaptureRequest;Landroid/hardware/camera2/CameraCaptureSession$CaptureCallback;Landroid/os/Handler;)I',
              [req, null, _handler], function(e3) {
                env.jni.release(req);
                if (e3) { _capturing = false; setStatus(env, 'capture failed'); }
              });
          });
      }

      env.jni.call(builder, 'addTarget', '(Landroid/view/Surface;)V', [_jpegSurface], function() {
        // Tag the JPEG with the sensor orientation so it saves upright. Set is
        // best-effort: skip straight to capture if the key/boxing fails.
        env.jni.getStaticField('android/hardware/camera2/CaptureRequest', 'JPEG_ORIENTATION',
          'Landroid/hardware/camera2/CaptureRequest$Key;', function(ek, oKey) {
            if (ek || oKey < 0) { buildAndCapture(); return; }
            env.jni.callStatic('java/lang/Integer', 'valueOf', '(I)Ljava/lang/Integer;',
              [_sensorOrientation], function(ev, iv) {
                if (ev || iv < 0) { env.jni.release(oKey); buildAndCapture(); return; }
                env.jni.call(builder, 'set',
                  '(Landroid/hardware/camera2/CaptureRequest$Key;Ljava/lang/Object;)V',
                  [oKey, iv], function() {
                    env.jni.release(oKey); env.jni.release(iv);
                    buildAndCapture();
                  });
              });
          });
      });
    });
}

// JPEG reader listener: read the encoded bytes (single plane) and write them.
function onJpegAvailable(env) {
  var img = env.jni.callSync(_jpegReader, 'acquireLatestImage',
                             '()Landroid/media/Image;', []);
  if (!img || img < 0) { _capturing = false; return; }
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
    var wrote = env.fs.writeBytes('/sdcard/DCIM/Camera/' + name, jpeg);
    ok = wrote > 0;
  }
  env.jni.release(buf);
  env.jni.release(plane);
  env.jni.release(planes);
  env.jni.callSync(img, 'close', '()V', []);
  env.jni.release(img);
  _capturing = false;
  setStatus(env, ok ? 'saved ' + name : 'capture: write failed');
}

// Save a color JPEG of the current scene to /sdcard/DCIM/Camera/.
// Acquires a fresh YUV_420_888 image, reads all three planes (Y + U + V),
// de-strides + rotates each 90° CW into portrait orientation, packs into an
// NV21 byte[] (Y followed by interleaved VU at half resolution), and hands
// it to android.graphics.YuvImage.compressToJpeg.
function savePreviewSnapshot(env) {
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
  // Matches grabFrame's rotation so the saved file matches the preview.
  for (var ry = 0; ry < h; ry++) {
    var sx = ry;
    var rowBase = ry * w;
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
    var crowBase = cBase + cry * w;
    for (var crx = 0; crx < outChW; crx++) {
      var csy = chH - 1 - crx;
      if (csy < 0) continue;
      var off = crowBase + crx * 2;
      nv21[off]     = vBuf[csy * vRS + csx * vPS];   // V first in NV21
      nv21[off + 1] = uBuf[csy * uRS + csx * uPS];
    }
  }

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

// ---- widget surface ---------------------------------------------------------

function init(env) {
  ensureOpen(env);
}

function destroy(env) {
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
  _camW = _camH = _rowStride = _rotW = _rotH = 0;
  _stridebuf = null; _rotated = null;
  _jpegDisabled = false; _capturing = false;
  _state = 'init';
  _started = false;  // allow ensureOpen to re-open on re-navigation
}

function render(ctx, env) {
  // Re-open after a Back teardown: the singleton slot survives navigation,
  // so init() won't run again — render is the only re-entry point.
  ensureOpen(env);

  ctx.clear('#ffffff');

  // Standard header gives us the Back button + title + rule separator
  // and registers the 'back_btn' hitZone that handleBack listens for.
  var top = drawHeader(ctx, env, 'Camera');

  // Bottom strip for capture button. Leaves slack above the screen edge
  // so the label clears any device nav inset.
  var bottomH = 110;
  var view_y = top;
  var view_h = H - top - bottomH;

  // Letterbox to preserve aspect of the rotated frame.
  var sw = _rotW || W, sh = _rotH || H;
  var aspect = sw / sh;
  var draw_w = view_h * aspect;
  var draw_h = view_h;
  if (draw_w > W) { draw_w = W; draw_h = W / aspect; }
  var draw_x = (W - draw_w) / 2;
  var draw_y = view_y + (view_h - draw_h) / 2;

  // grabFrame refreshes _rotated in place; it returns false on ticks where no
  // NEW image is ready yet (2-buffer reader pulled at ~10Hz). We must NOT fall
  // back to the status text on those ticks — render clears the screen every
  // frame, so swapping to text whenever a frame is briefly unavailable makes
  // the preview flicker between the image and "live". Keep the last good
  // frame; only show status before the first frame arrives or when not live.
  grabFrame(env);
  if (_state === 'live' && _rotated) {
    ctx.blitLuma(_rotated, sw, sh, draw_x, draw_y, draw_w, draw_h,
                 { dither: 'bayer' });
  } else {
    ctx.setColor('#000000');
    ctx.setFont(FONT.body);
    centerText(ctx, _statusMsg || _state, view_y + view_h / 2, W);
  }

  // Rule above the capture bar, then the button.
  ctx.setColor('#000000');
  ctx.fillRect(0, H - bottomH, W, RULE);
  // Inset the button generously from the bottom edge so it isn't clipped
  // by the screen's bottom inset on devices like the MP.
  drawButton(ctx, env, _state === 'live' ? 'Capture' : _state,
             PAD, H - bottomH + 10, W - 2 * PAD, bottomH - 50,
             'cap_btn', { filled: _state === 'live' });

  if (env.input.hit === 'cap_btn' && _state === 'live') {
    saveSnapshot(env);
  }
  // Tap anywhere retries the permission flow after a denial.
  if (_state === 'no_perm' && env.input.touch && env.input.touch.type === 'up'
      && env.input.hit !== 'back_btn' && env.input.hit !== 'cap_btn') {
    open(env);
  }
  // Back: release the camera BEFORE popping nav. The slot is a singleton and
  // survives navigation, so without this the CameraDevice stays open in the
  // background until Android forcibly disables it (onError code=3).
  if (backPressed(env)) {
    destroy(env);
    env.back();
    return;
  }
}

module.exports = { init: init, render: render, destroy: destroy };
