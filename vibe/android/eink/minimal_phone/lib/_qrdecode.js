// QR decode passes over a camera luma frame, for app.qrscan.
//
// jsQR handles rotation and moderate tilt by itself; what kills it on a
// handheld camera is blur and sensor noise. Measured on synthetic rotated /
// tilted / blurred / noisy codes (640x480):
//   full-res        8/24   30ms     half-scale  9/24   9ms
//   contrast-stretch or unsharp mask: worse AND 20-50x slower (they amplify
//   noise into false finder candidates), so neither is used.
// Half-scale (2x2 average) goes first: cheapest, and averaging tames noise.
// Full-res catches small/distant codes; inverted catches light-on-dark codes.
// Blur itself is fixed by focusing (app.qrscan re-triggers AF), not here.
//
// decode(luma, w, h, {half, extra, frame}) -> string | null
// half(luma, w, h) -> {data, w, h}   (shared buffer; also used for the viewfinder)

var jsQR = require('_jsqr');

var _half = null;

function half(src, w, h) {
  var hw = w >> 1, hh = h >> 1;
  if (!_half || _half.length !== hw * hh) _half = new Uint8Array(hw * hh);
  for (var y = 0; y < hh; y++) {
    var r0 = (y * 2) * w, r1 = r0 + w, o = y * hw;
    for (var x = 0; x < hw; x++) {
      var i = x * 2;
      _half[o + x] = (src[r0 + i] + src[r0 + i + 1] + src[r1 + i] + src[r1 + i + 1] + 2) >> 2;
    }
  }
  return { data: _half, w: hw, h: hh };
}

function tryDecode(data, w, h, invert) {
  try {
    var r = jsQR(data, w, h, { inversionAttempts: invert ? 'onlyInvert' : 'dontInvert' });
    return r && r.data ? r.data : null;
  } catch (e) {
    return null;
  }
}

var PASSES = [
  function(f) { return tryDecode(f.half.data, f.half.w, f.half.h); },
  function(f) { return tryDecode(f.data, f.w, f.h); },
  function(f) { return tryDecode(f.half.data, f.half.w, f.half.h, true); }
];

// Half-scale runs every frame (cheap: ~1/13 the cost of full-res 1280x960,
// measured on the phone under the old JSC runtime). With opts.extra, one more
// pass runs, rotating through the rest by opts.frame, so a slow device still reaches every variant.
function decode(luma, w, h, opts) {
  opts = opts || {};
  // Pass opts.half when half() already ran on THIS frame (the viewfinder
  // shares it); otherwise build it here.
  var f = { data: luma, w: w, h: h, half: opts.half || half(luma, w, h) };
  var r = PASSES[0](f);
  if (r || !opts.extra) return r;
  return PASSES[1 + (opts.frame || 0) % (PASSES.length - 1)](f);
}

module.exports = { decode: decode, half: half };
