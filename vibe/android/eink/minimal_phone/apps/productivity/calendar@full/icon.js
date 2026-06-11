module.exports = function(ctx, env) {
    var W = env.w, H = env.h;
    var s = Math.min(W, H);
    var t = Math.max(2, Math.floor(s / 22)); // border thickness

    // Leave headroom above the page for the two binding rings.
    var m = Math.floor(s * 0.09);
    var ringH = Math.floor(s * 0.1);
    var bodyTop = m + ringH;
    var bodyL = m, bodyB = H - m;
    var bodyW = W - m * 2;
    var bodyH = bodyB - bodyTop;
    var r = Math.floor(s * 0.07);

    // Binding rings poking up above the calendar's top edge.
    var ringW = Math.max(3, Math.floor(s * 0.055));
    var ringInset = Math.floor(bodyW * 0.27);
    ctx.setColor('#000000');
    ctx.fillRoundRect(bodyL + ringInset - ringW / 2, m, ringW, ringH + r, Math.floor(ringW / 2));
    ctx.fillRoundRect(bodyL + bodyW - ringInset - ringW / 2, m, ringW, ringH + r, Math.floor(ringW / 2));

    // Solid black calendar body (becomes the header + the border).
    ctx.fillRoundRect(bodyL, bodyTop, bodyW, bodyH, r);

    // White page carved out below the filled header bar.
    var headH = Math.floor(bodyH * 0.24);
    var pageTop = bodyTop + headH;
    ctx.setColor('#ffffff');
    ctx.fillRect(bodyL + t, pageTop, bodyW - t * 2, bodyH - headH - t);

    // Big bold day number, centered in the white page.
    ctx.setColor('#000000');
    var num = '31';
    var fs = Math.floor(bodyH * 0.46);
    ctx.setFont(fs);
    var tm = ctx.measureText(num);
    var pageH = bodyB - t - pageTop;
    var nx = bodyL + (bodyW - tm.width) / 2;
    var ny = pageTop + (pageH - fs) / 2;
    var b = Math.max(1, Math.floor(s / 80)); // fake-bold offset
    ctx.fillText(num, nx, ny);
    ctx.fillText(num, nx + b, ny);
    ctx.fillText(num, nx, ny + b);
    ctx.fillText(num, nx + b, ny + b);
};
