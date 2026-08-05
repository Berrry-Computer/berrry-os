function dayKeys(now) {
  var dayLabels = ['S','M','T','W','T','F','S'];
  var days = [];
  for (var i = 6; i >= 0; i--) {
    var d = new Date(now.getTime() - i * 86400000);
    days.push({
      key: d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()),
      label: dayLabels[d.getDay()]
    });
  }
  return days;
}

function streakFor(habit, now) {
  var streak = 0;
  for (var si = 0; si < 365; si++) {
    var sd = new Date(now.getTime() - si * 86400000);
    var sk = sd.getFullYear() + '-' + pad2(sd.getMonth() + 1) + '-' + pad2(sd.getDate());
    if (habit.days[sk]) streak++;
    else break;
  }
  return streak;
}

function addHabit(env) {
  var name = (env.state.inputText || '').trim();
  if (!name) return false;
  env.state.habits.push({ name: name, days: {} });
  env.state.inputText = '';
  return true;
}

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
      inputFocus: null,
      scroll: 0
    });
  },

  // Input is handled here; render() is draw-only. Checkbox ids carry their
  // habit and column index, and the day keys are derived from the clock, so
  // this handler needs nothing from render.
  onInput(events, env) {
    var self = this;
    return eachInputEvent(env, events, function() {
      return self._handleInput(env);
    });
  },

  _handleInput: function(env) {
    if (handleBack(env)) return true;
    var s = env.state;
    var hit = (env.input || {}).hit;
    var habits = s.habits || [];

    var field = fieldInput(env, s, 'inputText', { id: 'input_field', focusKey: 'inputFocus' });
    if (field.submitted && addHabit(env)) return true;
    if (hit === 'add_btn' && addHabit(env)) return true;

    if (hit && hit.indexOf('chk_') === 0) {
      var parts = hit.split('_');
      var habit = habits[parseInt(parts[1], 10)];
      var days = dayKeys(env.system.time);
      var day = days[parseInt(parts[2], 10)];
      if (!habit || !day) return false;
      habit.days[day.key] = !habit.days[day.key];
      return true;
    }

    if (hit && hit.indexOf('del_') === 0) {
      var di = parseInt(hit.slice(4), 10);
      if (!(di >= 0 && di < habits.length)) return false;
      habits.splice(di, 1);
      return true;
    }

    return field.changed;
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'Habits');
    var habits = s.habits;
    var now = env.system.time;
    var days = dayKeys(now);

    // These were all fixed pixel counts, so the whole grid shrank to a corner
    // of the Kindle's 1236x1648 panel. Size everything from the touch scale and
    // the measured text instead.
    var boxSize = uiTouchSize(env, 28, { min: 28, max: 56 });
    var boxGap = GAP;
    var rowH = boxSize + GAP * 2;
    var ruleH = uiControlStroke(env);

    ctx.setFont(FONT.small);
    var streakColW = ctx.measureText('999d').width;
    var smallH = ctx.measureText('Mg').height;
    var delIconSize = uiTouchSize(env, 16, { min: 16, max: 32 });
    var delColW = delIconSize;
    var gridRight = W - PAD - delColW - GAP - streakColW - GAP;
    var colStart = gridRight - 7 * boxSize - 6 * boxGap;

    // Column headers
    for (var c = 0; c < 7; c++) {
      var cx = colStart + c * (boxSize + boxGap);
      var lm = ctx.measureText(days[c].label);
      ctx.fillText(days[c].label, cx + Math.floor((boxSize - lm.width) / 2), y);
    }
    var streakX = gridRight + GAP;
    ctx.fillText('Str', streakX, y);
    y += smallH + GAP;
    ctx.fillRect(PAD, y, W - PAD * 2, ruleH);
    y += ruleH + GAP;

    // Footer: input row + its rule, measured rather than assumed.
    var fieldH = uiTouchSize(env, 44, { min: 44, max: 76 });
    ctx.setFont(FONT.body);
    var addW = Math.max(uiTouchSize(env, 80, { min: 80, max: 140 }), buttonWidth(ctx, 'Add'));
    var inputY = H - fieldH - GAP;
    var listBottom = inputY - GAP * 2;

    var startY = y;
    for (var h = 0; h < habits.length; h++) {
      var habit = habits[h];
      var ry = startY + h * rowH;
      if (ry + rowH > listBottom) break;

      ctx.setFont(FONT.body);
      var nm = ctx.measureText(habit.name);
      ctx.fillText(truncateText(ctx, habit.name, colStart - PAD - GAP),
                   PAD, ry + Math.floor((boxSize - nm.height) / 2));

      for (var c2 = 0; c2 < 7; c2++) {
        var bx = colStart + c2 * (boxSize + boxGap);
        var checked = habit.days[days[c2].key] === true;
        var id = 'chk_' + h + '_' + c2;

        if (checked) {
          ctx.fillRect(bx, ry, boxSize, boxSize);
          ctx.setColor('#FFFFFF');
          ctx.setLineWidth(Math.max(2, Math.round(boxSize * 0.09)));
          ctx.drawLine(bx + Math.floor(boxSize * 0.28), ry + Math.floor(boxSize * 0.55),
                       bx + Math.floor(boxSize * 0.45), ry + Math.floor(boxSize * 0.75));
          ctx.drawLine(bx + Math.floor(boxSize * 0.45), ry + Math.floor(boxSize * 0.75),
                       bx + Math.floor(boxSize * 0.80), ry + Math.floor(boxSize * 0.28));
          ctx.setLineWidth(1);
          ctx.setColor('#000000');
        } else {
          ctx.setLineWidth(ruleH);
          ctx.strokeRect(bx, ry, boxSize, boxSize);
          ctx.setLineWidth(1);
        }

        var hitPad = Math.max(0, Math.floor((uiTouchSize(env, 44, { min: 44, max: 72 }) - boxSize) / 2));
        env.hitZone(bx - hitPad, ry - hitPad, boxSize + hitPad * 2, boxSize + hitPad * 2, id);
      }

      ctx.setFont(FONT.small);
      ctx.fillText(streakFor(habit, now) + 'd', streakX, ry + Math.floor((boxSize - smallH) / 2));

      var delX = W - PAD - delIconSize;
      ctx.setFont(FONT.body);
      drawIcon(ctx, 'close', delX, ry + Math.floor((boxSize - delIconSize) / 2), delIconSize, delIconSize);
      var delHitW = uiTouchSize(env, 44, { min: 44, max: 72 });
      env.hitZone(delX - Math.floor((delHitW - delIconSize) / 2), ry, delHitW, boxSize, 'del_' + h);
    }

    // Add habit input at bottom
    ctx.fillRect(PAD, inputY - GAP, W - PAD * 2, ruleH);
    ctx.setFont(FONT.body);
    var fieldW = W - PAD * 2 - addW - GAP;
    inputField(ctx, env, s, 'inputText', {
      id: 'input_field',
      focusKey: 'inputFocus',
      managed: true,
      x: PAD, y: inputY, w: fieldW, h: fieldH,
      placeholder: 'New habit...'
    });

    ctx.setColor('#000000');
    drawButton(ctx, env, 'Add', PAD + fieldW + GAP, inputY, addW, fieldH, 'add_btn', { filled: true });
  },

  destroy(env) {
    env.cancelTimers();
  }
};
