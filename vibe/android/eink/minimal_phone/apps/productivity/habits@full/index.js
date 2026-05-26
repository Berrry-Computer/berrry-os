module.exports = {
  name: 'app.habits',
  params: {},

  init(env) {
    initState(env, {
      habits: [
        { name: 'Exercise', days: {} },
        { name: 'Read', days: {} },
        { name: 'Meditate', days: {} },
        { name: 'Water', days: {} }
      ],
      inputText: '',
      inputFocused: false,
      scroll: 0
    });
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    if (handleBack(env)) return;

    var y = drawHeader(ctx, env, 'Habits');
    var habits = env.state.habits;

    // Compute last 7 days (today and 6 days back)
    var now = env.system.time;
    var days = [];
    var dayLabels = ['S','M','T','W','T','F','S'];
    for (var i = 6; i >= 0; i--) {
      var d = new Date(now.getTime() - i * 86400000);
      var key = d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
      days.push({ key: key, label: dayLabels[d.getDay()] });
    }

    // Layout constants
    var boxSize = 28;
    var boxGap = GAP;
    var rowH = boxSize + GAP * 2;
    var delColW = 28;
    var streakColW = 40;
    var gridRight = W - PAD - delColW - GAP - streakColW - GAP;
    var colStart = gridRight - 7 * boxSize - 6 * boxGap;
    var nameW = colStart - PAD - GAP;

    // Column headers
    ctx.setFont(FONT.small);
    for (var c = 0; c < 7; c++) {
      var cx = colStart + c * (boxSize + boxGap);
      var lm = ctx.measureText(days[c].label);
      ctx.fillText(days[c].label, cx + Math.floor((boxSize - lm.width) / 2), y);
    }
    var streakX = gridRight + GAP;
    ctx.fillText('Str', streakX, y);
    y += FONT.small + GAP;
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + GAP;

    // Habit rows
    var startY = y;
    ctx.setFont(FONT.body);

    for (var h = 0; h < habits.length; h++) {
      var habit = habits[h];
      var ry = startY + h * rowH;

      if (ry + rowH > H - 80) break; // leave room for input

      // Name
      ctx.setFont(FONT.body);
      var nm = ctx.measureText(habit.name);
      ctx.fillText(habit.name, PAD, ry + Math.floor((boxSize - nm.height) / 2));

      // Day checkboxes
      for (var c = 0; c < 7; c++) {
        var bx = colStart + c * (boxSize + boxGap);
        var by = ry;
        var checked = habit.days[days[c].key] === true;
        var id = 'chk_' + h + '_' + c;

        if (checked) {
          ctx.fillRect(bx, by, boxSize, boxSize);
          // Draw checkmark in white
          ctx.setColor('#FFFFFF');
          ctx.setLineWidth(2);
          var mx = bx + Math.floor(boxSize * 0.28), my = by + Math.floor(boxSize * 0.55);
          var lx = bx + Math.floor(boxSize * 0.45), ly = by + Math.floor(boxSize * 0.75);
          var rx = bx + Math.floor(boxSize * 0.80), ry2 = by + Math.floor(boxSize * 0.28);
          ctx.drawLine(mx, my, lx, ly);
          ctx.drawLine(lx, ly, rx, ry2);
          ctx.setLineWidth(1);
          ctx.setColor('#000000');
        } else {
          ctx.strokeRect(bx, by, boxSize, boxSize);
        }

        if (env.input.hit === id) {
          habit.days[days[c].key] = !checked;
        }
        var hitPad = Math.max(0, Math.floor((44 - boxSize) / 2));
        env.hitZone(bx - hitPad, by - hitPad, boxSize + hitPad * 2, boxSize + hitPad * 2, id);
      }

      // Streak
      var streak = 0;
      for (var si = 0; si < 365; si++) {
        var sd = new Date(now.getTime() - si * 86400000);
        var sk = sd.getFullYear() + '-' + pad2(sd.getMonth() + 1) + '-' + pad2(sd.getDate());
        if (habit.days[sk]) streak++;
        else break;
      }
      ctx.setFont(FONT.small);
      ctx.fillText(streak + 'd', streakX, ry + Math.floor((boxSize - FONT.small) / 2));

      // Delete button
      var delIconSize = 16;
      var delX = W - PAD - delIconSize;
      var delId = 'del_' + h;
      ctx.setFont(FONT.body);
      drawIcon(ctx, 'close', delX, ry + Math.floor((boxSize - delIconSize) / 2), delIconSize, delIconSize);
      if (env.input.hit === delId) {
        habits.splice(h, 1);
        h--;
      }
      var delPad = Math.max(0, Math.floor((44 - boxSize) / 2));
      env.hitZone(delX - 14, ry - delPad, 44, boxSize + delPad * 2, delId);
    }

    // Add habit input at bottom
    var inputY = H - 60;
    ctx.fillRect(PAD, inputY - GAP, W - PAD * 2, RULE);

    var fieldW = W - PAD * 2 - 80 - GAP;
    var fieldH = 44;

    // Handle text input
    if (env.state.inputFocused) {
      if (env.input.key === 'Backspace') {
        env.state.inputText = env.state.inputText.slice(0, -1);
      } else if (env.input.key === 'Enter') {
        if (env.state.inputText.trim()) {
          habits.push({ name: env.state.inputText.trim(), days: {} });
          env.state.inputText = '';
        }
      } else if (env.input.text && env.input.text.length === 1) {
        env.state.inputText += env.input.text;
      }
    }

    if (env.input.hit === 'input_field') {
      env.state.inputFocused = true;
    } else if (env.input.hit && env.input.hit !== 'input_field') {
      env.state.inputFocused = false;
    }

    ctx.setFont(FONT.body);
    drawTextField(ctx, env, env.state.inputText, PAD, inputY, fieldW, fieldH, 'input_field', {
      focused: env.state.inputFocused,
      placeholder: 'New habit...'
    });

    ctx.setColor('#000000');
    drawButton(ctx, env, 'Add', PAD + fieldW + GAP, inputY, 80, fieldH, 'add_btn', { filled: true });

    if (env.input.hit === 'add_btn' && env.state.inputText.trim()) {
      habits.push({ name: env.state.inputText.trim(), days: {} });
      env.state.inputText = '';
    }
  },

  destroy(env) {
    env.cancelTimers();
  }
};

