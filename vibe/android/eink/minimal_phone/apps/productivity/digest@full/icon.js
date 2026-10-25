// A folded newspaper: masthead bar, a photo block, two text columns.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var pw = Math.floor(s * 0.72), ph = Math.floor(s * 0.72);
  var x = Math.floor((w - pw) / 2), y = Math.floor((h - ph) / 2);
  var in_ = Math.floor(pw * 0.1);
  ctx.setColor('#000000');
  ctx.setLineWidth(t);
  ctx.strokeRect(x, y, pw, ph);
  // Fold: a second edge peeking out on the right.
  ctx.fillRect(x + pw, y + t * 2, t, ph - t);
  ctx.fillRect(x + t * 2, y + ph, pw - t, t);
  // Masthead.
  var mh = Math.floor(ph * 0.14);
  ctx.fillRect(x + in_, y + in_, pw - in_ * 2, mh);
  ctx.fillRect(x + in_, y + in_ + mh + t, pw - in_ * 2, Math.max(1, Math.floor(t / 2)));
  // Photo block (left) and lines (right), then full-width lines.
  var by = y + in_ + mh + t * 3, colW = Math.floor((pw - in_ * 3) / 2);
  var bh = Math.floor(ph * 0.26);
  ctx.fillRect(x + in_, by, colW, bh);
  var lx = x + in_ * 2 + colW, step = Math.floor(bh / 3);
  for (var i = 0; i < 3; i++) ctx.fillRect(lx, by + i * step, colW, t);
  var ly = by + bh + t * 2;
  for (var j = 0; ly + j * step < y + ph - in_; j++) ctx.fillRect(x + in_, ly + j * step, pw - in_ * 2, t);
  ctx.setLineWidth(1);
};
