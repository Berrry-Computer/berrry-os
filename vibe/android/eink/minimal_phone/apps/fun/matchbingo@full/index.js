// app.matchbingo@full — World Cup watch-party bingo. 3x3 grid of match
// events; tap a square as it happens. Complete any row/col/diagonal -> BINGO.
// State-persisted marks; tap the title rule's [reset] to clear. E-ink: filled
// = marked, fat tap targets.

var SQUARES = [
  'Goal',        'Yellow card', 'VAR check',
  'Penalty',     'Crowd wave',  'Sub < 60\'',
  'Keeper save', 'Offside',     'Red card',
];
var LINES = [
  [0,1,2],[3,4,5],[6,7,8],   // rows
  [0,3,6],[1,4,7],[2,5,8],   // cols
  [0,4,8],[2,4,6],           // diagonals
];

module.exports = {
  init: function (env) {
    initState(env, { marks: [false,false,false,false,false,false,false,false,false] });
  },

  // Input lives here; render() is draw-only. Zone ids ('reset', 'sq0'..'sq8')
  // are registered by the previous frame's drawHeader/drawButton calls.
  onInput: function (events, env) {
    return eachInputEvent(env, events, function (env) {
      var s = env.state;
      if (handleBack(env)) return true;
      var hit = env.input.hit;
      if (hit === 'reset') {
        s.marks = [false,false,false,false,false,false,false,false,false];
        return true;
      }
      if (hit && hit.indexOf('sq') === 0) {
        var i = parseInt(hit.slice(2), 10);
        if (i >= 0 && i < 9) { s.marks[i] = !s.marks[i]; return true; }
      }
      return false;
    });
  },

  render: function (ctx, env) {
    var s = env.state;
    var W = env.w, H = env.h;
    ctx.clear('#FFFFFF'); ctx.setColor('#000000');
    var y = drawHeader(ctx, env, 'WC Bingo', { action: { label: 'reset', id: 'reset' } });

    var won = LINES.some(function (l) { return l.every(function (i) { return s.marks[i]; }); });

    // status line
    ctx.setFont(FONT.body);
    var count = s.marks.filter(Boolean).length;
    centerW(ctx, won ? 'B I N G O !' : 'tap squares as they happen (' + count + '/9)', y + 4, W);
    y += 34;

    // 3x3 grid fills the rest
    var gx = PAD, gw = W - PAD * 2;
    var gh = H - y - PAD;
    var cell = Math.floor((gw - GAP * 2) / 3);
    var cellH = Math.floor((gh - GAP * 2) / 3);
    ctx.setFont(FONT.small);
    for (var i = 0; i < 9; i++) {
      var col = i % 3, row = Math.floor(i / 3);
      var x = gx + col * (cell + GAP), cy = y + row * (cellH + GAP);
      var marked = s.marks[i];
      drawButton(ctx, env, SQUARES[i], x, cy, cell, cellH, 'sq' + i, { filled: marked });
    }
  },
};

function centerW(ctx, t, y, w) {
  var m = ctx.measureText(t);
  ctx.fillText(t, Math.floor((w - m.width) / 2), Math.floor(y));
}
