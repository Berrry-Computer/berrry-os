module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var cx = w / 2, cy = h / 2;
    var r = Math.min(w, h) * 0.3;
    ctx.setColor('#000000');
    var steps = 8;
    for (var i = 0; i < steps; i++) {
      var a1 = -Math.PI * 0.15 + (Math.PI * 0.8) * i / steps;
      var a2 = -Math.PI * 0.15 + (Math.PI * 0.8) * (i + 1) / steps;
      ctx.drawLine(cx + Math.cos(a1) * r, cy + Math.sin(a1) * r, cx + Math.cos(a2) * r, cy + Math.sin(a2) * r);
    }
    for (var i = 0; i < steps; i++) {
      var a1 = Math.PI * 0.85 + (Math.PI * 0.8) * i / steps;
      var a2 = Math.PI * 0.85 + (Math.PI * 0.8) * (i + 1) / steps;
      ctx.drawLine(cx + Math.cos(a1) * r, cy + Math.sin(a1) * r, cx + Math.cos(a2) * r, cy + Math.sin(a2) * r);
    }
    var ah = r * 0.3;
    var ta = -Math.PI * 0.15;
    var tx = cx + Math.cos(ta) * r, ty = cy + Math.sin(ta) * r;
    ctx.drawLine(tx, ty, tx - ah * 0.5, ty - ah);
    ctx.drawLine(tx, ty, tx + ah, ty - ah * 0.3);
    var ba = Math.PI * 0.85;
    var bx = cx + Math.cos(ba) * r, by = cy + Math.sin(ba) * r;
    ctx.drawLine(bx, by, bx + ah * 0.5, by + ah);
    ctx.drawLine(bx, by, bx - ah, by + ah * 0.3);
}
