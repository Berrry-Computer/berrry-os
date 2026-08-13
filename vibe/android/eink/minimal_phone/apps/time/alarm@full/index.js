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

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'Alarms');

    if (s.adding) {
      // Draw add alarm UI
      y += GAP * 2;
      ctx.setFont(FONT.section);
      centerText(ctx, 'NEW ALARM', y, W);
      var tm = ctx.measureText('NEW ALARM');
      y += tm.height + GAP * 3;

      // Hour : Minute display. These were fixed pixel boxes sized for 600x800,
      // so at Kindle scale FONT.jumbo overflowed them; measure instead.
      ctx.setFont(FONT.jumbo);
      var digitM = ctx.measureText('88');
      var digitW = digitM.width + PAD * 2;
      var digitH = digitM.height + PAD;
      var colonW = ctx.measureText(':').width + GAP * 2;
      var totalW = digitW * 2 + colonW;
      var startX = Math.floor((W - totalW) / 2);

      // Hour box
      ctx.setFont(FONT.jumbo);
      var hourFocused = s.editField === 'hour';
      if (hourFocused) {
        ctx.fillRect(startX, y, digitW, digitH);
        ctx.setColor('#FFFFFF');
      } else {
        ctx.setLineWidth(uiControlStroke(env));
        ctx.strokeRect(startX, y, digitW, digitH);
        ctx.setLineWidth(1);
      }
      var hm = ctx.measureText(s.editHour);
      ctx.fillText(s.editHour, startX + Math.floor((digitW - hm.width) / 2), y + Math.floor((digitH - hm.height) / 2));
      if (hourFocused) ctx.setColor('#000000');
      env.hitZone(startX, y, digitW, digitH, 'field_hour');

      // Colon
      ctx.setFont(FONT.jumbo);
      var cm = ctx.measureText(':');
      ctx.fillText(':', startX + digitW + Math.floor((colonW - cm.width) / 2), y + Math.floor((digitH - cm.height) / 2));

      // Minute box
      var minFocused = s.editField === 'minute';
      if (minFocused) {
        ctx.fillRect(startX + digitW + colonW, y, digitW, digitH);
        ctx.setColor('#FFFFFF');
      } else {
        ctx.setLineWidth(uiControlStroke(env));
        ctx.strokeRect(startX + digitW + colonW, y, digitW, digitH);
        ctx.setLineWidth(1);
      }
      var mm = ctx.measureText(s.editMinute);
      ctx.fillText(s.editMinute, startX + digitW + colonW + Math.floor((digitW - mm.width) / 2), y + Math.floor((digitH - mm.height) / 2));
      if (minFocused) ctx.setColor('#000000');
      env.hitZone(startX + digitW + colonW, y, digitW, digitH, 'field_minute');

      y += digitH + GAP;

      // Arrow hints
      ctx.setFont(FONT.small);
      centerText(ctx, 'Up/Down to adjust, Tab to switch, digits to type', y, W);
      var hintM = ctx.measureText('Up/Down');
      y += hintM.height + GAP * 3;

      // Save / Cancel buttons
      var btnW = Math.floor((W - PAD * 3) / 2);
      var btnH = uiTouchSize(env, 50, { min: 48, max: 88 });
      ctx.setFont(FONT.section);
      drawButton(ctx, env, 'CANCEL', PAD, y, btnW, btnH, 'cancel_add', {});
      drawButton(ctx, env, 'SAVE', PAD * 2 + btnW, y, btnW, btnH, 'save_add', { filled: true });

      return;
    }

    y += GAP;

    // Add button
    var addBtnW = W - PAD * 2;
    var addBtnH = uiTouchSize(env, 48, { min: 48, max: 84 });
    ctx.setFont(FONT.section);
    drawButton(ctx, env, '+ NEW ALARM', PAD, y, addBtnW, addBtnH, 'add_alarm', {});
    y += addBtnH + GAP * 2;

    // Separator
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + GAP;

    if (s.alarms.length === 0) {
      ctx.setFont(FONT.small);
      centerText(ctx, 'No alarms set', y + GAP * 3, W);
      return;
    }

    // Alarm list
    var rowH = uiTouchSize(env, 70, { min: 68, max: 120 });
    var togW = Math.max(uiTouchSize(env, 60, { min: 60, max: 104 }), buttonWidth(ctx, 'OFF'));
    var togH = uiTouchSize(env, 48, { min: 48, max: 84 });
    var delW = Math.max(uiTouchSize(env, 50, { min: 50, max: 96 }), buttonWidth(ctx, 'DEL'));
    var delH = togH;
    pageList(ctx, env, {
      items: s.alarms, y: y, h: H - y - GAP - uiPagerHeight(env), rowH: rowH, stateKey: 'scrollY', managed: true,
      renderItem: function(j, ix, iy, iw) {
        var alarm = s.alarms[j];

        // Time
        ctx.setFont(FONT.heading);
        var timeStr = pad2(alarm.hour) + ':' + pad2(alarm.minute);
        var atm = ctx.measureText(timeStr);
        ctx.fillText(timeStr, ix, iy + Math.floor((rowH - atm.height) / 2));

        // Toggle button (ON/OFF)
        var togX = W - PAD - togW - delW - GAP;
        var togY = iy + Math.floor((rowH - togH) / 2);
        ctx.setFont(FONT.small);
        if (alarm.enabled) {
          ctx.fillRect(togX, togY, togW, togH);
          ctx.setColor('#FFFFFF');
          var onm = ctx.measureText('ON');
          ctx.fillText('ON', togX + Math.floor((togW - onm.width) / 2), togY + Math.floor((togH - onm.height) / 2));
          ctx.setColor('#000000');
        } else {
          ctx.setLineWidth(uiControlStroke(env));
          ctx.strokeRect(togX, togY, togW, togH);
          ctx.setLineWidth(1);
          var offm = ctx.measureText('OFF');
          ctx.fillText('OFF', togX + Math.floor((togW - offm.width) / 2), togY + Math.floor((togH - offm.height) / 2));
        }
        env.hitZone(togX, togY, togW, togH, 'toggle_' + j);

        // Delete button
        var delX = W - PAD - delW;
        var delY = iy + Math.floor((rowH - delH) / 2);
        ctx.setFont(FONT.small);
        drawButton(ctx, env, 'DEL', delX, delY, delW, delH, 'delete_' + j, {});

        // Row separator
        ctx.fillRect(ix, iy + rowH - RULE, W - PAD * 2, RULE);
      }
    });
  },

  destroy(env) {
    env.cancelTimers();
  }
};
