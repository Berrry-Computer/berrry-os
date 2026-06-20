// Reader — closed book with a bookmark ribbon. Distinct from the open
// (fanned) Dictionary book; all geometry scales off s.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var cx = Math.floor(w / 2), cy = Math.floor(h / 2);

  ctx.setColor('#000000');

  var bw = Math.floor(s * 0.48);
  var bh = Math.floor(s * 0.62);
  var x = cx - Math.floor(bw / 2);
  var y = cy - Math.floor(bh / 2);

  // Cover outline + binding (spine) edge.
  ctx.setLineWidth(t);
  ctx.strokeRect(x, y, bw, bh);
  ctx.fillRect(x + Math.floor(s * 0.11), y, Math.max(2, Math.floor(t * 0.8)), bh);

  // Bookmark ribbon hanging from the top with a swallowtail notch.
  var rw = Math.floor(s * 0.11);
  var rx = x + Math.floor(bw * 0.60);
  var by = y + Math.floor(bh * 0.44);
  var notch = Math.floor(s * 0.07);
  ctx.fillPolygon([
    rx, y,
    rx + rw, y,
    rx + rw, by,
    rx + Math.floor(rw / 2), by - notch,
    rx, by
  ]);
};
