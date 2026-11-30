// Test-only stand-in for lib/_camera.js (retained-diff.sh LIBFIX): a live
// Camera2-style session whose preview is a fixed synthetic luma frame, so
// app.camera / app.qrscan can be A/B'd on the host runner. Not shipped.
var W = 300, H = 400;
var _frame = new Uint8Array(W * H);
for (var y = 0; y < H; y++)
  for (var x = 0; x < W; x++)
    _frame[y * W + x] = ((x >> 4) + (y >> 4)) & 1 ? 200 : (x * 255 / W) | 0;

function backend() { return 'camera2'; }
function available() { return true; }

function photoSession() {
  var lens = 0, msg = '';
  return {
    STEP_EV: 2, MAX_EV: 12,
    ensureOpen: function () {}, open: function () {}, close: function () {},
    tick: function () {}, pullFrame: function () { return true; },
    frameSize: function () { return [W, H]; },
    preview: function () { return _frame; },
    state: function () { return 'live'; },
    statusMsg: function () { return msg; },
    camCount: function () { return 2; },
    switchLens: function () { lens = 1 - lens; },
    applyControls: function () {}, focus: function () {},
    capture: function () { msg = 'saved fake.jpg'; }
  };
}

function scanSession() {
  var last = 0;
  return {
    start: function () {}, stop: function () {},
    nativePreview: function () { return false; },
    syncNative: function () { return ''; },
    setRect: function () {}, pollPermission: function () {},
    grabDue: function (now, ms) { if (now - last < ms) return false; last = now; return true; },
    grab: function () { return true; },
    frame: function () { return { data: _frame, w: W, h: H }; },
    focus: function () {}, lastAfAt: function () { return 0; },
    state: function () { return 'live'; }, statusMsg: function () { return ''; }
  };
}

module.exports = { backend: backend, available: available, nativeCamera: function () { return false; },
                   onAppPause: function () {}, photoSession: photoSession, scanSession: scanSession };
