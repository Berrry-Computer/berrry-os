module.exports = {
  name: 'app.settings',
  params: {},

  init(env) {
    var s = env.state;
    if (!s.settings) {
      s.settings = {
        clockFormat: '12h',
        refreshRate: 'normal',
        fontSize: 'medium',
        theme: 'light',
      };
    }
    // Added later than the block above; older saved states lack it. Default off.
    if (s.settings.devTools == null) s.settings.devTools = 'off';
    initState(env, { selected: -1 });
  },

  // Input is handled here; render() is draw-only.
  onInput(events, env) {
    return eachInputEvent(env, events, function() {
      if (handleBack(env)) return true;
      var hit = env.input.hit;
      if (hit === 'open_jobs') { env.navigate('app.jobs@full()'); return true; }
      if (hit && hit.indexOf('set:') === 0) {
        var parts = hit.split(':');
        env.state.settings[parts[1]] = parts[2];
        // Mirror to data/settings.json so other widgets (launcher's dev-tile
        // gate) can read it; env.state is private to this widget.
        writeSharedSettings(env, env.state.settings);
        return true;
      }
      return false;
    });
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'Settings');
    y += GAP;

    // Settings items
    var items = [
      { key: 'clockFormat', label: 'Clock Format', options: ['12h', '24h'] },
      { key: 'refreshRate', label: 'E-Ink Refresh', options: ['fast', 'normal', 'quality'] },
      { key: 'fontSize', label: 'Font Size', options: ['small', 'medium', 'large'] },
      { key: 'theme', label: 'Theme', options: ['light', 'dark'] },
      { key: 'devTools', label: 'Developer tools', options: ['off', 'on'] },
    ];
    // Refresh modes mean nothing on an LCD host (iOS, colour phones).
    if (!isEinkSlow(env) && env.capabilities && env.capabilities.eink === false) {
      items = items.filter(function (item) { return item.key !== 'refreshRate'; });
    }

    // Measure row height from label + value text
    ctx.setFont(FONT.body);
    var labelM = ctx.measureText('Mg');
    ctx.setFont(FONT.label);
    var valueM = ctx.measureText('Mg');
    var pillPad = 4;
    var ph = valueM.height + PAD + pillPad * 2;
    var rowH = labelM.height + valueM.height + GAP * 3 + GAP;
    if (rowH < ph + GAP * 2) rowH = ph + GAP * 2;

    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      var ry = y + i * rowH;
      var val = s.settings[item.key];

      // Label
      ctx.setFont(FONT.body);
      var labM = ctx.measureText(item.label);
      ctx.fillText(item.label, PAD, ry + Math.floor(rowH / 2) - labM.height);

      // Current value
      ctx.setFont(FONT.label);
      ctx.fillText(val, PAD, ry + Math.floor(rowH / 2) + GAP);

      // Option pills — right aligned, vertically centered in row
      var pillY = ry + Math.floor((rowH - ph) / 2);
      var pillX = W - PAD;
      for (var j = item.options.length - 1; j >= 0; j--) {
        var opt = item.options[j];
        ctx.setFont(FONT.label);
        var om = ctx.measureText(opt);
        var pw = om.width + PAD + pillPad * 2;
        pillX -= pw + GAP;

        var pillId = 'set:' + item.key + ':' + opt;
        var pillPressed = env.input.pressed === pillId;
        var pillFilled = (opt === val) ? !pillPressed : pillPressed;
        var bw = 2;
        if (pillFilled) {
          ctx.fillRect(pillX, pillY, pw, ph);
          ctx.setColor('#FFFFFF');
        } else {
          // 2px border via four filled rects
          ctx.fillRect(pillX, pillY, pw, bw);
          ctx.fillRect(pillX, pillY + ph - bw, pw, bw);
          ctx.fillRect(pillX, pillY, bw, ph);
          ctx.fillRect(pillX + pw - bw, pillY, bw, ph);
        }
        ctx.fillText(opt, pillX + Math.floor((pw - om.width) / 2), pillY + Math.floor((ph - om.height) / 2));
        if (pillFilled) ctx.setColor('#000000');
        var hitH = Math.max(48, ph + GAP * 2);
        var hitY = pillY - Math.floor((hitH - ph) / 2);
        env.hitZone(pillX, hitY, Math.max(44, pw), hitH, pillId);
      }

      if (i < items.length - 1) {
        ctx.fillRect(PAD, ry + rowH - RULE, W - PAD * 2, RULE);
      }
    }

    // Jobs row: what is running in the background (opens app.jobs).
    var jobsY = y + items.length * rowH;
    var jobsRowH = uiTouchSize(env, 56);
    ctx.fillRect(PAD, jobsY, W - PAD * 2, RULE);
    ctx.setFont(FONT.body);
    var jlm = ctx.measureText('Jobs');
    ctx.fillText('Jobs', PAD, jobsY + Math.floor((jobsRowH - jlm.height) / 2));
    var chev = ctx.measureText('>');
    ctx.fillText('>', W - PAD - chev.width, jobsY + Math.floor((jobsRowH - chev.height) / 2));
    env.hitZone(0, jobsY, W, jobsRowH, 'open_jobs');

    // About section
    var infoY = jobsY + jobsRowH + GAP;
    ctx.fillRect(PAD, infoY, W - PAD * 2, RULE);
    infoY += RULE + GAP * 2;

    ctx.setFont(FONT.body);
    var aboutM = ctx.measureText('ABOUT');
    ctx.fillText('ABOUT', PAD, infoY);
    infoY += aboutM.height + GAP;
    ctx.fillRect(PAD, infoY, W - PAD * 2, RULE);
    infoY += RULE + GAP * 2;

    ctx.setFont(FONT.body);
    var batLvl = batteryLevel(env);  // null until JNI read lands -> shows N/A
    // Report the real panel, not a hardcoded Minimal Phone one — the Kindle is
    // 1236x1648 @300dpi and used to be described as 600x800.
    var scr = env.screen || {};
    var dpi = scr.dpi ? ' @' + scr.dpi + 'dpi' : '';
    var infoLines = [
      'Berrry OS v0.1',
      // Panel type, not an assumption: Vibe also runs on fast colour phones,
      // where "e-ink" here was simply a lie.
      'Display: ' + W + ' x ' + H + dpi + (isEinkSlow(env) ? ' e-ink' : ' LCD'),
      'Battery: ' + (batLvl != null ? batLvl + '%' : 'N/A'),
    ];
    var infoLineM = ctx.measureText(infoLines[0]);
    for (var i = 0; i < infoLines.length; i++) {
      ctx.fillText(infoLines[i], PAD, infoY + i * (infoLineM.height + GAP));
    }
  },

  destroy(env) {
    env.cancelTimers();
  }
};
