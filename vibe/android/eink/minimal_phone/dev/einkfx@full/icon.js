// Half-black / half-white panel with swapped discs, over a row of stepped
// dither dots. Dot size and spacing scale with the tile (they were fixed 5px
// dots 8px below the panel, which touched the bottom edge at 72px).
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var bw = 2 * Math.round(s * 0.32), bh = Math.round(s * 0.54);
  var x = Math.floor(w / 2) - bw / 2;
  var d = Math.max(3, Math.round(s * 0.06));          // dot size
  var gap = Math.round(s * 0.05);
  var totalH = bh + gap + d * 2;
  var y = Math.floor((h - totalH) / 2);

  ctx.setColor('#000000');
  ctx.setLineWidth(t);
  ctx.strokeRect(x, y, bw, bh);
  ctx.fillRect(x, y, bw / 2, bh);
  var dr = Math.floor(Math.min(bw, bh) * 0.16);
  ctx.setColor('#FFFFFF');
  ctx.fillCircle(x + Math.floor(bw * 0.25), y + Math.floor(bh / 2), dr);
  ctx.setColor('#000000');
  ctx.fillCircle(x + bw - Math.floor(bw * 0.25), y + Math.floor(bh / 2), dr);
  for (var i = 0; i < 5; i++) {
    var px = x + Math.round((bw - d) * i / 4);
    var py = y + bh + gap + (i % 2) * d;
    ctx.fillRect(px, py, d, d);
  }
  ctx.setLineWidth(1);
};
