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

    var y = drawHeader(ctx, env, 'Settings') - GAP;

    // Settings items
    var items = [
      { key: 'clockFormat', label: 'Clock format', options: ['12h', '24h'] },
      { key: 'refreshRate', label: 'E-ink refresh', options: ['fast', 'normal', 'quality'] },
      { key: 'fontSize', label: 'Font size', options: ['small', 'medium', 'large'] },
      { key: 'theme', label: 'Theme', options: ['light', 'dark'] },
      { key: 'devTools', label: 'Developer tools', options: ['off', 'on'] },
    ];
    // Refresh modes mean nothing on an LCD host (iOS, colour phones).
    if (!isEinkSlow(env) && env.capabilities && env.capabilities.eink === false) {
      items = items.filter(function (item) { return item.key !== 'refreshRate'; });
    }

    // Round 4 rows: label on the left, the options as joined keys on the
    // right (drawSegmented), the current one on. Keys keep a natural height.
    function cap1(t) { return t.charAt(0).toUpperCase() + t.slice(1); }
    var keyH = Math.max(48, uiPx(env, 52));
    var rowH = keyH + GAP * 3;

    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      var ry = y + i * rowH;
      var val = s.settings[item.key];

      ctx.setColor('#000000');
      ctx.setFont(FONT.body);
      ctx.fillText(item.label, PAD, midTextY(ctx, ry, rowH - RULE));

      var labels = [], ids = [], sel = -1, segW = 0;
      for (var j = 0; j < item.options.length; j++) {
        labels.push(cap1(item.options[j]));
        ids.push('set:' + item.key + ':' + item.options[j]);
        if (item.options[j] === val) sel = j;
        ctx.setFont(FONT.body, 'bold');
        segW = Math.max(segW, ctx.measureText(labels[j]).width + GAP * 4);
      }
      var totalW = segW * labels.length;
      drawSegmented(ctx, env, labels, W - PAD - totalW, ry + Math.floor((rowH - RULE - keyH) / 2),
                    totalW, keyH, sel, ids);

      ctx.setColor('#000000');
      ctx.fillRect(PAD, ry + rowH - RULE, W - PAD * 2, RULE);
    }

    // Jobs row: what is running in the background (opens app.jobs).
    var jobsY = y + items.length * rowH;
    var jobsRowH = uiTouchSize(env, 56);
    ctx.setFont(FONT.body);
    ctx.fillText('Jobs', PAD, midTextY(ctx, jobsY, jobsRowH));
    var chs = uiPx(env, 24);
    drawIcon(ctx, 'chevron_right', W - PAD - chs, jobsY + Math.floor((jobsRowH - chs) / 2), chs, chs);
    env.hitZone(0, jobsY, W, jobsRowH, 'open_jobs');
    drawRule(ctx, env, jobsY + jobsRowH - RULE);

    // About section: one caps label, no rules around it.
    var infoY = sectionLabel(ctx, env, 'About', jobsY + jobsRowH + GAP * 3);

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
