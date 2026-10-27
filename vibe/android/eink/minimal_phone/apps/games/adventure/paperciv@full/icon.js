// Castle tower with three merlons and a door, a sword standing on the middle
// merlon. Integer geometry mirrored about the tile centre: the tower width is
// a multiple of 5 merlon widths so the right merlon sits flush, and the
// sword's guard clears the merlon instead of fusing with it.
module.exports = function(ctx, env) {
    var w = env.w, h = env.h;
    var s = Math.min(w, h);
    var t = Math.max(2, Math.floor(s / 25));
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    ctx.setColor('#000000');
    ctx.setLineWidth(t);
    var mw = Math.max(t * 2 + 2, Math.round(s * 0.11));   // merlon width
    mw += (mw - t) % 2;                                    // so the blade centres on it
    var tw = mw * 5, th = Math.round(s * 0.42);
    var tx = cx - Math.floor(tw / 2);
    var ty = Math.round(cy - s * 0.04);
    var bottom = ty + th;
    ctx.strokeRect(tx, ty, tw, th);
    for (var b = 0; b < 3; b++) ctx.strokeRect(tx + b * mw * 2, ty - mw + t, mw, mw);
    // Door
    var dh = Math.round(th * 0.42);
    ctx.strokeRect(tx + 2 * mw, bottom - dh, mw, dh);
    // Sword: grip from the merlon top up through the guard, blade above.
    var mTop = ty - mw + t;
    var gap = Math.max(1, Math.round(s * 0.02));
    var grip = Math.round(s * 0.06);
    var guardY = mTop - gap - grip;
    var bladeTop = Math.round(cy - s * 0.44);
    var bx = tx + 2 * mw + Math.floor((mw - t) / 2);
    ctx.fillRect(bx, guardY, t, mTop - gap - guardY);                  // grip
    var gw = Math.round(s * 0.18); gw += (gw - t) % 2;                  // guard, centred on the blade
    ctx.fillRect(bx - (gw - t) / 2, guardY - t, gw, t);
    ctx.fillPolygon([bx, guardY - t, bx + t, guardY - t, bx + t, bladeTop + t, bx + t / 2, bladeTop, bx, bladeTop + t]);
    ctx.setLineWidth(1);
}
