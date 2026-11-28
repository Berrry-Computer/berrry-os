// JS libraries for the office suite: bundled size as a bar, licence, and the
// verdict. Sizes are esbuild --minify browser bundles. Preview only.
var M = require('../offhome@full/_mock.js');

var LIBS = [
  ['fflate', 32, 'MIT', 'USE', 'zip + deflate'],
  ['SSF', 24, 'Apache', 'USE', 'Excel number formats'],
  ['cfb', 32, 'Apache', 'USE', 'old .doc/.xls/.ppt box'],
  ['papaparse', 19, 'MIT', 'MAYBE', 'CSV edge cases'],
  ['formulajs', 141, 'MIT', 'REFERENCE', 'v2 functions'],
  ['SheetJS', 1317, 'Apache', 'IMPORT', '.xls read, Save as'],
  ['saxes', 28, 'ISC', 'NO', 'no raw byte ranges'],
  ['mammoth', 322, 'BSD', 'NO', 'own .docx model'],
  ['fast-formula', 327, 'MIT', 'NO', 'too big'],
  ['HyperFormula', 0, 'GPLv3', 'NO', 'licence']
];

module.exports = {
  render: function (ctx, env) {
    var W = env.w, x = PAD, w = W - PAD * 2;
    ctx.clear('#FFFFFF');
    var y = M.header(ctx, env, 'JS libraries') + 8;
    var rh = 60, barX = x + 150, barW = 150, maxLog = Math.log(1400);
    for (var i = 0; i < LIBS.length; i++) {
      var L = LIBS[i], ry = y + i * rh, use = L[3] === 'USE';
      ctx.setFont(FONT.body, 'bold'); ctx.fillText(L[0], x, ry + 8, 145);
      ctx.setFont(FONT.small); ctx.fillText(L[2], x, ry + 34);
      if (L[1]) {
        var bw = Math.max(4, Math.round(barW * Math.log(L[1]) / maxLog));
        ctx.setColor(use ? '#000000' : '#BDBDBD'); ctx.fillRect(barX, ry + 12, bw, 14); ctx.setColor('#000000');
        ctx.setFont(FONT.small); ctx.fillText(L[1] + ' KB', barX, ry + 34);
      } else { ctx.setFont(FONT.small); ctx.fillText('n/a', barX, ry + 34); }
      ctx.setFont(FONT.small, 'bold');
      var tag = L[3], tw = ctx.measureText(tag).width + 16, tx = barX + barW + 16;
      if (use) { ctx.fillRoundRect(tx, ry + 8, tw, 26, 5); ctx.setColor('#FFFFFF'); }
      else { ctx.setLineWidth(RULE); ctx.beginPath(); ctx.roundRect(tx, ry + 8, tw, 26, 5); ctx.stroke(); ctx.setLineWidth(1); }
      ctx.fillText(tag, tx + 8, ry + 14); ctx.setColor('#000000');
      ctx.setFont(FONT.small); ctx.fillText(L[4], tx, ry + 38, x + w - tx);
      ctx.fillRect(x, ry + rh - 1, w, 1);
    }
    y += LIBS.length * rh + 8;
    M.para(ctx, 'Bar: size, log scale. Not yet run under QuickJS.', x, y, w, FONT.small);
  }
};
