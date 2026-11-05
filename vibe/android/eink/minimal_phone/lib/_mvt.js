// Mapbox Vector Tile (MVT 2.1) decoder: protobuf bytes -> plain objects.
//
//   var mvt = require('./_mvt.js');
//   var tile = mvt.decode(bytes);   // bytes: Uint8Array (already gunzipped)
//   var tile = mvt.decode(bytes, {water: 1, transportation: 1});  // only these layers
//   var d = mvt.decoder(bytes, only); d.step(Date.now() + 8)      // the same, in slices
//   tile.water.features[0] -> { type: 3, props: {class: 'ocean'}, rings: [Int16Array [x,y,x,y,...], ...],
//                                x0, y0, x1, y1,    // bounding box, for culling
//                                holes }            // polygons: Uint8Array, 1 = ring i is a hole; null when none
//
// type is 1 point, 2 line, 3 polygon. Coordinates are tile-local, 0..extent
// (usually 4096) plus the tile's buffer, kept as Int16Array: a downtown tile
// holds ~70k points, which as plain number arrays outgrew a 16MB heap. Points come back as one ring holding every point. Pure JS,
// no TextDecoder (QuickJS lacks it), so it runs on every host and in node.

function Reader(buf) { this.buf = buf; this.pos = 0; }

Reader.prototype.varint = function () {
  var b = this.buf, v = 0, shift = 0, c;
  do {
    c = b[this.pos++];
    // Past 28 bits use multiplication: << would overflow into the sign bit.
    v += shift < 28 ? (c & 0x7f) << shift : (c & 0x7f) * Math.pow(2, shift);
    shift += 7;
  } while (c & 0x80);
  return v;
};

Reader.prototype.zigzag = function () {
  var v = this.varint();
  return v % 2 ? -(v + 1) / 2 : v / 2;
};

Reader.prototype.skip = function (wire) {
  if (wire === 0) this.varint();
  else if (wire === 1) this.pos += 8;
  else if (wire === 2) this.pos += this.varint();
  else if (wire === 5) this.pos += 4;
  else throw new Error('mvt: bad wire type ' + wire);
};

Reader.prototype.string = function () {
  var len = this.varint(), end = this.pos + len, b = this.buf, s = '';
  while (this.pos < end) {
    var c = b[this.pos++];
    if (c >= 0xf0) c = ((c & 0x07) << 18) | ((b[this.pos++] & 0x3f) << 12) | ((b[this.pos++] & 0x3f) << 6) | (b[this.pos++] & 0x3f);
    else if (c >= 0xe0) c = ((c & 0x0f) << 12) | ((b[this.pos++] & 0x3f) << 6) | (b[this.pos++] & 0x3f);
    else if (c >= 0xc0) c = ((c & 0x1f) << 6) | (b[this.pos++] & 0x3f);
    s += String.fromCodePoint(c);
  }
  return s;
};

Reader.prototype.float32 = function () {
  var v = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 4).getFloat32(0, true);
  this.pos += 4;
  return v;
};

Reader.prototype.float64 = function () {
  var v = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 8).getFloat64(0, true);
  this.pos += 8;
  return v;
};

function readValue(r, end) {
  var v = null;
  while (r.pos < end) {
    var key = r.varint(), field = key >> 3, wire = key & 7;
    if (field === 1) v = r.string();
    else if (field === 2) v = r.float32();
    else if (field === 3) v = r.float64();
    else if (field === 4 || field === 5) v = r.varint();
    else if (field === 6) v = r.zigzag();
    else if (field === 7) v = !!r.varint();
    else r.skip(wire);
  }
  return v;
}

function readGeometry(r, end) {
  var rings = [], ring = null, x = 0, y = 0;
  while (r.pos < end) {
    var cmd = r.varint(), id = cmd & 7, count = cmd >> 3;
    if (id === 7) { if (ring && ring.length >= 2) ring.push(ring[0], ring[1]); continue; }
    for (var i = 0; i < count; i++) {
      x += r.zigzag(); y += r.zigzag();
      if (id === 1 && (!ring || ring.length)) { ring = []; rings.push(ring); }
      ring.push(x, y);
    }
  }
  // new Int16Array(array) is ~2x Int16Array.from(array) in QuickJS.
  for (var r = 0; r < rings.length; r++) rings[r] = new Int16Array(rings[r]);
  return rings;
}

function readFeature(r, end, keys, values) {
  var f = { type: 0, props: {}, rings: null, x0: 0, y0: 0, x1: 0, y1: 0, holes: null }, tags = null, geomStart = -1, geomEnd = -1;
  while (r.pos < end) {
    var key = r.varint(), field = key >> 3, wire = key & 7;
    if (field === 2) {
      var tend = r.varint() + r.pos;
      tags = [];
      while (r.pos < tend) tags.push(r.varint());
    } else if (field === 3) f.type = r.varint();
    else if (field === 4) {
      // Values may follow geometry, so remember where it is and decode last.
      geomEnd = r.varint() + r.pos; geomStart = r.pos; r.pos = geomEnd;
    } else r.skip(wire);
  }
  if (tags) for (var t = 0; t + 1 < tags.length; t += 2) f.props[keys[tags[t]]] = values[tags[t + 1]];
  if (geomStart >= 0) {
    var save = r.pos;
    r.pos = geomStart;
    f.rings = readGeometry(r, geomEnd);
    r.pos = save;
    var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, poly = f.type === 3;
    for (var i = 0; i < f.rings.length; i++) {
      var ring = f.rings[i], a = 0, n = ring.length;
      for (var j = 0; j < n; j += 2) {
        if (ring[j] < x0) x0 = ring[j];
        if (ring[j] > x1) x1 = ring[j];
        if (ring[j + 1] < y0) y0 = ring[j + 1];
        if (ring[j + 1] > y1) y1 = ring[j + 1];
        if (poly && j + 3 < n) a += ring[j] * ring[j + 3] - ring[j + 2] * ring[j + 1];
      }
      // Polygon rings with negative area are holes (MVT 2.1 winding order).
      if (poly && !(a > 0)) { if (!f.holes) f.holes = new Uint8Array(f.rings.length); f.holes[i] = 1; }
    }
    f.x0 = x0; f.y0 = y0; f.x1 = x1; f.y1 = y1;
  }
  return f;
}

// Scans a layer's header into `l` ({pos, end}): name, extent, keys, values
// and where each feature is. Features decode only after the whole layer is
// scanned, so a dropped layer never costs a decode. Returns false for a layer
// whose name is not in `only`, true once scanned, and null when it stopped at
// `until` (a POI layer's thousands of strings); the next call resumes it.
function scanLayer(r, l, only, until) {
  if (!l.spans) { l.name = ''; l.extent = 4096; l.keys = []; l.values = []; l.spans = []; }
  r.pos = l.pos;
  var n = 0;
  while (r.pos < l.end) {
    var key = r.varint(), field = key >> 3, wire = key & 7;
    if (field === 1) {
      l.name = r.string();
      if (only && !only[l.name]) return false;
    }
    else if (field === 2) { var len = r.varint(); l.spans.push(r.pos, r.pos + len); r.pos += len; }
    else if (field === 3) l.keys.push(r.string());
    else if (field === 4) { var vend = r.varint() + r.pos; l.values.push(readValue(r, vend)); }
    else if (field === 5) l.extent = r.varint();
    else r.skip(wire);
    if ((++n & 255) === 0 && Date.now() >= until) { l.pos = r.pos; return null; }
  }
  return true;
}

// A downtown tile takes 100ms+ to decode in QuickJS on a phone, longer than
// a widget may hold the JS thread while a finger is moving the map. A decoder
// works in slices: step(until) decodes until Date.now() passes `until` (an
// epoch ms; Infinity = all of it) and returns the tile once it is done, null
// before that. Each slice is at least one feature.
function decoder(bytes, only) {
  var r = new Reader(bytes), tile = {}, ranges = null, li = 0, layer = null, out = null, fi = 0;
  return { step: function (until) {
    if (!ranges) {
      ranges = [];
      while (r.pos < bytes.length) {
        var key = r.varint(), wire = key & 7;
        if ((key >> 3) === 3) { var len = r.varint(); ranges.push(r.pos, r.pos + len); r.pos += len; }
        else r.skip(wire);
      }
    }
    var n = 0;
    while (li < ranges.length) {
      if (!layer) layer = { pos: ranges[li], end: ranges[li + 1], scanned: false };
      if (!layer.scanned) {
        var ok = scanLayer(r, layer, only, until);
        if (ok === null) return null;
        if (!ok) { layer = null; li += 2; continue; }
        layer.scanned = true;
        out = tile[layer.name] = { name: layer.name, extent: layer.extent, features: [] };
        fi = 0;
      }
      while (fi < layer.spans.length) {
        r.pos = layer.spans[fi];
        var f = readFeature(r, layer.spans[fi + 1], layer.keys, layer.values);
        fi += 2;
        if (f.rings && f.rings.length) out.features.push(f);
        if ((++n & 31) === 0 && Date.now() >= until) return null;
      }
      layer = null; li += 2;
    }
    return tile;
  } };
}

function decode(bytes, only) {
  return decoder(bytes, only).step(Infinity);
}

module.exports = { decode: decode, decoder: decoder };
