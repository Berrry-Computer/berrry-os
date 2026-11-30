// Which spreadsheet functions to build: v1 grouped by kind, then v2, then the
// ones we skip and why. Function names as wrapping chips. Preview only.
var M = require('../offhome@full/_mock.js');

var V1 = [
  ['Math', 'SUM AVERAGE MIN MAX COUNT COUNTA ROUND ROUNDUP ROUNDDOWN ABS INT MOD'],
  ['Logic', 'IF IFERROR AND OR NOT'],
  ['Conditional', 'SUMIF SUMIFS COUNTIF COUNTIFS AVERAGEIF'],
  ['Lookup', 'VLOOKUP XLOOKUP INDEX MATCH'],
  ['Text', '& CONCAT LEFT RIGHT MID LEN TRIM UPPER LOWER TEXT VALUE'],
  ['Date', 'TODAY NOW DATE YEAR MONTH DAY']
];
var V2 = 'IFS SWITCH SUMPRODUCT MEDIAN RANK HLOOKUP TEXTJOIN SUBSTITUTE FIND EOMONTH NETWORKDAYS DATEDIF PMT NPV';

// Chips that wrap inside width w; returns the y below them.
function chips(ctx, names, x, y, w, filled) {
  var cx = x, list = names.split(' '), h = 34;
  ctx.setFont(FONT.small, 'bold');
  for (var i = 0; i < list.length; i++) {
    var cw = ctx.measureText(list[i]).width + 20;
    if (cx + cw > x + w) { cx = x; y += h + 6; }
    ctx.setColor('#000000');
    if (filled) ctx.fillRoundRect(cx, y, cw, h, 6);
    else { ctx.setLineWidth(RULE); ctx.beginPath(); ctx.roundRect(cx, y, cw, h, 6); ctx.stroke(); ctx.setLineWidth(1); }
    ctx.setColor(filled ? '#FFFFFF' : '#000000');
    ctx.fillText(list[i], cx + 10, y + (h - FONT.small) / 2);
    cx += cw + 6;
  }
  ctx.setColor('#000000');
  return y + h;
}

module.exports = {
  render: function (ctx, env) {
    var W = env.w, x = PAD, w = W - PAD * 2;
    ctx.clear('#FFFFFF');
    var y = M.header(ctx, env, 'Functions: v1 (~40)') + 12;
    for (var i = 0; i < V1.length; i++) {
      ctx.setFont(FONT.small, 'bold'); ctx.fillText(V1[i][0].toUpperCase(), x, y); y += 20;
      y = chips(ctx, V1[i][1], x, y, w, true) + 10;
    }
    M.rule(ctx, x, y, w); y += 10;
    ctx.setFont(FONT.small, 'bold'); ctx.fillText('V2', x, y); y += 20;
    y = chips(ctx, V2, x, y, w, false) + 10;
    M.rule(ctx, x, y, w); y += 10;
    ctx.setFont(FONT.small, 'bold'); ctx.fillText('SKIP', x, y); y += 20;
    y = M.para(ctx, 'OFFSET INDIRECT: recalc every time. FILTER SORT UNIQUE: spill into cells.', x, y, w, FONT.small);
    M.para(ctx, 'Unsupported functions still show the value Excel saved; they go stale only if an input changes.', x, y + 2, w, FONT.small, { bold: true });
  }
};
