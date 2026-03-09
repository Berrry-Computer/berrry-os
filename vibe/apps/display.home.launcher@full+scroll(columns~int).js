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
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    // Handle app launch
    if (env.input.hit && env.input.hit.startsWith('app:')) {
      var idx = parseInt(env.input.hit.slice(4));
      env.navigate(s.apps[idx].spec);
      return;
    }

    // Scrolling
    if (env.input.swipe && env.input.swipe.active) {
      if (env.input.swipe.dir === 'up') s.scrollY += 120;
      if (env.input.swipe.dir === 'down') s.scrollY = Math.max(0, s.scrollY - 120);
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // Clock - give it proper height for font 42
    env.render('display.clock@small(format~str)', { x: 0, y: 0, w: W, h: 64, params: { format: '12h' } });

    // Date + battery line
    ctx.setFont(14);
    ctx.setColor('#000000');
    ctx.setAlpha(0.5);
    var now = new Date();
    var days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    var months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    var dateStr = days[now.getDay()] + ', ' + months[now.getMonth()] + ' ' + now.getDate();
    ctx.fillText(dateStr, 16, 76);
    if (env.battery != null) {
      var batStr = env.battery + '%';
      var bm = ctx.measureText(batStr);
      ctx.fillText(batStr, W - bm.w - 16, 76);
    }
    ctx.setAlpha(1);

    // Divider
    ctx.setAlpha(0.1);
    ctx.drawLine(16, 90, W - 16, 90);
    ctx.setAlpha(1);

    // Todos widget
    var todosY = 96;
    var todosH = 140;
    env.render('input.todos.checklist@medium+checkboxes(title~str)', {
      x: 0, y: todosY, w: W, h: todosH, params: { title: 'Today' }
    });

    // Divider
    ctx.setColor('#000000');
    ctx.setAlpha(0.1);
    ctx.drawLine(16, todosY + todosH + 4, W - 16, todosY + todosH + 4);
    ctx.setAlpha(1);

    // App grid
    var gridTop = todosY + todosH + 14;
    ctx.setColor('#000000');
    ctx.setFont(14);
    ctx.setAlpha(0.4);
    ctx.fillText('Apps', 16, gridTop + 4);
    ctx.setAlpha(1);
    gridTop += 18;

    var cols = env.params.columns || 4;
    var cellW = Math.floor((W - 32) / cols);
    var cellH = 90;
    var apps = s.apps;

    for (var i = 0; i < apps.length; i++) {
      var col = i % cols;
      var row = Math.floor(i / cols);
      var cx = 16 + col * cellW;
      var cy = gridTop + row * cellH;

      if (cy + cellH < gridTop || cy > H) continue;

      // Icon box
      var iconX = cx + Math.floor(cellW / 2);
      var iconY = cy + 22;
      var iconR = 22;
      ctx.strokeRect(iconX - iconR, iconY - iconR, iconR * 2, iconR * 2);

      // Icon letter
      ctx.setFont(22);
      var im = ctx.measureText(apps[i].icon);
      ctx.fillText(apps[i].icon, iconX - Math.floor(im.w / 2), iconY + 7);

      // Label
      ctx.setFont(12);
      var lm = ctx.measureText(apps[i].label);
      ctx.fillText(apps[i].label, iconX - Math.floor(lm.w / 2), iconY + iconR + 14);

      env.hitZone(cx, cy, cellW, cellH, 'app:' + i);
    }

    // Pomodoro at bottom
    var pomY = H - 160;
    ctx.setColor('#000000');
    ctx.setAlpha(0.1);
    ctx.drawLine(16, pomY - 6, W - 16, pomY - 6);
    ctx.setAlpha(1);
    env.render('interactive.timer.pomodoro@medium+controls+sound(duration~int,sessions~int)', {
      x: 0, y: pomY, w: W, h: 156, params: { duration: 25, sessions: 4 }
    });
  },

  destroy(env) {
    env.cancelTimers();
  }
};
