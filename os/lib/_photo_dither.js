var photo = require('_photo_orientation');
var channels = { red: 0, green: 1, blue: 2 };

var hatchColors;

function previewHatch(luma, width, height, chroma, output) {
  if (!hatchColors) {
    hatchColors = new Uint16Array(64 * 64);
    for (var u = 0; u < 64; u++) {
      for (var v = 0; v < 64; v++) {
        // Rec.601 YCbCr. Adding Y to each channel cannot change their order.
        var cb = u * 4 - 128, cr = v * 4 - 128;
        var r = 1.402 * cr, g = -0.344 * cb - 0.714 * cr, b = 1.772 * cb;
        var high = Math.max(r, g, b), low = Math.min(r, g, b);
        var direction = high === r ? 0 : high === g ? 1 : 2;
        var strength = Math.round(Math.min(95, Math.max(0, high - low - 20) * 0.75));
        hatchColors[u * 64 + v] = (direction << 8) | strength;
      }
    }
  }
  var up = chroma.u, vp = chroma.v;
  for (var y = 0; y < height; y++) {
    var sensorX = (chroma.front ? height - 1 - y : y) >> 1;
    var uCol = sensorX * up.pixelStride, vCol = sensorX * vp.pixelStride;
    for (var x = 0; x < width; x++) {
      // Inverse of Camera2's luma rotation, then sample the 4:2:0 planes.
      var sensorY = (width - 1 - x) >> 1;
      var uIndex = sensorY * up.rowStride + uCol, vIndex = sensorY * vp.rowStride + vCol;
      var color = hatchColors[((up.data[uIndex] >> 2) << 6) | (vp.data[vIndex] >> 2)];
      var direction = color >> 8, strength = color & 255;
      var phase = direction === 0 ? x + y : direction === 1 ? x - y : x;
      var i = y * width + x;
      var value = luma[i] + ((phase & 7) < 2 ? -strength : (strength / 3) | 0);
      output[i] = value < 0 ? 0 : value > 255 ? 255 : value;
    }
  }
}

function floydSteinberg(gray, w, h, levels) {
  var errors = new Float32Array(w + 2), next = new Float32Array(w + 2);
  var steps = levels - 1;
  for (var y = 0; y < h; y++) {
    for (var x = 0; x < w; x++) {
      var i = y * w + x;
      var value = Math.max(0, Math.min(255, gray[i] + errors[x + 1]));
      var quantized = Math.round(Math.round(value * steps / 255) * 255 / steps);
      gray[i] = quantized;
      var error = (value - quantized) / 16;
      errors[x + 2] += error * 7;
      next[x] += error * 3;
      next[x + 1] += error * 5;
      next[x + 2] += error;
    }
    var previous = errors;
    errors = next;
    next = previous;
    next.fill(0);
  }
}

function draw(ctx, env, path, x, y, w, h, mode, bounds, levels) {
  var tag = photo.orientation(env, path);
  var plain = mode === 'bayer' || mode === 'atkinson' || mode === 'none';
  if (plain && tag === 1) {
    env.image(path, x, y, w, h, { dither: mode, levels: 8 });
    return;
  }
  var img = env.imagePixels && ctx.blitLuma && env.imagePixels(path, { format: plain && mode !== 'none' ? 'luma' : 'rgba' });
  if (!img) {
    env.image(path, x, y, w, h, { dither: 'bayer', levels: 8 });
    return;
  }
  // Use the fitted image rect, then process only the part that will be visible.
  var src = photo.layout(img.width, img.height, tag);
  var fit = Math.min(w / src.width, h / src.height);
  var dw = Math.max(1, Math.floor(src.width * fit)), dh = Math.max(1, Math.floor(src.height * fit));
  x += Math.floor((w - dw) / 2);
  y += Math.floor((h - dh) / 2);
  var left = Math.max(x, bounds.x), top = Math.max(y, bounds.y);
  var vw = Math.min(x + dw, bounds.x + bounds.w) - left;
  var vh = Math.min(y + dh, bounds.y + bounds.h) - top;
  if (vw <= 0 || vh <= 0) return;
  // Bound the work on high-DPI screens. The raster scales the result to fit.
  var scale = Math.min(1, Math.sqrt(600000 / (vw * vh)));
  var sw = Math.max(1, Math.floor(vw * scale)), sh = Math.max(1, Math.floor(vh * scale));
  // Sample in display order so zoom, clipping and dither patterns stay upright.
  var columns = new Int32Array(sw);
  for (var c = 0; c < sw; c++)
    columns[c] = Math.floor((left - x + c * vw / sw) * src.width / dw) * src.dx;
  var color = mode === 'none' && ctx.drawImage;
  var pixels = color ? new Uint32Array(img.data.buffer, img.data.byteOffset, img.width * img.height) : img.data;
  var output = color ? new Uint32Array(sw * sh) : new Uint8Array(sw * sh);
  var rgba = img.data;
  var channel = channels[mode];
  var bold = mode === 'hatch-bold';
  var hatchSpacing = bold ? 10 : 8, lineWidth = bold ? 3 : 2;
  var phaseShift = Math.ceil(sh / hatchSpacing) * hatchSpacing;
  var fillStrength = lineWidth / (hatchSpacing - lineWidth);
  var lastU = mode === 'edges' ? new Int16Array(sw) : null;
  var lastV = mode === 'edges' ? new Int16Array(sw) : null;
  for (var row = 0; row < sh; row++) {
    var sy = Math.floor((top - y + row * vh / sh) * src.height / dh);
    var start = src.origin + sy * src.dy;
    var prevU = 0, prevV = 0;
    for (var col = 0; col < sw; col++) {
      var index = start + columns[col];
      if (plain && (color || mode !== 'none')) {
        output[row * sw + col] = pixels[index];
        continue;
      }
      var p = index * 4;
      var r = rgba[p], g = rgba[p + 1], b = rgba[p + 2], a = rgba[p + 3] / 255;
      var value = (77 * r + 150 * g + 29 * b) / 256;
      if (plain) {
        // Grayscale fallback for hosts without drawImage.
      } else if (channel !== undefined) {
        value = 0.35 * value + 0.65 * rgba[p + channel];
      } else if (mode === 'contrast') {
        value += 0.32 * (r - g) + 0.24 * (b - g);
      } else if (mode === 'edges') {
        var u = Math.round((r - g) * a), v = Math.round((b - g) * a);
        var horizontal = col ? Math.abs(u - prevU) + Math.abs(v - prevV) : 0;
        var vertical = row ? Math.abs(u - lastU[col]) + Math.abs(v - lastV[col]) : 0;
        value -= Math.min(100, Math.max(0, Math.max(horizontal, vertical) - 24) * 0.65);
        prevU = lastU[col] = u;
        prevV = lastV[col] = v;
      } else {
        var high = Math.max(r, g, b), chroma = high - Math.min(r, g, b);
        // Warm, green and blue regions get opposing diagonals or vertical lines.
        // Anchor the pattern to output pixels so it stays visible at thumbnail size.
        var phase = high === r ? col + row : high === g ? col - row : col;
        var strength = Math.min(bold ? 140 : 95, Math.max(0, chroma - 20) * (bold ? 1 : 0.75));
        var offset = (phase + phaseShift) % hatchSpacing;
        value += (offset < lineWidth ? -1 : fillStrength) * strength;
      }
      output[row * sw + col] = Math.max(0, Math.min(255, Math.round(value * a + 255 * (1 - a))));
    }
  }
  if (color) {
    ctx.drawImage({ width: sw, height: sh, data: new Uint8Array(output.buffer), format: 'rgba' }, left, top, vw, vh);
    return;
  }
  var finish = plain ? mode : mode === 'hatch-atkinson' ? 'atkinson' : 'bayer';
  if (mode === 'hatch-floyd') {
    floydSteinberg(output, sw, sh, levels);
    finish = 'none';
  }
  ctx.blitLuma(output, sw, sh, left, top, vw, vh, { dither: finish, levels: 8 });
}

module.exports = { info: photo.info, draw: draw, previewHatch: previewHatch };
