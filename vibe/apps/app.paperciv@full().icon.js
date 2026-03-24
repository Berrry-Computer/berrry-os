module.exports = function(ctx, env) {
    var W = env.w, H = env.h;
    var cx = W/2, cy = H/2;
    ctx.setColor('#000000');

    // castle/city icon
    var bw = W * 0.6, bh = H * 0.35;
    var bx = cx - bw/2, by = cy - bh/2 + H*0.1;
    ctx.fillRect(bx, by, bw, bh);

    // battlements
    var mw = bw/5;
    ctx.fillRect(bx, by - mw, mw, mw);
    ctx.fillRect(bx + mw*2, by - mw, mw, mw);
    ctx.fillRect(bx + mw*4, by - mw, mw, mw);

    // door
    ctx.setColor('#FFFFFF');
    var dw = bw * 0.25, dh = bh * 0.5;
    ctx.fillRect(cx - dw/2, by + bh - dh, dw, dh);

    // sword above
    ctx.setColor('#000000');
    var sw = 2, sh = H * 0.25;
    ctx.fillRect(cx - sw/2, cy - H*0.38, sw, sh);
    ctx.fillRect(cx - W*0.1, cy - H*0.2, W*0.2, 2);
}
