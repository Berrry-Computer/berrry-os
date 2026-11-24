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

  // Retained tree (uiTreeMode): header, the day letters, the habit rows and
  // the add row (its own card: it changes on every keystroke). While the field
  // is focused on a host that draws its keyboard over the frame (Kindle) the
  // screen stays immediate: that keyboard would land under the layers.
  layout(env) { return uiTreeMode(env) && !habitsKbdOverlay(env) ? habitsTree(env) : null; },

  render(ctx, env) {
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env) || habitsKbdOverlay(env)) { uiPaintTree(ctx, env, habitsTree(env)); return; }
    // The field asserts the soft keyboard every frame while focused
    // (inputField does it while drawing; a kept card is not drawn every frame).
    if (habitsFieldFocused(env) && env.showKeyboard) env.showKeyboard('text');
  },

  destroy(env) {
    env.cancelTimers();
  }
};

function habitsFieldFocused(env) { return env.state.inputFocus === 'input_field'; }

function habitsKbdOverlay(env) {
  var caps = env.capabilities;
  return !!(caps && caps.overlayKeyboard && habitsFieldFocused(env));
}

// A retained card in widget coordinates: white under the old draw code (so
// text blends onto paper exactly as it did in the frame), its hit zones kept.
function habitsCard(key, x, y, w, h, deps, draw) {
  return ui.canvas({
    key: key, x: x, y: y, w: w, h: h, origin: 'widget', zones: true, deps: deps,
    transition: _UI_CUT,
    draw: function(c) {
      c.setColor('#FFFFFF');
      c.fillRect(x, y, w, h);
      c.setColor('#000000');
      draw(c);
    }
  }).enter({ opacity: 1, scale: 1 });
}

function habitsTree(env) {
  var W = env.w;
  var H = env.h;
  var s = env.state;
  var kids = [ui.header(env, 'Habits')];
  var y = uiHeaderSlots(env, 'Habits').top;
  var habits = s.habits;
  var now = env.system.time;
  var days = dayKeys(now);
  var today = days[6].key;
  var pressed = env.input.pressed;  // lint-render-input: allow

  // Two-line rows: the habit name gets its own line so the seven day cells
  // can be real tap targets instead of the ~20px squares that a name column
  // left room for. Everything is sized from the touch scale, so the grid
  // grows with the panel instead of shrinking into a corner.
  // Round 4: day cells are plain 2px checkboxes at a natural size (44dp,
  // never stretched on a tall screen), the X sits on the right margin
  // (drawRowClose), the streak is the row's bold key number.
  var ruleH = RULE;
  var cellGap = uiPx(env, 6);
  var delW = Math.max(uiPx(env, 28) + PAD, uiMinTouchPx(env));

  var mc = env._ctx;
  mc.save();
  mc.setFont(FONT.body, 'bold');
  var streakColW = mc.measureText('999d').width;
  mc.setFont(FONT.small);
  var smallH = mc.measureText('Mg').height;
  mc.setFont(FONT.body);
  var nameH = mc.measureText('Mg').height;
  mc.setFont(FONT.body, 'bold');
  var addW = Math.max(uiPx(env, 88), buttonWidth(mc, 'Add') + GAP * 2);
  mc.restore();

  var gridAvail = W - PAD - streakColW - GAP * 2 - delW;
  var cell = Math.max(uiPx(env, 44), uiMinTouchPx(env) - GAP);
  cell = Math.max(20, Math.min(cell, Math.floor((gridAvail - 6 * cellGap) / 7)));
  var gridW = 7 * cell + 6 * cellGap;
  var colStart = PAD;
  var streakX = colStart + gridW + GAP * 2;
  var delX = W - delW;

  var rowH = nameH + GAP + cell + GAP * 3;

  // Column headers, aligned to the cell centers below them. With no habits
  // the grid has nothing to label; the empty state stands in for it.
  var emptyY = y;
  if (habits.length) {
    var colY = y;
    y += smallH + GAP * 2;
    kids.push(habitsCard('days', 0, colY, W, y - colY, [today, W, colY, cell, cellGap, streakX], function(ctx) {
      ctx.setFont(FONT.small);
      for (var c = 0; c < 7; c++) {
        var cx = colStart + c * (cell + cellGap);
        var lm = ctx.measureText(days[c].label);
        ctx.fillText(days[c].label, cx + Math.floor((cell - lm.width) / 2), colY);
      }
      ctx.fillText('Streak', streakX, colY);
      // No second rule under the day letters: the header's rule is the one.
    }));
  }

  // Footer: the input row must stay reachable when a soft keyboard eats the
  // bottom of the screen on touch-only devices (same rule as notes@full).
  var keyboardInset = (env.system && env.system.keyboardInset) || 0;
  if (!keyboardInset && env.system && env.system.keyboardVisible &&
      env.system.hardwareKeyboard === false) {
    keyboardInset = Math.floor(H * 0.4);
  }
  keyboardInset = Math.max(0, Math.min(Math.floor(H * 0.6), keyboardInset));
  var viewH = H - keyboardInset;

  var fieldH = Math.max(uiPx(env, 44), uiMinTouchPx(env) - GAP);
  var inputY = viewH - fieldH - uiFooterBottomPad(env);
  var listBottom = inputY - GAP * 2;

  var startY = y;
  kids.push(habitsCard('rows', 0, startY, W, Math.max(1, listBottom - startY),
    [habits, today, !!keyboardInset, W, startY, listBottom, rowH, cell, pressed], function(ctx) {
    for (var h = 0; h < habits.length; h++) {
      var habit = habits[h];
      var ry = startY + h * rowH;
      if (ry + rowH > listBottom) break;

      var cellY = ry + nameH + GAP;

      ctx.setFont(FONT.body);
      ctx.fillText(truncateText(ctx, habit.name, W - PAD * 2), PAD, ry);

      for (var c2 = 0; c2 < 7; c2++) {
        var bx = colStart + c2 * (cell + cellGap);
        var checked = habit.days[days[c2].key] === true;
        var id = 'chk_' + h + '_' + c2;

        drawCheckbox(ctx, env, bx, cellY, cell, checked);

        env.hitZone(bx, cellY - Math.floor(GAP / 2), cell + cellGap, cell + GAP, id);
      }

      ctx.setFont(FONT.body, 'bold');
      ctx.fillText(streakFor(habit, now) + 'd', streakX, midTextY(ctx, cellY, cell));

      // X on the right margin, its touch lane the full height of the cells.
      drawRowClose(ctx, env, cellY - GAP, cell + GAP * 2, 'del_' + h);
    }

    if (!habits.length && !keyboardInset) {
      drawEmptyState(ctx, env, emptyY, {
        title: 'No habits yet',
        body: 'Track something you want to do every day. Tick a box each day you do it and the streak grows.',
        hint: 'Type a habit below and tap Add.'
      });
    }
  }));

  // Add habit input at bottom
  var footY = inputY - GAP * 2;
  // To the bottom edge: drawButton grows a short key to its 48px floor.
  kids.push(habitsCard('add', 0, footY, W, Math.max(inputY + fieldH, H) - footY,
    [s.inputText, habitsFieldFocused(env), W, footY, inputY, fieldH, addW,
     env.cache('_fieldSelection:input_field') || null, env.cache('_fieldCursor:input_field') || null, pressed],
    function(ctx) {
    ctx.fillRect(PAD, inputY - GAP * 2, W - PAD * 2, ruleH);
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
    drawButton(ctx, env, 'Add', PAD + fieldW + GAP, inputY, addW, fieldH, 'add_btn', { filled: true, size: FONT.body });
  }));
  return ui.zstack({ key: 'habits' }, kids);
}
