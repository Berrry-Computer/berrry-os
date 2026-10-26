// Speaker with two sound waves. Whole-pixel coordinates; the cone's slanted
// edges are 45 degrees (run = rise) so they step evenly on a 1-bit panel, and
// the shape mirrors top/bottom about cy.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var S = Math.min(w, h);
  var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
  var t = Math.max(2, Math.floor(S / 25));
  ctx.setColor('#000000');
  ctx.setLineWidth(t);
  // Speaker — outline box + cone, matching the launcher stroke family.
  var bx = cx - Math.round(S * 0.36), bw = Math.round(S * 0.14);
  var hb = Math.round(S * 0.14);                 // box half-height
  ctx.strokeRect(bx, cy - hb, bw, hb * 2 + 1);   // odd height: centred on row cy, like the arcs
  var d = Math.round(S * 0.19);                  // cone run = rise
  var x0 = bx + bw, x1 = x0 + d, top = cy - hb - d, bot = cy + hb + d;
  // Centre every stroke on pixel centres (odd widths already are), so the
  // cone mirrors about row cy like the box and the arcs.
  var e = (t & 1) ? 0 : 0.5;
  ctx.drawLine(x0 + e, cy - hb + e, x1 + e, top + e);
  ctx.drawLine(x1 + e, top + e, x1 + e, bot + e);
  ctx.drawLine(x1 + e, bot + e, x0 + e, cy + hb + e);
  // Sound waves — clean right-side arcs
  var wcx = x1 + Math.round(S * 0.04);
  ctx.clip(wcx, cy - Math.round(S * 0.4), Math.round(S * 0.44), Math.round(S * 0.8));
  ctx.drawCircle(wcx, cy, Math.round(S * 0.12));
  ctx.drawCircle(wcx, cy, Math.round(S * 0.24));
  ctx.unclip();
  ctx.setLineWidth(1);
};
