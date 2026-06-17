module.exports = {
  name: 'app.keydebug',
  params: {},

  init(env) {
    initState(env, {
      events: [],
      keyEvents: [],
      seq: 0,
      // Tracking variables for synthesizing touch lifecycle events.
      // We see frames where `pressed` is set (DOWN held) and frames where
      // `touch.active` is set (UP fired). Use change detection to log edges.
      lastPressed: null,
      lastDownX: 0,
      lastDownY: 0,
      lastDragActive: false,
    });
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    if (handleBack(env)) return;
    if (env.input.hit === 'clear_btn') {
      s.events = [];
      s.keyEvents = [];
      s.seq = 0;
      env.fs.write('keydebug-events.log', '');
    }
    if (env.input.hit === 'bridge_on' || env.input.hit === 'bridge_off') {
      if (env.jni && env.jni.getActivity) {
        env.jni.call(env.jni.getActivity(), 'setHardwareBridgeEnabled', '(Z)V',
          [env.input.hit === 'bridge_on'], function() {});
      }
    }
    if (env.input.hit === 'consume_on' || env.input.hit === 'consume_off') {
      if (env.jni && env.jni.getActivity) {
        env.jni.call(env.jni.getActivity(), 'setConsumeHardwareKeys', '(Z)V',
          [env.input.hit === 'consume_on'], function() {});
      }
    }

    var i = env.input;

    // ---- Synthesize lifecycle events from per-frame state ----
    function push(line) {
      var t = new Date();
      var ts = pad2(t.getHours()) + ':' + pad2(t.getMinutes()) + ':' + pad2(t.getSeconds())
             + '.' + ('00' + t.getMilliseconds()).slice(-3);
      s.events.push(ts + ' ' + line);
      if (s.events.length > 200) s.events.shift();
      env.log(line);
    }

    function keySnapshot(input) {
      return {
        seq: ++s.seq,
        ts: Date.now(),
        key: input.key || '',
        text: input.text || '',
        keyCode: input.keyCode || 0,
        rawKeyCode: input.rawKeyCode || 0,
        alt: !!input.alt,
        sym: !!input.sym,
        ctrl: !!input.ctrl,
        command: !!input.command,
        altLatched: !!input.altLatched,
        symLatched: !!input.symLatched,
        ctrlLatched: !!input.ctrlLatched,
        commandLatched: !!input.commandLatched
      };
    }

    function shortKeyEvent(e) {
      var mods = '';
      if (e.alt) mods += 'A';
      if (e.sym) mods += 'S';
      if (e.ctrl) mods += 'C';
      if (e.command) mods += 'M';
      if (!mods) mods = '-';
      var latch = '';
      if (e.altLatched) latch += 'A';
      if (e.symLatched) latch += 'S';
      if (e.ctrlLatched) latch += 'C';
      if (e.commandLatched) latch += 'M';
      if (!latch) latch = '-';
      return '#' + e.seq
        + ' key=' + JSON.stringify(e.key)
        + ' text=' + JSON.stringify(e.text)
        + ' kc=' + e.keyCode
        + ' raw=' + e.rawKeyCode
        + ' mods=' + mods
        + ' latch=' + latch;
    }

    function saveKeyLog() {
      var out = [];
      for (var n = 0; n < s.keyEvents.length; n++) {
        out.push(JSON.stringify(s.keyEvents[n]));
      }
      env.fs.write('keydebug-events.log', out.join('\n') + (out.length ? '\n' : ''));
    }

    // DOWN edge: pressed transitions from null → id
    var pressedNow = i.pressed || null;
    if (pressedNow && pressedNow !== s.lastPressed) {
      push('DOWN  zone=' + pressedNow + '  (' + (i.touch.downX || 0) + ',' + (i.touch.downY || 0) + ')');
      s.lastDownX = i.touch.downX || 0;
      s.lastDownY = i.touch.downY || 0;
    } else if (!pressedNow && s.lastPressed) {
      // pressed cleared but no zone match on DOWN
    }
    s.lastPressed = pressedNow;

    // DRAG-start edge
    if (i.drag && i.drag.active && !s.lastDragActive) {
      push('DRAG-start  from=(' + i.drag.startX + ',' + i.drag.startY + ')');
    }
    s.lastDragActive = !!(i.drag && i.drag.active);

    // UP edge: touch.active for one frame
    if (i.touch && i.touch.active) {
      var dx = (i.touch.x || 0) - (i.touch.downX || 0);
      var dy = (i.touch.y || 0) - (i.touch.downY || 0);
      var line = 'UP    type=' + (i.touch.type || '?') + '  '
               + 'at=(' + i.touch.x + ',' + i.touch.y + ')  '
               + 'drift=(' + dx + ',' + dy + ')';
      if (i.hit) line += '  hit=' + i.hit;
      push(line);
    }

    // DRAG-end edge
    if (i.drag && i.drag.ended) {
      var ddx = (i.drag.x || 0) - (i.drag.startX || 0);
      var ddy = (i.drag.y || 0) - (i.drag.startY || 0);
      push('DRAG-end    delta=(' + ddx + ',' + ddy + ')  hit=' + (i.hit || '(none)'));
    }

    // SWIPE
    if (i.swipe && i.swipe.active) {
      push('SWIPE ' + i.swipe.dir);
    }

    // KEY (compact)
    if (i.key || i.keyCode || i.rawKeyCode || i.text) {
      var ev = keySnapshot(i);
      s.keyEvents.push(ev);
      if (s.keyEvents.length > 80) s.keyEvents.shift();
      saveKeyLog();
      var k = 'KEY   ' + shortKeyEvent(ev);
      push(k);
    }

    // ---- Draw ----
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'TOUCH/KEY DEBUG');

    // CLEAR button (top-right)
    ctx.setFont(FONT.small);
    var clrM = ctx.measureText('CLEAR');
    ctx.fillText('CLEAR', W - PAD - clrM.width, PAD);
    env.hitZone(W - PAD - clrM.width - 14, 0, clrM.width + 24, 48, 'clear_btn');

    // ---- Live state panel ----
    y += 2;
    ctx.setFont(FONT.small, 'mono');
    var lineH = 16;

    function row(label, value) {
      ctx.fillText(label, PAD, y);
      ctx.fillText(String(value), PAD + 110, y);
      y += lineH;
    }
    row('pressed', i.pressed || '(none)');
    row('touch.down', i.touch.down ? '1 @ (' + i.touch.downX + ',' + i.touch.downY + ')' : '0');
    row('touch.act', i.touch.active ? i.touch.type + ' @ (' + i.touch.x + ',' + i.touch.y + ')' : '0');
    row('drag', (i.drag.active ? 'active' : (i.drag.ended ? 'ended' : '0'))
      + ' (' + i.drag.x + ',' + i.drag.y + ')');
    row('swipe', i.swipe.active ? i.swipe.dir : '0');
    row('hit', i.hit || '(none)');
    row('key', (i.key || '(none)') + ' kc=' + (i.keyCode || 0) + ' raw=' + (i.rawKeyCode || 0));
    row('text', i.text || '(none)');
    row('mods', 'A=' + (i.alt ? 1 : 0) + ' S=' + (i.sym ? 1 : 0)
      + ' C=' + (i.ctrl ? 1 : 0) + ' M=' + (i.command ? 1 : 0));
    row('latch', 'A=' + (i.altLatched ? 1 : 0) + ' S=' + (i.symLatched ? 1 : 0)
      + ' C=' + (i.ctrlLatched ? 1 : 0) + ' M=' + (i.commandLatched ? 1 : 0));
    var inputDebug = '(no jni)';
    if (env.jni && env.jni.getActivity && env.jni.callSync) {
      try {
        inputDebug = env.jni.callSync(env.jni.getActivity(), 'inputDebugState', '()Ljava/lang/String;', []);
      } catch (e) {
        inputDebug = 'jni err';
      }
    }
    row('activity', inputDebug);
    row('seq', s.seq + '  log=data/keydebug-events.log');
    y += 4;

    ctx.setFont(FONT.small);
    var by = y, bw = 130, bh = 34, gap = 8;
    drawButton(ctx, env, 'Bridge On', PAD, by, bw, bh, 'bridge_on');
    drawButton(ctx, env, 'Bridge Off', PAD + bw + gap, by, bw, bh, 'bridge_off');
    drawButton(ctx, env, 'Consume On', PAD + (bw + gap) * 2, by, bw, bh, 'consume_on');
    drawButton(ctx, env, 'Consume Off', PAD + (bw + gap) * 3, by, bw, bh, 'consume_off');
    y += bh + 6;

    // ---- Test zones row ----
    ctx.setFont(FONT.body);
    ctx.fillText('Tap targets:', PAD, y);
    y += 24;
    var zoneY = y;
    var sizes = [
      { w: 30,  h: 30,  id: 'z_xs', label: '30' },
      { w: 50,  h: 50,  id: 'z_s',  label: '50' },
      { w: 80,  h: 70,  id: 'z_m',  label: '80' },
      { w: 120, h: 70,  id: 'z_l',  label: '120' },
    ];
    var zx = PAD;
    for (var zi = 0; zi < sizes.length; zi++) {
      var z = sizes[zi];
      var inverted = (i.pressed === z.id);
      if (inverted) ctx.fillRect(zx, zoneY, z.w, z.h);
      ctx.setLineWidth(RULE);
      ctx.strokeRect(zx, zoneY, z.w, z.h);
      ctx.setLineWidth(1);
      ctx.setColor(inverted ? '#FFFFFF' : '#000000');
      ctx.setFont(FONT.small);
      var lm = ctx.measureText(z.label);
      ctx.fillText(z.label, zx + Math.floor((z.w - lm.width) / 2), zoneY + Math.floor((z.h - lm.height) / 2));
      ctx.setColor('#000000');
      env.hitZone(zx, zoneY, z.w, z.h, z.id);
      zx += z.w + 10;
    }
    y = zoneY + 80;

    // ---- Drag-path canvas ----
    var canvasY = y;
    var canvasH = 100;
    ctx.setLineWidth(RULE);
    ctx.strokeRect(PAD, canvasY, W - 2 * PAD, canvasH);
    ctx.setLineWidth(1);
    ctx.setFont(FONT.small);
    ctx.fillText('Drag inside this box →', PAD + 6, canvasY + 4);
    env.hitZone(PAD, canvasY, W - 2 * PAD, canvasH, 'canvas');
    // Live drag path: scratch stores a list of points while drag is active
    var pts = env.scratch('drag_pts') || [];
    if (i.drag.active && i.drag.x >= PAD && i.drag.x <= W - PAD
                     && i.drag.y >= canvasY && i.drag.y <= canvasY + canvasH) {
      pts.push({x: i.drag.x, y: i.drag.y});
      if (pts.length > 300) pts.shift();
      env.scratch('drag_pts', pts);
    }
    if (i.drag.ended || env.input.hit === 'clear_btn') {
      env.scratch('drag_pts', []);
      pts = [];
    }
    for (var pi = 1; pi < pts.length; pi++) {
      ctx.drawLine(pts[pi-1].x, pts[pi-1].y, pts[pi].x, pts[pi].y);
    }
    y = canvasY + canvasH + 8;

    // ---- Event log (newest at top) ----
    ctx.setLineWidth(RULE);
    ctx.drawLine(PAD, y, W - PAD, y);
    ctx.setLineWidth(1);
    y += 6;
    ctx.setFont(FONT.small, 'mono');
    var lm2 = ctx.measureText('Mg');
    var logLineH = lm2.height + 2;
    var maxLines = Math.floor((H - y - PAD) / logLineH);
    var start = Math.max(0, s.events.length - maxLines);
    for (var ei = s.events.length - 1; ei >= start; ei--) {
      ctx.fillText(s.events[ei], PAD, y);
      y += logLineH;
      if (y + logLineH > H) break;
    }
  },

  destroy(env) {
    env.cancelTimers();
  }
};
