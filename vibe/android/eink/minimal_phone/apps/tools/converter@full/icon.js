module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var cx = w / 2, cy = h / 2;
    var r = s * 0.3;
    ctx.setColor('#000000');
    var steps = 8;
    for (var i = 0; i < steps; i++) {
      var a1 = -Math.PI * 0.15 + (Math.PI * 0.8) * i / steps;
      var a2 = -Math.PI * 0.15 + (Math.PI * 0.8) * (i + 1) / steps;
      for (var k = 0; k < t; k++) {
        ctx.drawLine(cx + Math.cos(a1) * r, cy + Math.sin(a1) * r + k, cx + Math.cos(a2) * r, cy + Math.sin(a2) * r + k);
      }
    }
    for (var i = 0; i < steps; i++) {
      var a1 = Math.PI * 0.85 + (Math.PI * 0.8) * i / steps;
      var a2 = Math.PI * 0.85 + (Math.PI * 0.8) * (i + 1) / steps;
      for (var k = 0; k < t; k++) {
        ctx.drawLine(cx + Math.cos(a1) * r, cy + Math.sin(a1) * r + k, cx + Math.cos(a2) * r, cy + Math.sin(a2) * r + k);
      }
    }
    var ah = r * 0.3;
    var ta = -Math.PI * 0.15;
    var tx = cx + Math.cos(ta) * r, ty = cy + Math.sin(ta) * r;
    for (var k = 0; k < t; k++) {
      ctx.drawLine(tx, ty + k, tx - ah * 0.5, ty - ah + k);
      ctx.drawLine(tx, ty + k, tx + ah, ty - ah * 0.3 + k);
    }
    var ba = Math.PI * 0.85;
    var bx = cx + Math.cos(ba) * r, by = cy + Math.sin(ba) * r;
    for (var k = 0; k < t; k++) {
      ctx.drawLine(bx, by + k, bx + ah * 0.5, by + ah + k);
      ctx.drawLine(bx, by + k, bx - ah, by + ah * 0.3 + k);
    }
}
