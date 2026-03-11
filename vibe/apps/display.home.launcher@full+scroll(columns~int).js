var _days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
var _months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export default {
  name: 'display.home.launcher',
  params: { columns: 4 },

  init(env) {
    var s = env.state;
    if (!s.scrollY) s.scrollY = 0;
    s.apps = [
      { spec: 'input.notes.editor@full+markdown+autosave(title~str)', label: 'Notes' },
      { spec: 'interactive.calculator@full+history+scientific()', label: 'Calc' },
      { spec: 'app.stopwatch@full()', label: 'Timer' },
      { spec: 'app.alarm@full()', label: 'Alarm' },
      { spec: 'app.calendar@full()', label: 'Calendar' },
      { spec: 'app.contacts@full()', label: 'Contacts' },
      { spec: 'app.weather@full()', label: 'Weather' },
      { spec: 'app.music@full()', label: 'Music' },
      { spec: 'app.reader@full()', label: 'Reader' },
      { spec: 'app.dictionary@full()', label: 'Dict' },
      { spec: 'app.habits@full()', label: 'Habits' },
      { spec: 'app.converter@full()', label: 'Convert' },
      { spec: 'app.morse@full()', label: 'Morse' },
      { spec: 'app.flashlight@full()', label: 'Light' },
      { spec: 'app.files@full()', label: 'Files' },
      { spec: 'app.sysinfo@full()', label: 'System' },
      { spec: 'interactive.timer.pomodoro@medium+controls+sound(duration~int,sessions~int)', label: 'Pomodoro' },
      { spec: 'app.settings@full()', label: 'Settings' },
      { spec: 'app.terminal@full()', label: 'Term' },
      { spec: 'app.roguelike@full()', label: 'Rogue' },
      { spec: 'app.wordchain@full()', label: 'Words' },
      { spec: 'app.chess@full()', label: 'Chess' },
      { spec: 'app.typingrpg@full()', label: 'TypeRPG' },
      { spec: 'app.battleship@full()', label: 'Battle' },
      { spec: 'app.techdemo@full()', label: 'TechDemo' },
      { spec: 'app.designsystem@full()', label: 'Design' },
      { spec: 'app.keydebug@full()', label: 'KeyDbg' },
    ];
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    var RULE_GAP = 4;   // gap between double-rule lines
    var SECTION = 24;   // vertical space before/after sections

    // Handle app launch
    if (env.input.hit && env.input.hit.startsWith('app:')) {
      env.navigate(s.apps[parseInt(env.input.hit.slice(4))].spec);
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

    // Double rule below clock
    ctx.fillRect(PAD, y, W - PAD * 2, 2);
    ctx.fillRect(PAD, y + 2 + RULE_GAP, W - PAD * 2, 1);
    y += 2 + RULE_GAP + 1 + SECTION;

    // ---- TODOS ----
    var todosY = y;
    var todosH = Math.min(220, Math.floor((H - todosY - SECTION * 3) * 0.35));

    env.render('input.todos.checklist@medium+checkboxes(title~str)', {
      x: 0, y: todosY, w: W, h: todosH, params: { title: 'Today' }
    });

    // ---- APPS SECTION (drawn after children) ----
    ctx.setColor('#000000');

    // Double rule below todos
    var appsY = todosY + todosH + SECTION;
    ctx.fillRect(PAD, appsY, W - PAD * 2, 2);
    ctx.fillRect(PAD, appsY + 2 + RULE_GAP, W - PAD * 2, 1);

    y = appsY + 2 + RULE_GAP + 1 + SECTION;
    ctx.setFont(FONT.section);
    var appsM = ctx.measureText('APPS');
    ctx.fillText('APPS', PAD, y);
    y += appsM.height + GAP;
    ctx.fillRect(PAD, y, W - PAD * 2, 1);
    y += 1 + SECTION;

    var cols = env.params.columns || 4;
    var iconSize = 80;
    ctx.setFont(FONT.small);
    var labelMetrics = ctx.measureText('Mg');
    var cellH = iconSize + GAP + labelMetrics.height + SECTION;
    var apps = s.apps;
    // Distribute so first icon left edge = PAD, last icon right edge = W - PAD
    var gap = cols > 1 ? Math.floor((W - PAD * 2 - iconSize) / (cols - 1)) : 0;

    // Page-based scroll (e-book style)
    var appsTop = y;
    var dotsH = 40;
    var appsAreaH = H - appsTop - dotsH;
    var visibleRows = Math.floor(appsAreaH / cellH);
    if (visibleRows < 1) visibleRows = 1;
    var pageH = visibleRows * cellH;
    var totalRows = Math.ceil(apps.length / cols);
    var totalPages = Math.ceil(totalRows / visibleRows);
    if (!s.page) s.page = 0;
    var k = env.input.key;
    if (k === 'ArrowDown' || k === ' ') s.page = Math.min(totalPages - 1, s.page + 1);
    if (k === 'ArrowUp' || k === 'Backspace') s.page = Math.max(0, s.page - 1);
    if (env.input.swipe && env.input.swipe.active) {
      if (env.input.swipe.dir === 'left') s.page = Math.min(totalPages - 1, s.page + 1);
      if (env.input.swipe.dir === 'right') s.page = Math.max(0, s.page - 1);
    }
    var scrollY = s.page * pageH;

    ctx.clip(0, appsTop, W, visibleRows * cellH);

    for (var i = 0; i < apps.length; i++) {
      var col = i % cols;
      var row = Math.floor(i / cols);
      var iconX = PAD + col * gap;
      var cy = y + row * cellH - scrollY;

      if (cy + cellH <= appsTop || cy >= appsTop + visibleRows * cellH) continue;

      var appPressed = env.input.pressed === 'app:' + i;

      if (appPressed) {
        ctx.fillRect(iconX, cy, iconSize, iconSize);
      }

      env.renderIcon(apps[i].spec, { x: iconX, y: cy, w: iconSize, h: iconSize });
      ctx.setColor('#000000');

      ctx.setFont(FONT.small);
      var lm = ctx.measureText(apps[i].label);
      var labelCx = iconX + Math.floor(iconSize / 2);
      ctx.fillText(apps[i].label, labelCx - Math.floor(lm.width / 2), cy + iconSize + GAP);

      env.hitZone(iconX - GAP, cy, iconSize + GAP * 2, cellH, 'app:' + i);
    }

    ctx.unclip();

    // Page indicator dots (bottom center)
    if (totalPages > 1) {
      var dotR = 4;
      var dotGap = 12;
      var dotsW = totalPages * (dotR * 2) + (totalPages - 1) * dotGap;
      var dotX = Math.floor((W - dotsW) / 2);
      var dotY = H - dotR * 2 - PAD;
      for (var p = 0; p < totalPages; p++) {
        var dx = dotX + p * (dotR * 2 + dotGap);
        if (p === s.page) {
          ctx.fillRect(dx, dotY, dotR * 2, dotR * 2);
        } else {
          ctx.strokeRect(dx, dotY, dotR * 2, dotR * 2);
        }
      }
    }

    // Re-arm timer synced to top of next minute
    var msToNextMin = (60 - now.getSeconds()) * 1000 - now.getMilliseconds();
    env.timer(Math.max(1000, msToNextMin));
  },

  destroy(env) {
    env.cancelTimers();
  }
};
