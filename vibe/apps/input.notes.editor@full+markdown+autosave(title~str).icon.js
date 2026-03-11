export default function(ctx, env) {
    var w = env.w, h = env.h;
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    var pw = Math.floor(w * 0.6), ph = Math.floor(h * 0.72);
    var px = cx - Math.floor(pw / 2), py = cy - Math.floor(ph / 2);
    var fold = Math.floor(pw * 0.28);
    ctx.strokeRect(px, py, pw, ph);
    ctx.strokeRect(px + 1, py + 1, pw - 2, ph - 2);
    ctx.setColor('#FFFFFF');
    ctx.fillRect(px + pw - fold, py, fold + 1, fold + 1);
    ctx.setColor('#000000');
    ctx.drawLine(px + pw - fold, py, px + pw - fold, py + fold);
    ctx.drawLine(px + pw - fold, py + fold, px + pw, py + fold);
    ctx.drawLine(px + pw - fold, py, px + pw, py + fold);
    var margin = 6;
    var lx = px + margin, lw = pw - margin * 2 - fold;
    for (var i = 0; i < 4; i++) {
      var ly = py + Math.floor(ph * 0.28) + i * Math.floor(ph * 0.15);
      var lineW = i === 3 ? Math.floor(lw * 0.55) : lw;
      ctx.fillRect(lx, ly, lineW, 2);
    }
}
