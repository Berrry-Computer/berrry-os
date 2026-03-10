export default {
  name: 'app.calendar',
  params: {},

  init(env) {
    const now = env.system.time;
    initState(env, {
      viewYear: now.getFullYear(),
      viewMonth: now.getMonth(),
      selectedDay: now.getDate(),
      events: {},
      addingEvent: false,
      eventText: ''
    });
  },

  render(ctx, env) {
    ctx.clear('#FFFFFF');
    if (handleBack(env)) return;

    const W = env.w;
    const H = env.h;
    const st = env.state;
    const now = env.system.time;
    const todayY = now.getFullYear();
    const todayM = now.getMonth();
    const todayD = now.getDate();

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
      const maxDay = new Date(st.viewYear, st.viewMonth + 1, 0).getDate();
      if (st.selectedDay + 7 <= maxDay) st.selectedDay += 7;
    }

    // Header
    const months = ['January','February','March','April','May','June',
                     'July','August','September','October','November','December'];
    const title = months[st.viewMonth] + ' ' + st.viewYear;
    let y = drawHeader(ctx, env, title);

    // Prev / Next buttons
    const btnW = 60;
    const btnH = 32;
    drawButton(ctx, env, '<', PAD, y, btnW, btnH, 'prev_month');
    drawButton(ctx, env, '>', W - PAD - btnW, y, btnW, btnH, 'next_month');

    // Today button
    drawButton(ctx, env, 'Today', W / 2 - 40, y, 80, btnH, 'go_today');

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

    y += btnH + GAP;

    // Day-of-week headers
    const days = ['Su','Mo','Tu','We','Th','Fr','Sa'];
    const gridLeft = PAD;
    const gridW = W - PAD * 2;
    const cellW = Math.floor(gridW / 7);
    const cellH = 44;

    ctx.setFont(FONT.small);
    ctx.setColor('#000000');
    for (let i = 0; i < 7; i++) {
      const cx = gridLeft + i * cellW + cellW / 2;
      const m = ctx.measureText(days[i]);
      ctx.fillText(days[i], cx - m.w / 2, y + 14);
    }
    y += 22;
    ctx.drawLine(gridLeft, y, gridLeft + gridW, y);
    y += 4;

    // Calendar grid
    const firstDay = new Date(st.viewYear, st.viewMonth, 1).getDay();
    const daysInMonth = new Date(st.viewYear, st.viewMonth + 1, 0).getDate();
    const isCurrentMonth = st.viewYear === todayY && st.viewMonth === todayM;

    let row = 0;
    for (let d = 1; d <= daysInMonth; d++) {
      const col = (firstDay + d - 1) % 7;
      if (d > 1 && col === 0) row++;

      const cx = gridLeft + col * cellW + cellW / 2;
      const cy = y + row * cellH + cellH / 2;
      const r = 18;

      const isToday = isCurrentMonth && d === todayD;
      const isSelected = d === st.selectedDay;
      const dateKey = st.viewYear + '-' + pad2(st.viewMonth + 1) + '-' + pad2(d);
      const hasEvents = st.events[dateKey] && st.events[dateKey].length > 0;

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
      const txt = '' + d;
      const tm = ctx.measureText(txt);
      ctx.fillText(txt, cx - tm.w / 2, cy + tm.h / 2 - 2);

      // Reset color after today
      if (isToday) ctx.setColor('#000000');

      // Event dot
      if (hasEvents) {
        ctx.setColor('#000000');
        ctx.fillCircle(cx, cy + r + 4, 2);
      }
    }

    const totalRows = Math.ceil((firstDay + daysInMonth) / 7);
    y += totalRows * cellH + GAP;

    // Separator
    ctx.setColor('#000000');
    ctx.drawLine(PAD, y, W - PAD, y);
    y += GAP;

    // Selected date events
    const selKey = st.viewYear + '-' + pad2(st.viewMonth + 1) + '-' + pad2(st.selectedDay);
    const selEvents = st.events[selKey] || [];

    ctx.setFont(FONT.section);
    ctx.setColor('#000000');
    const dayNames = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
    const selDate = new Date(st.viewYear, st.viewMonth, st.selectedDay);
    const dateLabel = dayNames[selDate.getDay()] + ', ' + months[st.viewMonth] + ' ' + st.selectedDay;
    ctx.fillText(dateLabel, PAD, y + 18);
    y += 28;

    // Event list
    ctx.setFont(FONT.body);
    if (selEvents.length === 0 && !st.addingEvent) {
      ctx.setColor('#000000');
      ctx.fillText('No events', PAD, y + 16);
      y += 24;
    } else {
      for (let i = 0; i < selEvents.length; i++) {
        const evY = y;
        ctx.setColor('#000000');
        ctx.fillRect(PAD, evY + 6, 6, 6);
        ctx.fillText(selEvents[i], PAD + 14, evY + 14);

        // Delete button
        const delW = 24;
        drawButton(ctx, env, 'x', W - PAD - delW, evY, delW, 24, 'del_' + i, { ghost: true });
        if (env.input.hit === 'del_' + i) {
          selEvents.splice(i, 1);
          st.events[selKey] = selEvents;
          i--;
        }
        y += 26;
      }
    }

    y += GAP;

    // Add event
    if (st.addingEvent) {
      const tfH = 36;
      drawTextField(ctx, env, st.eventText, PAD, y, W - PAD * 2 - 70, tfH, 'event_input');

      if (env.input.key === 'Backspace') {
        st.eventText = st.eventText.slice(0, -1);
      } else if (env.input.text && env.input.text.length === 1) {
        st.eventText += env.input.text;
      }

      drawButton(ctx, env, 'Save', W - PAD - 60, y, 60, tfH, 'save_event');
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
      drawButton(ctx, env, '+ Add Event', PAD, y, W - PAD * 2, 36, 'add_event');
      if (env.input.hit === 'add_event') {
        st.addingEvent = true;
        st.eventText = '';
      }
    }
  },

  icon(ctx, env) {
    const W = env.w;
    const H = env.h;
    const m = 4;

    // Calendar page outline
    ctx.setColor('#000000');
    ctx.strokeRect(m, m + 6, W - m * 2, H - m * 2 - 6);

    // Top binding tabs
    ctx.fillRect(m + 8, m, 4, 10);
    ctx.fillRect(W - m - 12, m, 4, 10);

    // Header bar
    ctx.fillRect(m, m + 6, W - m * 2, 12);

    // Grid lines
    const gTop = m + 20;
    const gH = H - m - gTop;
    const gW = W - m * 2;
    for (let r = 1; r < 4; r++) {
      const ly = gTop + Math.floor(gH * r / 4);
      ctx.drawLine(m, ly, W - m, ly);
    }
    for (let c = 1; c < 3; c++) {
      const lx = m + Math.floor(gW * c / 3);
      ctx.drawLine(lx, gTop, lx, H - m);
    }

    // "31" text
    ctx.setFont(FONT.body);
    const t = '31';
    const tm = ctx.measureText(t);
    ctx.fillText(t, W / 2 - tm.w / 2, H / 2 + 8);
  },

  destroy(env) {
    env.cancelTimers();
  }
};

