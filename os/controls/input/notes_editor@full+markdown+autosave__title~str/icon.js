module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var pw = Math.floor(w * 0.6), ph = Math.floor(h * 0.72);
    var px = cx - Math.floor(pw / 2), py = cy - Math.floor(ph / 2);
    var fold = Math.floor(pw * 0.28);
    // Page outline (double stroke for thickness)
    for (var i = 0; i < t; i++) {
        ctx.strokeRect(px + i, py + i, pw - i * 2, ph - i * 2);
    }
    // Fold: clear corner, draw fold lines
    ctx.setColor('#FFFFFF');
    ctx.fillRect(px + pw - fold, py, fold + 1, fold + 1);
    ctx.setColor('#000000');
    // Fold edges with thickness
    ctx.fillRect(px + pw - fold, py, t, fold);
    ctx.fillRect(px + pw - fold, py + fold, fold, t);
    for (var i = 0; i < t; i++) {
        ctx.drawLine(px + pw - fold + i, py, px + pw, py + fold - i);
    }
    // Text lines
    var margin = Math.floor(pw * 0.12);
    var lx = px + margin;
    var lw = pw - margin * 2 - fold;
    var lineH = Math.max(2, Math.floor(s / 14));
    for (var i = 0; i < 4; i++) {
        var ly = py + Math.floor(ph * 0.28) + i * Math.floor(ph * 0.15);
        var lineW = i === 3 ? Math.floor(lw * 0.55) : lw;
        ctx.fillRect(lx, ly, lineW, lineH);
    }
}
