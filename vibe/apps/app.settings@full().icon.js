export default function(ctx, env) {
    var w = env.w, h = env.h;
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    var s = Math.min(w, h);
    var ri = Math.floor(s * 0.11);
    ctx.drawCircle(cx, cy, ri);
    ctx.drawCircle(cx, cy, ri + 1);
    var teeth = 6;
    var inner = Math.floor(s * 0.20);
    var outer = Math.floor(s * 0.35);
    var tw = 5;
    for (var i = 0; i < teeth; i++) {
      var a = i * Math.PI / 3;
      var cos = Math.cos(a), sin = Math.sin(a);
      var px = Math.floor(cos * inner), py = Math.floor(sin * inner);
      var qx = Math.floor(cos * outer), qy = Math.floor(sin * outer);
      var dx = Math.floor(-sin * tw), dy = Math.floor(cos * tw);
      ctx.drawLine(cx + px + dx, cy + py + dy, cx + qx + dx, cy + qy + dy);
      ctx.drawLine(cx + px - dx, cy + py - dy, cx + qx - dx, cy + qy - dy);
      ctx.drawLine(cx + qx + dx, cy + qy + dy, cx + qx - dx, cy + qy - dy);
      ctx.drawLine(cx + px + dx, cy + py + dy, cx + px - dx, cy + py - dy);
    }
}
