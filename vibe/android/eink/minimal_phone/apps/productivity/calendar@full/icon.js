module.exports = function(ctx, env) {
    var W = env.w, H = env.h;
    var s = Math.min(W, H);
    var t = Math.max(2, Math.floor(s / 26)); // border thickness

    // Leave headroom above the page for the two binding rings.
    var m = Math.floor(s * 0.11);
    var ringH = Math.floor(s * 0.1);
    var bodyTop = m + ringH;
    var bodyL = m, bodyB = H - m;
    var bodyW = W - m * 2;
    var bodyH = bodyB - bodyTop;
    var r = Math.floor(s * 0.06);

    // Binding rings poking up above the calendar's top edge.
    var ringW = Math.max(3, Math.floor(s * 0.05));
    var ringInset = Math.floor(bodyW * 0.27);
    ctx.setColor('#000000');
    for (var i = 0; i < t; i++) {
        ctx.strokeRect(bodyL + ringInset - ringW / 2 + i, m + i, ringW - i * 2, ringH + r - i * 2);
        ctx.strokeRect(bodyL + bodyW - ringInset - ringW / 2 + i, m + i, ringW - i * 2, ringH + r - i * 2);
    }

    // Outline the calendar body instead of filling it.
    for (var i = 0; i < t; i++) {
        ctx.strokeRect(bodyL + i, bodyTop + i, bodyW - i * 2, bodyH - i * 2);
    }

    // Small divider bar keeps the same visual structure as the filled version.
    var headH = Math.floor(bodyH * 0.22);
    var pageTop = bodyTop + headH;
    ctx.fillRect(bodyL + t, pageTop, bodyW - t * 2, 1);

    // Day number, centered in the body.
    ctx.setColor('#000000');
    var num = '31';
    var fs = Math.floor(bodyH * 0.42);
    ctx.setFont(fs);
    var tm = ctx.measureText(num);
    var nx = bodyL + (bodyW - tm.width) / 2;
    var ny = bodyTop + (bodyH - fs) / 2;
    var b = Math.max(1, Math.floor(s / 80)); // fake-bold offset
    ctx.fillText(num, nx, ny);
    ctx.fillText(num, nx + b, ny);
    ctx.fillText(num, nx, ny + b);
    ctx.fillText(num, nx + b, ny + b);
};
