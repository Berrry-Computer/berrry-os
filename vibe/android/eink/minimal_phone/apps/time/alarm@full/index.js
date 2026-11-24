module.exports = {
  name: 'app.alarm',
  params: {},

  init(env) {
    initState(env, {
      alarms: [],
      adding: false,
      editHour: '08',
      editMinute: '00',
      editField: 'hour',
      scrollY: 0
    });
  },

  // Input is handled here; render() is draw-only. Row ids index env.state.alarms
  // directly, so nothing has to be handed over from render.
  onInput(events, env) {
    var self = this;
    return eachInputEvent(env, events, function() {
      return env.state.adding ? self._addInput(env) : self._listInput(env);
    });
  },

  _resetEdit: function(s) {
    s.editHour = '08';
    s.editMinute = '00';
    s.editField = 'hour';
  },

  _addInput: function(env) {
    var s = env.state;
    var input = env.input || {};
    var hit = input.hit;

    if (hit === 'cancel_add' || input.key === 'Escape') {
      // claimed(): leaving the add form is a sub-view dismissal, and an
      // unclaimed Escape would pop the nav stack too -- cancelling the alarm
      // AND the app.
      s.adding = false;
      this._resetEdit(s);
      return claimed();
    }
    if (hit === 'save_add' || input.key === 'Enter') {
      var h = parseInt(s.editHour, 10);
      var m = parseInt(s.editMinute, 10);
      if (!isNaN(h) && !isNaN(m) && h >= 0 && h <= 23 && m >= 0 && m <= 59) {
        s.alarms.push({ hour: h, minute: m, enabled: true, label: '' });
        s.alarms.sort(function(a, b) { return a.hour * 60 + a.minute - (b.hour * 60 + b.minute); });
      }
      s.adding = false;
      this._resetEdit(s);
      return true;
    }
    if (hit === 'field_hour') { s.editField = 'hour'; return true; }
    if (hit === 'field_minute') { s.editField = 'minute'; return true; }
    if (input.key === 'Tab' || input.key === 'ArrowRight' || input.key === 'ArrowLeft') {
      s.editField = s.editField === 'hour' ? 'minute' : 'hour';
      return true;
    }
    if (input.key === 'ArrowUp' || input.key === 'ArrowDown') {
      var up = input.key === 'ArrowUp';
      if (s.editField === 'hour') s.editHour = pad2((parseInt(s.editHour, 10) + (up ? 1 : 23)) % 24);
      else s.editMinute = pad2((parseInt(s.editMinute, 10) + (up ? 1 : 59)) % 60);
      return true;
    }
    if (input.text && input.text >= '0' && input.text <= '9') {
      var digit = input.text;
      if (s.editField === 'hour') {
        var nh = s.editHour.length >= 2 ? digit : s.editHour + digit;
        if (parseInt(nh, 10) <= 23) s.editHour = nh.length >= 2 ? nh : '0' + nh;
        else s.editHour = '0' + digit;
      } else {
        var nm = s.editMinute.length >= 2 ? digit : s.editMinute + digit;
        if (parseInt(nm, 10) <= 59) s.editMinute = nm.length >= 2 ? nm : '0' + nm;
        else s.editMinute = '0' + digit;
      }
      return true;
    }
    if (input.key === 'Backspace') {
      if (s.editField === 'hour') s.editHour = '00';
      else s.editMinute = '00';
      return true;
    }
    return false;
  },

  _listInput: function(env) {
    if (handleBack(env)) return true;
    var s = env.state;
    var input = env.input || {};
    var hit = input.hit;

    if (hit === 'add_alarm' || input.text === '+') {
      s.adding = true;
      this._resetEdit(s);
      return true;
    }
    if (hit && hit.indexOf('toggle_') === 0) {
      var ti = parseInt(hit.slice(7), 10);
      if (!s.alarms[ti]) return false;
      s.alarms[ti].enabled = !s.alarms[ti].enabled;
      return true;
    }
    if (hit && hit.indexOf('delete_') === 0) {
      var di = parseInt(hit.slice(7), 10);
      if (!s.alarms[di]) return false;
      s.alarms.splice(di, 1);
      return true;
    }
    return pageListInput(env, { stateKey: 'scrollY' });
  },

  // Round 4: a caps section label with a plain 2px "+" key at the right and
  // one rule under it (same row as Clock's Cities). Returns height consumed.
  _sectionRow: function(ctx, env, title, caption, hitId, y) {
    var W = env.w;
    var pk = uiPx(env, 44);
    ctx.setColor('#000000');
    var lx = drawCaps(ctx, env, title, PAD, y + Math.floor((pk - FONT.label) / 2));
    var kx = W - PAD - pk;
    if (caption) {
      ctx.setFont(FONT.small);
      var cap = truncateText(ctx, caption, kx - GAP * 2 - lx - GAP * 2);
      ctx.fillText(cap, kx - GAP * 2 - ctx.measureText(cap).width, midTextY(ctx, y, pk));
    }
    drawKey(ctx, env, null, kx, y, pk, pk, null, { draw: function(x0, y0, w0, h0) {
      var m = uiPx(env, 10);
      drawIcon(ctx, 'plus', x0 + m, y0 + m, w0 - m * 2, h0 - m * 2);
    } });
    var touch = Math.max(pk, uiMinTouchPx(env));
    env.hitZone(W - PAD - touch, Math.max(0, y - Math.floor((touch - pk) / 2)), touch + PAD, touch, hitId);
    drawRule(ctx, env, y + pk + GAP);
    return pk + GAP + RULE;
  },

  // Retained tree (uiTreeMode): header, then the add form (one card) or the
  // section row and the paged alarm list. Without a layer engine render()
  // paints the same tree.
  layout(env) { return uiTreeMode(env) ? this._tree(env) : null; },

  render(ctx, env) {
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, this._tree(env));
  },

  _tree: function(env) {
    var self = this;
    var W = env.w;
    var H = env.h;
    var s = env.state;
    var pressed = env.input.pressed;  // lint-render-input: allow

    var kids = [ui.header(env, 'Alarms')];
    var y = uiHeaderHeight(env);

    if (s.adding) {
      // New alarm: two digit keys (the focused one on), a plain caption hint,
      // Cancel / Save keys (Save is the primary, black).
      var formY = y;
      kids.push(alarmCard('form', 0, formY, W, H - formY,
        [s.editHour, s.editMinute, s.editField, W, H, formY, pressed], function(ctx) {
        var y = formY;
        y = sectionLabel(ctx, env, 'New alarm', y);
        y += GAP * 2;

        ctx.setFont(FONT.jumbo, 'bold');
        var digitM = ctx.measureText('88');
        var digitW = digitM.width + PAD * 2;
        var digitH = digitM.height + PAD * 2;
        var colonW = ctx.measureText(':').width + GAP * 2;
        var totalW = digitW * 2 + colonW;
        var startX = Math.floor((W - totalW) / 2);
        var minX = startX + digitW + colonW;

        drawKey(ctx, env, s.editHour, startX, y, digitW, digitH, null,
                { on: s.editField === 'hour', size: FONT.jumbo, bold: true });
        env.hitZone(startX, y, digitW, digitH, 'field_hour');
        ctx.setFont(FONT.jumbo, 'bold');
        var cm = ctx.measureText(':');
        ctx.fillText(':', startX + digitW + Math.floor((colonW - cm.width) / 2), midTextY(ctx, y, digitH));
        drawKey(ctx, env, s.editMinute, minX, y, digitW, digitH, null,
                { on: s.editField === 'minute', size: FONT.jumbo, bold: true });
        env.hitZone(minX, y, digitW, digitH, 'field_minute');
        y += digitH + GAP * 2;

        ctx.setFont(FONT.small);
        var hint = truncateText(ctx, 'Up/Down to adjust, Tab to switch, digits to type', W - PAD * 2);
        centerText(ctx, hint, y, W);
        y += textHeight(ctx) + GAP * 4;

        var btnW = Math.floor((W - PAD * 2 - GAP * 2) / 2);
        var btnH = Math.max(uiPx(env, 56), uiMinTouchPx(env));
        drawButton(ctx, env, 'Cancel', PAD, y, btnW, btnH, 'cancel_add', { size: FONT.body });
        drawButton(ctx, env, 'Save', W - PAD - btnW, y, btnW, btnH, 'save_add', { filled: true, size: FONT.body });
      }));
      return ui.zstack({ key: 'alarm' }, kids);
    }

    var onCount = 0;
    for (var oi = 0; oi < s.alarms.length; oi++) if (s.alarms[oi].enabled) onCount++;
    var rowY = y;
    var pk = uiPx(env, 44);
    y += pk + GAP + RULE;   // _sectionRow
    y += GAP;
    var empty = s.alarms.length === 0;
    kids.push(alarmCard('section', 0, rowY, W, (empty ? H : y) - rowY,
      [s.alarms.length, onCount, empty, W, H, rowY, pressed], function(ctx) {
      self._sectionRow(ctx, env, 'Alarms', s.alarms.length ? onCount + ' on' : null, 'add_alarm', rowY);
      if (empty) {
        ctx.setFont(FONT.body);
        centerText(ctx, 'No alarms set', y + GAP * 3, W);
        ctx.setFont(FONT.small);
        centerText(ctx, 'Tap + to add one', y + GAP * 4 + FONT.body + GAP, W);
      }
    }));
    if (empty) return ui.zstack({ key: 'alarm' }, kids);

    // Rows: bold time on the left, an On/Off key (on = black), X on the right
    // margin. Rows keep a natural height; extra screen goes to more rows.
    var rowH = Math.max(uiPx(env, 72), uiMinTouchPx(env));
    var togW = uiPx(env, 72);
    var togH = uiPx(env, 40);
    var closeLane = Math.max(uiPx(env, 28) + PAD, uiMinTouchPx(env));
    kids.push(ui.pageList(env, {
      items: s.alarms.length, y: y, h: H - y - GAP - uiPagerHeight(env), rowH: rowH, stateKey: 'scrollY',
      version: [s.alarms],
      renderItem: function(j, ix, iy, iw, ctx) {
        var alarm = s.alarms[j];

        ctx.setFont(FONT.heading, 'bold');
        var timeStr = pad2(alarm.hour) + ':' + pad2(alarm.minute);
        ctx.fillText(timeStr, ix, midTextY(ctx, iy, rowH));

        var togX = W - closeLane - GAP - togW;
        var togY = iy + Math.floor((rowH - togH) / 2);
        drawKey(ctx, env, alarm.enabled ? 'On' : 'Off', togX, togY, togW, togH, null,
                { on: !!alarm.enabled, size: FONT.small });
        env.hitZone(togX - GAP, iy, togW + GAP * 2, rowH, 'toggle_' + j);

        drawRowClose(ctx, env, iy, rowH, 'delete_' + j);

        ctx.fillRect(ix, iy + rowH - RULE, W - PAD * 2, RULE);
      }
    }));
    return ui.zstack({ key: 'alarm' }, kids);
  },

  destroy(env) {
    env.cancelTimers();
  }
};

// A retained card in widget coordinates: white under the old draw code (so
// text blends onto paper exactly as it did in the frame), its hit zones kept.
function alarmCard(key, x, y, w, h, deps, draw) {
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
