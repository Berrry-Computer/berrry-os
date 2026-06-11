module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 18)); // wall thickness
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    ctx.setColor('#000000');

    // Dungeon room: thick square walls drawn as 4 filled bars (crisp on e-ink)
    var bs = Math.floor(s * 0.76);
    var bx = cx - Math.floor(bs / 2), by = cy - Math.floor(bs / 2);
    ctx.fillRect(bx, by, bs, t);                 // top
    ctx.fillRect(bx, by + bs - t, bs, t);        // bottom
    ctx.fillRect(bx, by, t, bs);                 // left
    ctx.fillRect(bx + bs - t, by, t, bs);        // right
    // Doorway gap in the top wall
    var dw = Math.floor(bs * 0.28);
    ctx.setColor('#FFFFFF');
    ctx.fillRect(cx - Math.floor(dw / 2), by - 1, dw, t + 2);
    ctx.setColor('#000000');

    // Player '@' — the iconic roguelike avatar, large and centered in the room
    var pf = Math.floor(s * 0.44);
    ctx.setFont(pf, 'mono');
    var pm = ctx.measureText('@');
    ctx.fillText('@', cx - Math.floor(pm.width / 2), cy - Math.floor(pf / 2));

    // Stairs down '>' in the bottom-right corner — only when there's room for it
    if (s >= 80) {
        var sf = Math.floor(s * 0.22);
        ctx.setFont(sf, 'mono');
        var sm = ctx.measureText('>');
        ctx.fillText('>', bx + bs - t - sm.width - Math.floor(t * 0.5),
                          by + bs - t - sf - Math.floor(t * 0.3));
    }
}
