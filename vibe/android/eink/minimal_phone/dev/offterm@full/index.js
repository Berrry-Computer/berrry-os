// The other half: the agent in the terminal. It reads and writes the office
// files like any code, calls vibe-data office to see/steer the open app, and
// ends with a modal chip that opens the result. Preview only.
var M = require('../offhome@full/_mock.js');

var LINES = [
  ['b', '> make the Q4 plan a board memo,'],
  ['b', '  numbers from trip budget'],
  ['', ''],
  ['m', 'Read office/trip-budget.csv'],
  ['m', 'Bash vibe-data office state'],
  ['', '  open: q4-plan.md  sel: 7-9'],
  ['m', 'Edit office/q4-plan.md +14 -6'],
  ['m', 'Bash vibe-data office open'],
  ['', '  q4-plan --line 1'],
  ['', ''],
  ['', 'Retitled, cut the intro to one'],
  ['', 'line, added the $2,711 cost.'],
  ['', 'It is open on your screen.']
];

module.exports = {
  render: function (ctx, env) {
    var W = env.w, lh = 30;
    ctx.clear('#FFFFFF');
    var y = M.header(ctx, env, 'Terminal · claude') + PAD;
    for (var i = 0; i < LINES.length; i++) {
      var t = LINES[i];
      if (t[0] === 'm') { M.mark(ctx, PAD, y + 3, 14); ctx.setFont(FONT.body, 'mono'); ctx.fillText(t[1], PAD + 24, y, W - PAD * 2 - 24); }
      else { ctx.setFont(FONT.body, t[0] === 'b' ? 'mono' : 'mono'); ctx.fillText(t[1], PAD, y, W - PAD * 2); }
      y += lh;
    }
    y += GAP;
    M.key(ctx, '>> open Q4 plan', PAD, y, 260, 56, true);
  }
};
