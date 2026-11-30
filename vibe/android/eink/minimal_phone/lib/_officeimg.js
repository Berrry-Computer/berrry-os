// _officeimg.js -- pictures for Office docs and decks (docs/office.md).
//
//   resolve(env, docPath, src) -> data-relative path env.image can draw, or null
//     src 'docx:word/media/x.png' / 'pptx:ppt/media/y.jpg': a part inside the
//       file at docPath, extracted once to office/.cache/<doc>-<mtime>/
//     anything else: a path relative to the doc's folder (or absolute)
//     null for formats the engine cannot decode (EMF, WMF, SVG, TIFF) and URLs
//   size(bytes) -> { w, h, ext, mime } from the PNG/JPEG/GIF/BMP header, or null
//   draw(ctx, env, path, x, y, w, h, label)   the picture fitted in the box
//     (dithered on e-ink), or a labelled frame when path is null

var OK = /\.(png|jpe?g|gif|bmp)$/i;
var memo = {};

function dirOf(p) { var i = p.lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i); }

function resolve(env, docPath, src) {
  if (!src || /^[a-z]+:\/\//i.test(src)) return null;
  var m = /^(docx|pptx):(.+)$/.exec(src);
  if (!m) {
    if (!OK.test(src)) return null;
    return src.charAt(0) === '/' ? src : (dirOf(docPath) ? dirOf(docPath) + '/' : '') + src.replace(/^\.\//, '');
  }
  var part = m[2];
  if (!OK.test(part)) return null;
  var st = env.fs.stat ? env.fs.stat(docPath) : null;
  var key = docPath + '|' + (st ? st.mtime : 0) + '|' + part;
  if (memo[key] !== undefined) return memo[key];
  var out = 'office/.cache/' + docPath.replace(/[^\w.-]+/g, '_') + '-' + (st ? Math.floor(st.mtime / 1000) : 0) + '/' + part.split('/').pop();
  if (!(env.fs.stat && env.fs.stat(out))) {
    var bytes = env.fs.readBytes(docPath), data = null;
    try { data = bytes ? require(m[1] === 'docx' ? '_docx' : '_pptx').part(bytes, part) : null; } catch (e) { data = null; }
    if (!data || env.fs.writeBytes(out, data) < 0) out = null;
  }
  memo[key] = out;
  return out;
}

function size(b) {
  if (!b || b.length < 26) return null;
  var be16 = function (i) { return (b[i] << 8) | b[i + 1]; }, le16 = function (i) { return b[i] | (b[i + 1] << 8); };
  var le32 = function (i) { return (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0; };
  if (b[0] === 0x89 && b[1] === 0x50) return { w: (b[16] << 24 | b[17] << 16 | b[18] << 8 | b[19]) >>> 0, h: (b[20] << 24 | b[21] << 16 | b[22] << 8 | b[23]) >>> 0, ext: 'png', mime: 'image/png' };
  if (b[0] === 0x47 && b[1] === 0x49) return { w: le16(6), h: le16(8), ext: 'gif', mime: 'image/gif' };
  if (b[0] === 0x42 && b[1] === 0x4D) return { w: le32(18), h: Math.abs(le32(22) | 0), ext: 'bmp', mime: 'image/bmp' };
  if (b[0] === 0xFF && b[1] === 0xD8) {
    var i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xFF) { i++; continue; }
      var mk = b[i + 1];
      if (mk >= 0xC0 && mk <= 0xCF && mk !== 0xC4 && mk !== 0xC8 && mk !== 0xCC) return { w: be16(i + 7), h: be16(i + 5), ext: 'jpeg', mime: 'image/jpeg' };
      i += 2 + be16(i + 2);
    }
  }
  return null;
}

function draw(ctx, env, path, x, y, w, h, label) {
  var ok = false;
  if (path && env.image) {
    var eink = env.screen && env.screen.eink;
    ok = env.image(path, x, y, w, h, eink ? { dither: 'atkinson' } : undefined);
  }
  if (ok) return true;
  ctx.setColor('#000000');
  ctx.setLineWidth(RULE); ctx.strokeRect(x, y, w, h); ctx.setLineWidth(1);
  ctx.setFont(FONT.small);
  ctx.fillText('Picture' + (label ? ': ' + label : '') + ' (not shown)', x + GAP, y + (h - FONT.small) / 2, w - GAP * 2);
  return false;
}

module.exports = { resolve: resolve, draw: draw, size: size };
