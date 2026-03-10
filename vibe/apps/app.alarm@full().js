export default {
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

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    if (handleBack(env)) return;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'ALARMS');

    // Handle input
    if (s.adding) {
      // Adding mode input
      if (env.input.hit === 'cancel_add' || env.input.key === 'Escape') {
        s.adding = false;
        s.editHour = '08';
        s.editMinute = '00';
        s.editField = 'hour';
      } else if (env.input.hit === 'save_add' || env.input.key === 'Enter') {
        var h = parseInt(s.editHour, 10);
        var m = parseInt(s.editMinute, 10);
        if (!isNaN(h) && !isNaN(m) && h >= 0 && h <= 23 && m >= 0 && m <= 59) {
          s.alarms.push({ hour: h, minute: m, enabled: true, label: '' });
          s.alarms.sort(function(a, b) { return a.hour * 60 + a.minute - (b.hour * 60 + b.minute); });
        }
        s.adding = false;
        s.editHour = '08';
        s.editMinute = '00';
        s.editField = 'hour';
      } else if (env.input.hit === 'field_hour') {
        s.editField = 'hour';
      } else if (env.input.hit === 'field_minute') {
        s.editField = 'minute';
      } else if (env.input.key === 'Tab' || env.input.key === 'ArrowRight' || env.input.key === 'ArrowLeft') {
        s.editField = s.editField === 'hour' ? 'minute' : 'hour';
      } else if (env.input.key === 'ArrowUp') {
        if (s.editField === 'hour') {
          var hv = (parseInt(s.editHour, 10) + 1) % 24;
          s.editHour = pad2(hv);
        } else {
          var mv = (parseInt(s.editMinute, 10) + 1) % 60;
          s.editMinute = pad2(mv);
        }
      } else if (env.input.key === 'ArrowDown') {
        if (s.editField === 'hour') {
          var hv2 = (parseInt(s.editHour, 10) + 23) % 24;
          s.editHour = pad2(hv2);
        } else {
          var mv2 = (parseInt(s.editMinute, 10) + 59) % 60;
          s.editMinute = pad2(mv2);
        }
      } else if (env.input.text && env.input.text >= '0' && env.input.text <= '9') {
        var digit = env.input.text;
        if (s.editField === 'hour') {
          var nh = s.editHour.length >= 2 ? digit : s.editHour + digit;
          if (parseInt(nh, 10) <= 23) s.editHour = nh.length >= 2 ? nh : '0' + nh;
          else s.editHour = '0' + digit;
        } else {
          var nm = s.editMinute.length >= 2 ? digit : s.editMinute + digit;
          if (parseInt(nm, 10) <= 59) s.editMinute = nm.length >= 2 ? nm : '0' + nm;
          else s.editMinute = '0' + digit;
        }
      } else if (env.input.key === 'Backspace') {
        if (s.editField === 'hour') s.editHour = '00';
        else s.editMinute = '00';
      }

      // Draw add alarm UI
      y += GAP * 2;
      ctx.setFont(FONT.section);
      centerText(ctx, 'NEW ALARM', y, W);
      var tm = ctx.measureText('NEW ALARM');
      y += tm.height + GAP * 3;

      // Hour : Minute display
      var digitW = 120;
      var digitH = 80;
      var colonW = 30;
      var totalW = digitW * 2 + colonW;
      var startX = Math.floor((W - totalW) / 2);

      // Hour box
      ctx.setFont(FONT.jumbo);
      var hourFocused = s.editField === 'hour';
      if (hourFocused) {
        ctx.fillRect(startX, y, digitW, digitH);
        ctx.setColor('#FFFFFF');
      } else {
        ctx.strokeRect(startX, y, digitW, digitH);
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
        ctx.strokeRect(startX + digitW + colonW, y, digitW, digitH);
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
      var btnH = 50;
      ctx.setFont(FONT.section);
      drawButton(ctx, env, 'CANCEL', PAD, y, btnW, btnH, 'cancel_add', {});
      drawButton(ctx, env, 'SAVE', PAD * 2 + btnW, y, btnW, btnH, 'save_add', { filled: true });

      return;
    }

    // List mode input
    if (env.input.hit === 'add_alarm' || env.input.text === '+') {
      s.adding = true;
      s.editHour = '08';
      s.editMinute = '00';
      s.editField = 'hour';
    }

    // Toggle/delete alarm hits
    for (var i = 0; i < s.alarms.length; i++) {
      if (env.input.hit === 'toggle_' + i) {
        s.alarms[i].enabled = !s.alarms[i].enabled;
      }
      if (env.input.hit === 'delete_' + i) {
        s.alarms.splice(i, 1);
        break;
      }
    }

    // Scroll
    if (env.input.swipe && env.input.swipe.active) {
      if (env.input.swipe.dir === 'up') s.scrollY += 3;
      if (env.input.swipe.dir === 'down') s.scrollY = Math.max(0, s.scrollY - 3);
    }

    y += GAP;

    // Add button
    var addBtnW = W - PAD * 2;
    var addBtnH = 46;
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
    ctx.clip(0, y, W, H - y);
    var rowH = 70;

    for (var j = 0; j < s.alarms.length; j++) {
      var alarm = s.alarms[j];
      var ry = y + j * rowH - s.scrollY * rowH;
      if (ry + rowH < y || ry > H) continue;

      // Time
      ctx.setFont(FONT.heading);
      var timeStr = pad2(alarm.hour) + ':' + pad2(alarm.minute);
      var atm = ctx.measureText(timeStr);
      ctx.fillText(timeStr, PAD, ry + Math.floor((rowH - atm.height) / 2));

      // Toggle button (ON/OFF)
      var togW = 60;
      var togH = 34;
      var togX = W - PAD - togW - 70;
      var togY = ry + Math.floor((rowH - togH) / 2);
      ctx.setFont(FONT.small);
      if (alarm.enabled) {
        ctx.fillRect(togX, togY, togW, togH);
        ctx.setColor('#FFFFFF');
        var onm = ctx.measureText('ON');
        ctx.fillText('ON', togX + Math.floor((togW - onm.width) / 2), togY + Math.floor((togH - onm.height) / 2));
        ctx.setColor('#000000');
      } else {
        ctx.strokeRect(togX, togY, togW, togH);
        var offm = ctx.measureText('OFF');
        ctx.fillText('OFF', togX + Math.floor((togW - offm.width) / 2), togY + Math.floor((togH - offm.height) / 2));
      }
      env.hitZone(togX, togY, togW, togH, 'toggle_' + j);

      // Delete button
      var delW = 50;
      var delH = 34;
      var delX = W - PAD - delW;
      var delY = ry + Math.floor((rowH - delH) / 2);
      ctx.setFont(FONT.small);
      drawButton(ctx, env, 'DEL', delX, delY, delW, delH, 'delete_' + j, {});

      // Row separator
      ctx.fillRect(PAD, ry + rowH - 1, W - PAD * 2, 1);
    }
    ctx.unclip();
  },

  icon(ctx, env) {
    var w = env.w, h = env.h;
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2) + 2;
    var r = Math.floor(Math.min(w, h) * 0.30);

    // Bell body (circle)
    ctx.drawCircle(cx, cy, r);
    ctx.drawCircle(cx, cy, r - 1);

    // Handle on top
    ctx.drawCircle(cx, cy - r - 4, 4);

    // Clapper at bottom
    ctx.fillCircle(cx, cy + r + 2, 3);
  },

  destroy(env) {
    env.cancelTimers();
  }
};

