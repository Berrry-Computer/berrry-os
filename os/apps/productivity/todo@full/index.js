// Todo — actionable items list.
// Responsive: small slot shows top-N unchecked items + add affordance;
// full screen shows text input, full list, toggle/delete per item.
// Three starter items on the very first launch: a fresh list otherwise reads as
// a broken screen, and the items double as a two-minute tour. Seeded once
// (starterSeeded) and never re-added -- the last starter says to delete them.
var STARTERS = [
  'Open the Terminal',
  'Edit a widget in vibe/...',
  'Delete these starters'
];

// The tree is the full-screen view only: embedded (a modal, the home page)
// this app draws its compact view by hand, even when the parent would let a
// child reconcile its own tree (env.retained).
function fullTree(env) { return uiTreeMode(env) && !isEmbedded(env); }

function seedStarters(env) {
  var s = env.state;
  if (s.starterSeeded || (s.items && s.items.length)) { s.starterSeeded = true; return; }
  var now = Date.now();
  for (var i = 0; i < STARTERS.length; i++) {
    s.items.push({ id: s.nextId++, text: STARTERS[i], done: false, created: now - i });
  }
  s.starterSeeded = true;
}

// Hosts whose keyboard is drawn over the screen (Kindle overlay, a touch-only
// phone's IME) open on the list and focus the field only when it is tapped:
// focusing it on launch put a keyboard over half the list before the user
// asked for one. With a hardware keyboard (MP01) the field stays focused so
// typing works immediately.
function softKeyboardHost(env) {
  var caps = env.capabilities;
  if (caps && caps.overlayKeyboard) return true;
  return !!(env.system && env.system.hardwareKeyboard === false);
}
function fieldFocusOpt(env) { return softKeyboardHost(env) ? undefined : true; }

module.exports = {
  name: 'app.todo',
  params: {},

  init(env) {
    initState(env, {
      items: [],          // [{id, text, done, created}]
      nextId: 1,
      query: '',
      scroll: 0,
      starterSeeded: false
    });
    // Never reopen with the soft keyboard up from a previous session.
    if (softKeyboardHost(env)) env.state.focus = null;
    seedStarters(env);
  },

  // Input is handled here; render() is draw-only. Rows already carry stable
  // hitZone ids ('toggle:<id>' / 'del:<id>'), so no geometry is needed.
  onInput(events, env) {
    var self = this;
    return eachInputEvent(env, events, function() {
      return self._handleInput(env);
    });
  },

  _handleInput: function(env) {
    var s = env.state;
    if (isEmbedded(env)) return false;

    // An open soft keyboard closes on Back before the screen does.
    if (s.focus === 'todo_input' && softKeyboardHost(env) &&
        (env.input.key === 'Escape' || env.input.key === 'Back' || env.input.hit === 'back_btn')) {
      s.focus = null;
      if (env.hideKeyboard) env.hideKeyboard();
      return claimed();
    }

    if (handleBack(env)) return true;

    var field = fieldInput(env, s, 'query', { id: 'todo_input', focused: fieldFocusOpt(env), prose: true });
    if (field.submitted && s.query.length > 0) {
      s.items.unshift({ id: s.nextId++, text: s.query, done: false, created: Date.now() });
      s.query = '';
      return true;
    }
    if (field.changed || field.repaint) return true;

    var input = env.input || {};
    var hit = input.hit;
    if (hit && hit.indexOf('toggle:') === 0) {
      var tid = parseInt(hit.slice(7));
      for (var k = 0; k < s.items.length; k++) {
        if (s.items[k].id === tid) { s.items[k].done = !s.items[k].done; return true; }
      }
      return false;
    }
    if (hit && hit.indexOf('del:') === 0) {
      var did = parseInt(hit.slice(4));
      for (var d = 0; d < s.items.length; d++) {
        if (s.items[d].id === did) { s.items.splice(d, 1); return true; }
      }
      return false;
    }

    var before = s.scroll;
    if (input.key === 'ArrowDown') s.scroll++;
    if (input.key === 'ArrowUp' && s.scroll > 0) s.scroll--;
    var sw = input.swipe;
    if (sw && sw.active) {
      if (sw.dir === 'up') s.scroll++;
      if (sw.dir === 'down' && s.scroll > 0) s.scroll--;
    }
    if (s.scroll < 0) s.scroll = 0;
    return s.scroll !== before;
  },

  // Retained tree (uiTreeMode, full screen only): header, the add field (its
  // own card: it changes on every keystroke) and the rows. An embedded card
  // is never in tree mode and keeps the immediate draw below.
  layout(env) { return fullTree(env) ? todoTree(env) : null; },

  render(ctx, env) {
    if (!fullTree(env)) {
      if (isEmbedded(env)) { this._renderImmediate(ctx, env); return; }
      ctx.clear('#FFFFFF');
      uiPaintTree(ctx, env, todoTree(env));
      return;
    }
    ctx.clear('#FFFFFF');
    // The field asserts the soft keyboard every frame while focused
    // (inputField does it while drawing; a kept card is not drawn every frame).
    if (todoFieldFocused(env) && env.showKeyboard) env.showKeyboard('prose');
  },

  // The embedded (compact) card and the full screen without a layer engine
  // keep the immediate draw; the full screen on a layer host is the tree.
  _renderImmediate: function(ctx, env) {
    var s = env.state;
    var W = env.w, H = env.h;
    var compact = isEmbedded(env);

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var ly = layoutY(compact ? PAD : drawHeader(ctx, env, 'Todo'));
    if (compact) {
      // Compact header: a section label with a plain count caption.
      var openCount = 0;
      for (var i = 0; i < s.items.length; i++) if (!s.items[i].done) openCount++;
      ly.y = sectionLabel(ctx, env, 'Todo', ly.y, { right: openCount > 0 ? openCount + ' open' : null });
    }

    // Input field (only in full mode)
    if (!compact) {
      var fieldH = Math.max(uiPx(env, 44), uiMinTouchPx(env) - GAP);
      var fy = ly.reserve(fieldH);
      inputField(ctx, env, s, 'query', {
        id: 'todo_input',
        prose: true,
        x: PAD,
        y: fy,
        w: W - PAD * 2,
        h: fieldH,
        focused: fieldFocusOpt(env),
        managed: true,
        placeholder: softKeyboardHost(env) ? 'Tap to add a task...' : 'Type then Enter to add...'
      });
      ly.gap(GAP * 2);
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
      if (compact) {
        ctx.setFont(FONT.small);
        ctx.fillText('Nothing to do.', PAD, ly.y + GAP);
      } else {
        drawEmptyState(ctx, env, ly.y, {
          title: 'All clear',
          body: 'Type a task in the field above and press Enter to add it. Tap a row to check it off, tap the x to delete it.'
        });
      }
      return;
    }

    // Full-screen rows are a touch target, not a text line: the row height sets
    // the checkbox size and the delete column keeps its own >= 72px lane so the
    // two never share a tap.
    // Round 4: 56dp rows (the 56 is a natural size: never stretched).
    var rowH = compact ? uiTouchSize(env, 72, { min: 64, max: 96 })
                       : Math.max(uiPx(env, 88), uiMinTouchPx(env) + GAP * 2);
    var availH = H - ly.y - (compact ? PAD : PAD * 2);
    var maxRows = Math.max(1, Math.floor(availH / rowH));
    var listCount = Math.min(items.length, maxRows);

    // Scroll handling in full mode
    var scroll = 0;
    if (!compact) {
      s.scroll = clampScroll(s.scroll, items.length, maxRows);
      scroll = s.scroll;
    }

    var checkSize = compact ? uiTouchSize(env, 44, { min: 40, max: 56 }) : uiPx(env, 32);
    // Delete lane: the X glyph sits on the right margin (drawRowClose); its
    // tap lane is a full touch target wide.
    var delW = Math.max(uiPx(env, 28) + PAD, uiMinTouchPx(env));
    var delX = W - delW;

    ctx.clip(0, ly.y, W, availH);
    for (var vi = 0; vi < listCount && vi + scroll < items.length; vi++) {
      var it = items[vi + scroll];
      var iy = ly.y + vi * rowH;
      var midY = iy + Math.floor(rowH / 2);

      drawPaperCard(ctx, it, iy, W, rowH, env);

      // Checkbox
      var checkX = PAD;
      var checkY = midY - Math.floor(checkSize / 2);
      ctx.setColor('#000000');
      drawCheckbox(ctx, env, checkX, checkY, checkSize, !!it.done);
      env.hitZone(0, iy, compact ? W : delX, rowH, 'toggle:' + it.id);

      // Text
      ctx.setFont(compact ? FONT.small : FONT.body);
      var tm = ctx.measureText('Mg');
      var textX = checkX + checkSize + GAP + uiPx(env, 4);
      var textRight = compact ? W - PAD : delX - GAP;
      var label = truncateText(ctx, it.text, textRight - textX);
      ctx.fillText(label, textX, midY - Math.floor(tm.height / 2));
      // Strikethrough when done
      if (it.done) {
        var sm = ctx.measureText(label);
        ctx.fillRect(textX, midY, sm.width, uiLine(env, 2));
      }

      // Delete (full mode only)
      if (!compact) {
        drawRowClose(ctx, env, iy, rowH, 'del:' + it.id);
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

// A row as a cream paper card with a drop shadow; a few faint, fixed flecks
// (seeded by the item id) suggest paper without obscuring the text.
function drawPaperCard(ctx, it, iy, W, rowH, env) {
  var cardX = PAD / 2;
  var cardY = iy + GAP / 2;
  var cardW = W - PAD;
  var cardH = rowH - GAP;
  if (env && !layersAnimate(env)) {
    // e-ink: plain white card, RULE outline, no shadow or tint
    ctx.setColor('#ffffff');
    ctx.fillRect(cardX, cardY, cardW, cardH);
    ctx.setColor('#000000');
    ctx.setLineWidth(RULE);
    ctx.strokeRect(cardX, cardY, cardW, cardH);
    ctx.setLineWidth(1);
    return;
  }
  ctx.setColor('#d9d4bb');
  ctx.fillRect(cardX + 3, cardY + 3, cardW, cardH);
  ctx.setColor('#fff9d9');
  ctx.fillRect(cardX, cardY, cardW, cardH);
  ctx.setColor('#eee7c5');
  for (var f = 0; f < 18; f++) {
    var fx = cardX + 4 + ((f * 97 + it.id * 37) % Math.max(1, cardW - 8));
    var fy = cardY + 4 + ((f * 41 + it.id * 13) % Math.max(1, cardH - 8));
    ctx.fillRect(fx, fy, 2, 1);
  }
  ctx.setColor('#000000');
  ctx.strokeRect(cardX, cardY, cardW, cardH);
}

function todoFieldFocused(env) {
  return fieldFocusOpt(env) === true || env.state.focus === 'todo_input';
}

// A retained card in widget coordinates: white under the old draw code (so
// text blends onto paper exactly as it did in the frame), its hit zones kept.
function todoCard(key, x, y, w, h, deps, draw) {
  return ui.canvas({
    key: key, x: x, y: y, w: w, h: h, origin: 'widget', zones: true, deps: deps,
    transition: _UI_CUT,
    draw: function(c) {
      c.setColor('#FFFFFF');
      c.fillRect(x, y, w, h);
      c.setColor('#000000');
      draw(c);
    }
  }).enter({ opacity: 1, scale: 1 });
}

// The full screen as a tree: same geometry as _renderImmediate's full mode.
function todoTree(env) {
  var s = env.state;
  var W = env.w, H = env.h;
  var kids = [ui.header(env, 'Todo')];
  var y = uiHeaderSlots(env, 'Todo').top;

  // Input field
  var fieldH = Math.max(uiPx(env, 44), uiMinTouchPx(env) - GAP);
  var fy = y;
  y += fieldH + GAP * 2;
  var placeholder = softKeyboardHost(env) ? 'Tap to add a task...' : 'Type then Enter to add...';
  kids.push(todoCard('field', 0, fy, W, fieldH, [s.query, todoFieldFocused(env), placeholder, W, fy, fieldH,
      env.cache('_fieldSelection:todo_input') || null, env.cache('_fieldCursor:todo_input') || null,
      env.input.pressed], function(ctx) {  // lint-render-input: allow
    // The field draws in the font drawHeader left set (title, bold).
    ctx.setFont(FONT.title, 'bold');
    inputField(ctx, env, s, 'query', {
      id: 'todo_input',
      prose: true,
      x: PAD,
      y: fy,
      w: W - PAD * 2,
      h: fieldH,
      focused: fieldFocusOpt(env),
      managed: true,
      placeholder: placeholder
    });
  }));

  // Sort: undone first, then by recency
  var items = s.items.slice();
  items.sort(function(a, b) {
    if (a.done !== b.done) return a.done ? 1 : -1;
    return b.created - a.created;
  });

  if (items.length === 0) {
    var ey = y;
    kids.push(todoCard('empty', 0, ey, W, H - ey, [W, H, ey], function(ctx) {
      drawEmptyState(ctx, env, ey, {
        title: 'All clear',
        body: 'Type a task in the field above and press Enter to add it. Tap a row to check it off, tap the x to delete it.'
      });
    }));
    return ui.zstack({ key: 'todo' }, kids);
  }

  // Full-screen rows are a touch target, not a text line: the row height sets
  // the checkbox size and the delete column keeps its own >= 72px lane so the
  // two never share a tap.
  var rowH = Math.max(uiPx(env, 88), uiMinTouchPx(env) + GAP * 2);
  var availH = H - y - PAD * 2;
  var maxRows = Math.max(1, Math.floor(availH / rowH));
  var listCount = Math.min(items.length, maxRows);
  s.scroll = clampScroll(s.scroll, items.length, maxRows);
  var scroll = s.scroll;

  var checkSize = uiPx(env, 32);
  // Delete lane: the X glyph sits on the right margin (drawRowClose); its
  // tap lane is a full touch target wide.
  var delW = Math.max(uiPx(env, 28) + PAD, uiMinTouchPx(env));
  var delX = W - delW;
  var listY = y;

  kids.push(todoCard('rows', 0, listY, W, availH, [s.items, scroll, W, listY, availH, rowH], function(ctx) {
    for (var vi = 0; vi < listCount && vi + scroll < items.length; vi++) {
      var it = items[vi + scroll];
      var iy = listY + vi * rowH;
      var midY = iy + Math.floor(rowH / 2);
      drawPaperCard(ctx, it, iy, W, rowH, env);

      // Checkbox
      var checkX = PAD;
      var checkY = midY - Math.floor(checkSize / 2);
      ctx.setColor('#000000');
      drawCheckbox(ctx, env, checkX, checkY, checkSize, !!it.done);
      env.hitZone(0, iy, delX, rowH, 'toggle:' + it.id);

      // Text
      ctx.setFont(FONT.body);
      var tm = ctx.measureText('Mg');
      var textX = checkX + checkSize + GAP + uiPx(env, 4);
      var textRight = delX - GAP;
      var label = truncateText(ctx, it.text, textRight - textX);
      ctx.fillText(label, textX, midY - Math.floor(tm.height / 2));
      // Strikethrough when done
      if (it.done) {
        var sm = ctx.measureText(label);
        ctx.fillRect(textX, midY, sm.width, uiLine(env, 2));
      }

      // Delete
      drawRowClose(ctx, env, iy, rowH, 'del:' + it.id);
    }
  }));
  return ui.zstack({ key: 'todo' }, kids);
}
