export default function(ctx, env) {
    var W = env.w; var H = env.h;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    var gs = 8; var ox = Math.floor((W - 5 * gs) / 2); var oy = Math.floor((H - 5 * gs) / 2);
    for (var r = 0; r < 5; r++) {
      for (var c = 0; c < 5; c++) {
        ctx.strokeRect(ox + c * gs, oy + r * gs, gs, gs);
      }
    }
    var mx = ox + 2 * gs + 2; var my = oy + 2 * gs + 2;
    ctx.drawLine(mx, my, mx + gs - 4, my + gs - 4);
    ctx.drawLine(mx + gs - 4, my, mx, my + gs - 4);
    ctx.fillCircle(ox + 1 * gs + Math.floor(gs / 2), oy + 1 * gs + Math.floor(gs / 2), 2);
    ctx.fillCircle(ox + 3 * gs + Math.floor(gs / 2), oy + 3 * gs + Math.floor(gs / 2), 2);
}
