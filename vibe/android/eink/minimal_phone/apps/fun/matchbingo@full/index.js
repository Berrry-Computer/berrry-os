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

  // Retained tree (uiTreeMode): header card + one card for the status line
  // and the grid. Without a layer engine render() paints the same tree.
  layout: function (env) { return uiTreeMode(env) ? bingoTree(env) : null; },

  render: function (ctx, env) {
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, bingoTree(env));
  },
};

function bingoTree(env) {
  var s = env.state;
  var W = env.w, H = env.h;
  var y = uiHeaderHeight(env);
  var hopts = { action: { label: 'Reset', id: 'reset' } };
  var pr = env.input.pressed;  // lint-render-input: allow
  if (!(pr && pr.indexOf('sq') === 0)) pr = null;
  return ui.zstack({ key: 'bingo' }, [ui.header(env, 'WC Bingo', hopts), ui.canvas({
    key: 'grid', x: 0, y: y, w: W, h: H - y, origin: 'widget', zones: true,
    deps: [W, H, y, s.marks.join(','), pr], transition: _UI_CUT,
    draw: function (ctx) {
      ctx.setColor('#FFFFFF');
      ctx.fillRect(0, y, W, H - y);   // opaque card: AA text blends on white
      ctx.setColor('#000000');
      var won = LINES.some(function (l) { return l.every(function (i) { return s.marks[i]; }); });

      // Status line (round 4): a bold "Bingo!" when a line is complete,
      // otherwise a plain sentence-case caption with the count.
      var count = s.marks.filter(Boolean).length;
      if (won) ctx.setFont(FONT.title, 'bold'); else ctx.setFont(FONT.small);
      var lineH = textHeight(ctx);
      centerW(ctx, won ? 'Bingo!' : 'Tap squares as they happen (' + count + '/9)', y, W);
      var gy = y + lineH + GAP * 2;

      // 3x3 grid of plain keys (black = marked). The squares keep a natural
      // size (about square, a little taller at most): a tall screen leaves air
      // under the grid instead of stretching nine towers.
      var gx = PAD, gw = W - PAD * 2;
      var gh = H - gy - PAD;
      var cell = Math.floor((gw - GAP * 2) / 3);
      var cellH = Math.min(Math.floor((gh - GAP * 2) / 3), Math.round(cell * 1.15));
      for (var i = 0; i < 9; i++) {
        var col = i % 3, row = Math.floor(i / 3);
        var x = gx + col * (cell + GAP), cy = gy + row * (cellH + GAP);
        var marked = s.marks[i];
        drawButton(ctx, env, SQUARES[i], x, cy, cell, cellH, 'sq' + i, { filled: marked, size: FONT.body });
      }
    }
  }).enter({ opacity: 1, scale: 1 })]);
}

function centerW(ctx, t, y, w) {
  var m = ctx.measureText(t);
  ctx.fillText(t, Math.floor((w - m.width) / 2), Math.floor(y));
}
