// A program window: outlined frame, filled title bar with a close box, and a
// four-pane mark in the client area.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var u = Math.floor(s * 0.36);
  var x0 = Math.floor(w / 2) - u, y0 = Math.floor(h / 2) - u, side = u * 2;
  var bar = Math.max(t * 2, Math.floor(side * 0.2));
  ctx.setColor('#000000');
  ctx.setLineWidth(t);
  ctx.strokeRect(x0, y0, side, side);
  ctx.setLineWidth(1);
  ctx.fillRect(x0, y0, side, bar);
  ctx.setColor('#FFFFFF');
  var cb = Math.floor(bar * 0.5);
  ctx.fillRect(x0 + side - bar + Math.floor((bar - cb) / 2), y0 + Math.floor((bar - cb) / 2), cb, cb);
  ctx.setColor('#000000');
  // Four panes, centred in the client area.
  var ch = side - bar, p = Math.floor(ch * 0.22), g = Math.max(t, Math.floor(p * 0.25));
  var cx = x0 + Math.floor(side / 2), cy = y0 + bar + Math.floor(ch / 2);
  ctx.fillRect(cx - p - Math.floor(g / 2), cy - p - Math.floor(g / 2), p, p);
  ctx.fillRect(cx + Math.ceil(g / 2), cy - p - Math.floor(g / 2), p, p);
  ctx.fillRect(cx - p - Math.floor(g / 2), cy + Math.ceil(g / 2), p, p);
  ctx.fillRect(cx + Math.ceil(g / 2), cy + Math.ceil(g / 2), p, p);
};
