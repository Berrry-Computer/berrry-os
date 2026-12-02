// Contact sheet: every built-in icon rendered at real home-grid size (~84px)
// on white, with its label, so visual weight can be compared side by side.
var SPECS = [
  ['app.contacts@full()', 'Contacts'],
  ['app.email@full()', 'Email'],
  ['app.phone@full()', 'Phone'],
  ['app.sms@full()', 'SMS'],
  ['app.paperciv@full()', 'PaperCiv'],
  ['app.roguelike@full()', 'Rogue'],
  ['app.typingrpg@full()', 'TypeRPG'],
  ['app.battleship@full()', 'Sea Battle'],
  ['app.chess@full()', 'Chess'],
  ['app.solitaire@full()', 'Solitaire'],
  ['app.minesweeper@full()', 'Mines'],
  ['app.wordchain@full()', 'Words'],
  ['app.papercity@full()', 'Paper City'],
  ['app.browser@full()', 'Browser'],
  ['app.map@full()', 'Map'],
  ['app.sfevents@full()', 'Bay Events'],
  ['app.weather@full()', 'Weather'],
  ['app.camera@full()', 'Camera'],
  ['app.chords@full()', 'Chords'],
  ['app.gallery@full()', 'Gallery'],
  ['app.music@full()', 'Music'],
  ['app.reader@full()', 'Reader'],
  ['app.recorder@full()', 'Record'],
  ['app.calendar@full()', 'Calendar'],
  ['app.habits@full()', 'Habits'],
  ['app.notes@full()', 'Notes'],
  ['app.todo@full()', 'Todo'],
  ['app.ask@full()', 'Ask'],
  ['app.claude@full()', 'Claude'],
  ['app.settings@full()', 'Settings'],
  ['app.sound@full()', 'Sound'],
  ['app.sysinfo@full()', 'System'],
  ['app.terminal@full()', 'Terminal'],
  ['app.wifi@full()', 'WiFi'],
  ['app.alarm@full()', 'Alarm'],
  ['app.clock@full()', 'Clock'],
  ['app.stopwatch@full()', 'Stopwatch'],
  ['app.converter@full()', 'Convert'],
  ['app.dictionary@full()', 'Dict'],
  ['app.files@full()', 'Files'],
  ['app.flashlight@full()', 'Light'],
  ['app.tuner@full()', 'Tuner'],
  ['input.radio@full()', 'Radio'],
  ['interactive.calculator@full+history+scientific()', 'Calc']
];

module.exports = {
  name: 'dev.iconsheet',
  render: function(ctx, env) {
    var W = env.w, H = env.h;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    var cols = 6;
    var icon = 80;
    var cellW = Math.floor(W / cols);
    var cellH = 108;
    for (var i = 0; i < SPECS.length; i++) {
      var r = Math.floor(i / cols), c = i % cols;
      var cxp = c * cellW + Math.floor((cellW - icon) / 2);
      var cyp = 6 + r * cellH;
      env.renderIcon(SPECS[i][0], { x: cxp, y: cyp, w: icon, h: icon });
      ctx.setColor('#000000');
      ctx.setFont(11);
      var label = SPECS[i][1];
      var m = ctx.measureText(label);
      ctx.fillText(label, c * cellW + Math.floor((cellW - m.width) / 2), cyp + icon + 2);
    }
  }
};
