// Mapbox Vector Tile (MVT 2.1) decoder: protobuf bytes -> packed layers.
//
//   var mvt = require('./_mvt.js');
//   var tile = mvt.decode(bytes);   // bytes: Uint8Array (already gunzipped)
//   var tile = mvt.decode(bytes, {water: 1, poi: {props: ['name', 'class'], need: 'name'}});
//   var d = mvt.decoder(bytes, only); d.step(Date.now() + 8)      // the same, in slices
//
// `only` picks the layers to decode. 1 keeps every property; {props, need}
// keeps just those keys and drops features that lack `need` before their
// geometry is read; keep(props) -> false drops a feature the same way (only
// the picked props are passed). A layer comes back packed, with no object per feature:
//
//   l = { name, extent, n,                   // n features
//         type:  Uint8Array(n),              // 1 point, 2 line, 3 polygon
//         box:   Int16Array(4n),             // x0, y0, x1, y1 per feature, for culling
//         rings: Uint32Array(n + 1),         // feature i owns rings rings[i] .. rings[i+1]-1
//         at:    Uint32Array(R + 1),         // ring j is pts[at[j] .. at[j+1]] (x,y pairs)
//         hole:  Uint8Array(R) | null,       // 1 = polygon ring j is a hole
//         rbox:  Int16Array(4R) | null,      // polygon ring j's x0, y0, x1, y1 (else 0, 0, -1, -1)
//         pts:   Int16Array,                 // every coordinate of the layer
//         props: { key: Array(n) } }         // l.props.name[i]
//   mvt.ring(l, j) -> Int16Array view of ring j
//
// Coordinates are tile-local, 0..extent (usually 4096) plus the tile's
// buffer. A downtown z14 tile holds ~70k points in ~15k rings and ~10k
// features: one object per feature and an Int16Array per ring took ~12MB of
// QuickJS heap for ~0.3MB of points, so a 4-tile view outgrew the Kindle's
// 16MB. Points come back as one ring per point. Pure JS, no TextDecoder
// (QuickJS lacks it), so it runs on every host and in node.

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

// Growable typed array: the decoder appends a layer's coordinates and ring
// offsets here, then copies them out at the exact size.
function Grow(Type, n) { this.T = Type; this.a = new Type(n); this.n = 0; }
Grow.prototype.push = function (v) {
  if (this.n === this.a.length) { var b = new this.T(this.a.length * 2); b.set(this.a); this.a = b; }
  this.a[this.n++] = v;
};
Grow.prototype.done = function () { return this.a.slice(0, this.n); };

// Appends the geometry at r.pos..end to the layer under construction `b`:
// points to b.pts, a ring start to b.at per ring. Returns the ring count.
function readGeometry(r, end, b) {
  // Hot loop (a z14 building feature is one multipolygon of 10k+ points):
  // varints read inline, the points written straight into a buffer grown
  // once up front. Every coordinate takes at least one byte and a ClosePath
  // byte adds two values, so 2 values per byte is an upper bound.
  var G = b.pts, need = G.n + 2 * (end - r.pos) + 2;
  if (need > G.a.length) { var big = new G.T(Math.max(need, G.a.length * 2)); big.set(G.a.subarray(0, G.n)); G.a = big; }
  var pts = G.a, n = G.n, buf = r.buf, pos = r.pos;
  var x = 0, y = 0, rings = 0, ring0 = -1;
  while (pos < end) {
    var c = buf[pos++], cmd = c & 0x7f;
    if (c & 0x80) { var sh = 7; do { c = buf[pos++]; cmd += (c & 0x7f) * Math.pow(2, sh); sh += 7; } while (c & 0x80); }
    var id = cmd & 7, count = cmd >>> 3;
    if (id === 7) {
      if (ring0 >= 0 && n - ring0 >= 2) { pts[n] = pts[ring0]; pts[n + 1] = pts[ring0 + 1]; n += 2; }
      continue;
    }
    for (var i = 0; i < count; i++) {
      c = buf[pos++]; var v = c & 0x7f;
      if (c & 0x80) { c = buf[pos++]; v |= (c & 0x7f) << 7; if (c & 0x80) { var s2 = 14; do { c = buf[pos++]; v += (c & 0x7f) * Math.pow(2, s2); s2 += 7; } while (c & 0x80); } }
      x += v & 1 ? -(v + 1) / 2 : v / 2;
      c = buf[pos++]; v = c & 0x7f;
      if (c & 0x80) { c = buf[pos++]; v |= (c & 0x7f) << 7; if (c & 0x80) { var s3 = 14; do { c = buf[pos++]; v += (c & 0x7f) * Math.pow(2, s3); s3 += 7; } while (c & 0x80); } }
      y += v & 1 ? -(v + 1) / 2 : v / 2;
      if (id === 1) { ring0 = n; b.at.push(ring0); rings++; }
      pts[n] = x; pts[n + 1] = y; n += 2;
    }
  }
  r.pos = pos; G.n = n;
  return rings;
}

// Decodes one feature onto the layer under construction `b`. A feature
// without geometry, or without b.need, adds nothing.
function readFeature(r, end, keys, values, b) {
  var type = 0, tags = null, geomStart = -1, geomEnd = -1;
  while (r.pos < end) {
    var key = r.varint(), field = key >> 3, wire = key & 7;
    if (field === 2) {
      var tend = r.varint() + r.pos;
      tags = [];
      while (r.pos < tend) tags.push(r.varint());
    } else if (field === 3) type = r.varint();
    else if (field === 4) {
      // Values may follow geometry, so remember where it is and decode last.
      geomEnd = r.varint() + r.pos; geomStart = r.pos; r.pos = geomEnd;
    } else r.skip(wire);
  }
  if (geomStart < 0) return;
  var want = b.want, got = null;
  if (tags) for (var t = 0; t + 1 < tags.length; t += 2) {
    var k = keys[tags[t]];
    if (want && !want[k]) continue;
    (got || (got = {}))[k] = values[tags[t + 1]];
  }
  if (b.need && (!got || got[b.need] == null)) return;
  if (b.keep && !b.keep(got || {})) return;
  var save = r.pos, at0 = b.at.n;
  r.pos = geomStart;
  var nr = readGeometry(r, geomEnd, b);
  r.pos = save;
  if (!nr) return;
  var idx = b.n++, pts = b.pts.a, at = b.at.a, end1 = b.pts.n, poly = type === 3;
  var x0 = 32767, y0 = 32767, x1 = -32768, y1 = -32768;
  for (var j = at0; j < at0 + nr; j++) {
    var s = at[j], e = j + 1 < at0 + nr ? at[j + 1] : end1, area = 0;
    var rx0 = 32767, ry0 = 32767, rx1 = -32768, ry1 = -32768;
    for (var q = s; q < e; q += 2) {
      var px = pts[q], py = pts[q + 1];
      if (px < rx0) rx0 = px;
      if (px > rx1) rx1 = px;
      if (py < ry0) ry0 = py;
      if (py > ry1) ry1 = py;
      if (poly && q + 3 < e) area += px * pts[q + 3] - pts[q + 2] * py;
    }
    if (rx0 < x0) x0 = rx0;
    if (rx1 > x1) x1 = rx1;
    if (ry0 < y0) y0 = ry0;
    if (ry1 > y1) y1 = ry1;
    // Each ring's box too (polygons): a renderer draws a ring a few px
    // across as a rect, or skips it, without walking its points.
    if (poly) { var rb = b.rbox; rb.push(rx0); rb.push(ry0); rb.push(rx1); rb.push(ry1); b.rboxes = true; }
    else { var rz = b.rbox; rz.push(0); rz.push(0); rz.push(-1); rz.push(-1); }
    // Polygon rings with negative area are holes (MVT 2.1 winding order).
    b.hole.push(poly && !(area > 0) ? 1 : 0);
    if (poly && !(area > 0)) b.holes = true;
  }
  b.type.push(type);
  b.box.push(x0); b.box.push(y0); b.box.push(x1); b.box.push(y1);
  b.rings.push(b.at.n);
  var props = b.props;
  if (b.want) {
    // Picked keys: a few dense columns, undefined where a feature lacks one.
    for (var pk in props) props[pk].push(got && got[pk] !== undefined ? got[pk] : undefined);
  } else if (got) {
    // Every key (a POI has ~80 name:xx): sparse columns, set where present.
    for (var gk in got) (props[gk] || (props[gk] = []))[idx] = got[gk];
  }
}

function newLayer(spec) {
  var b = { n: 0, type: new Grow(Uint8Array, 64), box: new Grow(Int16Array, 256),
            rings: new Grow(Uint32Array, 64), at: new Grow(Uint32Array, 64),
            hole: new Grow(Uint8Array, 64), holes: false, rbox: new Grow(Int16Array, 256), rboxes: false,
            pts: new Grow(Int16Array, 1024), props: {}, want: null, need: null, keep: null };
  b.rings.push(0);
  if (spec && typeof spec === 'object') {
    if (spec.props) {
      b.want = {};
      for (var i = 0; i < spec.props.length; i++) { b.want[spec.props[i]] = 1; b.props[spec.props[i]] = []; }
    }
    b.need = spec.need || null;
    b.keep = typeof spec.keep === 'function' ? spec.keep : null;
  }
  return b;
}

function finishLayer(l, b) {
  b.at.push(b.pts.n);
  return { name: l.name, extent: l.extent, n: b.n, type: b.type.done(), box: b.box.done(),
           rings: b.rings.done(), at: b.at.done(), hole: b.holes ? b.hole.done() : null,
           rbox: b.rboxes ? b.rbox.done() : null,
           pts: b.pts.done(), props: b.props };
}

function ring(l, j) { return l.pts.subarray(l.at[j], l.at[j + 1]); }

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
    if ((++n & 31) === 0 && Date.now() >= until) { l.pos = r.pos; return null; }
  }
  return true;
}

// A downtown tile takes 100ms+ to decode in QuickJS on a phone, longer than
// a widget may hold the JS thread while a finger is moving the map. A decoder
// works in slices: step(until) decodes until Date.now() passes `until` (an
// epoch ms; Infinity = all of it) and returns the tile once it is done, null
// before that. Each slice is at least one feature.
function decoder(bytes, only) {
  var r = new Reader(bytes), tile = {}, ranges = null, li = 0, layer = null, b = null, fi = 0;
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
        b = newLayer(only && only[layer.name]);
        fi = 0;
      }
      while (fi < layer.spans.length) {
        r.pos = layer.spans[fi];
        var flen = layer.spans[fi + 1] - layer.spans[fi];
        readFeature(r, layer.spans[fi + 1], layer.keys, layer.values, b);
        fi += 2;
        // Weighed by size: 32 small features, or one big one (a z14 tile's
        // buildings come as a few multipolygons of 10-40 KB each).
        n += 1 + (flen >> 6);
        if (n >= 32) { n = 0; if (Date.now() >= until) return null; }
      }
      if (b.n) tile[layer.name] = finishLayer(layer, b);
      layer = null; b = null; li += 2;
    }
    return tile;
  } };
}

function decode(bytes, only) {
  return decoder(bytes, only).step(Infinity);
}

module.exports = { decode: decode, decoder: decoder, ring: ring };
