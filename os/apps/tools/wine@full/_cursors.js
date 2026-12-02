// _cursors.js -- the drawn touch cursor's pictures for app.wine: the web's
// lib/touch-cursor.js (wine-assembly). The guest's own cursor when it has
// one (a cursor it built with CreateIconIndirect, or an RT_GROUP_CURSOR of
// its exe: lib/_wine.js cursorImage()), else the pixel art for the system
// IDC_* shape the guest selected (host-window.js maps those to CSS
// keywords; touch-cursor.js draws each keyword as the art below).
//
//   draw(ctx, cur, x, y, u)  cur = guest.cursorImage(); (x, y) is the
//                            hotspot on screen, u screen px per cursor px
'use strict';

// '.' transparent, 'K' black, 'W' white; hot = the hotspot in art pixels.
var SHAPES = {
  'default': { hot: [0, 0], art: [
    'K...........', 'KK..........', 'KWK.........', 'KWWK........', 'KWWWK.......', 'KWWWWK......',
    'KWWWWWK.....', 'KWWWWWWK....', 'KWWWWWWWK...', 'KWWWWWWWWK..', 'KWWWWWKKKKK.', 'KWWKWWK.....',
    'KWK.KWWK....', 'KK..KWWK....', 'K....KWWK...', '.....KWWK...', '......KWK...', '......KKK...'] },
  'text': { hot: [3, 8], art: [
    'KK.KK', '..K..', '..K..', '..K..', '..K..', '..K..', '..K..', '..K..', '..K..', '..K..',
    '..K..', '..K..', '..K..', '..K..', '..K..', 'KK.KK'] },
  'wait': { hot: [6, 8], art: [
    'KKKKKKKKKKKKK', 'KWWWWWWWWWWWK', '.KWWWWWWWWWK.', '.KWKKKKKKKWK.', '..KWKKKKKWK..',
    '..KWWKKKWWK..', '...KWWKWWK...', '....KWWWK....', '....KWWWK....', '...KWWWWWK...',
    '..KWWKKKWWK..', '..KWKKKKKWK..', '.KWKKKKKKKWK.', '.KWWWWWWWWWK.', 'KWWWWWWWWWWWK',
    'KKKKKKKKKKKKK'] },
  'crosshair': { hot: [7, 7], art: [
    '.......K.......', '.......K.......', '.......K.......', '.......K.......', '.......K.......',
    '.......K.......', '...............', 'KKKKKK...KKKKKK', '...............', '.......K.......',
    '.......K.......', '.......K.......', '.......K.......', '.......K.......', '.......K.......'] },
  'pointer': { hot: [5, 0], art: [
    '.....KK.....', '....KWWK....', '....KWWK....', '....KWWK....', '....KWWK....', '....KWWKKK..',
    '....KWWKWWKK', '.KK.KWWKWWKWK', 'KWWKKWWKWWKWK', 'KWWWKWWWWWWWK', '.KWWWWWWWWWWK',
    '..KWWWWWWWWWK', '..KWWWWWWWWWK', '...KWWWWWWWK.', '....KWWWWWWK.', '....KWWWWWWK.'] },
  'move': { hot: [7, 7], art: [
    '.......K.......', '......KWK......', '.....KWWWK.....', '.......K.......', '...K...K...K...',
    '..KWK..K..KWK..', '.KWWWKKKKKWWWK.', 'KWK.KKKKKKK.KWK', '.KWWWKKKKKWWWK.', '..KWK..K..KWK..',
    '...K...K...K...', '.......K.......', '.....KWWWK.....', '......KWK......', '.......K.......'] },
  'ew-resize': { hot: [8, 4], art: [
    '...K.......K...', '..KWK.....KWK..', '.KWWKKKKKKKWWK.', 'KWWWWWWWWWWWWWK', '.KWWKKKKKKKWWK.',
    '..KWK.....KWK..', '...K.......K...'] },
  'ns-resize': { hot: [3, 8], art: [
    '...K...', '..KWK..', '.KWWWK.', 'KWKWKWK', '..KWK..', '..KWK..', '..KWK..', '..KWK..',
    '..KWK..', '..KWK..', 'KWKWKWK', '.KWWWK.', '..KWK..', '...K...'] },
  'nwse-resize': { hot: [6, 6], art: [
    'KKKKKK.....', 'KWWWWK.....', 'KWWWK......', 'KWKWWK.....', 'KK..KWK....', 'K....KWK...',
    '......KWK..', '.......KWKK', '....KWWKWWK', '.....KWWWWK', '.....KWWWWK', '.....KKKKKK'] },
  'nesw-resize': { hot: [6, 6], art: [
    '.....KKKKKK', '.....KWWWWK', '......KWWWK', '.....KWWKWK', '....KWK..KK', '...KWK....K',
    '..KWK......', 'KKWK.......', 'KWWKWWK....', 'KWWWWK.....', 'KWWWWK.....', 'KKKKKK.....'] },
  'not-allowed': { hot: [7, 7], art: [
    '....KKKKK....', '..KKWWWWWKK..', '.KWWWWWWWKKK.', '.KWWWWWKKKKK.', 'KWWWWKKKKKWWK',
    'KWWWKKKKWWWWK', 'KWWKKKKWWWWWK', 'KWKKKKWWWWWWK', 'KWKKKWWWWWWWK', 'KWKKWWWWWWWWK',
    '.KKWWWWWWWWK.', '..KKWWWWWKK..', '....KKKKK....'] },
  'help': { hot: [0, 0], art: [
    'K...........', 'KK..........', 'KWK.........', 'KWWK........', 'KWWWK.......', 'KWWWWK.KKK..',
    'KWWWWWKWWWK.', 'KWWWWWWKKWWK', 'KWWWWWWWKWWK', 'KWWWWWWWWKK.', 'KWWWWWKKKWK.', 'KWWKWWK.KWK.',
    'KWK.KWWK.K..', 'KK..KWWK.K..', 'K....KWWK...', '.....KWWK...'] },
};
// The busy arrow: the arrow with a small hourglass beside it (0.6 size).
SHAPES.progress = { hot: [0, 0], art: SHAPES['default'].art, badge: 'wait' };

// A hard shadow under the sprite, as the web's (rgba(0,0,0,.35), half a
// cursor pixel down-right): it reads over grey toolbars and black game art.
var SHADOW_A = 0.35;

function fillArt(ctx, art, x0, y0, u, only) {
  for (var r = 0; r < art.length; r++) {
    var row = art[r];
    for (var c = 0; c < row.length; c++) {
      var ch = row.charAt(c);
      if (ch === '.') continue;
      if (!only) ctx.setColor(ch === 'K' ? '#000000' : '#FFFFFF');
      var x = Math.floor(x0 + c * u), y = Math.floor(y0 + r * u);
      ctx.fillRect(x, y, Math.floor(x0 + (c + 1) * u) - x, Math.floor(y0 + (r + 1) * u) - y);
    }
  }
}
function drawArt(ctx, art, x0, y0, u) {
  var d = Math.max(1, Math.floor(u / 2));
  ctx.setColor('#000000'); ctx.setAlpha(SHADOW_A);
  fillArt(ctx, art, x0 + d, y0 + d, u, true);
  ctx.setAlpha(1);
  fillArt(ctx, art, x0, y0, u, false);
}

// The sprite's top-left for a hotspot at (x, y), and its picture.
function draw(ctx, cur, x, y, u) {
  ctx.save();
  ctx.setAlpha(1);
  if (cur && cur.image) {
    var img = cur.image, d = Math.max(1, Math.floor(u / 2));
    var x0 = Math.round(x - img.hotX * u), y0 = Math.round(y - img.hotY * u);
    var w = Math.round(img.width * u), h = Math.round(img.height * u);
    ctx.setImageSmoothing(false);
    ctx.setAlpha(SHADOW_A);   // the guest's art has no outline of its own
    ctx.drawImage(shadowOf(img), x0 + d, y0 + d, w, h);
    ctx.setAlpha(1);
    ctx.drawImage(img, x0, y0, w, h);
  } else {
    var s = SHAPES[cur && cur.shape] || SHAPES['default'];
    var ax = x - s.hot[0] * u, ay = y - s.hot[1] * u;
    drawArt(ctx, s.art, ax, ay, u);
    if (s.badge) drawArt(ctx, SHAPES[s.badge].art, ax + s.art[0].length * u, ay, Math.max(1, u * 0.6));
  }
  ctx.restore();
}

// The image's silhouette in black (cached on the image).
function shadowOf(img) {
  if (img._shadow) return img._shadow;
  var d = img.data, out = new Uint8Array(d.length);
  for (var i = 3; i < d.length; i += 4) out[i] = d[i];
  img._shadow = { width: img.width, height: img.height, data: out, format: 'rgba' };
  return img._shadow;
}

module.exports = { SHAPES: SHAPES, draw: draw };
