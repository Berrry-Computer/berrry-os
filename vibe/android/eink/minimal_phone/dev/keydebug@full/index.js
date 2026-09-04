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
    // Everything below is sized from env.w/env.h + live text metrics. There
    // are no 600x800 constants: the same code has to lay out on a 1236x1648
    // Kindle and a 1084x2412 phone with a large uiScale.
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // CLEAR rides in the header band as a real header action, so it can never
    // land on top of the title or the rule (it used to be hand-placed at PAD).
    var y = drawHeader(ctx, env, 'TOUCH/KEY DEBUG', {
      action: { id: 'clear_btn', label: 'CLEAR' }
    });

    // ---- Live state panel ----
    ctx.setFont(FONT.small, 'mono');
    // Steps come from the font actually in use: on a scaled display (the
    // 1084x2412 phone) FONT.small renders far taller than 16px.
    var lineH = ctx.measureText('Mg').height + 2;
    var colX = Math.min(PAD + ctx.measureText('touch.down  ').width,
                        PAD + Math.floor((W - PAD * 2) * 0.45));

    function row(label, value) {
      ctx.fillText(truncateText(ctx, label, colX - PAD - 2), PAD, y);
      ctx.fillText(truncateText(ctx, String(value), W - PAD - colX), colX, y);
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
    row('size', W + 'x' + H + '  scale=' + uiScale(env) + '  minTouch=' + uiMinTouchPx(env));
    row('seq', s.seq + '  log=data/keydebug-events.log');
    y += GAP;

    // ---- Bridge / consume buttons ----
    // drawButton silently grows h to its own minimum (and to the current font's
    // needs), so the row height must be computed the same way -- advancing y by
    // a smaller `bh` is what used to slide "Tap targets:" under the buttons.
    ctx.setFont(FONT.small);
    var btns = [
      { label: 'Bridge On',   alt: ['Brdg On', 'Br On'],  id: 'bridge_on' },
      { label: 'Bridge Off',  alt: ['Brdg Off', 'Br Off'], id: 'bridge_off' },
      { label: 'Consume On',  alt: ['Cons On', 'Cn On'],  id: 'consume_on' },
      { label: 'Consume Off', alt: ['Cons Off', 'Cn Off'], id: 'consume_off' }
    ];
    var bh = Math.max(uiTouchSize(env, 48), FONT.body + PAD,
                      ctx.measureText('Mg').height + GAP * 2);
    // Two rows when four across would squeeze the labels below legibility.
    var bcols = (W - PAD * 2 - GAP * 3) / 4 >= buttonWidth(ctx, 'Br Off') ? 4 : 2;
    var bcolX = layoutX(PAD, W - PAD * 2).cols(bcols, GAP);
    for (var bi = 0; bi < btns.length; bi++) {
      var col = bcolX[bi % bcols];
      var brow = Math.floor(bi / bcols);
      drawButton(ctx, env, btns[bi].label, col.x, y + brow * (bh + GAP), col.w, bh,
                 btns[bi].id, { labelAlt: btns[bi].alt });
    }
    y += Math.ceil(btns.length / bcols) * (bh + GAP);

    // ---- Test zones row ----
    // Deliberately-undersized targets: the whole point of this widget is to
    // feel how small a zone is still hittable, so these stay raw pixel sizes
    // and are NOT scaled up. The two physical entries show where the stdlib's
    // minimum / comfortable touch sizes land on this display for comparison.
    ctx.setFont(FONT.body);
    var tlm = ctx.measureText('Tap targets:');
    ctx.fillText('Tap targets:', PAD, y);
    y += tlm.height + GAP;

    ctx.setFont(FONT.small);
    var labelH = ctx.measureText('Mg').height;
    var minTouch = uiMinTouchPx(env);
    var cmfTouch = uiComfortTouchPx(env);
    var sizes = [
      { w: 30,  h: 30,  id: 'z_xs', label: '30' },
      { w: 50,  h: 50,  id: 'z_s',  label: '50' },
      { w: 80,  h: 70,  id: 'z_m',  label: '80' },
      { w: 120, h: 70,  id: 'z_l',  label: '120' },
      { w: minTouch, h: minTouch, id: 'z_min', label: 'min ' + minTouch },
      { w: cmfTouch, h: cmfTouch, id: 'z_cmf', label: 'ok ' + cmfTouch }
    ];
    // Wrap into rows first, so every box in a row can be top-aligned and every
    // outside label can share one baseline under the tallest box in that row.
    var rows = [], cur = [], curW = 0, availW = W - PAD * 2;
    for (var zi = 0; zi < sizes.length; zi++) {
      var z = sizes[zi];
      z.lm = ctx.measureText(z.label);
      z.inside = (z.lm.width + GAP <= z.w) && (labelH + 4 <= z.h);
      z.cellW = Math.max(z.w, Math.ceil(z.lm.width));
      if (cur.length && curW + GAP + z.cellW > availW) {
        rows.push(cur); cur = []; curW = 0;
      }
      cur.push(z);
      curW += (curW ? GAP : 0) + z.cellW;
    }
    if (cur.length) rows.push(cur);

    for (var ri = 0; ri < rows.length; ri++) {
      var rowZ = rows[ri], boxH = 0, anyOutside = false;
      for (var zi2 = 0; zi2 < rowZ.length; zi2++) {
        boxH = Math.max(boxH, rowZ[zi2].h);
        if (!rowZ[zi2].inside) anyOutside = true;
      }
      var zx = PAD;
      for (var zi3 = 0; zi3 < rowZ.length; zi3++) {
        var zz = rowZ[zi3];
        var bx = zx + Math.floor((zz.cellW - zz.w) / 2);
        var inverted = (i.pressed === zz.id);
        if (inverted) ctx.fillRect(bx, y, zz.w, zz.h);
        ctx.setLineWidth(RULE);
        ctx.strokeRect(bx, y, zz.w, zz.h);
        ctx.setLineWidth(1);
        if (zz.inside) {
          ctx.setColor(inverted ? '#FFFFFF' : '#000000');
          ctx.fillText(zz.label, bx + Math.floor((zz.w - zz.lm.width) / 2),
                       y + Math.floor((zz.h - zz.lm.height) / 2));
          ctx.setColor('#000000');
        } else {
          ctx.fillText(zz.label, zx + Math.floor((zz.cellW - zz.lm.width) / 2),
                       y + boxH + 2);
        }
        env.hitZone(bx, y, zz.w, zz.h, zz.id);
        zx += zz.cellW + GAP;
      }
      y += boxH + (anyOutside ? labelH + 2 : 0) + GAP;
    }

    // ---- Drag-path canvas + event log share what is left ----
    ctx.setFont(FONT.small, 'mono');
    var logLineH = ctx.measureText('Mg').height + 2;
    var avail = H - PAD - y;
    var logMin = RULE + GAP * 2 + logLineH * 4;
    var canvasH = Math.round(H * 0.12);
    canvasH = Math.min(canvasH, avail - logMin);
    canvasH = Math.max(canvasH, Math.min(logLineH * 3, Math.max(0, avail - logMin)));
    if (canvasH < logLineH * 2) canvasH = 0;   // no room at all: drop the canvas

    if (canvasH > 0) {
      var canvasY = y;
      ctx.setLineWidth(RULE);
      ctx.strokeRect(PAD, canvasY, W - 2 * PAD, canvasH);
      ctx.setLineWidth(1);
      ctx.setFont(FONT.small);
      ctx.fillText(truncateText(ctx, 'Drag inside this box', W - 2 * PAD - GAP * 2),
                   PAD + GAP, canvasY + GAP);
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
      y = canvasY + canvasH + GAP;
    } else if (i.drag.ended || env.input.hit === 'clear_btn') {
      env.scratch('drag_pts', []);
    }

    // ---- Event log (newest at top) ----
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + Math.floor(GAP / 2);
    ctx.setFont(FONT.small, 'mono');
    var maxLines = Math.floor((H - y - PAD) / logLineH);
    var shown = 0;
    for (var ei = s.events.length - 1; ei >= 0 && shown < maxLines; ei--, shown++) {
      ctx.fillText(truncateText(ctx, s.events[ei], W - PAD * 2), PAD, y);
      y += logLineH;
    }
  },

  destroy(env) {
    env.cancelTimers();
  }
};
