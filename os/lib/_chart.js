// _chart.js -- .xlsx charts drawn for e-ink (docs/office.md). Data comes
// from the live sheet model, so a chart follows edits. Series are told apart
// by fill (black, gray, hatched, outline) and line style, never by color.
//
//   data(wb, chart) -> { title, type, cats: [..], series: [{ name, values: [..] }] }
//   draw(ctx, env, d, x, y, w, h)

var F = require('_formula');
var SH = require('_sheet');

// Values of a range formula like 'Sales'!$B$2:$B$6 (one row or column).
function rangeValues(wb, ref) {
  if (!ref) return [];
  var m = /^(?:'((?:[^']|'')+)'|([^!]+))!(.+)$/.exec(ref);
  var name = m ? (m[1] != null ? m[1].replace(/''/g, "'") : m[2]) : null, addr = (m ? m[3] : ref).replace(/\$/g, '');
  var sh = wb.sheets.filter(function (s) { return name == null || s.name === name; })[0];
  if (!sh) return [];
  var q = addr.split(':'), a = F.parseAddr(q[0]), b = F.parseAddr(q[1] || q[0]);
  if (!a || !b) return [];
  var out = [];
  for (var r = a.r; r <= b.r; r++) for (var c = a.c; c <= b.c; c++) {
    var cell = sh.cells[F.addr(r, c)];
    out.push(cell ? cell.v : null);
  }
  return out;
}

function data(wb, ch) {
  var cats = rangeValues(wb, ch.series[0] && ch.series[0].cat).map(function (v, i) {
    return v == null ? String(i + 1) : F.general(v);
  });
  var series = ch.series.map(function (s, i) {
    var nm = s.name ? rangeValues(wb, s.name)[0] : s.nameText;
    return { name: nm != null ? F.general(nm) : 'Series ' + (i + 1),
             values: rangeValues(wb, s.val).map(function (v) { return typeof v === 'number' ? v : null; }) };
  });
  if (!cats.length && series[0]) cats = series[0].values.map(function (v, i) { return String(i + 1); });
  return { title: ch.title, type: ch.type, horizontal: ch.horizontal, cats: cats, series: series };
}

var SHADES = ['#000000', '#7A7A7A', '#BEBEBE', '#FFFFFF', '#404040', '#E0E0E0'];

// Series look: fill style for bars, gray shades for pie wedges, dash for lines.
var FILLS = ['solid', 'gray', 'hatch', 'outline', 'dots'];
function fillRect(ctx, x, y, w, h, i) {
  var f = FILLS[i % FILLS.length];
  ctx.setColor('#000000');
  if (f === 'solid') { ctx.fillRect(x, y, w, h); return; }
  if (f === 'gray') { ctx.setColor('#A0A0A0'); ctx.fillRect(x, y, w, h); ctx.setColor('#000000'); ctx.strokeRect(x, y, w, h); return; }
  ctx.save(); ctx.clip(x, y, w, h);
  if (f === 'hatch') for (var k = -h; k < w; k += 6) ctx.drawLine(x + k, y + h, x + k + h, y);
  if (f === 'dots') for (var yy = y + 2; yy < y + h; yy += 5) for (var xx = x + 2; xx < x + w; xx += 5) ctx.fillRect(xx, yy, 2, 2);
  ctx.restore();
  ctx.strokeRect(x, y, w, h);
}

function nice(max) {
  if (max <= 0) return 1;
  var p = Math.pow(10, Math.floor(Math.log(max) / Math.LN10)), n = max / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p;
}

function draw(ctx, env, d, x, y, w, h) {
  ctx.setColor('#000000');
  ctx.setFont(FONT.title, 'bold');
  if (d.title) { ctx.fillText(d.title, x, y, w); y += FONT.title + GAP * 2; h -= FONT.title + GAP * 2; }
  // Legend at the bottom.
  var legH = d.series.length > 1 || d.type === 'pie' ? FONT.small + GAP * 2 : 0;
  if (legH) {
    var items = d.type === 'pie' ? d.cats : d.series.map(function (s) { return s.name; }), lx = x;
    ctx.setFont(FONT.small);
    items.forEach(function (nm, i) {
      var tw = ctx.measureText(nm).width;
      var sw = FONT.small + GAP;
      if (lx + sw + tw > x + w) return;
      if (d.type === 'line') { ctx.setLineWidth(3); ctx.setLineDash(i % 2 ? [6, 4] : []); ctx.drawLine(lx, y + h - legH / 2, lx + FONT.small, y + h - legH / 2); ctx.setLineDash([]); ctx.setLineWidth(1); }
      else if (d.type === 'pie') { ctx.setColor(SHADES[i % SHADES.length]); ctx.fillRect(lx, y + h - legH + GAP, FONT.small, FONT.small); ctx.setColor('#000000'); ctx.strokeRect(lx, y + h - legH + GAP, FONT.small, FONT.small); }
      else fillRect(ctx, lx, y + h - legH + GAP, FONT.small, FONT.small, i);
      ctx.fillText(nm, lx + sw, y + h - legH + GAP);
      lx += sw + tw + GAP * 2;
    });
    h -= legH;
  }
  if (d.type === 'pie') return pie(ctx, d, x, y, w, h);
  var all = [];
  d.series.forEach(function (s) { s.values.forEach(function (v) { if (v != null) all.push(v); }); });
  // Round ticks: a 1/2/5 x 10^k step, the axis a whole number of steps.
  var hi = Math.max.apply(null, all.concat([0])), low0 = Math.min.apply(null, all.concat([0]));
  var step = nice((hi - Math.min(0, low0)) / 4 || 1);
  var top = Math.ceil(hi / step) * step || step, low = Math.floor(Math.min(0, low0) / step) * step;
  var ticks = [];
  for (var tv = low; tv <= top + step / 2; tv += step) ticks.push(Math.round(tv * 1e6) / 1e6);
  ctx.setFont(FONT.small);
  var axW = Math.max.apply(null, ticks.map(function (t) { return ctx.measureText(F.general(t)).width; })) + GAP, catH = FONT.small + GAP;
  var px = x + axW, pw = w - axW, py = y, ph = h - catH;
  ticks.forEach(function (gv) {
    var gy = py + ph - (gv - low) / (top - low) * ph;
    ctx.setColor(gv === 0 ? '#000000' : '#C8C8C8'); ctx.fillRect(px, Math.round(gy), pw, gv === 0 ? RULE : 1);
    ctx.setColor('#000000'); ctx.fillText(F.general(gv), x, gy - FONT.small / 2);
  });
  var n = d.cats.length || 1, slot = pw / n;
  d.cats.forEach(function (c, i) {
    var cw = ctx.measureText(c).width;
    if (slot > cw + 4 || i % Math.ceil((cw + 8) / slot) === 0) ctx.fillText(c, px + slot * i + (slot - Math.min(cw, slot)) / 2, py + ph + GAP / 2, slot * 2);
  });
  function yOf(v) { return py + ph - (v - low) / (top - low) * ph; }
  if (d.type === 'line') {
    d.series.forEach(function (s, si) {
      var pts = [];
      s.values.forEach(function (v, i) { if (v != null) pts.push(px + slot * i + slot / 2, yOf(v)); });
      ctx.setLineWidth(3); ctx.setLineDash(si % 2 ? [8, 5] : []);
      if (pts.length > 2) ctx.strokePolyline(pts, false);
      ctx.setLineDash([]); ctx.setLineWidth(1);
      for (var k = 0; k < pts.length; k += 2) { if (si % 2) ctx.strokeRect(pts[k] - 4, pts[k + 1] - 4, 8, 8); else ctx.fillRect(pts[k] - 4, pts[k + 1] - 4, 8, 8); }
    });
    return;
  }
  // Bars (columns), clustered.
  var ns = d.series.length, bw = Math.max(4, slot * 0.7 / ns);
  d.series.forEach(function (s, si) {
    s.values.forEach(function (v, i) {
      if (v == null) return;
      var bx = px + slot * i + slot * 0.15 + si * bw, y0 = yOf(Math.max(0, v)), y1 = yOf(Math.min(0, v));
      fillRect(ctx, Math.round(bx), Math.round(y0), Math.max(2, Math.round(bw) - 2), Math.max(1, Math.round(y1 - y0)), si);
    });
  });
}

function pie(ctx, d, x, y, w, h) {
  var vals = (d.series[0] ? d.series[0].values : []).map(function (v) { return Math.max(0, v || 0); });
  var total = vals.reduce(function (a, b) { return a + b; }, 0);
  if (!total) return;
  var r = Math.min(w, h) / 2 - GAP, cx = x + w / 2, cy = y + h / 2, a0 = -Math.PI / 2;
  var shades = SHADES;
  vals.forEach(function (v, i) {
    var a1 = a0 + v / total * Math.PI * 2;
    ctx.beginPath(); ctx.moveTo(cx, cy); ctx.arc(cx, cy, r, a0, a1, false); ctx.closePath();
    ctx.setColor(shades[i % shades.length]); ctx.fill('nonzero');
    ctx.setColor('#000000'); ctx.setLineWidth(RULE); ctx.stroke(); ctx.setLineWidth(1);
    // Percent label outside the wedge, black on white.
    var am = (a0 + a1) / 2, lx = cx + Math.cos(am) * (r + 4), ly = cy + Math.sin(am) * (r + 4);
    ctx.setFont(FONT.small, 'bold');
    var t = Math.round(v / total * 100) + '%', tw = ctx.measureText(t).width;
    if (v / total > 0.03) ctx.fillText(t, Math.cos(am) < 0 ? lx - tw : lx, ly - FONT.small / 2);
    a0 = a1;
  });
}

module.exports = { data: data, draw: draw, rangeValues: rangeValues };
