// Font test widget — renders box-drawing and Unicode chars to verify font rendering
// Cycle through fonts with left/right arrows or tap

var FONTS = [
  'default',
  'mono',
  'Hack-Regular',
  'Hack-Bold',
  'NotoSansSymbols',
  'DroidSans',
  'DroidSansMono',
  'Roboto-Regular',
  'NotoSansSymbols-Regular-Subsetted',
  'NotoSansSymbols-Regular-Subsetted2',
];

module.exports = {
  init(env) {
    initState(env, { fontIdx: 0 });
  },

  render(ctx, env) {
    ctx.clear('#ffffff');
    var s = env.state;
    var y0 = drawHeader(ctx, env, 'Font Test');
    if (handleBack(env)) return;

    // Font cycling
    if (env.input.key === 'ArrowRight' || env.input.hit === 'next_font') {
      s.fontIdx = (s.fontIdx + 1) % FONTS.length;
    }
    if (env.input.key === 'ArrowLeft' || env.input.hit === 'prev_font') {
      s.fontIdx = (s.fontIdx - 1 + FONTS.length) % FONTS.length;
    }

    var fontName = FONTS[s.fontIdx];
    var y = y0 + GAP;

    // Font selector
    ctx.setFont(FONT.body);
    ctx.setColor('#000000');
    var label = '< ' + fontName + ' (' + (s.fontIdx + 1) + '/' + FONTS.length + ') >';
    centerText(ctx, label, y, env.w);
    env.hitZone(0, y, env.w / 2, 40, 'prev_font');
    env.hitZone(env.w / 2, y, env.w / 2, 40, 'next_font');
    y += 30;

    ctx.drawLine(PAD, y, env.w - PAD, y);
    y += GAP;

    // Set the test font
    ctx.setFont(14, fontName);
    ctx.setColor('#000000');

    // ASCII baseline
    ctx.fillText('ASCII: abcdefghijklmnopqrstuvwxyz', PAD, y); y += 18;
    ctx.fillText('       ABCDEFGHIJKLMNOPQRSTUVWXYZ', PAD, y); y += 18;
    ctx.fillText('       0123456789 !@#$%^&*()', PAD, y); y += 24;

    // Box drawing
    ctx.fillText('Box drawing:', PAD, y); y += 18;
    var boxLines = [
      '\u256D\u2500 Claude Code \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u256E',
      '\u2502                        \u2502',
      '\u2502   Welcome back!       \u2502',
      '\u2570\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u256F',
    ];
    for (var i = 0; i < boxLines.length; i++) {
      ctx.fillText(boxLines[i], PAD, y); y += 18;
    }
    y += 8;

    // Coverage check \u2014 4-column grid; "[X]" replaces glyph when measureText returns 0
    ctx.fillText('Coverage (suits, arrows, etc):', PAD, y); y += 20;
    var groups = [
      ['Suits  ', ['\u2660', '\u2665', '\u2666', '\u2663']],
      ['Arrows ', ['\u2190', '\u2191', '\u2192', '\u2193']],
      ['Check  ', ['\u2713', '\u2717', '\u2610', '\u2611']],
      ['Stars  ', ['\u2605', '\u2606', '\u273B', '\u272D']],
      ['Weather', ['\u2600', '\u2601', '\u2602', '\u26A1']],
      ['Music  ', ['\u266A', '\u266B', '\u2669', '\u266C']],
      ['Misc   ', ['\u26A0', '\u2620', '\u2693', '\u2709']],
      ['Punct  ', ['\u2014', '\u2026', '\u00B7', '\u00B0']],
      ['Money  ', ['\u20AC', '\u00A3', '\u00A5', '\u00A2']],
      ['Box    ', ['\u256D', '\u2502', '\u2500', '\u256F']],
    ];
    var colW = Math.floor((env.w - PAD * 2 - 80) / 4);
    for (var i = 0; i < groups.length; i++) {
      var label = groups[i][0];
      var chs = groups[i][1];
      ctx.fillText(label, PAD, y);
      for (var j = 0; j < chs.length; j++) {
        var ch = chs[j];
        var w = ctx.measureText(ch).width;
        var x = PAD + 80 + j * colW;
        if (w === 0) {
          ctx.fillText('[X]', x, y);
        } else {
          ctx.fillText(ch, x, y);
        }
      }
      y += 18;
    }
  },

  destroy(env) {}
};
