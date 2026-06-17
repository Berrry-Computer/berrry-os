// Todo — actionable items list.
// Responsive: small slot shows top-N unchecked items + add affordance;
// full screen shows text input, full list, toggle/delete per item.
module.exports = {
  name: 'app.todo',
  params: {},

  init(env) {
    initState(env, {
      items: [],          // [{id, text, done, created}]
      nextId: 1,
      query: '',
      scroll: 0
    });
  },

  render(ctx, env) {
    var s = env.state;
    var W = env.w, H = env.h;
    var compact = isEmbedded(env);

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    if (!compact) {
      if (handleBack(env)) return;
    }

    var ly = layoutY(compact ? PAD : drawHeader(ctx, env, 'Todo'));
    if (compact) {
      // Compact header
      ctx.setFont(FONT.section);
      ly.text(ctx, 'TODO', { x: PAD });
      var openCount = 0;
      for (var i = 0; i < s.items.length; i++) if (!s.items[i].done) openCount++;
      if (openCount > 0) {
        ctx.setFont(FONT.small);
        var cnt = openCount + ' open';
        var cm = ctx.measureText(cnt);
        ctx.fillText(cnt, W - PAD - cm.width, PAD + 2);
      }
      ly.gap(GAP);
    }

    // Input field (only in full mode)
    if (!compact) {
      ly.gap();
      var fieldH = 48;
      if (env.input.key === 'Backspace') {
        s.query = s.query.slice(0, -1);
      } else if (env.input.key === 'Enter') {
        if (s.query.length > 0) {
          s.items.unshift({
            id: s.nextId++,
            text: s.query,
            done: false,
            created: Date.now()
          });
          s.query = '';
        }
      } else if (env.input.text && env.input.text.length === 1) {
        s.query += env.input.text;
      }
      var fy = ly.reserve(fieldH);
      drawTextField(ctx, env, s.query, PAD, fy, W - PAD * 2, fieldH, 'todo_input', {
        focused: true, placeholder: 'Type then Enter to add…'
      });
      ly.gap(GAP);
    }

    // Filter: in compact mode, only show undone, top N that fit
    var items = compact ? s.items.filter(function(it) { return !it.done; }) : s.items.slice();
    if (!compact) {
      // Sort: undone first, then by recency
      items.sort(function(a, b) {
        if (a.done !== b.done) return a.done ? 1 : -1;
        return b.created - a.created;
      });
    }

    if (items.length === 0) {
      ctx.setFont(FONT.small);
      ctx.fillText(compact ? 'Nothing to do.' : 'No todos yet — type above to add.', PAD, ly.y + GAP);
      return;
    }

    var rowH = compact ? uiTouchSize(env, 60, { min: 56, max: 84 }) : 48;
    var availH = H - ly.y - (compact ? PAD : PAD * 2);
    var maxRows = Math.max(1, Math.floor(availH / rowH));
    var listCount = Math.min(items.length, maxRows);

    // Scroll handling in full mode
    var scroll = 0;
    if (!compact) {
      if (env.input.key === 'ArrowDown') s.scroll++;
      if (env.input.key === 'ArrowUp' && s.scroll > 0) s.scroll--;
      var sw = env.input.swipe;
      if (sw && sw.active) {
        if (sw.dir === 'up') s.scroll++;
        if (sw.dir === 'down' && s.scroll > 0) s.scroll--;
      }
      s.scroll = clampScroll(s.scroll, items.length, maxRows);
      scroll = s.scroll;
    }

    var checkSize = uiTouchSize(env, compact ? 44 : 38, {
      min: compact ? 40 : 36,
      max: compact ? 56 : 46
    });
    var delSize = 40;

    ctx.clip(0, ly.y, W, availH);
    for (var vi = 0; vi < listCount && vi + scroll < items.length; vi++) {
      var it = items[vi + scroll];
      var iy = ly.y + vi * rowH;
      var midY = iy + Math.floor(rowH / 2);

      // Checkbox
      var checkX = PAD;
      var checkY = midY - Math.floor(checkSize / 2);
      ctx.setColor('#000000');
      ctx.setLineWidth(Math.max(2, Math.round(checkSize / 8)));
      ctx.strokeRect(checkX, checkY, checkSize, checkSize);
      if (it.done) {
        var inset = Math.max(3, Math.round(checkSize * 0.18));
        var kink = Math.floor(checkSize * 0.42);
        ctx.drawLine(checkX + inset, midY, checkX + kink, checkY + checkSize - inset);
        ctx.drawLine(checkX + kink, checkY + checkSize - inset, checkX + checkSize - inset, checkY + inset);
      }
      env.hitZone(0, iy, W, rowH, 'toggle:' + it.id);
      if (env.input.hit === 'toggle:' + it.id) {
        for (var k = 0; k < s.items.length; k++) {
          if (s.items[k].id === it.id) { s.items[k].done = !s.items[k].done; break; }
        }
      }

      // Text
      ctx.setFont(compact ? FONT.small : FONT.body);
      var tm = ctx.measureText('Mg');
      var textX = checkX + checkSize + GAP;
      var textRight = compact ? W - PAD : W - PAD - delSize - GAP;
      var label = truncateText(ctx, it.text, textRight - textX);
      ctx.fillText(label, textX, midY - Math.floor(tm.height / 2));
      // Strikethrough when done
      if (it.done) {
        var sm = ctx.measureText(label);
        ctx.fillRect(textX, midY, sm.width, 1);
      }

      // Delete (full mode only)
      if (!compact) {
        var dx = W - PAD - delSize;
        var dy = midY - Math.floor(delSize / 2);
        drawIconButton(ctx, env, 'close', dx, dy, delSize, delSize, 'del:' + it.id, { ghost: true });
        if (env.input.hit === 'del:' + it.id) {
          for (var k = 0; k < s.items.length; k++) {
            if (s.items[k].id === it.id) { s.items.splice(k, 1); break; }
          }
        }
      }
    }
    ctx.unclip();

    // Compact mode: "more…" hint if items overflow
    if (compact && items.length > listCount) {
      ctx.setFont(FONT.small);
      var more = '+ ' + (items.length - listCount) + ' more';
      var mm = ctx.measureText(more);
      ctx.fillText(more, W - PAD - mm.width, ly.y + listCount * rowH + GAP);
    }
  },

  destroy(env) { env.cancelTimers(); }
};
