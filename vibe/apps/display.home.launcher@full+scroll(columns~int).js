export default {
  name: 'display.home.launcher',
  params: { columns: 4 },

  init(env) {
    var s = env.state;
    if (!s.scrollY) s.scrollY = 0;
    if (!s.apps) {
      s.apps = [
        { spec: 'input.notes.editor@full+markdown+autosave(title~str)', icon: 'N', label: 'Notes' },
        { spec: 'interactive.calculator@full+history+scientific()', icon: '#', label: 'Calc' },
        { spec: 'app.stopwatch@full()', icon: 'T', label: 'Timer' },
        { spec: 'app.contacts@full()', icon: '@', label: 'Contacts' },
        { spec: 'app.weather@full()', icon: '~', label: 'Weather' },
        { spec: 'app.settings@full()', icon: '*', label: 'Settings' },
        { spec: 'app.keydebug@full()', icon: '?', label: 'KeyDbg' },
      ];
    }
    env.timer(60000);
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    // Spacing system
    var PAD = 20;       // horizontal margin
    var GAP = 8;        // small vertical gap
    var RULE_GAP = 4;   // gap between double-rule lines
    var SECTION = 16;   // vertical space before/after sections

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
    ctx.setFont(22);
    var masthead = 'V I B E  O S';
    var mm = ctx.measureText(masthead);
    ctx.fillText(masthead, Math.floor((W - mm.w) / 2), y);
    y += mm.h + GAP;

    // Date + battery
    var now = env.system ? env.system.time : new Date();
    var days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    var months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    var dateStr = days[now.getDay()] + ', ' + months[now.getMonth()] + ' ' + now.getDate() + ', ' + now.getFullYear();
    ctx.setFont(16);
    ctx.fillText(dateStr, PAD, y);
    if (env.battery != null) {
      var batStr = env.battery + '%';
      var batm = ctx.measureText(batStr);
      ctx.fillText(batStr, W - batm.w - PAD, y);
    }
    var dateM = ctx.measureText(dateStr);
    y += dateM.h + GAP;

    // Thick rule
    ctx.fillRect(PAD, y, W - PAD * 2, 3);
    y += 3 + GAP;

    // Hero clock
    var hours = now.getHours();
    var minutes = now.getMinutes();
    var h12 = hours % 12 || 12;
    var ampm = hours < 12 ? 'AM' : 'PM';
    var timeStr = h12 + ':' + (minutes < 10 ? '0' : '') + minutes + ' ' + ampm;
    ctx.setFont(42);
    var tm = ctx.measureText(timeStr);
    ctx.fillText(timeStr, Math.floor((W - tm.w) / 2), y);
    y += tm.h + GAP;

    // Double rule below clock
    ctx.fillRect(PAD, y, W - PAD * 2, 2);
    ctx.fillRect(PAD, y + 2 + RULE_GAP, W - PAD * 2, 1);
    y += 2 + RULE_GAP + 1 + GAP;

    // ---- TODOS ----
    var todosY = y;
    var pomH = 150;
    var pomY = H - pomH;
    var todosH = Math.min(160, Math.floor((pomY - todosY - SECTION * 3) * 0.4));

    env.render('input.todos.checklist@medium+checkboxes(title~str)', {
      x: 0, y: todosY, w: W, h: todosH, params: { title: 'Today' }
    });

    // Double rule below todos (drawn after child clears)
    // We'll draw all rules after children

    // ---- POMODORO ----
    env.render('interactive.timer.pomodoro@medium+controls+sound(duration~int,sessions~int)', {
      x: 0, y: pomY, w: W, h: pomH, params: { duration: 25, sessions: 4 }
    });

    // ---- APPS SECTION (drawn after children) ----
    ctx.setColor('#000000');

    // Double rule below todos
    var appsY = todosY + todosH;
    ctx.fillRect(PAD, appsY, W - PAD * 2, 2);
    ctx.fillRect(PAD, appsY + 2 + RULE_GAP, W - PAD * 2, 1);

    y = appsY + 2 + RULE_GAP + 1 + SECTION;
    ctx.setFont(20);
    var appsM = ctx.measureText('APPS');
    ctx.fillText('APPS', PAD, y);
    y += appsM.h + GAP;
    ctx.fillRect(PAD, y, W - PAD * 2, 1);
    y += 1 + SECTION;

    var cols = env.params.columns || 4;
    var iconSize = 80;
    ctx.setFont(16);
    var labelMetrics = ctx.measureText('Mg');
    var cellH = iconSize + GAP + labelMetrics.h + SECTION;
    var apps = s.apps;
    // Distribute so first icon left edge = PAD, last icon right edge = W - PAD
    var gap = cols > 1 ? Math.floor((W - PAD * 2 - iconSize) / (cols - 1)) : 0;

    for (var i = 0; i < apps.length; i++) {
      var col = i % cols;
      var row = Math.floor(i / cols);
      var iconX = PAD + col * gap;
      var cy = y + row * cellH;

      if (cy + cellH > pomY - SECTION) continue;

      var iconCx = iconX + Math.floor(iconSize / 2);
      var iconCy = cy + Math.floor(iconSize / 2);
      var half = Math.floor(iconSize / 2);
      var appPressed = (env.input.pressed || env.input.hit) === 'app:' + i;

      if (appPressed) {
        ctx.fillRect(iconCx - half, iconCy - half, iconSize, iconSize);
        ctx.setColor('#FFFFFF');
      } else {
        ctx.strokeRect(iconCx - half, iconCy - half, iconSize, iconSize);
      }

      ctx.setFont(28);
      var im = ctx.measureText(apps[i].icon);
      ctx.fillText(apps[i].icon, iconCx - Math.floor(im.w / 2), iconCy - Math.floor(im.h / 2));
      if (appPressed) ctx.setColor('#000000');

      ctx.setFont(16);
      var lm = ctx.measureText(apps[i].label);
      ctx.fillText(apps[i].label, iconCx - Math.floor(lm.w / 2), iconCy + half + GAP);

      env.hitZone(iconX - GAP, cy, iconSize + GAP * 2, cellH, 'app:' + i);
    }

    // Double rule above pomodoro
    ctx.fillRect(PAD, pomY - RULE_GAP - 2, W - PAD * 2, 2);
    ctx.fillRect(PAD, pomY - 1, W - PAD * 2, 1);
  },

  destroy(env) {
    env.cancelTimers();
  }
};
