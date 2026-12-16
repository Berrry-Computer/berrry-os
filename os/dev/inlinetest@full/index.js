// Testbed harness for the widget-in-Claude inline render.
// Drives the REAL _inline_widgets.js (the same code the terminal uses) with a
// synthetic terminal screen, so the testbed can verify parse + inline env.render
// without a live PTY. Render via:
//   echo '{"spec":"app.inlinetest@full()","output":"/sdcard/berry-os/vibe/inlinetest.png"}' \
//     > /sdcard/berry-os/vibe/testbed.json
var inlineW = require('../../apps/system/terminal@full/_inline_widgets.js');

// A fake terminal screen exercising all three forms:
//  - a self-reserving berrry box (its line count IS the height),
//  - a `modal` box that renders as a launch chip,
//  - the single-line url form, which fills the blank rows printed below it
//    (and must stop at the next non-blank line — never covering '$ done').
var FAKE_LINES = [
  '$ weather paris',
  'Pick a city:',
  '+- berrry ------------+',
  '| @ app.ask@full      |',
  '| ? q=Pick%20a%20city |',
  '| ? a=Paris           |',
  '| ? b=Tokyo           |',
  '| ? c=NYC             |',
  '+---------------------+',
  '$ show all glyphs',
  // A modal box as an agent emits it: a blank line between every row, its
  // options in a data file (app.pick f=) so it stays short.
  '+- berrry modal ----------+',
  '',
  '| @ app.pick@full         |',
  '',
  '| ? f=pick/next.json      |',
  '',
  '+-------------------------+',
  '$ pick again',
  'vibe://app.citypick@full',
  '',
  '',
  '',
  '$ done',
  // 52-column terminal, with the modal flag on the continuation row.
  '  berrry://app.map@full?to=37.7881035,-122.4054688&n',
  '  ame=Homebrew%20Club&_rows=full',
  '$ after map'
];

module.exports = {
  name: 'app.inlinetest',
  params: {},

  render: function (ctx, env) {
    var W = env.w, H = env.h;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    ctx.setFont(FONT.title);
    var y = PAD;
    centerText(ctx, 'INLINE WIDGET TESTBED', y, W);
    y += FONT.title + GAP;
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + GAP;

    // Mono cell metrics, mirroring the terminal's drawTermLines.
    ctx.setFont(FONT.small, 'mono');
    var m = ctx.measureText('M');
    var cellH = m.height + 4;
    var x = GAP;
    var w = W - GAP * 2;
    var h = H - y - PAD;

    // Draw the fake screen text (the inline render then overdraws the url+blanks).
    for (var r = 0; r < FAKE_LINES.length; r++) {
      var ly = y + r * cellH;
      if (ly + cellH > y + h) break;
      ctx.fillText(FAKE_LINES[r], x, ly);
    }

    // Real detection + inline render (tab:0 — no live PTY, reply is a no-op here).
    var geom = { x: x, y: y, w: w, h: h, cellH: cellH, tab: 0, cols: 52 };
    var n = inlineW.renderInlineWidgets(ctx, env, FAKE_LINES, geom);
    inlineW.renderModalChips(ctx, env, FAKE_LINES, geom);  // modal boxes -> chips

    // Status line at the bottom.
    ctx.setFont(FONT.small);
    ctx.fillText('widgets rendered: ' + n, PAD, H - PAD);
  }
};
