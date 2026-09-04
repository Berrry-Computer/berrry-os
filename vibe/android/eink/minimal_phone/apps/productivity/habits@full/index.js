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

    return field;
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

    // Two-line rows: the habit name gets its own line so the seven day cells
    // can be real tap targets instead of the ~20px squares that a name column
    // left room for. Everything is sized from the touch scale, so the grid
    // grows with the panel instead of shrinking into a corner.
    var ruleH = uiControlStroke(env);
    var cellGap = uiSize(6, env, { min: 4, max: 16 });
    var delW = uiTouchSize(env, 48, { min: 44, max: 96 });

    ctx.setFont(FONT.small);
    var streakColW = ctx.measureText('999d').width;
    var smallH = ctx.measureText('Mg').height;
    ctx.setFont(FONT.body);
    var nameH = ctx.measureText('Mg').height;

    var gridAvail = W - PAD * 2 - streakColW - GAP - delW - GAP;
    var cell = uiTouchSize(env, 56, { min: 44 });
    cell = Math.max(20, Math.min(cell, Math.floor((gridAvail - 6 * cellGap) / 7)));
    var gridW = 7 * cell + 6 * cellGap;
    var colStart = PAD;
    var streakX = colStart + gridW + GAP;
    var delIconSize = uiIconSize(env, 26, { min: 22 });
    var delX = W - PAD - delW;

    var rowH = nameH + GAP + cell + GAP * 2;

    // Column headers, aligned to the cell centers below them.
    ctx.setFont(FONT.small);
    for (var c = 0; c < 7; c++) {
      var cx = colStart + c * (cell + cellGap);
      var lm = ctx.measureText(days[c].label);
      ctx.fillText(days[c].label, cx + Math.floor((cell - lm.width) / 2), y);
    }
    ctx.fillText('Str', streakX, y);
    y += smallH + GAP;
    ctx.fillRect(PAD, y, W - PAD * 2, ruleH);
    y += ruleH + GAP;

    // Footer: the input row must stay reachable when a soft keyboard eats the
    // bottom of the screen on touch-only devices (same rule as notes@full).
    var keyboardInset = (env.system && env.system.keyboardInset) || 0;
    if (!keyboardInset && env.system && env.system.keyboardVisible &&
        env.system.hardwareKeyboard === false) {
      keyboardInset = Math.floor(H * 0.4);
    }
    keyboardInset = Math.max(0, Math.min(Math.floor(H * 0.6), keyboardInset));
    var viewH = H - keyboardInset;

    var fieldH = uiTouchSize(env, 48, { min: 44, max: 88 });
    ctx.setFont(FONT.body);
    var addW = Math.max(uiTouchSize(env, 88, { min: 80, max: 160 }), buttonWidth(ctx, 'Add'));
    var inputY = viewH - fieldH - uiFooterBottomPad(env);
    var listBottom = inputY - GAP * 2;

    var startY = y;
    for (var h = 0; h < habits.length; h++) {
      var habit = habits[h];
      var ry = startY + h * rowH;
      if (ry + rowH > listBottom) break;

      var cellY = ry + nameH + GAP;

      ctx.setFont(FONT.body);
      ctx.fillText(truncateText(ctx, habit.name, delX - PAD - GAP), PAD, ry);

      for (var c2 = 0; c2 < 7; c2++) {
        var bx = colStart + c2 * (cell + cellGap);
        var checked = habit.days[days[c2].key] === true;
        var id = 'chk_' + h + '_' + c2;

        if (checked) {
          // Solid fill reads instantly on e-ink; the notch is drawn in white
          // so a checked cell still parses as a checkbox, not a black block.
          ctx.fillRect(bx, cellY, cell, cell);
          ctx.setColor('#FFFFFF');
          ctx.setLineWidth(Math.max(3, Math.round(cell * 0.10)));
          ctx.drawLine(bx + Math.floor(cell * 0.26), cellY + Math.floor(cell * 0.52),
                       bx + Math.floor(cell * 0.44), cellY + Math.floor(cell * 0.72));
          ctx.drawLine(bx + Math.floor(cell * 0.44), cellY + Math.floor(cell * 0.72),
                       bx + Math.floor(cell * 0.76), cellY + Math.floor(cell * 0.28));
          ctx.setLineWidth(1);
          ctx.setColor('#000000');
        } else {
          ctx.setLineWidth(Math.max(2, ruleH));
          ctx.strokeRect(bx, cellY, cell, cell);
          ctx.setLineWidth(1);
        }

        env.hitZone(bx, cellY - Math.floor(GAP / 2), cell + cellGap, cell + GAP, id);
      }

      ctx.setFont(FONT.small);
      ctx.fillText(streakFor(habit, now) + 'd', streakX, cellY + Math.floor((cell - smallH) / 2));

      // The glyph stays modest; the tap target is the whole delete column.
      drawIcon(ctx, 'close', delX + Math.floor((delW - delIconSize) / 2),
               cellY + Math.floor((cell - delIconSize) / 2), delIconSize, delIconSize);
      env.hitZone(delX, cellY - GAP, delW, cell + GAP * 2, 'del_' + h);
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
