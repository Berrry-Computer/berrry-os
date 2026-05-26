module.exports = {
  name: 'app.calendar',
  params: {},

  init(env) {
    var now = env.system.time;
    initState(env, {
      events: {},
      addingEvent: false,
      eventText: ''
    });
    // Always reset navigation to today on open — view state shouldn't persist
    env.state.viewYear = now.getFullYear();
    env.state.viewMonth = now.getMonth();
    env.state.selectedDay = now.getDate();
  },

  render(ctx, env) {
    ctx.clear('#FFFFFF');
    if (handleBack(env)) return;

    var W = env.w;
    var H = env.h;
    var st = env.state;
    var now = env.system.time;
    var todayY = now.getFullYear();
    var todayM = now.getMonth();
    var todayD = now.getDate();

    if (isEmbedded(env)) {
      this._renderCompact(ctx, env, now);
      return;
    }

    // Navigation keys
    if (env.input.key === 'ArrowLeft') {
      st.viewMonth--;
      if (st.viewMonth < 0) { st.viewMonth = 11; st.viewYear--; }
      st.selectedDay = 1;
      st.addingEvent = false;
    }
    if (env.input.key === 'ArrowRight') {
      st.viewMonth++;
      if (st.viewMonth > 11) { st.viewMonth = 0; st.viewYear++; }
      st.selectedDay = 1;
      st.addingEvent = false;
    }
    if (env.input.key === 'ArrowUp' && st.selectedDay > 7) {
      st.selectedDay -= 7;
    }
    if (env.input.key === 'ArrowDown') {
      var maxDay = new Date(st.viewYear, st.viewMonth + 1, 0).getDate();
      if (st.selectedDay + 7 <= maxDay) st.selectedDay += 7;
    }

    // Header
    var months = ['January','February','March','April','May','June',
                     'July','August','September','October','November','December'];
    var title = months[st.viewMonth] + ' ' + st.viewYear;
    var y = drawHeader(ctx, env, title);

    // Prev / Next buttons
    var btnW = 70;
    var btnH = 48;
    drawIconButton(ctx, env, 'chevron_left', PAD, y, btnW, btnH, 'prev_month');
    drawIconButton(ctx, env, 'chevron_right', W - PAD - btnW, y, btnW, btnH, 'next_month');

    // Today button
    drawButton(ctx, env, 'Today', W / 2 - 60, y, 120, btnH, 'go_today');

    if (env.input.hit === 'prev_month') {
      st.viewMonth--;
      if (st.viewMonth < 0) { st.viewMonth = 11; st.viewYear--; }
      st.selectedDay = 1;
      st.addingEvent = false;
    }
    if (env.input.hit === 'next_month') {
      st.viewMonth++;
      if (st.viewMonth > 11) { st.viewMonth = 0; st.viewYear++; }
      st.selectedDay = 1;
      st.addingEvent = false;
    }
    if (env.input.hit === 'go_today') {
      st.viewYear = todayY;
      st.viewMonth = todayM;
      st.selectedDay = todayD;
      st.addingEvent = false;
    }

    y += btnH + GAP * 2;

    // Day-of-week headers
    var days = ['Su','Mo','Tu','We','Th','Fr','Sa'];
    var gridLeft = PAD;
    var gridW = W - PAD * 2;
    var cellW = Math.floor(gridW / 7);
    var cellH = 52;

    ctx.setFont(FONT.small);
    ctx.setColor('#000000');
    for (var i = 0; i < 7; i++) {
      var cx = gridLeft + i * cellW + cellW / 2;
      var m = ctx.measureText(days[i]);
      ctx.fillText(days[i], cx - m.width / 2, y);
    }
    y += m.height + GAP;
    ctx.fillRect(gridLeft, y, gridW, RULE);
    y += RULE + GAP;

    // Calendar grid
    var firstDay = new Date(st.viewYear, st.viewMonth, 1).getDay();
    var daysInMonth = new Date(st.viewYear, st.viewMonth + 1, 0).getDate();
    var isCurrentMonth = st.viewYear === todayY && st.viewMonth === todayM;

    var row = 0;
    for (var d = 1; d <= daysInMonth; d++) {
      var col = (firstDay + d - 1) % 7;
      if (d > 1 && col === 0) row++;

      var cx = gridLeft + col * cellW + cellW / 2;
      var cy = y + row * cellH + cellH / 2;
      var r = 14;

      var isToday = isCurrentMonth && d === todayD;
      var isSelected = d === st.selectedDay;
      var dateKey = st.viewYear + '-' + pad2(st.viewMonth + 1) + '-' + pad2(d);
      var hasEvents = st.events[dateKey] && st.events[dateKey].length > 0;

      // Hit zone for each day
      env.hitZone(gridLeft + col * cellW, y + row * cellH, cellW, cellH, 'day_' + d);
      if (env.input.hit === 'day_' + d) {
        st.selectedDay = d;
        st.addingEvent = false;
      }

      // Draw today highlight
      if (isToday) {
        ctx.setColor('#000000');
        ctx.fillCircle(cx, cy, r);
        ctx.setColor('#FFFFFF');
      } else if (isSelected) {
        ctx.setColor('#000000');
        ctx.drawCircle(cx, cy, r);
        ctx.setColor('#000000');
      } else {
        ctx.setColor('#000000');
      }

      ctx.setFont(FONT.body);
      var txt = '' + d;
      var tm = ctx.measureText(txt);
      ctx.fillText(txt, cx - tm.width / 2, cy - tm.height / 2);

      // Reset color after today
      if (isToday) ctx.setColor('#000000');

      // Event dot
      if (hasEvents) {
        ctx.setColor('#000000');
        ctx.fillCircle(cx, cy + r + 4, 2);
      }
    }

    var totalRows = Math.ceil((firstDay + daysInMonth) / 7);
    y += totalRows * cellH + GAP * 2;

    // Separator
    ctx.setColor('#000000');
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + GAP;

    // Selected date events
    var selKey = st.viewYear + '-' + pad2(st.viewMonth + 1) + '-' + pad2(st.selectedDay);
    var selEvents = st.events[selKey] || [];

    // Date heading
    ctx.setFont(FONT.section);
    ctx.setColor('#000000');
    var dayNames = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
    var selDate = new Date(st.viewYear, st.viewMonth, st.selectedDay);
    var dateLabel = dayNames[selDate.getDay()] + ', ' + months[st.viewMonth] + ' ' + st.selectedDay;
    var dlm = ctx.measureText(dateLabel);
    ctx.fillText(dateLabel, PAD, y);
    y += dlm.height + GAP;

    // Thin rule under date heading
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + GAP;

    // Event list
    ctx.setFont(FONT.body);
    var evMetrics = ctx.measureText('Mg');
    var evRowH = Math.max(evMetrics.height + GAP * 2, 44);
    var delBtnSize = 44;

    if (selEvents.length === 0 && !st.addingEvent) {
      ctx.setFont(FONT.small);
      ctx.fillText('No events', PAD, y);
      y += evMetrics.height + GAP;
    } else {
      for (var i = 0; i < selEvents.length; i++) {
        var evY = y;
        ctx.setColor('#000000');

        // Bullet
        ctx.fillCircle(PAD + 4, evY + Math.floor(evRowH / 2), 3);

        // Event text
        ctx.fillText(selEvents[i], PAD + 16, evY + Math.floor((evRowH - evMetrics.height) / 2));

        // Delete button
        drawIconButton(ctx, env, 'close', W - PAD - delBtnSize, evY + Math.floor((evRowH - delBtnSize) / 2), delBtnSize, delBtnSize, 'del_' + i, { ghost: true });
        if (env.input.hit === 'del_' + i) {
          selEvents.splice(i, 1);
          st.events[selKey] = selEvents;
          i--;
        }
        y += evRowH;
      }
    }

    y += GAP;

    // Add event
    var addBtnH = 48;
    if (st.addingEvent) {
      var tfH = addBtnH;
      var saveBtnW = 70;
      drawTextField(ctx, env, st.eventText, PAD, y, W - PAD * 2 - saveBtnW - GAP, tfH, 'event_input');

      if (env.input.key === 'Backspace') {
        st.eventText = st.eventText.slice(0, -1);
      } else if (env.input.text && env.input.text.length === 1) {
        st.eventText += env.input.text;
      }

      drawButton(ctx, env, 'Save', W - PAD - saveBtnW, y, saveBtnW, tfH, 'save_event');
      if ((env.input.hit === 'save_event' || env.input.key === 'Enter') && st.eventText.length > 0) {
        if (!st.events[selKey]) st.events[selKey] = [];
        st.events[selKey].push(st.eventText);
        st.eventText = '';
        st.addingEvent = false;
      }
      if (env.input.key === 'Escape') {
        st.addingEvent = false;
        st.eventText = '';
      }
    } else {
      drawButton(ctx, env, '+ Add Event', PAD, y, W - PAD * 2, addBtnH, 'add_event');
      if (env.input.hit === 'add_event') {
        st.addingEvent = true;
        st.eventText = '';
      }
    }
  },

  // Compact mode: upcoming events list (used when embedded in home screen).
  _renderCompact: function(ctx, env, now) {
    var W = env.w, H = env.h;
    var st = env.state;
    var months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    var dayNames = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];

    var ly = layoutY(PAD);
    ctx.setFont(FONT.section);
    ly.text(ctx, 'UP NEXT', { x: PAD });
    ly.gap(GAP);

    // Collect upcoming events (today onward) sorted by date ascending
    var todayKey = now.getFullYear() + '-' + pad2(now.getMonth() + 1) + '-' + pad2(now.getDate());
    var keys = Object.keys(st.events || {}).filter(function(k) { return k >= todayKey; });
    keys.sort();

    var upcoming = [];
    for (var ki = 0; ki < keys.length && upcoming.length < 8; ki++) {
      var k = keys[ki];
      var list = st.events[k] || [];
      for (var ei = 0; ei < list.length && upcoming.length < 8; ei++) {
        upcoming.push({ key: k, text: list[ei] });
      }
    }

    if (upcoming.length === 0) {
      ctx.setFont(FONT.small);
      ctx.fillText('No upcoming events.', PAD, ly.y);
      return;
    }

    var rowH = 32;
    var availH = H - ly.y - PAD;
    var maxRows = Math.max(1, Math.floor(availH / rowH));

    ctx.setFont(FONT.body);
    var tm = ctx.measureText('Mg');
    var dateColW = 92;

    for (var i = 0; i < upcoming.length && i < maxRows; i++) {
      var ev = upcoming[i];
      var iy = ly.y + i * rowH;
      var midY = iy + Math.floor((rowH - tm.height) / 2);

      var parts = ev.key.split('-');
      var d = new Date(parseInt(parts[0]), parseInt(parts[1]) - 1, parseInt(parts[2]));
      var label;
      var dayDelta = Math.floor((d - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000);
      if (dayDelta === 0) label = 'Today';
      else if (dayDelta === 1) label = 'Tmrw';
      else label = dayNames[d.getDay()] + ' ' + d.getDate();

      ctx.setFont(FONT.small);
      ctx.fillText(label, PAD, midY + 2);
      ctx.setFont(FONT.body);
      var trunc = truncateText(ctx, ev.text, W - PAD - dateColW - PAD);
      ctx.fillText(trunc, PAD + dateColW, midY);
    }

    if (upcoming.length > maxRows) {
      ctx.setFont(FONT.small);
      var more = '+ ' + (upcoming.length - maxRows) + ' more';
      var mm = ctx.measureText(more);
      ctx.fillText(more, W - PAD - mm.width, ly.y + maxRows * rowH + GAP);
    }
  },

  destroy(env) {
    env.cancelTimers();
  }
};

