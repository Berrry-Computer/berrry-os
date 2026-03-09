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
      ];
    }
    env.timer(60000);
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    // Handle app launch
    if (env.input.hit && env.input.hit.startsWith('app:')) {
      env.navigate(s.apps[parseInt(env.input.hit.slice(4))].spec);
      return;
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    ctx.setAlpha(1);

    // Layout uses a y cursor — draw top-down, no overlaps
    var y = 0;

    // ---- SECTION 1: Todos (child widget, clears its rect) ----
    // Put it first so its ctx.clear doesn't wipe our inline draws
    var todosH = 150;
    env.render('input.todos.checklist@medium+checkboxes(title~str)', {
      x: 0, y: 0, w: W, h: todosH, params: { title: 'Today' }
    });
    y = todosH;

    // ---- SECTION 2: Pomodoro at bottom (child widget, clears its rect) ----
    var pomH = 140;
    var pomY = H - pomH;
    env.render('interactive.timer.pomodoro@medium+controls+sound(duration~int,sessions~int)', {
      x: 0, y: pomY, w: W, h: pomH, params: { duration: 25, sessions: 4 }
    });

    // ---- SECTION 3: Clock + App grid (inline, between todos and pom) ----
    ctx.setColor('#000000');

    // Clock/date bar
    y += 12;
    var now = env.system ? env.system.time : new Date();
    var hours = now.getHours();
    var minutes = now.getMinutes();
    var h12 = hours % 12 || 12;
    var ampm = hours < 12 ? 'AM' : 'PM';
    var timeStr = h12 + ':' + (minutes < 10 ? '0' : '') + minutes + ' ' + ampm;

    var days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    var months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    var dateStr = days[now.getDay()] + ', ' + months[now.getMonth()] + ' ' + now.getDate();

    ctx.setFont(22);
    ctx.fillText(timeStr, 16, y + 4);

    ctx.setFont(13);
    ctx.setAlpha(0.45);
    var dm = ctx.measureText(dateStr);
    ctx.fillText(dateStr, W - dm.w - 16, y + 8);
    ctx.setAlpha(1);

    // Battery
    if (env.battery != null) {
      ctx.setFont(11);
      ctx.setAlpha(0.35);
      var batStr = env.battery + '%';
      var batm = ctx.measureText(batStr);
      ctx.fillText(batStr, W - batm.w - 16, y + 24);
      ctx.setAlpha(1);
    }

    y += 30;

    // Divider
    ctx.setAlpha(0.08);
    ctx.drawLine(16, y, W - 16, y);
    ctx.setAlpha(1);

    // "Apps" label
    y += 6;
    ctx.setFont(13);
    ctx.setAlpha(0.35);
    ctx.fillText('Apps', 16, y + 4);
    ctx.setAlpha(1);
    y += 16;

    var cols = env.params.columns || 4;
    var cellW = Math.floor((W - 24) / cols);
    var iconSize = 52;
    var cellH = iconSize + 28;
    var apps = s.apps;

    for (var i = 0; i < apps.length; i++) {
      var col = i % cols;
      var row = Math.floor(i / cols);
      var cx = 12 + col * cellW;
      var cy = y + row * cellH;

      if (cy + cellH > pomY - 10) continue;

      // Icon box — centered in cell
      var iconCx = cx + Math.floor(cellW / 2);
      var iconCy = cy + Math.floor(iconSize / 2) + 4;
      var half = Math.floor(iconSize / 2);
      ctx.strokeRect(iconCx - half, iconCy - half, iconSize, iconSize);

      // Icon letter — use measureText for true centering
      ctx.setFont(26);
      var im = ctx.measureText(apps[i].icon);
      var textX = iconCx - Math.floor(im.w / 2);
      var textY = iconCy - Math.floor(im.h / 2);
      ctx.fillText(apps[i].icon, textX, textY);

      // Label centered below icon
      ctx.setFont(12);
      var lm = ctx.measureText(apps[i].label);
      ctx.fillText(apps[i].label, iconCx - Math.floor(lm.w / 2), iconCy + half + 6);

      env.hitZone(cx, cy, cellW, cellH, 'app:' + i);
    }

    // Divider above pomodoro
    ctx.setColor('#000000');
    ctx.setAlpha(0.08);
    ctx.drawLine(16, pomY - 6, W - 16, pomY - 6);
    ctx.setAlpha(1);
  },

  destroy(env) {
    env.cancelTimers();
  }
};
