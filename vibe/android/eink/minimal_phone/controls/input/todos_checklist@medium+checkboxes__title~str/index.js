module.exports = {
  name: 'input.todos.checklist',
  params: { title: 'To Do' },

  init(env) {
    initState(env, { items: [], inputBuf: '', scrollY: 0 });
  },

  // All input lives here; render() is draw-only (it may still read
  // env.input.pressed for press feedback).
  onInput(events, env) {
    var self = this;
    return eachInputEvent(env, events, function() {
      return self._handleInput(env);
    });
  },

  _handleInput: function(env) {
    var s = env.state;
    var items = s.items;
    var input = env.input || {};

    if (handleBack(env)) return true;

    var changed = false;

    // Tap to toggle / clear done
    if (input.hit === 'clear_done') {
      for (var di = items.length - 1; di >= 0; di--) {
        if (items[di].done) { items.splice(di, 1); changed = true; }
      }
    } else if (input.hit && input.hit !== 'scroll_up' && input.hit !== 'scroll_down' &&
               input.hit !== 'input_focus' && input.hit.indexOf('kbd:') !== 0) {
      var idx = parseInt(input.hit, 10);
      if (!isNaN(idx) && idx >= 0 && idx < items.length) {
        items[idx].done = !items[idx].done;
        changed = true;
      }
    }

    // Scroll via arrow buttons or swipe
    var beforeScroll = s.scrollY;
    if (input.hit === 'scroll_up') s.scrollY = Math.max(0, s.scrollY - 1);
    if (input.hit === 'scroll_down') s.scrollY += 1;
    if (input.swipe && input.swipe.active) {
      if (input.swipe.dir === 'up') s.scrollY += 1;
      if (input.swipe.dir === 'down') s.scrollY = Math.max(0, s.scrollY - 1);
    }
    if (s.scrollY !== beforeScroll) changed = true;

    var field = fieldInput(env, s, 'inputBuf', { id: 'input_focus', focused: true });
    if (field.submitted && s.inputBuf.trim()) {
      items.push({ text: s.inputBuf.trim(), done: false });
      s.inputBuf = '';
      s.scrollY = items.length;
      changed = true;
    }
    if (field.repaint) changed = true;

    return changed;
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var items = env.state.items;
    var s = env.state;
    var title = (env.params && env.params.title) || 'To Do';

    // Derive line height and checkbox size from font metrics
    ctx.setFont(FONT.small);
    var itemTextM = ctx.measureText('Mg');
    var CHECK = itemTextM.height;
    var LINE_H = CHECK + GAP * 3;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var headerH = drawHeader(ctx, env, title.toUpperCase());

    // Clear done button in header area
    var hasDone = false;
    for (var di = 0; di < items.length; di++) { if (items[di].done) { hasDone = true; break; } }
    if (hasDone) {
      ctx.setFont(FONT.label);
      var clrM = ctx.measureText('Clear');
      drawButton(ctx, env, 'Clear', W - PAD - clrM.width - GAP * 2, PAD - 2, clrM.width + GAP * 2, 28, 'clear_done');
    }

    // Input area at bottom
    ctx.setFont(FONT.small);
    var inputM = ctx.measureText('Mg');
    var boxH = Math.max(48, inputM.height + PAD);
    var inputY = H - boxH;

    inputField(ctx, env, s, 'inputBuf', {
      id: 'input_focus',
      x: PAD,
      y: inputY,
      w: W - PAD * 2,
      h: boxH,
      focused: true,
      managed: true
    });

    // Items area
    var startY = headerH + 1 + GAP;
    var listH = inputY - startY;
    var maxVisible = Math.floor(listH / LINE_H);

    // Clamp scroll
    s.scrollY = clampScroll(s.scrollY, items.length, maxVisible);

    var hasScroll = items.length > maxVisible;
    var arrowW = hasScroll ? Math.max(48, PAD * 3) : 0;

    // Render items (snap to grid)
    ctx.setFont(FONT.small);
    ctx.clip(0, startY, W, listH);
    var hit = env.input.pressed;
    for (var i = s.scrollY; i < Math.min(items.length, s.scrollY + maxVisible); i++) {
      var item = items[i];
      var iy = startY + (i - s.scrollY) * LINE_H;

      var rowPressed = hit === String(i);
      if (rowPressed) {
        ctx.fillRect(0, iy, W - arrowW, LINE_H);
        ctx.setColor('#FFFFFF');
      }

      env.hitZone(0, iy, W - arrowW, LINE_H, String(i));
      ctx.strokeRect(PAD, iy + Math.floor((LINE_H - CHECK) / 2), CHECK, CHECK);
      if (item.done) {
        var cx = PAD;
        var cy = iy + Math.floor((LINE_H - CHECK) / 2);
        ctx.drawLine(cx, cy, cx + CHECK, cy + CHECK);
        ctx.drawLine(cx + CHECK, cy, cx, cy + CHECK);
      }

      var textMaxW = (W - arrowW) - (PAD + CHECK + GAP) - PAD;
      var dispText = truncateText(ctx, item.text, textMaxW);
      var tm = ctx.measureText(dispText);
      ctx.fillText(dispText, PAD + CHECK + GAP, iy + Math.floor((LINE_H - tm.height) / 2));
      if (rowPressed) ctx.setColor('#000000');
    }
    ctx.unclip();

    // Scroll arrows (like calculator history)
    if (hasScroll) {
      ctx.setFont(FONT.small);
      var halfH = Math.floor(listH / 2);
      var azX = W - arrowW;
      drawIconButton(ctx, env, 'up', azX, startY, arrowW, halfH, 'scroll_up', { ghost: true });
      drawIconButton(ctx, env, 'down', azX, startY + halfH, arrowW, halfH, 'scroll_down', { ghost: true });
    }

    // Empty state
    if (items.length === 0) {
      ctx.setFont(FONT.small);
      centerText(ctx, 'No tasks yet', startY + GAP * 2, W);
    }
  },

  destroy(env) {
    env.cancelTimers();
  }
};
