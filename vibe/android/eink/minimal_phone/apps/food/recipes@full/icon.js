module.exports = function(ctx, env) {
  var W = env.w, H = env.h;
  var cx = W / 2, cy = H / 2;
  var S = Math.min(W, H);
  var t = Math.max(2, Math.floor(S / 22));

  ctx.setColor('#000000');
  ctx.setLineWidth(t);

  // Chef's hat: a puffy crown (three overlapping circles) over a banded brim.
  var crownY = cy - S * 0.14;
  var r = S * 0.15;
  ctx.fillCircle(cx, crownY, r);                 // center puff
  ctx.fillCircle(cx - S * 0.19, crownY + S * 0.04, r * 0.85);  // left puff
  ctx.fillCircle(cx + S * 0.19, crownY + S * 0.04, r * 0.85);  // right puff

  // Body connecting crown to brim.
  var bodyY = crownY + S * 0.02;
  var bodyW = S * 0.44;
  ctx.fillRect(cx - bodyW / 2, bodyY, bodyW, S * 0.20);

  // Brim: a solid band with two vertical white pleats so it reads as a hat
  // band rather than a plain block.
  var brimY = bodyY + S * 0.20;
  var brimW = S * 0.50;
  var brimH = S * 0.12;
  ctx.fillRect(cx - brimW / 2, brimY, brimW, brimH);
  ctx.setColor('#FFFFFF');
  var slotW = Math.max(2, Math.floor(t * 0.8));
  ctx.fillRect(cx - brimW * 0.18 - slotW / 2, brimY + brimH * 0.18, slotW, brimH * 0.64);
  ctx.fillRect(cx + brimW * 0.18 - slotW / 2, brimY + brimH * 0.18, slotW, brimH * 0.64);
};
