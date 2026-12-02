module.exports = {
  name: 'app.kindle_bench',
  params: {},

  init(env) {
    initState(env, {
      keyboard: true,
      load: 0,
      events: 0,
      keys: 0,
      taps: 0,
      text: '',
      lastEvent: 'ready',
      lastAppMs: 0
    });
  },

  onInput(events, env) {
    var s = env.state;
    var changed = false;
    for (var i = 0; i < events.length; i++) {
      var ev = events[i] || {};
      s.events++;
      if (ev.hit === 'bench_reset') {
        s.events = 0;
        s.keys = 0;
        s.taps = 0;
        s.text = '';
        s.lastEvent = 'reset';
        changed = true;
      } else if (ev.hit === 'bench_keyboard') {
        s.keyboard = !s.keyboard;
        s.lastEvent = s.keyboard ? 'keyboard on' : 'keyboard off';
        changed = true;
      } else if (ev.hit === 'bench_light') {
        s.load = 0;
        s.lastEvent = 'load light';
        changed = true;
      } else if (ev.hit === 'bench_medium') {
        s.load = 1;
        s.lastEvent = 'load medium';
        changed = true;
      } else if (ev.hit === 'bench_heavy') {
        s.load = 2;
        s.lastEvent = 'load heavy';
        changed = true;
      } else if (ev.hit === 'bench_pulse') {
        s.taps++;
        s.lastEvent = 'pulse #' + s.taps;
        changed = true;
      }

      if (ev.key || ev.text) {
        s.keys++;
        if (ev.key === 'Backspace') {
          s.text = s.text.slice(0, -1);
        } else if (ev.key === 'Enter') {
          s.text += '|';
        } else if (ev.text) {
          s.text += String(ev.text);
        }
        if (s.text.length > 42) s.text = s.text.slice(-42);
        s.lastEvent = 'key #' + s.keys + ' ' + (ev.key || ev.text);
        changed = true;
      }
    }
    if (changed && env.log) {
      env.log('kindle_bench event=' + s.lastEvent + ' load=' + s.load +
              ' keyboard=' + (s.keyboard ? 1 : 0));
    }
    return changed;
  },

  render(ctx, env) {
    var started = Date.now();
    var s = env.state;
    var W = env.w;
    // Android exposes env.scale (env.ui is the helper table there); the
    // Kindle runner exposes both. Every vertical step below derives from the
    // font size in use, never from a fixed pixel count, so the layout holds
    // on 600x800, 1084x2412 and 1236x1648 alike.
    var scale = (typeof uiScale === 'function') ? uiScale(env)
              : (env.ui && env.ui.scale ? env.ui.scale : 1);
    var pad = Math.max(PAD, Math.round(18 * scale));
    var gap = Math.max(GAP, Math.round(8 * scale));
    var titleF = Math.max(FONT.title, Math.round(22 * scale));
    var monoF = Math.max(FONT.small, Math.round(14 * scale));
    var lineH = Math.round(monoF * 1.6);
    var buttonH = Math.max(64, Math.round(54 * scale));

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    ctx.setFont(titleF);
    ctx.fillText('KINDLE INPUT BENCH', pad, pad);

    var y = pad + Math.round(titleF * 1.8);
    ctx.setFont(monoF, 'mono');
    var lines = [
      'No PTY. Native timings -> runner log.',
      'events=' + s.events + '  keys=' + s.keys + '  taps=' + s.taps,
      'last=' + s.lastEvent,
      'app draw=' + s.lastAppMs + 'ms  load=' + ['light', 'medium', 'heavy'][s.load] +
        '  glyphs=' + (s.lastGlyphs || 0),
      'text=' + (s.text || '_')
    ];
    for (var li = 0; li < lines.length; li++) {
      ctx.fillText(truncateText(ctx, lines[li], W - pad * 2), pad, y);
      y += lineH;
    }

    y += gap;
    var half = Math.floor((W - pad * 2 - gap) / 2);
    drawButton(ctx, env, s.keyboard ? 'KEYBOARD ON' : 'KEYBOARD OFF',
               pad, y, half, buttonH, 'bench_keyboard');
    drawButton(ctx, env, 'PULSE', pad + half + gap, y, half, buttonH, 'bench_pulse');

    y += buttonH + gap;
    var third = Math.floor((W - pad * 2 - gap * 2) / 3);
    drawButton(ctx, env, 'LIGHT', pad, y, third, buttonH, 'bench_light',
               { filled: s.load === 0 });
    drawButton(ctx, env, 'MEDIUM', pad + third + gap, y, third, buttonH, 'bench_medium',
               { filled: s.load === 1 });
    drawButton(ctx, env, 'HEAVY', pad + (third + gap) * 2, y,
               W - pad - (pad + (third + gap) * 2), buttonH, 'bench_heavy',
               { filled: s.load === 2 });

    var workTop = y + buttonH + gap;
    // Reserve the bottom for a keyboard only where one can actually appear:
    // the Kindle's JS keyboard and a touch phone's IME, not the Minimal
    // Phone's physical keys (hardwareKeyboard true, nothing ever visible).
    var sys = env.system || {};
    var kbdTakesSpace = s.keyboard && (sys.keyboardVisible || sys.hardwareKeyboard === false ||
                                       (env.capabilities && env.capabilities.overlayKeyboard));
    var workBottom = kbdTakesSpace ? Math.floor(env.h * 0.62) : env.h - pad;
    var workH = Math.max(lineH * 2, workBottom - workTop);
    var count = s.load === 0 ? 0 : (s.load === 1 ? 240 : 1200);
    var dot = Math.max(8, Math.round(8 * scale));
    for (var n = 0; n < count; n++) {
      var x = pad + ((n * 37) % Math.max(1, W - pad * 2 - dot * 2));
      var yy = workTop + ((n * 23) % Math.max(1, workH - dot));
      var shade = n % 3 === 0 ? '#000000' : (n % 3 === 1 ? '#777777' : '#CCCCCC');
      ctx.setColor(shade);
      ctx.fillRect(x, yy, dot + dot / 2, dot);
    }
    if (s.load > 0) {
      // Synthetic text workload: rows wrap modulo the work area on purpose
      // (the point is glyph count, not readability), but never overprint.
      ctx.setColor('#000000');
      ctx.setFont(monoF, 'mono');
      var textRows = s.load === 1 ? 12 : 48;
      var rowsFit = Math.max(1, Math.floor(workH / lineH));
      var colW = Math.ceil(ctx.measureText('render workload 00 0123456789 abcdef').width) + gap * 2;
      var cols = Math.max(1, Math.floor((W - pad * 2) / colW));
      // Draw only what fits; the glyphs= readout says how much work that was.
      var drawn = Math.min(textRows, rowsFit * cols);
      var glyphs = 0;
      for (var row = 0; row < drawn; row++) {
        var label = 'render workload ' + row + ' 0123456789 abcdef';
        glyphs += label.length;
        ctx.fillText(label, pad + Math.floor(row / rowsFit) * colW,
                     workTop + (row % rowsFit) * lineH);
      }
      s.lastGlyphs = glyphs;
    } else {
      s.lastGlyphs = 0;
    }

    s.lastAppMs = Date.now() - started;
    if (s.keyboard && env.showKeyboard) env.showKeyboard('text');
    else if (env.hideKeyboard) env.hideKeyboard();
  },

  destroy(env) {
    if (env.hideKeyboard) env.hideKeyboard();
  }
};
