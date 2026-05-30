module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var cx = w / 2, cy = h / 2;

  ctx.setColor('#000000');

  // Three letter tiles in a row — "CAT" — with the last letter changed,
  // suggesting word-chain (CAT → CAR → BAR ...). The shared-letter middle
  // tile is filled (the "anchor") to convey linkage.
  var tile = Math.floor(s * 0.22);
  var gap = Math.max(2, Math.floor(s * 0.04));
  var totalW = tile * 3 + gap * 2;
  var x0 = Math.floor(cx - totalW / 2);
  var y0 = Math.floor(cy - tile / 2);

  var letters = ['C', 'A', 'T'];
  ctx.setFont(Math.floor(tile * 0.7));
  for (var i = 0; i < 3; i++) {
    var x = x0 + i * (tile + gap);
    if (i === 1) {
      // Middle tile: filled black, white letter
      ctx.setColor('#000000');
      ctx.fillRect(x, y0, tile, tile);
      ctx.setColor('#FFFFFF');
    } else {
      // Outer tiles: outline only, black letter
      ctx.setColor('#000000');
      for (var k = 0; k < t; k++) {
        ctx.strokeRect(x + k, y0 + k, tile - k * 2, tile - k * 2);
      }
    }
    var m = ctx.measureText(letters[i]);
    var lx = x + Math.floor((tile - m.width) / 2);
    var ly = y0 + Math.floor((tile - Math.floor(tile * 0.7)) / 2);
    ctx.fillText(letters[i], lx, ly);
    ctx.setColor('#000000');
  }
};
