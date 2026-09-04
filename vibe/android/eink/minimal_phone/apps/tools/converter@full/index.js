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

      if (hit === 'cat_prev' || hit === 'cat_next') {
        var dir = hit === 'cat_prev' ? -1 : 1;
        s.catIdx = (s.catIdx + dir + CATEGORIES.length) % CATEGORIES.length;
        s.fromIdx = 0;
        s.toIdx = Math.min(1, UNITS[CATEGORIES[s.catIdx]].length - 1);
        s.input = '';
        return true;
      }

      var units = UNITS[CATEGORIES[s.catIdx]];
      if (s.fromIdx >= units.length) s.fromIdx = 0;
      if (s.toIdx >= units.length) s.toIdx = Math.min(1, units.length - 1);

      if (hit === 'from_prev') { s.fromIdx = (s.fromIdx - 1 + units.length) % units.length; return true; }
      if (hit === 'from_next') { s.fromIdx = (s.fromIdx + 1) % units.length; return true; }
      if (hit === 'to_prev') { s.toIdx = (s.toIdx - 1 + units.length) % units.length; return true; }
      if (hit === 'to_next') { s.toIdx = (s.toIdx + 1) % units.length; return true; }

      var field = fieldInput(env, s, 'input', {
        id: 'value_input', keyboard: 'number', filter: 'decimal'
      });
      return field.changed || field.submitted;
    });
  },

  render(ctx, env) {
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    var ly = layoutY(drawHeader(ctx, env, 'Converter'));

    var W = env.w;
    var contentW = W - PAD * 2;
    var s = env.state;

    var rowH = uiTouchSize(env, 72, { min: 72, max: 96 });
    var catBtnW = uiTouchSize(env, 72, { min: 72, max: 96 });
    var unitBtnW = uiTouchSize(env, 72, { min: 72, max: 96 });
    var chevronSize = uiIconSize(env, 44, { min: 44, max: 56 });
    var labelW = uiSize(112, env, { min: 104, max: 150 });
    // Field height comes from the touch-size scale, not a fixed 80px slab; the
    // value itself is vertically centred by drawTextField.
    var inputH = uiTouchSize(env, 48);

    var cat = CATEGORIES[s.catIdx];
    var units = UNITS[cat];

    // Clamp unit indices for the current category.
    if (s.fromIdx >= units.length) s.fromIdx = 0;
    if (s.toIdx >= units.length) s.toIdx = Math.min(1, units.length - 1);

    function drawCenteredText(text, x, y, w, h, font) {
      ctx.setFont(font);
      ctx.setColor('#000000');
      var fitted = truncateText(ctx, text, w);
      var m = ctx.measureText(fitted);
      ctx.fillText(fitted, x + Math.floor((w - m.width) / 2), y + Math.floor((h - m.height) / 2));
    }

    function drawChevronButton(icon, x, y, w, h, id) {
      var pressed = pressing(env, x, y, w, h);
      if (pressed) {
        ctx.fillRect(x, y, w, h);
        ctx.setColor('#FFFFFF');
      } else {
        ctx.setColor('#000000');
      }
      var ix = x + Math.floor((w - chevronSize) / 2);
      var iy = y + Math.floor((h - chevronSize) / 2);
      drawIcon(ctx, icon, ix, iy, chevronSize, chevronSize);
      if (pressed) ctx.setColor('#000000');
      env.hitZone(x, y, w, h, id);
    }

    function drawUnitRow(label, unit, prevId, nextId) {
      var ry = ly.reserve(rowH);
      var cols = layoutX(PAD, contentW).split([labelW, unitBtnW, -1, unitBtnW], GAP);

      ctx.setFont(FONT.body);
      ctx.setColor('#000000');
      var labelText = truncateText(ctx, label, cols[0].w);
      var lm = ctx.measureText(labelText);
      ctx.fillText(labelText, cols[0].x, ry + Math.floor((rowH - lm.height) / 2));

      drawChevronButton('chevron_left', cols[1].x, ry, cols[1].w, rowH, prevId);
      drawCenteredText(unit, cols[2].x, ry, cols[2].w, rowH, FONT.body);
      drawChevronButton('chevron_right', cols[3].x, ry, cols[3].w, rowH, nextId);
    }

    // --- Category selector ---
    ly.gap();
    var catY = ly.reserve(rowH);
    var catCols = layoutX(PAD, contentW).split([catBtnW, -1, catBtnW], GAP);
    drawChevronButton('chevron_left', catCols[0].x, catY, catCols[0].w, rowH, 'cat_prev');
    drawCenteredText(cat, catCols[1].x, catY, catCols[1].w, rowH, FONT.section);
    drawChevronButton('chevron_right', catCols[2].x, catY, catCols[2].w, rowH, 'cat_next');
    ly.gap(GAP * 2);

    // --- Input field ---
    ctx.setColor('#000000');
    ctx.setFont(FONT.small);
    ly.text(ctx, 'Value:', { x: PAD, gap: GAP });
    var inputY = ly.reserve(inputH);
    ctx.setFont(FONT.body);
    inputField(ctx, env, s, 'input', {
      id: 'value_input',
      managed: true,
      x: PAD,
      y: inputY,
      w: contentW,
      h: inputH,
      keyboard: 'number',
      filter: 'decimal',
      emptyDisplay: '0'
    });
    ly.gap(GAP * 2);

    // --- From unit selector ---
    var fromUnit = units[s.fromIdx];
    drawUnitRow('From:', fromUnit, 'from_prev', 'from_next');

    ly.gap();

    // --- To unit selector ---
    var toUnit = units[s.toIdx];
    drawUnitRow('To:', toUnit, 'to_prev', 'to_next');

    ly.gap(GAP * 2);

    // --- Result ---
    ctx.setColor('#000000');
    ly.rule(ctx, contentW, PAD);
    ly.gap();

    var inputVal = parseFloat(s.input || '0');
    var result = convert(inputVal, units[s.fromIdx], units[s.toIdx]);
    var resultStr = formatResult(result);

    ctx.setFont(FONT.heading);
    var resultText = truncateText(ctx, resultStr + ' ' + units[s.toIdx], contentW);
    centerText(ctx, resultText, ly.y, W);
  },

  destroy(env) {
    env.hideKeyboard();
    env.cancelTimers();
  }
};
