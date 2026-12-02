module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25)); // wall thickness
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    ctx.setColor('#000000');

    // Dungeon room: thick square walls drawn as filled bars (crisp on e-ink),
    // with a doorway gap in the top wall.
    var bs = Math.floor(s * 0.8);
    var bx = cx - Math.floor(bs / 2), by = cy - Math.floor(bs / 2);
    var dw = Math.floor(bs * 0.3), dx = cx - Math.floor(dw / 2);
    ctx.fillRect(bx, by, dx - bx, t);                    // top, left of door
    ctx.fillRect(dx + dw, by, bx + bs - dx - dw, t);     // top, right of door
    ctx.fillRect(bx, by + bs - t, bs, t);                // bottom
    ctx.fillRect(bx, by, t, bs);                         // left
    ctx.fillRect(bx + bs - t, by, t, bs);                // right

    // Player '@' — the iconic roguelike avatar, large and centered in the room.
    var pf = Math.floor(s * 0.4);
    ctx.setFont(pf, 'mono');
    var pm = ctx.measureText('@');
    var px = cx - Math.floor(pm.width / 2) - Math.floor(s * 0.04);
    ctx.fillText('@', px, cy - Math.floor(pf / 2) - Math.floor(s * 0.05));

    // Stairs down '>' in the bottom-right corner, same mono face as the '@'.
    var sf = Math.floor(s * 0.24);
    ctx.setFont(sf, 'mono');
    var sm = ctx.measureText('>');
    ctx.fillText('>', bx + bs - t * 2 - sm.width, by + bs - t * 2 - Math.floor(sf * 0.85));
}
