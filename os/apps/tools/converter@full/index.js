var CATEGORIES = ['Length', 'Weight', 'Temperature', 'Volume', 'Time'];

var UNITS = {
  Length: ['mm', 'cm', 'm', 'km', 'in', 'ft', 'yd', 'mi'],
  Weight: ['mg', 'g', 'kg', 'lb', 'oz'],
  Temperature: ['C', 'F', 'K'],
  Volume: ['ml', 'L', 'cup', 'pt', 'qt', 'gal'],
  Time: ['sec', 'min', 'hr', 'day']
};

// Conversion factors to base unit (m, g, ml, sec). Temperature handled separately.
var TO_BASE = {
  mm: 0.001, cm: 0.01, m: 1, km: 1000,
  in: 0.0254, ft: 0.3048, yd: 0.9144, mi: 1609.344,
  mg: 0.001, g: 1, kg: 1000, lb: 453.592, oz: 28.3495,
  ml: 1, L: 1000, cup: 236.588, pt: 473.176, qt: 946.353, gal: 3785.41,
  sec: 1, min: 60, hr: 3600, day: 86400
};

function convert(value, from, to) {
  if (from === to) return value;
  // Temperature special cases
  if (from === 'C' || from === 'F' || from === 'K') {
    var c;
    if (from === 'C') c = value;
    else if (from === 'F') c = (value - 32) * 5 / 9;
    else c = value - 273.15;
    if (to === 'C') return c;
    if (to === 'F') return c * 9 / 5 + 32;
    return c + 273.15;
  }
  return value * TO_BASE[from] / TO_BASE[to];
}

// Key label for a category (Temperature does not fit a fifth-width key).
function catLabel(c) { return c === 'Temperature' ? 'Temp' : c; }

function formatResult(n) {
  if (isNaN(n) || !isFinite(n)) return '—';
  if (Math.abs(n) >= 1e9 || (Math.abs(n) < 0.0001 && n !== 0)) return n.toExponential(4);
  // Up to 6 significant digits
  var s = parseFloat(n.toPrecision(6));
  return String(s);
}

module.exports = {
  name: 'app.converter',
  params: {},

  init(env) {
    initState(env, {
      catIdx: 0,
      fromIdx: 0,
      toIdx: 1,
      input: '',
      focus: null
    });
  },

  // Input is handled here; render() is draw-only. Everything the handler needs
  // (category and unit tables) is module-level, so no render handoff.
  onInput(events, env) {
    return eachInputEvent(env, events, function(env) {
      if (handleBack(env)) return true;
      var s = env.state;
      var hit = (env.input || {}).hit;

      // Round 4: categories and units are key grids; a key tap selects.
      if (typeof hit === 'string' && hit.indexOf('cat_') === 0) {
        var ci = parseInt(hit.slice(4), 10);
        if (ci >= 0 && ci < CATEGORIES.length && ci !== s.catIdx) {
          s.catIdx = ci;
          s.fromIdx = 0;
          s.toIdx = Math.min(1, UNITS[CATEGORIES[ci]].length - 1);
          s.input = '';
        }
        return true;
      }

      var units = UNITS[CATEGORIES[s.catIdx]];
      if (s.fromIdx >= units.length) s.fromIdx = 0;
      if (s.toIdx >= units.length) s.toIdx = Math.min(1, units.length - 1);

      if (typeof hit === 'string' && /^(from|to)_\d+$/.test(hit)) {
        var ui = parseInt(hit.slice(hit.indexOf('_') + 1), 10);
        if (ui < units.length) {
          if (hit.indexOf('from_') === 0) s.fromIdx = ui; else s.toIdx = ui;
        }
        return true;
      }

      var field = fieldInput(env, s, 'input', {
        id: 'value_input', keyboard: 'number', filter: 'decimal'
      });
      return field.changed || field.submitted;
    });
  },

  // Retained tree (uiTreeMode): header card, the keys + result card and the
  // value field in a card of its own (it repaints per keystroke and caret).
  // Without a layer engine render() paints the same tree.
  layout(env) { return uiTreeMode(env) ? convTree(env) : null; },

  render(ctx, env) {
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, convTree(env));
  },

  destroy(env) {
    env.hideKeyboard();
    env.cancelTimers();
  }
};

// Round 4 (design mock "convert"): category keys, a VALUE field with the
// unit inside it, FROM and TO unit key grids, one rule, then the result as
// "12 mm =" over a big bold "1.2 cm". Keys keep one natural height on every
// screen; extra height becomes air between the groups (capped).
function convGeom(env) {
  var W = env.w, H = env.h;
  var cw0 = W - PAD * 2;
  var s = env.state;
  var cat = CATEGORIES[s.catIdx];
  var units = UNITS[cat];
  if (s.fromIdx >= units.length) s.fromIdx = 0;
  if (s.toIdx >= units.length) s.toIdx = Math.min(1, units.length - 1);
  var y = uiHeaderSlots(env, 'Converter').top;

  // Category keys: as many per row as fit, balanced (3+2, not 4+1).
  var mc = env._ctx;
  mc.save();
  mc.setFont(FONT.body);
  var need = 0;
  for (var i = 0; i < CATEGORIES.length; i++) {
    need = Math.max(need, mc.measureText(catLabel(CATEGORIES[i])).width + uiPx(env, 24));
  }
  // Before breaking the keys into two rows (3+2 on a 420 dpi phone), try
  // one row at a smaller size: each label (bold when on) inside drawKey's
  // GAP-per-side inset. Not below FONT.small.
  var catSize = FONT.body, oneRowW = (cw0 - GAP * (CATEGORIES.length - 1)) / CATEGORIES.length;
  if (oneRowW < need) {
    for (var sz = FONT.body - 1; sz >= FONT.small; sz--) {
      mc.setFont(sz, 'bold');
      var wid = 0;
      for (var k = 0; k < CATEGORIES.length; k++) wid = Math.max(wid, mc.measureText(catLabel(CATEGORIES[k])).width);
      if (wid + GAP * 2 + 1 <= oneRowW) { catSize = sz; need = oneRowW; break; }
    }
    mc.setFont(FONT.body);
  }
  var suffix = units[s.fromIdx];
  var sufW = mc.measureText(suffix).width;
  mc.setFont(FONT.hero, 'bold');
  var resH = textHeight(mc);
  mc.restore();
  var per = CATEGORIES.length;
  while (per > 2 && (cw0 - GAP * (per - 1)) / per < need) per--;
  per = Math.ceil(CATEGORIES.length / Math.ceil(CATEGORIES.length / per));
  var catRows = Math.ceil(CATEGORIES.length / per);
  var kh = Math.max(uiMinTouchPx(env), uiPx(env, 60));
  var fh = uiPx(env, 64);
  var cols = units.length <= 4 ? units.length : Math.ceil(units.length / 2);
  var uRows = Math.ceil(units.length / cols);
  var labH = FONT.label + GAP;
  var content = catRows * (kh + GAP) + (labH + fh) + 2 * (labH + uRows * (kh + GAP)) +
                RULE + GAP * 2 + FONT.small + GAP + resH;
  var air = Math.max(GAP * 2, Math.min(uiPx(env, 48), Math.floor((H - PAD - y - content) / 4)));
  var fieldY = y + catRows * (kh + GAP) - GAP + air + labH;
  return { W: W, H: H, cw0: cw0, units: units, top: y, per: per, catSize: catSize, kh: kh, fh: fh,
           cols: cols, uRows: uRows, air: air, fieldY: fieldY, suffix: suffix, sufW: sufW };
}

function convTree(env) {
  var s = env.state, g = convGeom(env), units = g.units;
  var W = g.W, H = g.H, cw0 = g.cw0, kh = g.kh, air = g.air, cols = g.cols, uRows = g.uRows;
  var top = g.top;
  var body = ui.canvas({
    key: 'body', x: 0, y: top, w: W, h: H - top, origin: 'widget', zones: true,
    deps: [W, H, s.catIdx, s.fromIdx, s.toIdx, String(s.input || '')],
    transition: _UI_CUT,
    draw: function(ctx) {
      ctx.setColor('#FFFFFF');
      ctx.fillRect(0, top, W, H - top);
      ctx.setColor('#000000');
      var y = top, per = g.per;
      var cwk = Math.floor((cw0 - GAP * (per - 1)) / per);
      for (var c = 0; c < CATEGORIES.length; c++) {
        drawKey(ctx, env, catLabel(CATEGORIES[c]), PAD + (c % per) * (cwk + GAP),
                y + Math.floor(c / per) * (kh + GAP), cwk, kh, 'cat_' + c, { on: c === s.catIdx, size: g.catSize });
      }
      y += Math.ceil(CATEGORIES.length / per) * (kh + GAP) - GAP + air;

      // Value label; the field itself is its own card.
      y = sectionLabel(ctx, env, 'Value', y);
      y += g.fh + air;

      function unitKeys(label, sel, prefix) {
        y = sectionLabel(ctx, env, label, y);
        var w = Math.floor((cw0 - GAP * (cols - 1)) / cols);
        for (var u = 0; u < units.length; u++) {
          drawKey(ctx, env, units[u], PAD + (u % cols) * (w + GAP), y + Math.floor(u / cols) * (kh + GAP),
                  w, kh, prefix + u, { on: u === sel });
        }
        y += uRows * (kh + GAP) - GAP + air;
      }
      unitKeys('From', s.fromIdx, 'from_');
      unitKeys('To', s.toIdx, 'to_');

      ctx.setColor('#000000');
      y = drawRule(ctx, env, y - air + GAP * 3) + GAP * 2;

      var inputVal = parseFloat(s.input || '0');
      if (isNaN(inputVal)) inputVal = 0;
      var result = convert(inputVal, units[s.fromIdx], units[s.toIdx]);
      ctx.setFont(FONT.small);
      ctx.fillText(truncateText(ctx, (s.input || '0') + ' ' + units[s.fromIdx] + ' =', cw0), PAD, y);
      y += FONT.small + GAP;
      ctx.setFont(FONT.hero, 'bold');
      ctx.fillText(truncateText(ctx, formatResult(result) + ' ' + units[s.toIdx], cw0), PAD, y);
    }
  }).enter({ opacity: 1, scale: 1 });
  return ui.zstack({ key: 'conv' }, [ui.header(env, 'Converter'), body,
    convField(env, s, PAD, g.fieldY, cw0, g.fh, g.suffix, g.sufW)]);
}

// The value field, with the from-unit inside it on the right. Its own card:
// it repaints on each keystroke, focus change and caret blink. The card
// covers the field's touch rect (a short field's zone grows to the touch
// floor). Keyboard and caret timer are per-frame assertions, so they are made
// here rather than in draw (which only runs when the card repaints).
function convField(env, s, fx, fy, fw, fh, suffix, sufW) {
  var id = 'value_input';
  var focused = s.focus === id;
  if (env.cache) env.cache('_fieldRect:' + id, [fx, fy, fw, fh]);
  if (focused && env.showKeyboard) env.showKeyboard('number');
  if (focused) _caretTick(env);
  var r = _touchRect(env, fx, fy, fw, fh);
  var x0 = Math.min(r.x, fx), y0 = Math.min(r.y, fy);
  var x1 = Math.max(r.x + r.w, fx + fw), y1 = Math.max(r.y + r.h, fy + fh);
  return ui.canvas({
    key: 'field', x: x0, y: y0, w: x1 - x0, h: y1 - y0, origin: 'widget', zones: true,
    deps: [fx, fy, fw, fh, String(s.input == null ? '' : s.input), focused,
           focused && _caretVisible(env), env.cache('_fieldCursor:' + id) || null,
           env.cache('_fieldSelection:' + id) || null, suffix, sufW],
    transition: _UI_CUT,
    draw: function(ctx) {
      ctx.setColor('#000000');
      ctx.setFont(FONT.heading);
      inputField(ctx, env, s, 'input', {
        id: id,
        managed: true,
        x: fx, y: fy, w: fw, h: fh,
        keyboard: 'number',
        filter: 'decimal',
        emptyDisplay: '0'
      });
      ctx.setColor('#000000');
      ctx.setFont(FONT.body);
      ctx.fillText(suffix, env.w - PAD - GAP * 2 - sufW, midTextY(ctx, fy, fh));
    }
  }).enter({ opacity: 1, scale: 1 });
}
