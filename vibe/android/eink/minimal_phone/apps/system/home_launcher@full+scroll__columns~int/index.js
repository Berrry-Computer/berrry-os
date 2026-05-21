var _days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
var _months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function _pushRecent(s, spec) {
  if (!s.recent) s.recent = [];
  var i = s.recent.indexOf(spec);
  if (i >= 0) s.recent.splice(i, 1);
  s.recent.unshift(spec);
  if (s.recent.length > 5) s.recent.length = 5;
}

function _labelForSpec(apps, spec) {
  for (var i = 0; i < apps.length; i++) if (apps[i].spec === spec) return apps[i].label;
  return spec;
}

module.exports = {
  name: 'app.home.launcher',
  params: { columns: 4 },

  init(env) {
    var s = env.state;
    if (!s.scrollY) s.scrollY = 0;
    if (!s.recent) s.recent = [];  // array of spec strings, most-recent first, max 5
    s.apps = [
      // Communication
      { spec: 'app.phone@full()', label: 'Phone' },
      { spec: 'app.sms@full()', label: 'SMS' },
      { spec: 'app.contacts@full()', label: 'Contacts' },
      { spec: 'app.email@full()', label: 'Email' },
      // Productivity
      { spec: 'app.notes@full()', label: 'Notes' },
      { spec: 'interactive.calculator@full+history+scientific()', label: 'Calc' },
      { spec: 'app.calendar@full()', label: 'Calendar' },
      { spec: 'app.clock@full()', label: 'Clock' },
      // Media
      { spec: 'app.camera@full()', label: 'Camera' },
      { spec: 'app.gallery@full()', label: 'Gallery' },
      { spec: 'app.music@full()', label: 'Music' },
      { spec: 'input.radio@full()', label: 'Radio' },
      { spec: 'app.recorder@full()', label: 'Record' },
      { spec: 'app.reader@full()', label: 'Reader' },
      // Internet
      { spec: 'app.browser@full()', label: 'Browser' },
      { spec: 'app.weather@full()', label: 'Weather' },
      { spec: 'app.map@full()', label: 'Map' },
      { spec: 'app.dictionary@full()', label: 'Dict' },
      // Tools
      { spec: 'app.flashlight@full()', label: 'Light' },
      { spec: 'app.files@full()', label: 'Files' },
      { spec: 'app.converter@full()', label: 'Convert' },
      { spec: 'app.habits@full()', label: 'Habits' },
      // System
      { spec: 'app.sound@full()', label: 'Sound' },
      { spec: 'app.wifi@full()', label: 'WiFi/BT' },
      { spec: 'app.settings@full()', label: 'Settings' },
      { spec: 'app.sysinfo@full()', label: 'System' },
      { spec: 'app.terminal@full()', label: 'Terminal' },
      // Games
      { spec: 'app.roguelike@full()', label: 'Rogue' },
      { spec: 'app.wordchain@full()', label: 'Words' },
      { spec: 'app.chess@full()', label: 'Chess' },
      { spec: 'app.typingrpg@full()', label: 'TypeRPG' },
      { spec: 'app.battleship@full()', label: 'Battle' },
      { spec: 'app.solitaire@full()', label: 'Solitaire' },
      { spec: 'app.minesweeper@full()', label: 'Mines' },
      { spec: 'app.paperciv@full()', label: 'PaperCiv' },
      { spec: 'app.simcity@full()', label: 'SimCity' },
      // Dev
      { spec: 'app.manual@full()', label: 'Manual' },
      { spec: 'app.multi-counter@full()', label: 'MultiCtr' },
      { spec: 'app.techdemo@full()', label: 'Demos' },
      { spec: 'app.keydebug@full()', label: 'KeyDbg' },
      { spec: 'tool.fonttest@full()', label: 'FontTest' },
      { spec: 'test.egl-service@full()', label: 'EGL Test' },
    ];
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    var SECTION = 24;   // vertical space before/after sections

    // Handle app launch
    if (env.input.hit && env.input.hit.startsWith('app:')) {
      var launchSpec = s.apps[parseInt(env.input.hit.slice(4))].spec;
      _pushRecent(s, launchSpec);
      env.navigate(launchSpec);
      return;
    }
    if (env.input.hit && env.input.hit.startsWith('recent:')) {
      var rspec = s.recent[parseInt(env.input.hit.slice(7))];
      if (rspec) {
        _pushRecent(s, rspec);
        env.navigate(rspec);
      }
      return;
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // Compute layout regions top-down
    // Masthead: title + date + thick rule + clock + double rule
    var y = SECTION;
    var mastheadTop = y;

    // Title — bold masthead
    ctx.setFont(FONT.title);
    var masthead = 'V I B E  O S';
    var mm = centerText(ctx, masthead, y, W);
    y += mm.height + GAP;

    // Date + battery
    var now = env.system ? env.system.time : new Date();
    var dateStr = _days[now.getDay()] + ', ' + _months[now.getMonth()] + ' ' + now.getDate() + ', ' + now.getFullYear();
    ctx.setFont(FONT.small);
    ctx.fillText(dateStr, PAD, y);
    if (env.battery != null) {
      var batStr = env.battery + '%';
      var batm = ctx.measureText(batStr);
      ctx.fillText(batStr, W - batm.width - PAD, y);
    }
    var dateM = ctx.measureText(dateStr);
    y += dateM.height + GAP;

    // Thick rule
    ctx.fillRect(PAD, y, W - PAD * 2, 3);
    y += 3 + GAP;

    // Hero clock
    var hours = now.getHours();
    var minutes = now.getMinutes();
    var h12 = hours % 12 || 12;
    var ampm = hours < 12 ? 'AM' : 'PM';
    var timeStr = h12 + ':' + pad2(minutes) + ' ' + ampm;
    ctx.setFont(FONT.hero);
    var tm = centerText(ctx, timeStr, y, W);
    y += tm.height + GAP;

    // Rule below clock
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + SECTION;

    // ---- RECENT SECTION ----
    ctx.setColor('#000000');
    var recentIconSize = 60;
    var recentY = y;
    ctx.fillRect(PAD, recentY, W - PAD * 2, RULE);
    y = recentY + RULE + GAP;
    ctx.setFont(FONT.section);
    var recentM = ctx.measureText('RECENT');
    ctx.fillText('RECENT', PAD, y);
    y += recentM.height + GAP;
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + GAP;

    // Row of 5 recent slots (or empty placeholders)
    var recentCols = 5;
    var recentGap = recentCols > 1 ? Math.floor((W - PAD * 2 - recentIconSize) / (recentCols - 1)) : 0;
    ctx.setFont(FONT.small);
    var recentLabelM = ctx.measureText('Mg');
    for (var ri = 0; ri < recentCols; ri++) {
      var rx = PAD + ri * recentGap;
      var rspec = s.recent[ri];
      if (rspec) {
        var rPressed = env.input.pressed === 'recent:' + ri;
        if (rPressed) ctx.fillRect(rx, y, recentIconSize, recentIconSize);
        env.renderIcon(rspec, { x: rx, y: y, w: recentIconSize, h: recentIconSize });
        ctx.setColor('#000000');
        var rlbl = _labelForSpec(s.apps, rspec);
        var rlm = ctx.measureText(rlbl);
        var rLabelCx = rx + Math.floor(recentIconSize / 2);
        ctx.fillText(rlbl, rLabelCx - Math.floor(rlm.width / 2), y + recentIconSize + GAP);
        env.hitZone(rx - GAP, y, recentIconSize + GAP * 2, recentIconSize + GAP + recentLabelM.height, 'recent:' + ri);
      } else {
        // Empty slot: thin dashed-style outline
        ctx.setColor('#CCCCCC');
        ctx.setLineWidth(1);
        ctx.strokeRect(rx, y, recentIconSize, recentIconSize);
        ctx.setColor('#000000');
      }
    }
    y += recentIconSize + GAP + recentLabelM.height + SECTION;

    // ---- APPS SECTION ----
    var appsY = y;
    ctx.fillRect(PAD, appsY, W - PAD * 2, RULE);

    y = appsY + RULE + GAP;
    ctx.setFont(FONT.section);
    var appsM = ctx.measureText('APPS');
    ctx.fillText('APPS', PAD, y);
    y += appsM.height + GAP;
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + SECTION;

    var cols = env.params.columns || 4;
    var iconSize = 80;
    ctx.setFont(FONT.small);
    var labelMetrics = ctx.measureText('Mg');
    var cellH = iconSize + GAP + labelMetrics.height + GAP;
    var apps = s.apps;
    // Distribute so first icon left edge = PAD, last icon right edge = W - PAD
    var iconGap = cols > 1 ? Math.floor((W - PAD * 2 - iconSize) / (cols - 1)) : 0;

    var dotsH = 72;
    var appsAreaH = H - y - dotsH;

    pageList(ctx, env, {
      items: apps, y: y, h: appsAreaH, rowH: cellH, cols: cols,
      renderItem: function(i, ix, iy, iw) {
        // Use custom icon spacing instead of uniform cellW
        var col = i % cols;
        var iconX = PAD + col * iconGap;

        var appPressed = env.input.pressed === 'app:' + i;
        if (appPressed) {
          ctx.fillRect(iconX, iy, iconSize, iconSize);
        }

        env.renderIcon(apps[i].spec, { x: iconX, y: iy, w: iconSize, h: iconSize });
        ctx.setColor('#000000');

        ctx.setFont(FONT.small);
        var lm = ctx.measureText(apps[i].label);
        var labelCx = iconX + Math.floor(iconSize / 2);
        ctx.fillText(apps[i].label, labelCx - Math.floor(lm.width / 2), iy + iconSize + GAP);

        env.hitZone(iconX - GAP, iy, iconSize + GAP * 2, cellH, 'app:' + i);
      }
    });

    // Re-arm timer synced to top of next minute
    var msToNextMin = (60 - now.getSeconds()) * 1000 - now.getMilliseconds();
    env.timer(Math.max(1000, msToNextMin));
  },

  destroy(env) {
    env.cancelTimers();
  }
};
 
