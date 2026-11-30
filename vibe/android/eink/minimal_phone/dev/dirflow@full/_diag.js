// Box-and-arrow drawing for the directions design diagrams (dev.dirflow,
// dev.dirstate). Hand-placed: positions are fractions of the widget size.

function box(ctx, x, y, w, h, title, sub, opts) {
  opts = opts || {};
  ctx.setColor(opts.filled ? '#000000' : '#FFFFFF');
  ctx.fillRect(x, y, w, h);
  ctx.setColor('#000000');
  ctx.setLineWidth(RULE); ctx.strokeRect(x, y, w, h); ctx.setLineWidth(1);
  ctx.setColor(opts.filled ? '#FFFFFF' : '#000000');
  ctx.setFont(FONT.body, 'bold');
  var tm = ctx.measureText(title);
  var subH = sub ? 20 : 0, ty = y + (h - tm.height - subH) / 2;
  ctx.fillText(title, x + (w - tm.width) / 2, ty, w - 8);
  if (sub) {
    ctx.setFont(FONT.small);
    var sm = ctx.measureText(sub);
    ctx.fillText(sub, x + Math.max(4, (w - sm.width) / 2), ty + tm.height + 2, w - 8);
  }
  ctx.setColor('#000000');
  return { x: x, y: y, w: w, h: h, cx: x + w / 2, cy: y + h / 2, b: y + h, r: x + w };
}

function head(ctx, x1, y1, x2, y2) {
  var a = Math.atan2(y2 - y1, x2 - x1), s = 12;
  ctx.fillPolygon([x2, y2, x2 - s * Math.cos(a - 0.45), y2 - s * Math.sin(a - 0.45),
                   x2 - s * Math.cos(a + 0.45), y2 - s * Math.sin(a + 0.45)]);
}

// Arrow along points [x0,y0, x1,y1, ...]; opts.both, opts.label at the
// middle of the first segment (opts.lx/ly nudge it), opts.dash.
function arrow(ctx, pts, opts) {
  opts = opts || {};
  ctx.setColor('#000000');
  ctx.setLineWidth(RULE);
  if (opts.dash) ctx.setLineDash([8, 6]);
  ctx.strokePolyline(pts, false);
  ctx.setLineDash([]);
  ctx.setLineWidth(1);
  var n = pts.length;
  head(ctx, pts[n - 4], pts[n - 3], pts[n - 2], pts[n - 1]);
  if (opts.both) head(ctx, pts[2], pts[3], pts[0], pts[1]);
  if (opts.label) {
    ctx.setFont(FONT.small);
    var m = ctx.measureText(opts.label);
    var mx = (pts[0] + pts[2]) / 2 + (opts.lx || 0), my = (pts[1] + pts[3]) / 2 + (opts.ly || 0);
    ctx.setColor('#FFFFFF'); ctx.fillRect(mx - m.width / 2 - 3, my - m.height / 2 - 2, m.width + 6, m.height + 4);
    ctx.setColor('#000000'); ctx.fillText(opts.label, mx - m.width / 2, my - m.height / 2);
  }
}

function title(ctx, env, t, sub) {
  ctx.setColor('#FFFFFF'); ctx.fillRect(0, 0, env.w, env.h);
  ctx.setColor('#000000');
  ctx.setFont(FONT.title, 'bold');
  ctx.fillText(t, PAD, PAD);
  if (sub) { ctx.setFont(FONT.small); ctx.fillText(sub, PAD, PAD + 30, env.w - PAD * 2); }
  return PAD + (sub ? 56 : 36);
}

module.exports = { box: box, arrow: arrow, title: title };
