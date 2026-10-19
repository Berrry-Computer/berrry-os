// app.qrscan — scan QR codes with the rear camera.
//
// Camera2 plumbing is a trimmed copy of app.camera (preview ImageReader only:
// no JPEG reader, flash, or lens flip). Each ~450ms the latest YUV frame's Y
// plane is copied out and run through lib/_qrdecode.js (multi-pass jsQR), and
// a half-scale copy is rotated for the viewfinder. Focus runs in AF_MODE_AUTO
// re-triggered every few seconds and on a tap, since blur is what defeats the
// decoder (rotation and tilt it handles itself). On a hit the camera is torn
// down and the result screen offers Open / Copy / Share. Past scans persist in
// env.state.history.
//
// Modes: 'scan' (live viewfinder), 'result' (one decoded payload), 'history'.
//
// Hosts with a native camera (env.camera, e.g. iOS) skip all of the above: the
// host draws the preview into the rect we give it and runs its own QR detector,
// reporting the payload as camera.status().qr. Result and history are shared.

var Android = require('_android');
var QR = require('_qrdecode');

// Preferred stream sizes; a session that won't configure falls back to the
// next. 640x480 is the YUV size every Camera2 device supports.
var SIZES = [[1280, 960], [640, 480]];
var YUV_420_888 = 35;
var TEMPLATE_PREVIEW = 1;
var SCAN_MS = 450;                // grab+decode cadence while live
var OPEN_POLL_MS = 300;           // render cadence while the camera is opening
var MAX_HISTORY = 40;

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
var _viewW = 0, _viewH = 0;
var _view = null;        // rotated + contrast-stretched viewfinder
var _lastGrabAt = 0;
var _lastDecodeMs = 0;
var _nDec = 0;
var _afBusy = false, _lastAfAt = 0;
var AF_EVERY_MS = 2500;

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
function canScan(env) { return !!env.camera || hasJni(env, 'camera'); }

// ---- Camera2 open (see app.camera for the long-form commentary) -------------

function ensureOpen(env) {
  if (_started) return;
  _started = true;
  if (env.camera) env.camera.start();
  else open(env);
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

function triggerFocus(env) {
  if (env.camera) {
    var t = env.input && env.input.touch;
    if (t) env.camera.focus(t.x, t.y);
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
  if (env.camera) { env.camera.stop(); _state = 'init'; _started = false; return; }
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

// Rotate the half-scale frame 90deg CW into portrait and stretch its contrast
// (1%/99% percentiles) so the dithered e-ink preview stays readable. Built from
// the half-scale buffer so a 1280x960 stream doesn't cost a 1.2MP rotation.
function buildView(hf) {
  var sw = hf.w, sh = hf.h, src = hf.data, n = sw * sh;
  if (!_view || _view.length !== n) _view = new Uint8Array(n);
  _viewW = sh; _viewH = sw;
  var hist = new Uint32Array(256);
  for (var i = 0; i < n; i++) hist[src[i]]++;
  var lo = 0, hi = 255, acc = 0;
  for (var a = 0; a < 256; a++) { acc += hist[a]; if (acc > n * 0.01) { lo = a; break; } }
  acc = 0;
  for (var b = 255; b >= 0; b--) { acc += hist[b]; if (acc > n * 0.01) { hi = b; break; } }
  var lut = new Uint8Array(256), span = Math.max(16, hi - lo);
  for (var v = 0; v < 256; v++) lut[v] = Math.max(0, Math.min(255, Math.round((v - lo) * 255 / span)));
  for (var y = 0; y < sh; y++) {
    var row = y * sw, col = sh - 1 - y;
    for (var x = 0; x < sw; x++) _view[x * sh + col] = lut[src[row + x]];
  }
}

function decode(env, hf) {
  var t0 = Date.now();
  var r = QR.decode(_luma, _camW, _camH, { half: hf, extra: _nDec % 3 === 2, frame: Math.floor(_nDec / 3) });
  _lastDecodeMs = Date.now() - t0;
  if ((_nDec = _nDec + 1) % 10 <= 2) env.log('qrscan: decode#' + _nDec + ' ' + _lastDecodeMs + 'ms');
  return r;
}

// ---- payload classification -------------------------------------------------

// QR "MECARD"-style fields (WIFI:S:x;T:WPA;P:y;;) escape ; , : \ with a backslash.
function meField(text, key) {
  var re = new RegExp('(?:^|[:;])' + key + ':((?:\\\\.|[^;])*)');
  var m = text.match(re);
  return m ? m[1].replace(/\\(.)/g, '$1') : '';
}

function classify(text) {
  var t = String(text || '');
  var low = t.toLowerCase();
  if (/^https?:\/\//.test(low)) return { kind: 'Link', open: t };
  if (/^www\.[^\s]+\.[a-z]{2,}/.test(low)) return { kind: 'Link', open: 'http://' + t };
  if (low.indexOf('wifi:') === 0) {
    var ssid = meField(t, 'S'), pass = meField(t, 'P'), sec = meField(t, 'T');
    var lines = ['Network: ' + ssid];
    if (sec) lines.push('Security: ' + sec);
    if (pass) lines.push('Password: ' + pass);
    return { kind: 'WiFi', body: lines.join('\n'), copy: pass || ssid, copyLabel: pass ? 'Copy pass' : 'Copy' };
  }
  if (low.indexOf('mailto:') === 0) return { kind: 'Email', open: t, body: t.slice(7) };
  if (low.indexOf('tel:') === 0) return { kind: 'Phone', open: t, body: t.slice(4) };
  if (low.indexOf('smsto:') === 0 || low.indexOf('sms:') === 0) {
    var p = t.split(':');
    return { kind: 'SMS', open: 'sms:' + p[1], body: 'To: ' + p[1] + (p[2] ? '\n' + p.slice(2).join(':') : '') };
  }
  if (low.indexOf('geo:') === 0) return { kind: 'Location', open: t };
  if (low.indexOf('begin:vcard') === 0) {
    var fn = (t.match(/\nFN[^:\n]*:([^\r\n]*)/i) || [])[1] || '';
    var tel = (t.match(/\nTEL[^:\n]*:([^\r\n]*)/i) || [])[1] || '';
    var em = (t.match(/\nEMAIL[^:\n]*:([^\r\n]*)/i) || [])[1] || '';
    return { kind: 'Contact', body: [fn, tel, em].filter(function(s) { return s; }).join('\n') || t };
  }
  return { kind: 'Text' };
}

// ---- state ------------------------------------------------------------------

function addHistory(env, text) {
  var h = env.state.history || [];
  if (h.length && h[0].text === text) h[0].t = Date.now();
  else h.unshift({ text: text, t: Date.now() });
  if (h.length > MAX_HISTORY) h.length = MAX_HISTORY;
  env.state.history = h;
}

function showResult(env, text, fresh) {
  env.state.mode = 'result';
  env.state.result = text;
  env.state.resultFrom = fresh ? 'scan' : 'history';
  env.state.toast = '';
  if (fresh) {
    addHistory(env, text);
    try { Android.vibrate(env, 60); } catch (e) {}
    teardown(env);   // no need to keep the sensor running behind the result
  }
}

function startScan(env) {
  env.state.mode = 'scan';
  env.state.toast = '';
  ensureOpen(env);
  env.timer(OPEN_POLL_MS);
}

function fmtAgo(t) {
  var d = new Date(t);
  var now = new Date();
  if (d.toDateString() === now.toDateString()) return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  return (d.getMonth() + 1) + '/' + d.getDate();
}

// ---- drawing ----------------------------------------------------------------

function drawBrackets(ctx, x, y, w, h, len, t) {
  ctx.setColor('#000000');
  // white halo under each bracket so it reads over a dark frame
  var parts = [[x, y, 1, 1], [x + w, y, -1, 1], [x, y + h, 1, -1], [x + w, y + h, -1, -1]];
  for (var pass = 0; pass < 2; pass++) {
    ctx.setColor(pass ? '#000000' : '#ffffff');
    var o = pass ? 0 : 2;
    for (var i = 0; i < 4; i++) {
      var px = parts[i][0], py = parts[i][1], dx = parts[i][2], dy = parts[i][3];
      var hx = dx > 0 ? px - o : px - len - o;
      var vy = dy > 0 ? py - o : py - len - o;
      ctx.fillRect(hx, dy > 0 ? py - o : py - t - o, len + o * 2, t + o * 2);
      ctx.fillRect(dx > 0 ? px - o : px - t - o, vy, t + o * 2, len + o * 2);
    }
  }
}

// Native camera hosts: map camera.status() onto the Camera2 states so the
// footer and retry handling below stay shared. Returns true once showResult ran.
function pollNative(env) {
  var st = env.camera.status() || {};
  if (st.qr) { showResult(env, st.qr, true); return true; }
  if (st.state === 'idle') { _started = false; ensureOpen(env); }
  if (st.state === 'ready') { _state = 'live'; _statusMsg = ''; }
  else if (st.state === 'permission') { _state = 'no_perm'; _statusMsg = 'Allow camera access to scan'; }
  else if (st.state === 'error' || st.state === 'interrupted') {
    _state = 'error'; _statusMsg = st.error || 'Camera unavailable';
  } else { _state = 'opening'; _statusMsg = 'Starting camera...'; }
  return false;
}

function renderScan(ctx, env, y0) {
  var W = env.w, H = env.h;
  var bottomH = uiTouchSize(env, 72, { min: 72, max: 110 });
  var footY = H - uiFooterBottomPad(env) - bottomH - GAP;
  var areaH = footY - GAP - y0;
  var side = Math.min(W - PAD * 2, areaH);
  var vx = Math.floor((W - side) / 2), vy = y0 + Math.floor((areaH - side) / 2);

  if (env.camera) {
    if (pollNative(env)) return renderResult(ctx, env, y0);
    // The host composites the preview over this rect; there is no frame here
    // to draw, so 'live' paints only the box and hit zone below.
    env.camera.setRect(vx, vy, side, side);
    env.timer(OPEN_POLL_MS);
  }

  var now = Date.now();
  if (!env.camera && _state === 'live' && now - _lastGrabAt >= SCAN_MS - 50) {
    _lastGrabAt = now;
    var got = false;
    try { got = grabFrame(env); } catch (e) {
      // A dead reader/session: reopen rather than erroring every tick.
      env.log('qrscan: grab failed (' + e + '), reopening');
      teardown(env);
      ensureOpen(env);
    }
    if (got) {
      var hf = QR.half(_luma, _camW, _camH);
      buildView(hf);
      var hit = decode(env, hf);
      if (hit) { showResult(env, hit, true); return renderResult(ctx, env, y0); }
      if (now - _lastAfAt > AF_EVERY_MS) triggerFocus(env);
    }
  }
  env.timer(_state === 'live' ? SCAN_MS : OPEN_POLL_MS);

  ctx.setColor('#000000');
  ctx.setLineWidth(RULE);
  if (_state === 'live' && env.camera) {
    ctx.strokeRect(vx, vy, side, side);
    env.hitZone(vx, vy, side, side, 'focus');
  } else if (_state === 'live' && _view) {
    // Cover-crop the portrait frame (camH x camW) into the square.
    var fw = _viewW, fh = _viewH;
    var scale = Math.max(side / fw, side / fh);
    var dw = fw * scale, dh = fh * scale;
    ctx.clip(vx, vy, side, side);
    ctx.blitLuma(_view, fw, fh, vx + (side - dw) / 2, vy + (side - dh) / 2, dw, dh,
                 { dither: 'bayer', levels: 16 });
    ctx.unclip();
    var inset = Math.floor(side * 0.14);
    env.hitZone(vx, vy, side, side, 'focus');
    drawBrackets(ctx, vx + inset, vy + inset, side - inset * 2, side - inset * 2,
                 Math.floor(side * 0.12), Math.max(4, RULE * 2));
  } else {
    ctx.strokeRect(vx, vy, side, side);
    ctx.setFont(FONT.body);
    var msg = _statusMsg || 'Starting camera...';
    var lines = wrapText(ctx, msg, side - PAD * 2);
    var ly = vy + Math.floor((side - lines.length * (FONT.body + 6)) / 2);
    for (var i = 0; i < lines.length; i++) centerText(ctx, lines[i], ly + i * (FONT.body + 6), W);
    if (_state === 'no_perm' || _state === 'error')
      env.hitZone(vx, vy, side, side, 'retry');
  }

  // Footer: hint + History
  var histW = Math.floor((W - PAD * 2 - GAP) * 0.38);
  ctx.setFont(FONT.body);
  ctx.setColor('#000000');
  var hint = _state === 'live' ? 'Tap to refocus'
           : (_state === 'no_perm' || _state === 'error') ? 'Tap the box to retry' : '';
  if (hint) ctx.fillText(truncateText(ctx, hint, W - PAD * 2 - histW - GAP), PAD,
                         footY + Math.floor((bottomH - FONT.body) / 2));
  var nh = (env.state.history || []).length;
  drawButton(ctx, env, nh ? 'History (' + nh + ')' : 'History',
             W - PAD - histW, footY, histW, bottomH, 'history');
}

function renderResult(ctx, env, y0) {
  var W = env.w, H = env.h;
  var text = env.state.result || '';
  var c = classify(text);
  var y = y0 + GAP;

  ctx.setColor('#000000');
  ctx.setFont(FONT.small);
  ctx.fillText(c.kind.toUpperCase(), PAD, y);
  y += FONT.small + GAP;

  // Buttons are laid out from the bottom up; the payload fills what's left.
  var btnH = uiTouchSize(env, 72, { min: 72, max: 110 });
  var bottom = H - uiFooterBottomPad(env) - GAP;
  var againY = bottom - btnH;
  var actY = againY - GAP - btnH;

  var bodyBottom = actY - PAD;
  ctx.setFont(FONT.title);
  var lh = FONT.title + 8;
  var body = c.body || text;
  var lines = wrapText(ctx, body, W - PAD * 2);
  var maxLines = Math.max(1, Math.floor((bodyBottom - y) / lh));
  if (lines.length > maxLines) {
    lines = lines.slice(0, maxLines);
    lines[maxLines - 1] = truncateText(ctx, lines[maxLines - 1] + '...', W - PAD * 2);
  }
  for (var i = 0; i < lines.length; i++) ctx.fillText(lines[i], PAD, y + i * lh);

  if (env.state.toast) {
    ctx.setFont(FONT.small);
    ctx.fillText(env.state.toast, PAD, actY - PAD + 2 - FONT.small);
  }

  var acts = [];
  if (c.open) acts.push({ label: 'Open', id: 'open' });
  acts.push({ label: c.copyLabel || 'Copy', id: 'copy' });
  if (hasJni(env) || env.share) acts.push({ label: 'Share', id: 'share' });
  var cols = layoutX(PAD, W - PAD * 2).cols(acts.length, GAP);
  for (var a = 0; a < acts.length; a++)
    drawButton(ctx, env, acts[a].label, cols[a].x, actY, cols[a].w, btnH, acts[a].id,
               { filled: a === 0 });
  var fromHist = env.state.resultFrom === 'history';
  drawButton(ctx, env, fromHist ? 'Back to history' : 'Scan again',
             PAD, againY, W - PAD * 2, btnH, fromHist ? 'history' : 'again');
}

function renderHistory(ctx, env, y0) {
  var W = env.w, H = env.h;
  var h = env.state.history || [];
  if (!h.length) {
    drawEmptyState(ctx, env, y0, {
      title: 'No scans yet',
      body: 'Codes you scan show up here so you can open or copy them later.',
      action: { label: 'Scan a code', id: 'again' }
    });
    return;
  }
  var pagerH = uiCompactPagerHeight(env);
  var clearH = uiTouchSize(env, 56, { min: 56, max: 80 });
  var listH = H - y0 - pagerH - clearH - GAP * 3 - uiFooterBottomPad(env);
  var rowH = uiTouchSize(env, 84, { min: 76, max: 120 });
  var res = pageList(ctx, env, {
    items: h.length, y: y0, h: listH, rowH: rowH, stateKey: 'histPage',
    managed: true, indicator: false,
    renderItem: function(i, x, y, w) {
      var e = h[i];
      var c = classify(e.text);
      ctx.setColor('#000000');
      ctx.setFont(FONT.small);
      var meta = c.kind + '  ' + fmtAgo(e.t);
      ctx.fillText(meta, x, y + GAP);
      ctx.setFont(FONT.body);
      ctx.fillText(truncateText(ctx, (c.body || e.text).split('\n')[0], w), x, y + GAP + FONT.small + 6);
      ctx.fillRect(x, y + rowH - RULE, w, RULE);
      env.hitZone(x, y, w, rowH, 'h' + i);
    }
  });
  var py = y0 + listH + GAP;
  drawPageIndicator(ctx, env, res.page, res.totalPages, PAD, py, W - PAD * 2, pagerH);
  var cy = py + pagerH + GAP;
  var half = Math.floor((W - PAD * 2 - GAP) / 2);
  drawButton(ctx, env, 'Scan', PAD, cy, half, clearH, 'again', { filled: true });
  drawButton(ctx, env, env.state.confirmClear ? 'Really clear?' : 'Clear all',
             PAD + half + GAP, cy, half, clearH, 'clear');
}

// ---- widget surface ---------------------------------------------------------

function init(env) {
  initState(env, { mode: 'scan', history: [], histPage: 0 });
  if (!canScan(env)) return;
  if (env.state.mode === 'scan') startScan(env);
}

function destroy(env) {
  if (!canScan(env)) return;
  teardown(env);
}

function render(ctx, env) {
  ctx.clear('#ffffff');
  if (!canScan(env)) {
    drawUnavailable(ctx, env, 'QR Scanner', 'Scanning needs a camera.');
    return;
  }
  var s = env.state;
  var titles = { scan: 'Scan QR', result: 'Scanned', history: 'History' };
  var y0 = drawHeader(ctx, env, titles[s.mode] || 'Scan QR');
  // Re-navigation reuses the singleton without init(); reopen from here.
  if (s.mode === 'scan') {
    ensureOpen(env);
    pollPermission(env, Date.now());
    renderScan(ctx, env, y0);
  } else if (s.mode === 'result') {
    renderResult(ctx, env, y0);
  } else {
    renderHistory(ctx, env, y0);
  }
}

function onInput(events, env) {
  if (!canScan(env)) return false;
  return eachInputEvent(env, events, function(env) {
    var s = env.state;
    var hit = env.input.hit;
    var key = env.input.key;

    if (hit === 'back_btn' || key === 'Escape' || key === 'Back') {
      // Sub-views step back inside the app; scan mode lets the runtime pop.
      if (s.mode === 'result') {
        if (s.resultFrom === 'history') s.mode = 'history'; else startScan(env);
        return claimed();
      }
      if (s.mode === 'history') { startScan(env); return claimed(); }
      teardown(env);
      return true;
    }

    if (hit === 'history') {
      teardown(env);
      s.mode = 'history'; s.confirmClear = false;
      return true;
    }
    if (hit === 'again') { startScan(env); return true; }
    if (hit === 'focus') { triggerFocus(env); return false; }
    if (hit === 'retry') { teardown(env); startScan(env); return true; }

    if (s.mode === 'result') {
      var text = s.result || '';
      var c = classify(text);
      if (hit === 'open' && c.open) { Android.openUrl(env, c.open); s.toast = 'Opening...'; return true; }
      if (hit === 'copy') {
        env.clipboard.set(c.copy || text);
        s.toast = 'Copied';
        return true;
      }
      if (hit === 'share' && (hasJni(env) || env.share)) { Android.shareText(env, text, 'Share scan'); return true; }
      if (key === 'Enter' && c.open) { Android.openUrl(env, c.open); return true; }
      return false;
    }

    if (s.mode === 'history') {
      if (hit === 'clear') {
        if (s.confirmClear) { s.history = []; s.histPage = 0; s.confirmClear = false; }
        else s.confirmClear = true;
        return true;
      }
      if (hit && /^h\d+$/.test(hit)) {
        var e = (s.history || [])[+hit.slice(1)];
        if (e) showResult(env, e.text, false);
        return true;
      }
      return pageListInput(env, { stateKey: 'histPage' });
    }
    return false;
  });
}

module.exports = { init: init, onInput: onInput, render: render, destroy: destroy };
