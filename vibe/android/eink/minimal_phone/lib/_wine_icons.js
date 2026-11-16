// A program's desktop icon, from the executable itself: the web desktop's
// lib/resources-icon.js extractIconRgba (wine-assembly), ported for the apps
// its lib/app-icon-manifest.json lists as "runtime" (no pre-extracted PNG:
// DX-Ball, Blobby Volley). Same rules: the FIRST RT_GROUP_ICON (14) of a PE
// (.rsrc tree) or a 16-bit NE (flat resource table), within it the entry
// that is 32 px wide (else the nearest size up to 48, then the biggest
// below 256), deeper colour winning a tie; its RT_ICON (3) is a
// BITMAPINFOHEADER DIB with the AND mask appended (lib/dib.js parseDIB for
// the colour rows, 1/4/8/16/24/32 bit).
//
//   extract(bytes)  -> {width, height, data: Uint8Array RGBA, format} | null
//   pack(img, ver)  -> Uint8Array: the cache file (wine/icons/<id>.icon)
//   unpack(b, ver)  -> image | false (known: no icon) | null (stale/absent)
//   shadowed(img)   -> the icon with the web's .icon-img img filter baked
//                      in, 36/32 of its size (see below)

function u16(b, o) { return b[o] | (b[o + 1] << 8); }
function u32(b, o) { return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0; }
function i32(b, o) { return b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24); }
function slice(b, off, len) { return off >= 0 && len > 0 && off + len <= b.length ? b.subarray(off, off + len) : null; }

// The NE resource table: an alignment shift, then TYPEINFO records (type,
// count, reserved) of 12-byte NAMEINFO entries until a zero type. Integer
// ids carry 0x8000.
function neReader(b, ne) {
  if (ne + 0x28 > b.length || u16(b, ne) !== 0x454E) return null;
  var rel = u16(b, ne + 0x24);
  if (rel === u16(b, ne + 0x26)) return { group: null, icon: function () { return null; } };
  var t = ne + rel, shift = u16(b, t), list = [], p = t + 2;
  if (shift > 16) return null;
  for (var guard = 0; guard < 256 && p + 8 <= b.length; guard++) {
    var type = u16(b, p), n = u16(b, p + 2);
    if (!type) break;
    p += 8;
    for (var i = 0; i < n && p + 12 <= b.length; i++, p += 12)
      list.push({ type: type, id: u16(b, p + 6), off: u16(b, p) << shift, len: u16(b, p + 2) << shift });
  }
  function find(type, id) {
    for (var i = 0; i < list.length; i++)
      if (list[i].type === (0x8000 | type) && (id == null || (list[i].id & 0x7FFF) === (id & 0x7FFF))) return slice(b, list[i].off, list[i].len);
    return null;
  }
  return { group: find(14, null), icon: function (id) { return find(3, id); } };
}

// The PE .rsrc tree: type -> name/id -> language -> data entry (RVA, size).
function peReader(b, pe) {
  if (pe + 24 > b.length) return null;
  var nsec = u16(b, pe + 6), sec = pe + 24 + u16(b, pe + 20), rva = 0, base = 0;
  for (var i = 0; i < nsec && sec + 40 <= b.length; i++, sec += 40) {
    var name = '';
    for (var j = 0; j < 8 && b[sec + j]; j++) name += String.fromCharCode(b[sec + j]);
    if (name === '.rsrc') { rva = u32(b, sec + 12); base = u32(b, sec + 20); break; }
  }
  if (!rva) return { group: null, icon: function () { return null; } };
  // An entry's data: down the first entry of every subdirectory to a leaf.
  function leaf(entry) {
    if (entry + 8 > b.length) return null;
    var d = u32(b, entry + 4);
    for (var g = 0; g < 8 && (d & 0x80000000); g++) {
      var sub = base + (d & 0x7FFFFFFF);
      if (sub + 24 > b.length || !(u16(b, sub + 12) + u16(b, sub + 14))) return null;
      d = u32(b, sub + 20);
    }
    if ((d & 0x80000000) || base + d + 16 > b.length) return null;
    return slice(b, u32(b, base + d) - rva + base, u32(b, base + d + 4));
  }
  // The integer-id entries of a directory (named ones come first).
  function idEntry(dir, id) {
    if (dir + 16 > b.length) return -1;
    var named = u16(b, dir + 12), ids = u16(b, dir + 14);
    for (var i = named; i < named + ids; i++) {
      var e = dir + 16 + i * 8;
      if (e + 8 <= b.length && u32(b, e) === id) return e;
    }
    return -1;
  }
  function typeDir(type) {
    var e = idEntry(base, type);
    if (e < 0) return -1;
    var d = u32(b, e + 4);
    return (d & 0x80000000) ? base + (d & 0x7FFFFFFF) : -1;
  }
  var groups = typeDir(14), group = null;
  if (groups >= 0 && u16(b, groups + 12) + u16(b, groups + 14)) group = leaf(groups + 16);
  return {
    group: group,
    icon: function (id) {
      var d = typeDir(3), e = d >= 0 ? idEntry(d, id) : -1;
      return e >= 0 ? leaf(e) : null;
    },
  };
}

// The colour rows of a DIB (bottom-up unless the height is negative).
function decodeDib(b, w, h, bpp) {
  var hdr = u32(b, 0), clr = hdr >= 40 ? u32(b, 32) : 0, comp = hdr >= 40 ? u32(b, 16) : 0;
  var ncol = bpp <= 8 ? (clr || (1 << bpp)) : 0, palOff = hdr, pixOff, i;
  var masks = null;
  if (bpp === 16) {
    masks = comp === 3 ? [u32(b, 40), u32(b, 44), u32(b, 48)] : [0x7C00, 0x03E0, 0x001F];
    if (comp === 3 && hdr === 40) palOff += 12;
  } else if (comp !== 0) return null;   // RLE: never seen in an icon
  pixOff = palOff + ncol * 4;
  var row = Math.ceil(w * bpp / 32) * 4, ah = Math.abs(h), up = h > 0;
  if (pixOff + row * ah > b.length) return null;
  var px = new Uint8Array(w * ah * 4), pal = [];
  for (i = 0; i < ncol; i++) pal.push(b[palOff + i * 4 + 2], b[palOff + i * 4 + 1], b[palOff + i * 4]);
  var sh = masks && masks.map(function (m) { var s = 0; while (m && !((m >>> s) & 1)) s++; return [m, s, (m >>> s) || 1]; });
  for (var y = 0; y < ah; y++) {
    var src = pixOff + (up ? ah - 1 - y : y) * row, dst = y * w * 4;
    for (var x = 0; x < w; x++, dst += 4) {
      var r, g, bl, a = 255, k;
      if (bpp <= 8) {
        k = bpp === 8 ? b[src + x] : bpp === 4 ? (b[src + (x >> 1)] >> ((x & 1) ? 0 : 4)) & 15
          : (b[src + (x >> 3)] >> (7 - (x & 7))) & 1;
        r = pal[k * 3]; g = pal[k * 3 + 1]; bl = pal[k * 3 + 2];
      } else if (bpp === 16) {
        var v = u16(b, src + x * 2);
        r = Math.round(((v & sh[0][0]) >>> sh[0][1]) * 255 / sh[0][2]);
        g = Math.round(((v & sh[1][0]) >>> sh[1][1]) * 255 / sh[1][2]);
        bl = Math.round(((v & sh[2][0]) >>> sh[2][1]) * 255 / sh[2][2]);
      } else if (bpp === 24) {
        k = src + x * 3; bl = b[k]; g = b[k + 1]; r = b[k + 2];
      } else if (bpp === 32) {
        k = src + x * 4; bl = b[k]; g = b[k + 1]; r = b[k + 2]; a = b[k + 3];
      } else return null;
      px[dst] = r | 0; px[dst + 1] = g | 0; px[dst + 2] = bl | 0; px[dst + 3] = a;
    }
  }
  return { px: px, ncol: ncol };
}

// One RT_ICON image to RGBA: the DIB's stored height covers the colour rows
// and the AND mask below them. A 32-bit icon keeps its own alpha unless it
// is all zero; otherwise the mask's set bits are transparent.
function iconImage(b) {
  if (!b || b.length < 40) return null;
  var hdr = u32(b, 0);
  if (hdr < 40) return null;
  var w = i32(b, 4), sh = i32(b, 8), h = Math.abs(sh) >> 1, bpp = u16(b, 14);
  if (w <= 0 || h <= 0 || w > 256 || h > 256) return null;
  var d = decodeDib(b, w, sh < 0 ? -h : h, bpp);
  if (!d) return null;
  var px = d.px;
  var maskRow = Math.ceil(w / 32) * 4;
  var maskOff = hdr + (bpp <= 8 ? (1 << bpp) * 4 : 0) + Math.ceil(w * bpp / 32) * 4 * h;
  var haveMask = maskOff + maskRow * h <= b.length, x, y, i;
  if (bpp === 32) {
    var any = false;
    for (i = 3; i < px.length; i += 4) if (px[i]) { any = true; break; }
    if (any || !haveMask) haveMask = false;
    else for (i = 3; i < px.length; i += 4) px[i] = 255;
  }
  if (haveMask) for (y = 0; y < h; y++) for (x = 0; x < w; x++) {
    if ((b[maskOff + (h - 1 - y) * maskRow + (x >> 3)] >> (7 - (x & 7))) & 1) px[(y * w + x) * 4 + 3] = 0;
  }
  return { width: w, height: h, data: px, format: 'rgba' };
}

function extract(bytes) {
  var b = bytes;
  if (!b || b.length < 64 || b[0] !== 0x4D || b[1] !== 0x5A) return null;
  var hdr = u32(b, 0x3C);
  if (hdr + 4 > b.length) return null;
  var r = u32(b, hdr) === 0x00004550 ? peReader(b, hdr) : neReader(b, hdr);
  var grp = r && r.group;
  if (!grp || grp.length < 6) return null;
  // GRPICONDIR: 14-byte entries (width, height, colours, -, planes, bpp,
  // bytes, id). The web's desktop score: 32 px first, then depth.
  var n = u16(grp, 4), best = -1, bestScore = -1;
  for (var i = 0; i < n && 6 + i * 14 + 14 <= grp.length; i++) {
    var o = 6 + i * 14, w = grp[o] || 256;
    var score = (w === 32 ? 1000 : (w <= 48 ? w : 256 - w)) * 100 + u16(grp, o + 6);
    if (score > bestScore) { bestScore = score; best = o; }
  }
  return best < 0 ? null : iconImage(r.icon(u16(grp, best + 12)));
}

// Cache file: "WICO", u16 catalog version, u16 width, u16 height, u16 0,
// then width*height RGBA. 0x0 means the executable has no icon.
function pack(img, ver) {
  var w = img ? img.width : 0, h = img ? img.height : 0;
  var out = new Uint8Array(12 + w * h * 4);
  out.set([0x57, 0x49, 0x43, 0x4F, ver & 255, ver >> 8 & 255, w & 255, w >> 8, h & 255, h >> 8, 0, 0]);
  if (img) out.set(img.data, 12);
  return out;
}
function unpack(b, ver) {
  if (!b || b.length < 12 || b[0] !== 0x57 || b[1] !== 0x49 || b[2] !== 0x43 || b[3] !== 0x4F) return null;
  if (u16(b, 4) !== (ver & 0xFFFF)) return null;
  var w = u16(b, 6), h = u16(b, 8);
  if (!w || !h) return false;
  if (b.length !== 12 + w * h * 4) return null;
  return { width: w, height: h, data: b.subarray(12), format: 'rgba' };
}

// index.html `.desktop-icon .icon-img img { filter: drop-shadow(0 0 1px
// rgba(0,0,0,.7)) drop-shadow(1px 1px 0 rgba(0,0,0,.85)) }`: a faint halo,
// then a hard 1 px drop of icon+halo. The web shows every icon at 32 CSS px,
// so a CSS px is k = width/32 icon pixels (2 for Blobby's 64x64, which an
// iPad shows at its full resolution). Baked once per icon into a
// (32+4)k square whose icon sits at (2k, 2k), so the desktop is one
// nearest-neighbour drawImage per icon. The 1 px blur is a 3x3 binomial
// sampled k pixels apart.
function shadowed(img) {
  var k = Math.max(1, Math.round(img.width / 32)), N = 32 * k, B = 2 * k, S = N + 2 * B;
  var src = new Float32Array(S * S), col = new Uint8Array(S * S * 4), x, y, i;
  for (y = 0; y < N; y++) for (x = 0; x < N; x++) {
    var sx = Math.floor(x * img.width / N), sy = Math.floor(y * img.height / N);
    var si = (sy * img.width + sx) * 4, di = ((y + B) * S + x + B) * 4;
    col[di] = img.data[si]; col[di + 1] = img.data[si + 1]; col[di + 2] = img.data[si + 2]; col[di + 3] = img.data[si + 3];
    src[(y + B) * S + x + B] = img.data[si + 3] / 255;
  }
  var K = [1, 2, 1], a1 = new Float32Array(S * S);
  for (y = 0; y < S; y++) for (x = 0; x < S; x++) {
    var halo = 0;
    for (var dy = -1; dy <= 1; dy++) for (var dx = -1; dx <= 1; dx++) {
      var yy = y + dy * k, xx = x + dx * k;
      if (yy >= 0 && xx >= 0 && yy < S && xx < S) halo += src[yy * S + xx] * K[dx + 1] * K[dy + 1];
    }
    halo = halo / 16 * 0.7;
    var a = src[y * S + x];
    a1[y * S + x] = a + halo * (1 - a);
  }
  var out = new Uint8Array(S * S * 4);
  for (y = 0; y < S; y++) for (x = 0; x < S; x++) {
    i = y * S + x;
    var aI = src[i];                                          // the icon; the halo is black
    var aD = (x >= k && y >= k ? a1[i - k * S - k] : 0) * 0.85;   // the drop, under both
    var aT = a1[i] + aD * (1 - a1[i]);
    if (aT <= 0) continue;
    // black under the icon colour: only the icon's own share keeps its rgb
    var f = aI / aT;
    out[i * 4] = Math.round(col[i * 4] * f);
    out[i * 4 + 1] = Math.round(col[i * 4 + 1] * f);
    out[i * 4 + 2] = Math.round(col[i * 4 + 2] * f);
    out[i * 4 + 3] = Math.round(aT * 255);
  }
  return { width: S, height: S, data: out, format: 'rgba', inset: B, k: k };
}

module.exports = { extract: extract, iconImage: iconImage, pack: pack, unpack: unpack, shadowed: shadowed };
