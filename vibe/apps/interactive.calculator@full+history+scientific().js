export default {
  name: 'interactive.calculator',
  params: {},

  init(env) {
    initState(env, {
      display: '0', history: [], pendingOp: null,
      pendingVal: null, fresh: true, scrollY: 0
    });
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    if (handleBack(env)) return;

    // Handle button hits
    if (env.input.hit) {
      calcInput(s, env.input.hit);
    }

    // Map bare letters to calculator keys
    var letterMap = {
      w:'1',e:'2',r:'3',s:'4',d:'5',f:'6',z:'7',x:'8',c:'9',
      v:'*',u:'+',y:'-',h:'/',g:'=',b:'%',
      q:'C',t:'CE',
      ':':'/'
    };
    var ch = null;
    if (env.input.text) {
      var raw = env.input.text;
      ch = (raw in letterMap) ? letterMap[raw] : raw;
    }
    if (env.input.key === 'Enter') ch = '=';
    if (env.input.key === 'Backspace') ch = 'BS';
    if (env.input.key === 'ArrowUp') { s.scrollY = Math.max(0, s.scrollY - 1); ch = null; }
    if (env.input.key === 'ArrowDown') { var ms = Math.max(0, s.history.length - 3); s.scrollY = Math.min(ms, s.scrollY + 1); ch = null; }

    if (ch) calcInput(s, ch);

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'CALCULATOR');

    // History area
    ctx.setFont(FONT.body);
    var histLineM = ctx.measureText('Mg');
    var histRowH = histLineM.height + GAP;
    var histVisible = 3;
    var histH = histRowH * histVisible + GAP;
    var hasScroll = s.history.length > histVisible;
    var arrowW = hasScroll ? PAD * 2 : 0;
    var resultRight = W - PAD - arrowW;
    ctx.clip(0, y, W, histH);
    var histStart = s.scrollY;
    for (var i = histStart; i < Math.min(s.history.length, histStart + histVisible); i++) {
      var hy = y + (i - histStart) * histRowH;
      var ty = hy + Math.floor((histRowH - histLineM.height) / 2);
      ctx.fillText(s.history[i].expr + ' =', PAD, ty);
      var rm = ctx.measureText(s.history[i].result);
      ctx.fillText(s.history[i].result, resultRight - rm.width, ty);
    }
    if (s.history.length === 0) {
      ctx.setFont(FONT.small);
      var emptyM = ctx.measureText('History empty');
      ctx.fillText('History empty', PAD, y + Math.floor((histRowH - emptyM.height) / 2));
      ctx.setFont(FONT.body);
    }
    ctx.unclip();
    y += histH;

    // History scroll arrows
    if (hasScroll) {
      ctx.setFont(FONT.small);
      var halfH = Math.floor(histH / 2);
      var azW = Math.max(48, PAD * 3);
      var azX = W - azW;

      drawButton(ctx, env, '^', azX, y - histH, azW, halfH, 'hist_up', { ghost: true });
      drawButton(ctx, env, 'v', azX, y - halfH, azW, halfH, 'hist_down', { ghost: true });
    }

    ctx.fillRect(PAD, y, W - PAD * 2, 2);
    y += 2 + GAP;

    // Display area
    var dispH = 80;
    if (s.pendingOp) {
      ctx.setFont(FONT.body);
      ctx.fillText(s.pendingVal + ' ' + s.pendingOp, PAD, y + GAP);
    }

    ctx.setFont(48); // calculator result - unique size
    var dm = ctx.measureText(s.display);
    ctx.fillText(s.display, W - dm.width - PAD, y + dispH - dm.height - GAP);
    y += dispH + GAP;

    ctx.fillRect(PAD, y, W - PAD * 2, 2);
    y += 2;

    // Button grid
    var buttons = [
      ['C',  'CE', 'sqrt', '/'],
      ['7',  '8',  '9',  '*'],
      ['4',  '5',  '6',  '-'],
      ['1',  '2',  '3',  '+'],
      ['+/-','0',  '.', '='],
    ];

    var cols = 4;
    var rows = buttons.length;
    var btnW = Math.floor((W - PAD * 2) / cols);
    var btnH = Math.floor((H - y - GAP) / rows);

    ctx.setFont(FONT.body); // standardized button font size
    for (var r = 0; r < rows; r++) {
      for (var c = 0; c < cols; c++) {
        var label = buttons[r][c];
        if (!label) continue;
        var bx = PAD + c * btnW;
        var by = y + r * btnH;
        var isOp = ['+', '-', '*', '/', '='].indexOf(label) >= 0;
        if (isOp) {
          // Thick-bordered white button to reduce e-ink ghosting
          var bbx = bx + 2, bby = by + 2, bbw = btnW - 4, bbh = btnH - 4;
          var pressed = env.input.hit === label;
          if (pressed) {
            ctx.setColor('#000000');
            ctx.fillRect(bbx, bby, bbw, bbh);
            ctx.setColor('#FFFFFF');
            var lm = ctx.measureText(label);
            ctx.fillText(label, bbx + Math.floor((bbw - lm.width) / 2), bby + Math.floor((bbh - lm.height) / 2));
            ctx.setColor('#000000');
          } else {
            ctx.setColor('#000000');
            ctx.fillRect(bbx, bby, bbw, 3);
            ctx.fillRect(bbx, bby + bbh - 3, bbw, 3);
            ctx.fillRect(bbx, bby, 3, bbh);
            ctx.fillRect(bbx + bbw - 3, bby, 3, bbh);
            var lm = ctx.measureText(label);
            ctx.fillText(label, bbx + Math.floor((bbw - lm.width) / 2), bby + Math.floor((bbh - lm.height) / 2));
          }
          env.hitZone(label, bbx, bby, bbw, bbh);
        } else {
          drawButton(ctx, env, label, bx + 2, by + 2, btnW - 4, btnH - 4, label);
        }
      }
    }
  },

  icon(ctx, env) {
    var w = env.w, h = env.h;
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    var bw = Math.floor(w * 0.6), bh = Math.floor(h * 0.75);
    var bx = cx - Math.floor(bw / 2), by = cy - Math.floor(bh / 2);
    // Rounded-ish body (double stroke)
    ctx.strokeRect(bx, by, bw, bh);
    ctx.strokeRect(bx + 1, by + 1, bw - 2, bh - 2);
    // Display screen
    var dh = Math.floor(bh * 0.22);
    ctx.fillRect(bx + 4, by + 4, bw - 8, dh);
    // Button grid 4x3
    var gy = by + dh + 6;
    var margin = 5;
    var gw = bw - margin * 2;
    var gh = bh - dh - 10;
    var cols = 3, rows = 4;
    var gap = 2;
    var btnW = Math.floor((gw - gap * (cols - 1)) / cols);
    var btnH = Math.floor((gh - gap * (rows - 1)) / rows);
    for (var r = 0; r < rows; r++)
      for (var c = 0; c < cols; c++)
        ctx.fillRect(bx + margin + c * (btnW + gap), gy + r * (btnH + gap), btnW, btnH);
  },

  destroy(env) {
    env.cancelTimers();
  }
};

function calcInput(s, id) {
  if (id >= '0' && id <= '9') {
    if (s.fresh) { s.display = id; s.fresh = false; }
    else { s.display = s.display === '0' ? id : s.display + id; }
  } else if (id === '.') {
    if (!s.display.includes('.')) { s.display += '.'; s.fresh = false; }
  } else if (id === 'C') {
    s.display = '0'; s.pendingOp = null; s.pendingVal = null; s.fresh = true;
  } else if (id === 'CE') {
    s.display = '0'; s.fresh = true;
  } else if (id === '+/-') {
    if (s.display !== '0') {
      s.display = s.display.startsWith('-') ? s.display.slice(1) : '-' + s.display;
    }
  } else if (['+', '-', '*', '/'].indexOf(id) >= 0) {
    if (s.pendingOp && !s.fresh) {
      s.display = String(evaluate(s.pendingVal, parseFloat(s.display), s.pendingOp));
    }
    s.pendingVal = parseFloat(s.display);
    s.pendingOp = id;
    s.fresh = true;
  } else if (id === '=') {
    if (s.pendingOp) {
      var a = s.pendingVal;
      var b = parseFloat(s.display);
      var expr = a + ' ' + s.pendingOp + ' ' + b;
      var result = evaluate(a, b, s.pendingOp);
      if (s.history.length >= 50) s.history.shift();
      s.history.push({ expr: expr, result: String(result) });
      s.scrollY = Math.max(0, s.history.length - 3);
      s.display = String(result);
      s.pendingOp = null;
      s.pendingVal = null;
      s.fresh = true;
    }
  } else if (id === 'sqrt') {
    s.display = String(Math.sqrt(parseFloat(s.display)));
    s.fresh = true;
  } else if (id === '%') {
    s.display = String(parseFloat(s.display) / 100);
    s.fresh = true;
  } else if (id === 'hist_up') {
    s.scrollY = Math.max(0, s.scrollY - 1);
  } else if (id === 'hist_down') {
    var maxScroll = Math.max(0, s.history.length - 3);
    s.scrollY = Math.min(maxScroll, s.scrollY + 1);
  } else if (id === 'BS') {
    if (s.display.length > 1) { s.display = s.display.slice(0, -1); }
    else { s.display = '0'; s.fresh = true; }
  }
}

function evaluate(a, b, op) {
  switch (op) {
    case '+': return a + b;
    case '-': return a - b;
    case '*': return a * b;
    case '/': return b !== 0 ? a / b : 'ERR';
    default: return b;
  }
}
