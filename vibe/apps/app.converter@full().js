const CATEGORIES = ['Length', 'Weight', 'Temperature', 'Volume', 'Time'];

const UNITS = {
  Length: ['mm', 'cm', 'm', 'km', 'in', 'ft', 'yd', 'mi'],
  Weight: ['mg', 'g', 'kg', 'lb', 'oz'],
  Temperature: ['C', 'F', 'K'],
  Volume: ['ml', 'L', 'cup', 'pt', 'qt', 'gal'],
  Time: ['sec', 'min', 'hr', 'day']
};

// Conversion factors to base unit (m, g, ml, sec). Temperature handled separately.
const TO_BASE = {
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
    let c;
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
  let s = parseFloat(n.toPrecision(6));
  return String(s);
}

export default {
  name: 'app.converter',
  params: {},

  init(env) {
    initState(env, {
      catIdx: 0,
      fromIdx: 0,
      toIdx: 1,
      input: ''
    });
  },

  render(ctx, env) {
    ctx.clear('#FFFFFF');
    let y = drawHeader(ctx, env, 'Converter');
    if (handleBack(env)) return;

    const W = env.w;
    const s = env.state;
    const cat = CATEGORIES[s.catIdx];
    const units = UNITS[cat];

    // Clamp unit indices
    if (s.fromIdx >= units.length) s.fromIdx = 0;
    if (s.toIdx >= units.length) s.toIdx = Math.min(1, units.length - 1);

    // --- Category selector ---
    y += GAP;
    const catBtnW = 50;
    const catLabelW = W - 2 * PAD - 2 * (catBtnW + GAP);
    drawButton(ctx, env, '<', PAD, y, catBtnW, 36, 'cat_prev');
    if (env.input.hit === 'cat_prev') {
      s.catIdx = (s.catIdx - 1 + CATEGORIES.length) % CATEGORIES.length;
      s.fromIdx = 0;
      s.toIdx = Math.min(1, UNITS[CATEGORIES[s.catIdx]].length - 1);
      s.input = '';
    }
    ctx.setFont(FONT.section);
    ctx.setColor('#000000');
    centerText(ctx, cat, y + 8, W);
    drawButton(ctx, env, '>', W - PAD - catBtnW, y, catBtnW, 36, 'cat_next');
    if (env.input.hit === 'cat_next') {
      s.catIdx = (s.catIdx + 1) % CATEGORIES.length;
      s.fromIdx = 0;
      s.toIdx = Math.min(1, UNITS[CATEGORIES[s.catIdx]].length - 1);
      s.input = '';
    }
    y += 36 + GAP * 2;

    // --- Input field ---
    ctx.setColor('#000000');
    ctx.setFont(FONT.small);
    ctx.fillText('Value:', PAD, y);
    y += 20;
    const inputH = 44;
    ctx.strokeRect(PAD, y, W - 2 * PAD, inputH);
    ctx.setFont(FONT.body);
    ctx.fillText(s.input || '0', PAD + 8, y + 14);

    // Handle keyboard input
    const key = env.input.key;
    const text = env.input.text;
    if (key === 'Backspace') {
      s.input = s.input.slice(0, -1);
    } else if (text && (text >= '0' && text <= '9' || text === '.' || text === '-')) {
      if (text === '.' && s.input.indexOf('.') >= 0) { /* skip duplicate dot */ }
      else if (text === '-' && s.input.length > 0) { /* minus only at start */ }
      else s.input = s.input + text;
    }
    y += inputH + GAP * 2;

    // --- From unit selector ---
    const unitBtnW = 50;
    const unitLabelW = 80;
    const rowH = 36;

    ctx.setFont(FONT.small);
    ctx.setColor('#000000');
    ctx.fillText('From:', PAD, y + 2);

    const fromX = PAD + 60;
    drawButton(ctx, env, '<', fromX, y, unitBtnW, rowH, 'from_prev');
    if (env.input.hit === 'from_prev') s.fromIdx = (s.fromIdx - 1 + units.length) % units.length;

    ctx.setFont(FONT.body);
    ctx.setColor('#000000');
    const fromUnit = units[s.fromIdx];
    const fromLabelX = fromX + unitBtnW + GAP;
    // Center unit label in space
    let fm = ctx.measureText(fromUnit);
    ctx.fillText(fromUnit, fromLabelX + (unitLabelW - fm.w) / 2, y + 10);

    drawButton(ctx, env, '>', fromLabelX + unitLabelW + GAP, y, unitBtnW, rowH, 'from_next');
    if (env.input.hit === 'from_next') s.fromIdx = (s.fromIdx + 1) % units.length;

    y += rowH + GAP;

    // --- Swap button ---
    const swapW = 100;
    drawButton(ctx, env, 'Swap', (W - swapW) / 2, y, swapW, 32, 'swap');
    if (env.input.hit === 'swap') {
      let tmp = s.fromIdx;
      s.fromIdx = s.toIdx;
      s.toIdx = tmp;
    }
    y += 32 + GAP;

    // --- To unit selector ---
    ctx.setFont(FONT.small);
    ctx.setColor('#000000');
    ctx.fillText('To:', PAD, y + 2);

    const toX = PAD + 60;
    drawButton(ctx, env, '<', toX, y, unitBtnW, rowH, 'to_prev');
    if (env.input.hit === 'to_prev') s.toIdx = (s.toIdx - 1 + units.length) % units.length;

    ctx.setFont(FONT.body);
    ctx.setColor('#000000');
    const toUnit = units[s.toIdx];
    const toLabelX = toX + unitBtnW + GAP;
    let tm = ctx.measureText(toUnit);
    ctx.fillText(toUnit, toLabelX + (unitLabelW - tm.w) / 2, y + 10);

    drawButton(ctx, env, '>', toLabelX + unitLabelW + GAP, y, unitBtnW, rowH, 'to_next');
    if (env.input.hit === 'to_next') s.toIdx = (s.toIdx + 1) % units.length;

    y += rowH + GAP * 3;

    // --- Result ---
    ctx.setColor('#000000');
    ctx.drawLine(PAD, y, W - PAD, y);
    y += GAP * 2;

    const inputVal = parseFloat(s.input || '0');
    const result = convert(inputVal, units[s.fromIdx], units[s.toIdx]);
    const resultStr = formatResult(result);

    ctx.setFont(FONT.heading);
    centerText(ctx, resultStr + ' ' + units[s.toIdx], y, W);
    y += 36;

    ctx.setFont(FONT.small);
    ctx.setColor('#000000');
    const eqStr = (s.input || '0') + ' ' + units[s.fromIdx] + ' = ' + resultStr + ' ' + units[s.toIdx];
    centerText(ctx, eqStr, y, W);
  },

  icon(ctx, env) {
    const w = env.w, h = env.h;
    const cx = w / 2, cy = h / 2;
    const r = Math.min(w, h) * 0.3;
    ctx.setColor('#000000');
    // Draw circular arrows (two arcs approximated with lines)
    // Top-right arrow arc
    const steps = 8;
    for (let i = 0; i < steps; i++) {
      const a1 = -Math.PI * 0.15 + (Math.PI * 0.8) * i / steps;
      const a2 = -Math.PI * 0.15 + (Math.PI * 0.8) * (i + 1) / steps;
      ctx.drawLine(
        cx + Math.cos(a1) * r, cy + Math.sin(a1) * r,
        cx + Math.cos(a2) * r, cy + Math.sin(a2) * r
      );
    }
    // Bottom-left arrow arc
    for (let i = 0; i < steps; i++) {
      const a1 = Math.PI * 0.85 + (Math.PI * 0.8) * i / steps;
      const a2 = Math.PI * 0.85 + (Math.PI * 0.8) * (i + 1) / steps;
      ctx.drawLine(
        cx + Math.cos(a1) * r, cy + Math.sin(a1) * r,
        cx + Math.cos(a2) * r, cy + Math.sin(a2) * r
      );
    }
    // Arrowheads
    const ah = r * 0.3;
    // Top arrow tip
    const ta = -Math.PI * 0.15;
    const tx = cx + Math.cos(ta) * r, ty = cy + Math.sin(ta) * r;
    ctx.drawLine(tx, ty, tx - ah * 0.5, ty - ah);
    ctx.drawLine(tx, ty, tx + ah, ty - ah * 0.3);
    // Bottom arrow tip
    const ba = Math.PI * 0.85;
    const bx = cx + Math.cos(ba) * r, by = cy + Math.sin(ba) * r;
    ctx.drawLine(bx, by, bx + ah * 0.5, by + ah);
    ctx.drawLine(bx, by, bx - ah, by + ah * 0.3);
  },

  destroy(env) {
    env.cancelTimers();
  }
};

