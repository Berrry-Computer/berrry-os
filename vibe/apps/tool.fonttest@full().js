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

    // Unicode symbols
    ctx.fillText('Symbols:', PAD, y); y += 18;
    var chars = [
      ['\u256D', 'U+256D box TL'],
      ['\u256E', 'U+256E box TR'],
      ['\u2500', 'U+2500 horiz'],
      ['\u2502', 'U+2502 vert'],
      ['\u276F', 'U+276F prompt'],
      ['\u25CF', 'U+25CF bullet'],
      ['\u273B', 'U+273B star'],
      ['\u00B7', 'U+00B7 middot'],
      ['\u2026', 'U+2026 ellipsis'],
    ];
    for (var i = 0; i < chars.length; i++) {
      var ch = chars[i][0], lbl = chars[i][1];
      var m = ctx.measureText(ch);
      ctx.fillText(ch + '  w=' + m.width + '  ' + lbl, PAD, y);
      y += 18;
    }
  },

  destroy(env) {}
};
