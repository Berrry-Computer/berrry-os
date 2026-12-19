// JPEG pixels are decoded in sensor order. Only read the header, never the
// compressed image or the embedded thumbnail's separate orientation.
function parse(bytes) {
  if (!bytes || bytes[0] !== 255 || bytes[1] !== 216) return 1;
  var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  for (var p = 2; p + 4 <= bytes.length && bytes[p] === 255;) {
    var marker = bytes[p + 1], size = view.getUint16(p + 2);
    if (marker === 218 || marker === 217 || size < 2) break;
    var end = p + 2 + size;
    if (marker === 225 && size >= 16 && p + 18 <= bytes.length &&
        view.getUint32(p + 4) === 0x45786966 && !view.getUint16(p + 8)) {
      var base = p + 10, order = view.getUint16(base), le = order === 0x4949;
      if ((!le && order !== 0x4d4d) || view.getUint16(base + 2, le) !== 42) break;
      var dir = base + view.getUint32(base + 4, le);
      end = Math.min(end, bytes.length);
      if (dir < base + 8 || dir + 2 > end) break;
      var count = view.getUint16(dir, le);
      for (var i = dir + 2; count-- && i + 12 <= end; i += 12) {
        if (view.getUint16(i, le) !== 0x112 || view.getUint16(i + 2, le) !== 3 ||
            view.getUint32(i + 4, le) !== 1) continue;
        var value = view.getUint16(i + 8, le);
        return value >= 1 && value <= 8 ? value : 1;
      }
    }
    p = end;
  }
  return 1;
}

var cache = new Map();
function orientation(env, path) {
  if (!env.imagePixels || !env.fs || !env.fs.readBytes || !/\.jpe?g$/i.test(path)) return 1;
  if (cache.has(path)) return cache.get(path);
  var value = parse(env.fs.readBytes(path, 0, 65536));
  if (cache.size >= 512) cache.delete(cache.keys().next().value);
  cache.set(path, value);
  return value;
}

function info(env, path) {
  var raw = env.imageInfo(path);
  return raw && orientation(env, path) >= 5 ? { width: raw.height, height: raw.width } : raw;
}

// Source pixel index = origin + displayX * dx + displayY * dy.
function layout(w, h, tag) {
  var swap = tag >= 5;
  var flipX = tag === 2 || tag === 3 || tag === 7 || tag === 8;
  var flipY = tag === 3 || tag === 4 || tag === 6 || tag === 7;
  var horizontal = flipX ? -1 : 1, vertical = flipY ? -w : w;
  return { width: swap ? h : w, height: swap ? w : h,
    origin: (flipX ? w - 1 : 0) + (flipY ? (h - 1) * w : 0),
    dx: swap ? vertical : horizontal, dy: swap ? horizontal : vertical };
}

module.exports = { orientation: orientation, info: info, layout: layout };
