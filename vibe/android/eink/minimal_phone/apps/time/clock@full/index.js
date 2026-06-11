var android = require('./_android.js');

var TABS = ['CLOCK', 'ALARM', 'TIMER', 'POMO'];

var ZONES_PRESET = [
  { city: 'UTC', offset: 0 },
  { city: 'London', offset: 0 },
  { city: 'Paris', offset: 1 },
  { city: 'Berlin', offset: 1 },
  { city: 'Moscow', offset: 3 },
  { city: 'Dubai', offset: 4 },
  { city: 'Mumbai', offset: 5.5 },
  { city: 'Shanghai', offset: 8 },
  { city: 'Tokyo', offset: 9 },
  { city: 'Sydney', offset: 11 },
  { city: 'Auckland', offset: 13 },
  { city: 'New York', offset: -5 },
  { city: 'Chicago', offset: -6 },
  { city: 'Denver', offset: -7 },
  { city: 'LA', offset: -8 },
  { city: 'Honolulu', offset: -10 }
];

var TIMER_PRESETS = [
  { label: '1m', secs: 60 },
  { label: '5m', secs: 300 },
  { label: '10m', secs: 600 },
  { label: '30m', secs: 1800 }
];

var POMO_PRESETS = [15, 25, 50];

function formatOffset(off) {
  var sign = off >= 0 ? '+' : '-';
  var abs = Math.abs(off);
  var h = Math.floor(abs);
  var m = Math.round((abs - h) * 60);
  return sign + h + ':' + pad2(m);
}

function drawTabBar(ctx, env, tab, timerRunning, pomoRunning) {
  var W = env.w;

  // Back button row — match stdlib drawHeader style: chevron + "Back" label
  var backH = 32;
  ctx.setFont(FONT.back);
  drawIcon(ctx, 'back', PAD, 2, 18, backH - 4);
  ctx.setColor('#000000');
  ctx.fillText('Back', PAD + 22, 2 + Math.floor((backH - FONT.back) / 2));
  env.hitZone(0, 0, PAD + 22 + ctx.measureText('Back').width + GAP, backH, 'back_btn');

  // Title
  ctx.setFont(FONT.section);
  centerText(ctx, 'CLOCK', 6, W);

  var y0 = backH + GAP;

  // Tabs
  var tabH = 38;
  var tabW = Math.floor((W - PAD * 2) / TABS.length);

  ctx.setFont(FONT.small);
  for (var i = 0; i < TABS.length; i++) {
    var tx = PAD + i * tabW;
    var label = TABS[i];
    var dot = (i === 2 && timerRunning) || (i === 3 && pomoRunning);
    if (dot) label = label + '\u2022';

    if (i === tab) {
      ctx.setColor('#000000');
      ctx.fillRect(tx, y0, tabW, tabH);
      ctx.setColor('#FFFFFF');
    } else {
      ctx.setColor('#000000');
      ctx.strokeRect(tx, y0, tabW, tabH);
    }
    var tm = ctx.measureText(label);
    ctx.fillText(label, tx + Math.floor((tabW - tm.width) / 2), y0 + Math.floor((tabH - tm.height) / 2));
    ctx.setColor('#000000');
    env.hitZone(tx, y0, tabW, tabH, 'tab_' + i);
  }

  var bottomY = y0 + tabH;
  ctx.fillRect(PAD, bottomY, W - PAD * 2, RULE);
  return bottomY + RULE + GAP;
}

// ── Clock tab ──
function renderClock(ctx, env, y) {
  var W = env.w, H = env.h, s = env.state;

  var now = env.system.time;
  var msToNextMin = (60 - now.getSeconds()) * 1000 - now.getMilliseconds();
  env.timer(Math.max(1000, msToNextMin));

  var hours = now.getHours();
  var minutes = now.getMinutes();
  var display = pad2(hours) + ':' + pad2(minutes);

  // Current time
  ctx.setFont(FONT.jumbo);
  var tm = ctx.measureText(display);
  ctx.fillText(display, Math.floor((W - tm.width) / 2), y);
  y += tm.height + GAP;

  // Date
  var days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var dateStr = days[now.getDay()] + ', ' + months[now.getMonth()] + ' ' + now.getDate();
  ctx.setFont(FONT.body);
  centerText(ctx, dateStr, y, W);
  var dm = ctx.measureText(dateStr);
  y += dm.height + GAP * 2;

  ctx.fillRect(PAD, y, W - PAD * 2, RULE);
  y += RULE + GAP;

  if (s.addingZone) {
    // Zone picker
    ctx.setFont(FONT.section);
    centerText(ctx, 'ADD TIME ZONE', y, W);
    var hm = ctx.measureText('ADD TIME ZONE');
    y += hm.height + GAP;
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + GAP;

    // Filter out already-added zones
    var available = [];
    for (var i = 0; i < ZONES_PRESET.length; i++) {
      var already = false;
      for (var j = 0; j < s.zones.length; j++) {
        if (s.zones[j].city === ZONES_PRESET[i].city) { already = true; break; }
      }
      if (!already) available.push(ZONES_PRESET[i]);
    }

    if (available.length === 0) {
      ctx.setFont(FONT.small);
      centerText(ctx, 'All zones added', y + GAP * 2, W);
      return;
    }

    var rowH = 50;
    scrollList(ctx, env, {
      items: available, y: y, h: H - y, rowH: rowH, stateKey: 'zoneScroll',
      renderItem: function(idx, ix, iy, iw) {
        var z = available[idx];
        ctx.setFont(FONT.body);
        ctx.fillText(z.city, ix, iy + Math.floor((rowH - 18) / 2));
        rightText(ctx, formatOffset(z.offset), iy + Math.floor((rowH - 18) / 2), W);
        env.hitZone(ix, iy, W - PAD * 2, rowH, 'addzone_' + idx);
        ctx.fillRect(ix, iy + rowH - RULE, W - PAD * 2, RULE);
      }
    });

    // Handle zone selection
    for (var k = 0; k < available.length; k++) {
      if (env.input.hit === 'addzone_' + k) {
        s.zones.push({ city: available[k].city, offset: available[k].offset });
        s.addingZone = false;
        break;
      }
    }
    return;
  }

  // Add zone button
  var btnH = 40;
  ctx.setFont(FONT.body);
  drawButton(ctx, env, '+ ADD ZONE', PAD, y, W - PAD * 2, btnH, 'add_zone', {});
  y += btnH + GAP;

  if (env.input.hit === 'add_zone') {
    s.addingZone = true;
    s.zoneScroll = 0;
  }

  if (s.zones.length === 0) {
    ctx.setFont(FONT.small);
    centerText(ctx, 'No time zones added', y + GAP * 2, W);
    return;
  }

  // Zone list
  var localOffset = -now.getTimezoneOffset() / 60;
  var rowH2 = 50;
  scrollList(ctx, env, {
    items: s.zones, y: y, h: H - y, rowH: rowH2, stateKey: 'zoneListScroll',
    renderItem: function(idx, ix, iy, iw) {
      var z = s.zones[idx];
      var zoneHours = hours + (z.offset - localOffset);
      var zoneMins = minutes + Math.round(((z.offset - localOffset) % 1) * 60);
      if (zoneMins >= 60) { zoneMins -= 60; zoneHours++; }
      if (zoneMins < 0) { zoneMins += 60; zoneHours--; }
      zoneHours = ((zoneHours % 24) + 24) % 24;

      ctx.setFont(FONT.body);
      ctx.fillText(z.city, ix, iy + Math.floor((rowH2 - 18) / 2));

      // Delete button at the right edge
      var delSz = 30;
      var delX = W - PAD - delSz;
      var delY = iy + Math.floor((rowH2 - delSz) / 2);
      drawIcon(ctx, 'delete', delX, delY, delSz, delSz);
      env.hitZone(delX - GAP, iy, delSz + GAP * 2, rowH2, 'delzone_' + idx);

      // Right-aligned offset, then time — both to the left of the delete button
      var rightEdge = delX - GAP * 2;
      var offsetStr = formatOffset(z.offset);
      ctx.setFont(FONT.small);
      var ofsm = ctx.measureText(offsetStr);
      ctx.fillText(offsetStr, rightEdge - ofsm.width, iy + Math.floor((rowH2 - 16) / 2));

      var zoneTime = pad2(zoneHours) + ':' + pad2(zoneMins);
      ctx.setFont(FONT.body);
      var ztm = ctx.measureText(zoneTime);
      ctx.fillText(zoneTime, rightEdge - ofsm.width - GAP * 2 - ztm.width, iy + Math.floor((rowH2 - 18) / 2));

      ctx.fillRect(ix, iy + rowH2 - RULE, W - PAD * 2, RULE);
    }
  });

  // Handle zone deletion
  for (var d = 0; d < s.zones.length; d++) {
    if (env.input.hit === 'delzone_' + d) {
      s.zones.splice(d, 1);
      break;
    }
  }
}

// ── Alarm tab ──
function renderAlarm(ctx, env, y) {
  var W = env.w, H = env.h, s = env.state;

  if (s.alarmAdding) {
    // Edit alarm sub-screen
    if (env.input.hit === 'alarm_cancel' || env.input.key === 'Escape') {
      s.alarmAdding = false;
      return;
    }
    if (env.input.hit === 'alarm_save' || env.input.key === 'Enter') {
      var h = parseInt(s.alarmEditH, 10);
      var m = parseInt(s.alarmEditM, 10);
      if (!isNaN(h) && !isNaN(m) && h >= 0 && h <= 23 && m >= 0 && m <= 59) {
        var id = s.alarmNextId++;
        s.alarms.push({ id: id, hour: h, minute: m, enabled: true });
        s.alarms.sort(function(a, b) { return a.hour * 60 + a.minute - (b.hour * 60 + b.minute); });
        android.scheduleAlarm(env, id, h, m);
      }
      s.alarmAdding = false;
      return;
    }
    if (env.input.hit === 'afield_hour') s.alarmEditField = 'hour';
    if (env.input.hit === 'afield_min') s.alarmEditField = 'min';
    if (env.input.key === 'Tab' || env.input.key === 'ArrowRight' || env.input.key === 'ArrowLeft') {
      s.alarmEditField = s.alarmEditField === 'hour' ? 'min' : 'hour';
    }
    if (env.input.key === 'ArrowUp') {
      if (s.alarmEditField === 'hour') s.alarmEditH = pad2((parseInt(s.alarmEditH, 10) + 1) % 24);
      else s.alarmEditM = pad2((parseInt(s.alarmEditM, 10) + 1) % 60);
    }
    if (env.input.key === 'ArrowDown') {
      if (s.alarmEditField === 'hour') s.alarmEditH = pad2((parseInt(s.alarmEditH, 10) + 23) % 24);
      else s.alarmEditM = pad2((parseInt(s.alarmEditM, 10) + 59) % 60);
    }
    if (env.input.text && env.input.text >= '0' && env.input.text <= '9') {
      var digit = env.input.text;
      if (s.alarmEditField === 'hour') {
        var nh = s.alarmEditH.length >= 2 ? digit : s.alarmEditH + digit;
        s.alarmEditH = parseInt(nh, 10) <= 23 ? (nh.length >= 2 ? nh : '0' + nh) : '0' + digit;
      } else {
        var nm = s.alarmEditM.length >= 2 ? digit : s.alarmEditM + digit;
        s.alarmEditM = parseInt(nm, 10) <= 59 ? (nm.length >= 2 ? nm : '0' + nm) : '0' + digit;
      }
    }
    if (env.input.key === 'Backspace') {
      if (s.alarmEditField === 'hour') s.alarmEditH = '00';
      else s.alarmEditM = '00';
    }

    y += GAP;
    ctx.setFont(FONT.section);
    centerText(ctx, 'NEW ALARM', y, W);
    var lm = ctx.measureText('NEW ALARM');
    y += lm.height + GAP * 3;

    var digitW = 120, digitH = 80, colonW = 30;
    var totalW = digitW * 2 + colonW;
    var startX = Math.floor((W - totalW) / 2);

    // Hour box
    ctx.setFont(FONT.jumbo);
    var hourFoc = s.alarmEditField === 'hour';
    if (hourFoc) {
      ctx.fillRect(startX, y, digitW, digitH);
      ctx.setColor('#FFFFFF');
    } else {
      ctx.strokeRect(startX, y, digitW, digitH);
    }
    var hm = ctx.measureText(s.alarmEditH);
    ctx.fillText(s.alarmEditH, startX + Math.floor((digitW - hm.width) / 2), y + Math.floor((digitH - hm.height) / 2));
    if (hourFoc) ctx.setColor('#000000');
    env.hitZone(startX, y, digitW, digitH, 'afield_hour');

    // Colon
    var cm = ctx.measureText(':');
    ctx.fillText(':', startX + digitW + Math.floor((colonW - cm.width) / 2), y + Math.floor((digitH - cm.height) / 2));

    // Minute box
    var minFoc = s.alarmEditField === 'min';
    if (minFoc) {
      ctx.fillRect(startX + digitW + colonW, y, digitW, digitH);
      ctx.setColor('#FFFFFF');
    } else {
      ctx.strokeRect(startX + digitW + colonW, y, digitW, digitH);
    }
    var mm = ctx.measureText(s.alarmEditM);
    ctx.fillText(s.alarmEditM, startX + digitW + colonW + Math.floor((digitW - mm.width) / 2), y + Math.floor((digitH - mm.height) / 2));
    if (minFoc) ctx.setColor('#000000');
    env.hitZone(startX + digitW + colonW, y, digitW, digitH, 'afield_min');

    y += digitH + GAP;
    ctx.setFont(FONT.small);
    centerText(ctx, 'Up/Down adjust, Tab switch, digits type', y, W);
    var hintM = ctx.measureText('Up');
    y += hintM.height + GAP * 3;

    var btnW = Math.floor((W - PAD * 3) / 2);
    var btnH = 50;
    ctx.setFont(FONT.section);
    drawButton(ctx, env, 'CANCEL', PAD, y, btnW, btnH, 'alarm_cancel', {});
    drawButton(ctx, env, 'SAVE', PAD * 2 + btnW, y, btnW, btnH, 'alarm_save', { filled: true });
    return;
  }

  // List mode
  if (env.input.hit === 'add_alarm' || env.input.text === '+') {
    s.alarmAdding = true;
    s.alarmEditH = '08';
    s.alarmEditM = '00';
    s.alarmEditField = 'hour';
  }

  for (var i = 0; i < s.alarms.length; i++) {
    if (env.input.hit === 'atoggle_' + i) {
      var al = s.alarms[i];
      al.enabled = !al.enabled;
      if (al.enabled) android.scheduleAlarm(env, al.id, al.hour, al.minute);
      else android.cancelAlarm(env, al.id);
    }
    if (env.input.hit === 'adel_' + i) {
      android.cancelAlarm(env, s.alarms[i].id);
      s.alarms.splice(i, 1);
      break;
    }
  }

  var btnAH = 46;
  ctx.setFont(FONT.section);
  drawButton(ctx, env, '+ NEW ALARM', PAD, y, W - PAD * 2, btnAH, 'add_alarm', {});
  y += btnAH + GAP;
  ctx.fillRect(PAD, y, W - PAD * 2, RULE);
  y += RULE + GAP;

  if (s.alarms.length === 0) {
    ctx.setFont(FONT.small);
    centerText(ctx, 'No alarms set', y + GAP * 3, W);
    return;
  }

  var rowH = 60;
  scrollList(ctx, env, {
    items: s.alarms, y: y, h: H - y, rowH: rowH, stateKey: 'alarmScroll',
    renderItem: function(j, ix, iy, iw) {
      var alarm = s.alarms[j];
      ctx.setFont(FONT.heading);
      var ts = pad2(alarm.hour) + ':' + pad2(alarm.minute);
      var atm = ctx.measureText(ts);
      ctx.fillText(ts, ix, iy + Math.floor((rowH - atm.height) / 2));

      // Toggle
      var togW = 50, togH = 36;
      var togX = W - PAD - togW - 60;
      var togY = iy + Math.floor((rowH - togH) / 2);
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
      env.hitZone(togX, togY, togW, togH, 'atoggle_' + j);

      // Delete
      var delW = 48, delH = 48;
      var delX = W - PAD - delW;
      var delY = iy + Math.floor((rowH - delH) / 2);
      drawButton(ctx, env, 'DEL', delX, delY, delW, delH, 'adel_' + j, {});

      ctx.fillRect(ix, iy + rowH - RULE, W - PAD * 2, RULE);
    }
  });
}

// ── Timer tab ──
function renderTimer(ctx, env, y) {
  var W = env.w, H = env.h, s = env.state;

  // Tick
  if (s.timerRunning && s.timerLastTick) {
    var now = Date.now();
    var elapsed = Math.floor((now - s.timerLastTick) / 1000);
    if (elapsed > 0) {
      s.timerRemaining = Math.max(0, s.timerRemaining - elapsed);
      s.timerLastTick = now;
    }
    if (s.timerRemaining <= 0) {
      s.timerRunning = false;
      s.timerLastTick = null;
      android.vibratePattern(env, [0, 400, 200, 400]);
      env.cancelTimers();
    } else {
      env.timer(1000);
    }
  }

  // Input
  if (env.input.hit === 'timer_start') {
    if (s.timerRunning) {
      // Pause
      if (s.timerLastTick) {
        var e2 = Math.floor((Date.now() - s.timerLastTick) / 1000);
        s.timerRemaining = Math.max(0, s.timerRemaining - e2);
      }
      s.timerRunning = false;
      s.timerLastTick = null;
      env.cancelTimers();
    } else if (s.timerRemaining > 0) {
      // Resume
      s.timerRunning = true;
      s.timerLastTick = Date.now();
      env.timer(1000);
    } else {
      // Start from edit fields
      var secs = parseInt(s.timerEditH, 10) * 3600 + parseInt(s.timerEditM, 10) * 60 + parseInt(s.timerEditS, 10);
      if (secs > 0) {
        s.timerTotal = secs;
        s.timerRemaining = secs;
        s.timerRunning = true;
        s.timerLastTick = Date.now();
        env.timer(1000);
      }
    }
  }
  if (env.input.hit === 'timer_reset') {
    s.timerRunning = false;
    s.timerRemaining = 0;
    s.timerLastTick = null;
    s.timerTotal = 0;
    env.cancelTimers();
  }

  // Presets
  for (var p = 0; p < TIMER_PRESETS.length; p++) {
    if (env.input.hit === 'tpreset_' + p && !s.timerRunning) {
      var ps = TIMER_PRESETS[p].secs;
      s.timerEditH = pad2(Math.floor(ps / 3600));
      s.timerEditM = pad2(Math.floor((ps % 3600) / 60));
      s.timerEditS = pad2(ps % 60);
      s.timerRemaining = 0;
    }
  }

  // Edit field navigation (when not running and not paused)
  if (!s.timerRunning && s.timerRemaining === 0) {
    if (env.input.key === 'Tab' || env.input.key === 'ArrowRight') {
      if (s.timerEditField === 'h') s.timerEditField = 'm';
      else if (s.timerEditField === 'm') s.timerEditField = 's';
      else s.timerEditField = 'h';
    }
    if (env.input.key === 'ArrowLeft') {
      if (s.timerEditField === 's') s.timerEditField = 'm';
      else if (s.timerEditField === 'm') s.timerEditField = 'h';
      else s.timerEditField = 's';
    }
    if (env.input.hit === 'tfield_h') s.timerEditField = 'h';
    if (env.input.hit === 'tfield_m') s.timerEditField = 'm';
    if (env.input.hit === 'tfield_s') s.timerEditField = 's';

    if (env.input.key === 'ArrowUp') {
      if (s.timerEditField === 'h') s.timerEditH = pad2((parseInt(s.timerEditH, 10) + 1) % 24);
      else if (s.timerEditField === 'm') s.timerEditM = pad2((parseInt(s.timerEditM, 10) + 1) % 60);
      else s.timerEditS = pad2((parseInt(s.timerEditS, 10) + 1) % 60);
    }
    if (env.input.key === 'ArrowDown') {
      if (s.timerEditField === 'h') s.timerEditH = pad2((parseInt(s.timerEditH, 10) + 23) % 24);
      else if (s.timerEditField === 'm') s.timerEditM = pad2((parseInt(s.timerEditM, 10) + 59) % 60);
      else s.timerEditS = pad2((parseInt(s.timerEditS, 10) + 59) % 60);
    }
    if (env.input.text && env.input.text >= '0' && env.input.text <= '9') {
      var d = env.input.text;
      if (s.timerEditField === 'h') {
        var v = s.timerEditH.length >= 2 ? d : s.timerEditH + d;
        s.timerEditH = parseInt(v, 10) <= 23 ? (v.length >= 2 ? v : '0' + v) : '0' + d;
      } else if (s.timerEditField === 'm') {
        var v2 = s.timerEditM.length >= 2 ? d : s.timerEditM + d;
        s.timerEditM = parseInt(v2, 10) <= 59 ? (v2.length >= 2 ? v2 : '0' + v2) : '0' + d;
      } else {
        var v3 = s.timerEditS.length >= 2 ? d : s.timerEditS + d;
        s.timerEditS = parseInt(v3, 10) <= 59 ? (v3.length >= 2 ? v3 : '0' + v3) : '0' + d;
      }
    }
    if (env.input.key === 'Enter') {
      // Start via Enter
      var startSecs = parseInt(s.timerEditH, 10) * 3600 + parseInt(s.timerEditM, 10) * 60 + parseInt(s.timerEditS, 10);
      if (startSecs > 0) {
        s.timerTotal = startSecs;
        s.timerRemaining = startSecs;
        s.timerRunning = true;
        s.timerLastTick = Date.now();
        env.timer(1000);
      }
    }
  }

  var btnH = 50;
  var btnY = H - btnH - PAD;

  if (s.timerRunning || s.timerRemaining > 0) {
    // Running/paused display
    var displaySecs = s.timerRemaining;
    var timeStr;
    if (displaySecs >= 3600) {
      timeStr = pad2(Math.floor(displaySecs / 3600)) + ':' + pad2(Math.floor((displaySecs % 3600) / 60)) + ':' + pad2(displaySecs % 60);
    } else {
      timeStr = pad2(Math.floor(displaySecs / 60)) + ':' + pad2(displaySecs % 60);
    }

    var timeAreaH = btnY - GAP - 8 - y;
    ctx.setFont(FONT.jumbo);
    centerText(ctx, timeStr, y + Math.floor((timeAreaH - 64) / 2), W);

    // Progress bar
    var barY = btnY - GAP - 6;
    var progress = s.timerTotal > 0 ? 1 - s.timerRemaining / s.timerTotal : 0;
    var barW = W - PAD * 2;
    ctx.strokeRect(PAD, barY, barW, 6);
    if (progress > 0) ctx.fillRect(PAD, barY, Math.floor(barW * progress), 6);
  } else {
    // Edit mode
    var digitW = 90, digitH = 70, colonW = 20;
    var totalW2 = digitW * 3 + colonW * 2;
    var sx = Math.floor((W - totalW2) / 2);
    var dy = y + GAP * 2;

    var fields = [
      { key: 'h', val: s.timerEditH, x: sx },
      { key: 'm', val: s.timerEditM, x: sx + digitW + colonW },
      { key: 's', val: s.timerEditS, x: sx + (digitW + colonW) * 2 }
    ];
    var labels = ['hrs', 'min', 'sec'];

    ctx.setFont(FONT.jumbo);
    for (var f = 0; f < 3; f++) {
      var fi = fields[f];
      var foc = s.timerEditField === fi.key;
      if (foc) {
        ctx.fillRect(fi.x, dy, digitW, digitH);
        ctx.setColor('#FFFFFF');
      } else {
        ctx.strokeRect(fi.x, dy, digitW, digitH);
      }
      var fm = ctx.measureText(fi.val);
      ctx.fillText(fi.val, fi.x + Math.floor((digitW - fm.width) / 2), dy + Math.floor((digitH - fm.height) / 2));
      if (foc) ctx.setColor('#000000');
      env.hitZone(fi.x, dy, digitW, digitH, 'tfield_' + fi.key);

      // Colon between fields
      if (f < 2) {
        var cx2 = fi.x + digitW;
        var cm2 = ctx.measureText(':');
        ctx.fillText(':', cx2 + Math.floor((colonW - cm2.width) / 2), dy + Math.floor((digitH - cm2.height) / 2));
      }
    }

    // Labels
    ctx.setFont(FONT.small);
    for (var l = 0; l < 3; l++) {
      var lm2 = ctx.measureText(labels[l]);
      ctx.fillText(labels[l], fields[l].x + Math.floor((digitW - lm2.width) / 2), dy + digitH + GAP);
    }

    // Presets
    var presetY = dy + digitH + GAP + 20 + GAP * 2;
    var presetW = Math.floor((W - PAD * 2 - GAP * (TIMER_PRESETS.length - 1)) / TIMER_PRESETS.length);
    ctx.setFont(FONT.body);
    for (var pr = 0; pr < TIMER_PRESETS.length; pr++) {
      var px = PAD + pr * (presetW + GAP);
      drawButton(ctx, env, TIMER_PRESETS[pr].label, px, presetY, presetW, 40, 'tpreset_' + pr, {});
    }
  }

  // Buttons
  var btnW = Math.floor((W - PAD * 3) / 2);
  ctx.setFont(FONT.section);
  var startLabel = s.timerRunning ? 'PAUSE' : 'START';
  drawButton(ctx, env, startLabel, PAD, btnY, btnW, btnH, 'timer_start', {});
  drawButton(ctx, env, 'RESET', PAD * 2 + btnW, btnY, btnW, btnH, 'timer_reset', {});
}

// ── Pomodoro tab ──
function renderPomo(ctx, env, y) {
  var W = env.w, H = env.h, s = env.state;

  // Tick
  if (s.pomoRunning && s.pomoLastTick) {
    var now = Date.now();
    var elapsed = Math.floor((now - s.pomoLastTick) / 1000);
    if (elapsed > 0) {
      s.pomoRemaining = Math.max(0, s.pomoRemaining - elapsed);
      s.pomoLastTick = now;
    }
    if (s.pomoRemaining <= 0) {
      s.pomoCompleted++;
      s.pomoRunning = false;
      s.pomoRemaining = s.pomoDuration * 60;
      s.pomoLastTick = null;
      android.vibratePattern(env, [0, 400, 200, 400]);
      env.cancelTimers();
    } else {
      env.timer(1000);
    }
  }

  // Duration presets
  for (var p = 0; p < POMO_PRESETS.length; p++) {
    if (env.input.hit === 'ppreset_' + p && !s.pomoRunning) {
      s.pomoDuration = POMO_PRESETS[p];
      s.pomoRemaining = POMO_PRESETS[p] * 60;
    }
  }

  // Controls
  if (env.input.hit === 'pomo_start') {
    if (s.pomoRunning) {
      if (s.pomoLastTick) {
        var e2 = Math.floor((Date.now() - s.pomoLastTick) / 1000);
        s.pomoRemaining = Math.max(0, s.pomoRemaining - e2);
      }
      s.pomoRunning = false;
      s.pomoLastTick = null;
      env.cancelTimers();
    } else {
      s.pomoRunning = true;
      s.pomoLastTick = Date.now();
      env.timer(1000);
    }
  }
  if (env.input.hit === 'pomo_reset') {
    s.pomoRunning = false;
    s.pomoRemaining = s.pomoDuration * 60;
    s.pomoLastTick = null;
    s.pomoCompleted = 0;
    env.cancelTimers();
  }

  // Duration presets
  var presetW = Math.floor((W - PAD * 2 - GAP * 2) / 3);
  ctx.setFont(FONT.body);
  for (var pr = 0; pr < POMO_PRESETS.length; pr++) {
    var px = PAD + pr * (presetW + GAP);
    var label = POMO_PRESETS[pr] + 'm';
    var active = s.pomoDuration === POMO_PRESETS[pr];
    drawButton(ctx, env, label, px, y, presetW, 40, 'ppreset_' + pr, { filled: active });
  }
  y += 40 + GAP;

  // Session counter — anchored below the preset row, right-aligned
  ctx.setFont(FONT.small);
  rightText(ctx, 'Session ' + s.pomoCompleted + ' / ' + s.pomoSessions, y, W);
  y += FONT.small + GAP;

  var btnH = 50;
  var btnY = H - btnH - PAD;

  // Time display
  var timeStr = pad2(Math.floor(s.pomoRemaining / 60)) + ':' + pad2(s.pomoRemaining % 60);
  var timeAreaH = btnY - GAP - 8 - y;
  ctx.setFont(FONT.jumbo);
  centerText(ctx, timeStr, y + Math.floor((timeAreaH - 64) / 2), W);

  // Progress bar (with breathing room above buttons)
  var barY = btnY - GAP * 2 - 6;
  var totalSecs = s.pomoDuration * 60;
  var progress = totalSecs > 0 ? 1 - s.pomoRemaining / totalSecs : 0;
  var barW = W - PAD * 2;
  ctx.strokeRect(PAD, barY, barW, 6);
  // Always show a visible baseline so the bar reads as "filled to 0%" rather than empty
  ctx.fillRect(PAD, barY, Math.max(Math.floor(barW * progress), 2), 6);

  // Buttons
  var btnW = Math.floor((W - PAD * 3) / 2);
  ctx.setFont(FONT.section);
  var startLabel = s.pomoRunning ? 'PAUSE' : 'START';
  drawButton(ctx, env, startLabel, PAD, btnY, btnW, btnH, 'pomo_start', {});
  drawButton(ctx, env, 'RESET', PAD * 2 + btnW, btnY, btnW, btnH, 'pomo_reset', {});
}

// ── Alarm firing (foreground only — the OS has no background scheduler) ──
function checkAlarms(env) {
  var s = env.state;
  var now = env.system.time;
  var key = pad2(now.getHours()) + ':' + pad2(now.getMinutes());

  // Snooze elapsed → ring again
  if (!s.alarmRinging && s.snoozeAt && Date.now() >= s.snoozeAt) {
    s.alarmRinging = s.snoozeAlarm || { hour: now.getHours(), minute: now.getMinutes() };
    s.snoozeAt = null;
    s.alarmRingBuzzAt = 0;
  }

  // Scheduled alarm matches the current minute → ring (once per minute)
  if (!s.alarmRinging && s.alarmFiredKey !== key) {
    for (var i = 0; i < s.alarms.length; i++) {
      var a = s.alarms[i];
      if (a.enabled && pad2(a.hour) + ':' + pad2(a.minute) === key) {
        s.alarmRinging = { hour: a.hour, minute: a.minute };
        s.alarmFiredKey = key;
        s.alarmRingBuzzAt = 0;
        break;
      }
    }
  }

  // Clear the per-minute guard once the minute rolls over
  if (s.alarmFiredKey && s.alarmFiredKey !== key) s.alarmFiredKey = null;
}

function renderAlarmRing(ctx, env) {
  var W = env.w, H = env.h, s = env.state;

  // Re-buzz every ~2.5s while the alarm is ringing
  if (!s.alarmRingBuzzAt || Date.now() - s.alarmRingBuzzAt > 2500) {
    android.vibratePattern(env, [0, 500, 300, 500]);
    s.alarmRingBuzzAt = Date.now();
  }
  env.timer(1500);

  ctx.clear('#FFFFFF');
  ctx.setColor('#000000');

  ctx.setFont(FONT.section);
  centerText(ctx, 'ALARM', Math.floor(H * 0.22), W);

  var a = s.alarmRinging;
  var timeStr = pad2(a.hour) + ':' + pad2(a.minute);
  ctx.setFont(FONT.jumbo);
  var tm = ctx.measureText(timeStr);
  ctx.fillText(timeStr, Math.floor((W - tm.width) / 2), Math.floor(H * 0.30));

  var btnH = 60;
  var btnW = Math.floor((W - PAD * 3) / 2);
  var by = Math.floor(H * 0.64);
  ctx.setFont(FONT.section);
  drawButton(ctx, env, 'SNOOZE 5m', PAD, by, btnW, btnH, 'alarm_snooze', {});
  drawButton(ctx, env, 'DISMISS', PAD * 2 + btnW, by, btnW, btnH, 'alarm_dismiss', { filled: true });

  if (env.input.hit === 'alarm_snooze') {
    s.snoozeAlarm = a;
    s.snoozeAt = Date.now() + 5 * 60 * 1000;
    s.alarmRinging = null;
  }
  if (env.input.hit === 'alarm_dismiss' || env.input.key === 'Escape' || env.input.key === 'Enter') {
    s.alarmRinging = null;
    s.snoozeAt = null;
    s.snoozeAlarm = null;
  }
}

module.exports = {
  name: 'app.clock',
  params: {},

  init(env) {
    initState(env, {
      tab: 0,
      // Clock
      zones: [],
      addingZone: false,
      zoneScroll: 0,
      zoneListScroll: 0,
      // Alarm
      alarms: [],
      alarmNextId: 1,
      alarmAdding: false,
      alarmEditH: '08',
      alarmEditM: '00',
      alarmEditField: 'hour',
      alarmScroll: 0,
      alarmRinging: null,
      alarmFiredKey: null,
      alarmRingBuzzAt: 0,
      snoozeAt: null,
      snoozeAlarm: null,
      // Timer
      timerEditH: '00',
      timerEditM: '05',
      timerEditS: '00',
      timerEditField: 'm',
      timerRemaining: 0,
      timerTotal: 0,
      timerRunning: false,
      timerLastTick: null,
      // Pomodoro
      pomoDuration: 25,
      pomoRemaining: 1500,
      pomoRunning: false,
      pomoCompleted: 0,
      pomoSessions: 4,
      pomoLastTick: null
    });

    // Migrate alarms saved before they had ids, then (re)arm enabled ones so
    // the schedule self-heals whenever the clock app is opened.
    var s = env.state;
    for (var i = 0; i < s.alarms.length; i++) {
      var a = s.alarms[i];
      if (a.id == null) a.id = s.alarmNextId++;
      if (a.enabled) android.scheduleAlarm(env, a.id, a.hour, a.minute);
    }
  },

  render(ctx, env) {
    var s = env.state;

    // Baseline wake so alarms can fire from any tab. Running timer/pomo want a
    // 1s tick; otherwise wake on the next minute boundary. Tab handlers may
    // re-arm a finer interval — last call wins, all consistent with this.
    var now = env.system.time;
    var msToNextMin = (60 - now.getSeconds()) * 1000 - now.getMilliseconds();
    env.timer((s.timerRunning || s.pomoRunning) ? 1000 : Math.max(1000, msToNextMin));

    // An OS alarm that launched/foregrounded us hands off via env.consumeAlarmFire()
    // ("HH:MM"). Ring it and re-arm that alarm for tomorrow (setAlarmClock is one-shot).
    var fired = env.consumeAlarmFire && env.consumeAlarmFire();
    if (fired) {
      var parts = fired.split(':');
      var fh = parseInt(parts[0], 10), fm = parseInt(parts[1], 10);
      s.alarmRinging = { hour: fh, minute: fm };
      s.alarmRingBuzzAt = 0;
      for (var ai = 0; ai < s.alarms.length; ai++) {
        var fa = s.alarms[ai];
        if (fa.enabled && fa.hour === fh && fa.minute === fm) {
          android.scheduleAlarm(env, fa.id, fa.hour, fa.minute);
        }
      }
    }

    // Alarm check + ring overlay take precedence over everything else
    checkAlarms(env);
    if (s.alarmRinging) { renderAlarmRing(ctx, env); return; }

    // Back handling — exit sub-screens first, then leave app
    if (env.input.key === 'Escape' || env.input.hit === 'back_btn') {
      if (s.addingZone) { s.addingZone = false; }
      else if (s.alarmAdding) { s.alarmAdding = false; }
      else { env.back(); return; }
    }

    // Tab switching
    for (var t = 0; t < TABS.length; t++) {
      if (env.input.hit === 'tab_' + t) s.tab = t;
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawTabBar(ctx, env, s.tab, s.timerRunning, s.pomoRunning);

    if (s.tab === 0) renderClock(ctx, env, y);
    else if (s.tab === 1) renderAlarm(ctx, env, y);
    else if (s.tab === 2) renderTimer(ctx, env, y);
    else if (s.tab === 3) renderPomo(ctx, env, y);
  },

  destroy(env) {
    env.cancelTimers();
  }
};
