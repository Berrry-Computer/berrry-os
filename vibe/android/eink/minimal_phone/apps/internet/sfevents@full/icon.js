// Every coordinate is a fraction of the box the launcher hands us. The old
// version used pixel literals tuned for one tile size, so the three list rows
// (y = 50, 68, 86) ran off the bottom and printed over the tile's label.
module.exports = function(ctx, env) {
  var W = env.w, H = env.h;
  var m = Math.round(W * 0.11);          // outer margin
  var bw = W - m * 2, bh = H - m * 2;
  ctx.setColor('#000000');
  ctx.setLineWidth(Math.max(2, Math.round(W * 0.055)));
  ctx.strokeRect(m, m, bw, bh);

  // Header band with two punch-holes, like a ticket stub.
  var bandY = m + Math.round(bh * 0.16);
  var bandH = Math.max(4, Math.round(bh * 0.17));
  ctx.fillRect(m, bandY, bw, bandH);
  var holeR = Math.max(2, Math.round(bandH * 0.32));
  ctx.setColor('#ffffff');
  ctx.fillCircle(m + bw * 0.22, bandY + bandH / 2, holeR);
  ctx.fillCircle(m + bw * 0.78, bandY + bandH / 2, holeR);

  // Three listing rows filling the remaining height.
  ctx.setColor('#000000');
  ctx.setLineWidth(Math.max(2, Math.round(W * 0.04)));
  var rowTop = bandY + bandH + Math.round(bh * 0.12);
  var rowStep = Math.max(6, Math.floor((m + bh - rowTop) / 3));
  var bullet = Math.max(4, Math.round(rowStep * 0.42));
  for (var i = 0; i < 3; i++) {
    var ry = rowTop + i * rowStep;
    ctx.fillRect(m + Math.round(bw * 0.12), ry, bullet, bullet);
    ctx.drawLine(m + Math.round(bw * 0.38), ry + bullet / 2,
                 m + bw - Math.round(bw * 0.12), ry + bullet / 2);
  }
};
