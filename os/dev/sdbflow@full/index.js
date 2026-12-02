// Sheets-as-data design: how the pieces fit, hand-laid (mermaid tangled it).
// Widgets go through one shared lib/_sheetdb copy and the _sheet model to the
// file; Sheets/Excel and agents edit the same file; fresh() notices.
var D = require('../dirflow@full/_diag.js');

module.exports = {
  render: function (ctx, env) {
    var W = env.w, H = env.h;
    ctx.clear('#FFFFFF');
    var bw = Math.round(W * 0.38), bh = 64, lx = PAD, rx = W - PAD - bw, cx = Math.round((W - bw) / 2);
    var y1 = Math.round(H * 0.06), y2 = Math.round(H * 0.27), y3 = Math.round(H * 0.47), y4 = Math.round(H * 0.70);
    var a = D.box(ctx, lx, y1, Math.round(bw * 0.9), bh, 'Widget A', 'habit grid');
    var b = D.box(ctx, rx + Math.round(bw * 0.1), y1, Math.round(bw * 0.9), bh, 'Widget B', 'any widget');
    var db = D.box(ctx, cx, y2, bw, bh, '_sheetdb', 'one copy per file', { filled: true });
    var sh = D.box(ctx, cx, y3, bw, bh, '_sheet model', 'types, formulas');
    var file = D.box(ctx, cx, y4, bw, bh + 8, 'office/x.csv', '.csv or .xlsx');
    var ex = D.box(ctx, lx, y4 + 150, Math.round(bw * 0.9), bh, 'Sheets / Excel', 'people');
    var ag = D.box(ctx, rx + Math.round(bw * 0.1), y4 + 150, Math.round(bw * 0.9), bh, 'Agent', 'files, vibe-data');
    D.arrow(ctx, [a.cx, a.b, a.cx, a.b + 30, db.x + 30, a.b + 30, db.x + 30, db.y]);
    D.arrow(ctx, [b.cx, b.b, b.cx, b.b + 30, db.r - 30, b.b + 30, db.r - 30, db.y]);
    D.arrow(ctx, [db.cx, db.b, db.cx, sh.y], { label: 'rows / add / update' });
    D.arrow(ctx, [sh.cx, sh.b, sh.cx, file.y], { label: 'splice-save' });
    D.arrow(ctx, [ex.cx, ex.y, ex.cx, file.cy, file.x, file.cy]);
    D.arrow(ctx, [ag.cx, ag.y, ag.cx, file.cy, file.r, file.cy]);
    D.arrow(ctx, [file.r - 20, file.y, file.r - 20, file.y - 40, W - PAD - 10, file.y - 40, W - PAD - 10, db.cy, db.r, db.cy], { dash: true });
    ctx.setFont(FONT.small, 'bold'); ctx.fillText('fresh(): mtime', W - PAD - 130, sh.y - 30);
  }
};
