var BAYER8 = [
   0,32, 8,40, 2,34,10,42,
  48,16,56,24,50,18,58,26,
  12,44, 4,36,14,46, 6,38,
  60,28,52,20,62,30,54,22,
   3,35,11,43, 1,33, 9,41,
  51,19,59,27,49,17,57,25,
  15,47, 7,39,13,45, 5,37,
  63,31,55,23,61,29,53,21
];
var PHOTO_DIRS = ['/sdcard/DCIM/Camera', '/sdcard/Pictures', '/sdcard/Download', VIBE_DATA + '/photos'];
var _photos = null;
var _pixelPath = null;
var _pixelImage = null;

module.exports = {
  name: 'app.dither_demo',

  init: function(env) {
    initState(env, { index: 0 });
    scanPhotos(env);
  },

  render: function(ctx, env) {
    if (handleBack(env)) return;
    if (!_photos) scanPhotos(env);
    var s = env.state;
    var photos = _photos || [];
    if (s.index == null) s.index = 0;
    if (photos.length) {
      if (s.index < 0) s.index = 0;
      if (s.index >= photos.length) s.index = photos.length - 1;
      var sw = env.input.swipe;
      if (sw && sw.active) {
        if (sw.dir === 'left') s.index = Math.min(s.index + 1, photos.length - 1);
        if (sw.dir === 'right') s.index = Math.max(s.index - 1, 0);
      }
      if (env.input.key === 'ArrowRight') s.index = Math.min(s.index + 1, photos.length - 1);
      if (env.input.key === 'ArrowLeft') s.index = Math.max(s.index - 1, 0);
    }

    if (env.cacheShared) env.cacheShared('_modalHdr', {
      title: 'Gray Dither Demo',
      subtitle: photos.length ? ((s.index + 1) + ' / ' + photos.length + ' photos') : 'JS preview'
    });

    var W = env.w, H = env.h;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = isEmbedded(env) ? PAD : drawHeader(ctx, env, 'Gray Dither Demo');
    y += GAP;
    ctx.setFont(FONT.small);
    centerText(ctx, photos.length ? 'Swipe real photos; all modes use JS pixels' : 'No photos found; showing JS simulated modes', y, W);
    y += FONT.small + GAP;

    var gap = GAP;
    var panelW = Math.floor((W - PAD * 2 - gap) / 2);
    var labelH = FONT.small + 8;
    var rows = 4;
    var panelH = Math.floor((H - y - PAD - gap * (rows - 1)) / rows);
    var imgH = panelH - labelH;
    var cur = photos.length ? photos[s.index] : null;
    var pixels = cur ? loadPhotoPixels(env, cur.path) : null;
    var modes = pixels ? [
      { label: '256 gray', mode: 'gray256' },
      { label: '16 gray Bayer', mode: 'bayer16' },
      { label: '8 gray', mode: 'gray8' },
      { label: '4 gray', mode: 'gray4' },
      { label: '8 gray Bayer', mode: 'bayer8' },
      { label: '4 gray Bayer', mode: 'bayer4' },
      { label: '1-bit Bayer', mode: 'bayer1' }
    ] : [
      { label: '256 gray sim', mode: 'gray256' },
      { label: '16 gray Bayer sim', mode: 'bayer16' },
      { label: '8 gray sim', mode: 'gray8' },
      { label: '4 gray sim', mode: 'gray4' },
      { label: '8 gray Bayer sim', mode: 'bayer8' },
      { label: '4 gray Bayer sim', mode: 'bayer4' },
      { label: '1-bit Bayer sim', mode: 'bayer1' }
    ];

    for (var i = 0; i < modes.length; i++) {
      var col = i % 2;
      var row = Math.floor(i / 2);
      var x = PAD + col * (panelW + gap);
      var py = y + row * (panelH + gap);
      drawPanel(ctx, modes[i].label, modes[i].mode, x, py, panelW, imgH, labelH, pixels);
    }
  },

  destroy: function(env) {}
};

function scanPhotos(env) {
  _photos = [];
  for (var d = 0; d < PHOTO_DIRS.length; d++) {
    var dir = PHOTO_DIRS[d];
    var entries = env.fs.readDirStat(dir);
    if (!entries) continue;
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i];
      if (e.isDir || !isImageFile(e.name)) continue;
      _photos.push({ name: e.name, path: dir + '/' + e.name, modified: e.mtime || 0 });
    }
  }
  _photos.sort(function(a, b) { return b.modified - a.modified; });
}

function isImageFile(name) {
  var n = (name || '').toLowerCase();
  return n.indexOf('.jpg') >= 0 || n.indexOf('.jpeg') >= 0 || n.indexOf('.png') >= 0 || n.indexOf('.bmp') >= 0;
}

function loadPhotoPixels(env, path) {
  if (_pixelPath === path && _pixelImage) return _pixelImage;
  _pixelPath = path;
  _pixelImage = null;
  if (!env.imageLuma) return null;
  var px = env.imageLuma(path);
  if (!px || !px.data || !px.width || !px.height) return null;
  _pixelImage = px;
  return _pixelImage;
}

function drawPanel(ctx, label, mode, x, y, w, h, labelH, pixels) {
  ctx.setColor('#000000');
  ctx.setLineWidth(RULE);
  ctx.strokeRect(x, y, w, h);

  var cellsX = Math.max(1, w - 2);
  var cellsY = Math.max(1, h - 2);

  ctx.clip(x + 1, y + 1, w - 2, h - 2);
  for (var gy = 0; gy < cellsY; gy++) {
    for (var gx = 0; gx < cellsX; gx++) {
      var v = pixels ? samplePixels(pixels, gx / (cellsX - 1), gy / (cellsY - 1)) : samplePhoto(gx / (cellsX - 1), gy / (cellsY - 1));
      v = applyMode(v, gx, gy, mode);
      ctx.setColor(grayHex(v));
      ctx.fillRect(x + 1 + gx, y + 1 + gy, 1, 1);
    }
  }
  ctx.unclip();

  ctx.setColor('#000000');
  ctx.setFont(FONT.small);
  drawPanelLabel(ctx, label, x, y, w, h, labelH);
}

function samplePixels(pixels, nx, ny) {
  var sx = Math.max(0, Math.min(pixels.width - 1, Math.floor(nx * pixels.width)));
  var sy = Math.max(0, Math.min(pixels.height - 1, Math.floor(ny * pixels.height)));
  return pixels.data[sy * pixels.width + sx] || 0;
}

function drawPanelLabel(ctx, label, x, y, w, h, labelH) {
  ctx.setColor('#000000');
  ctx.setFont(FONT.small);
  var tm = ctx.measureText(label);
  ctx.fillText(label, x + Math.floor((w - tm.width) / 2), y + h + Math.floor((labelH - FONT.small) / 2));
}

function samplePhoto(nx, ny) {
  var grad = nx * 180 + (1 - ny) * 70;
  var vignette = Math.sqrt(Math.pow(nx - 0.5, 2) + Math.pow(ny - 0.48, 2)) * 135;
  var face = 70 * blob(nx, ny, 0.47, 0.42, 0.22, 0.25);
  var shadow = -55 * blob(nx, ny, 0.62, 0.54, 0.16, 0.22);
  var highlight = 48 * blob(nx, ny, 0.34, 0.31, 0.09, 0.08);
  var stripe = ((Math.sin((nx * 5.7 + ny * 2.3) * Math.PI) + 1) * 0.5) * 18;
  return clampByte(grad - vignette + face + shadow + highlight + stripe);
}

function blob(nx, ny, cx, cy, sx, sy) {
  var dx = (nx - cx) / sx;
  var dy = (ny - cy) / sy;
  return Math.max(0, 1 - dx * dx - dy * dy);
}

function applyMode(v, x, y, mode) {
  if (mode === 'gray8') return quant(v, 8);
  if (mode === 'gray4') return quant(v, 4);
  if (mode === 'bayer16') return orderedGray(v, x, y, 16);
  if (mode === 'bayer8') return orderedGray(v, x, y, 8);
  if (mode === 'bayer4') return orderedGray(v, x, y, 4);
  if (mode === 'bayer1') {
    var t = BAYER8[(y & 7) * 8 + (x & 7)] * 4 + 2;
    return v > t ? 255 : 0;
  }
  return v;
}

function orderedGray(v, x, y, levels) {
  var scaled = (v / 255) * (levels - 1);
  var base = Math.floor(scaled);
  var frac = scaled - base;
  var threshold = (BAYER8[(y & 7) * 8 + (x & 7)] + 0.5) / 64;
  var q = base + (frac > threshold ? 1 : 0);
  if (q >= levels) q = levels - 1;
  return clampByte(q * 255 / (levels - 1));
}

function quant(v, levels) {
  var step = 255 / (levels - 1);
  return clampByte(Math.round(v / step) * step);
}

function clampByte(v) {
  v = Math.round(v);
  if (v < 0) return 0;
  if (v > 255) return 255;
  return v;
}

function grayHex(v) {
  v = clampByte(v);
  var h = v.toString(16);
  if (h.length < 2) h = '0' + h;
  return '#' + h + h + h;
}
