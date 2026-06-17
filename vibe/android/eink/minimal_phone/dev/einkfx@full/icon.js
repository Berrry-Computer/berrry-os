module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var x = Math.floor(w * 0.18);
  var y = Math.floor(h * 0.18);
  var bw = Math.floor(w * 0.64);
  var bh = Math.floor(h * 0.64);
  var t = Math.max(2, Math.floor(Math.min(w, h) / 25));

  ctx.setColor('#000000');
  ctx.setLineWidth(t);
  ctx.strokeRect(x, y, bw, bh);
  ctx.fillRect(x, y, Math.floor(bw / 2), bh);
  ctx.setColor('#FFFFFF');
  ctx.fillCircle(x + Math.floor(bw * 0.25), y + Math.floor(bh * 0.5), Math.floor(Math.min(bw, bh) * 0.16));
  ctx.setColor('#000000');
  ctx.fillCircle(x + Math.floor(bw * 0.75), y + Math.floor(bh * 0.5), Math.floor(Math.min(bw, bh) * 0.16));
  for (var i = 0; i < 5; i++) {
    var px = x + Math.floor(bw * (0.15 + i * 0.17));
    var py = y + bh + 8 + (i % 2) * 5;
    ctx.fillRect(px, py, 5, 5);
  }
};
