export default {
  name: 'interactive.calculator',
  params: {},

  init(env) {
    if (!env.state.display) env.state.display = '0';
    if (!env.state.history) env.state.history = [];
    if (env.state.pendingOp == null) env.state.pendingOp = null;
    if (env.state.pendingVal == null) env.state.pendingVal = null;
    if (env.state.fresh == null) env.state.fresh = true;
    if (env.state.scrollY == null) env.state.scrollY = 0;
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;
    var PAD = 20;
    var GAP = 8;

    if (env.input.key === 'Escape') { env.back(); return; }
    if (env.input.hit === 'back_btn') { env.back(); return; }

    // Handle button hits
    if (env.input.hit) {
      var id = env.input.hit;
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
          s.history.push({ expr: expr, result: String(result) });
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
        s.scrollY = Math.min(Math.max(0, s.history.length - 3), s.scrollY + 1);
      }
    }

    // Keyboard input
    if (env.input.text) {
      var ch = env.input.text;
      if (ch >= '0' && ch <= '9') {
        if (s.fresh) { s.display = ch; s.fresh = false; }
        else { s.display = s.display === '0' ? ch : s.display + ch; }
      } else if (['+', '-', '*', '/'].indexOf(ch) >= 0) {
        if (s.pendingOp && !s.fresh) {
          s.display = String(evaluate(s.pendingVal, parseFloat(s.display), s.pendingOp));
        }
        s.pendingVal = parseFloat(s.display);
        s.pendingOp = ch;
        s.fresh = true;
      }
    }
    if (env.input.key === 'Enter') {
      if (s.pendingOp) {
        var a2 = s.pendingVal;
        var b2 = parseFloat(s.display);
        var expr2 = a2 + ' ' + s.pendingOp + ' ' + b2;
        var result2 = evaluate(a2, b2, s.pendingOp);
        s.history.push({ expr: expr2, result: String(result2) });
        s.display = String(result2);
        s.pendingOp = null;
        s.pendingVal = null;
        s.fresh = true;
      }
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    ctx.setAlpha(1);

    // Header
    var y = PAD;
    ctx.setFont(18);
    ctx.fillText('< Back', PAD, y);
    env.hitZone(0, 0, PAD + 100, PAD * 2 + GAP, 'back_btn');
    ctx.setFont(22);
    var ttm = ctx.measureText('CALCULATOR');
    ctx.fillText('CALCULATOR', Math.floor((W - ttm.w) / 2), y);
    y += ttm.h + GAP;
    ctx.fillRect(PAD, y, W - PAD * 2, 2);
    y += 2 + GAP;

    // History area
    ctx.setFont(15);
    var histLineM = ctx.measureText('Mg');
    var histRowH = histLineM.h + GAP;
    var histH = histRowH * 3 + GAP;
    ctx.clip(0, y, W, histH);
    var histStart = s.scrollY;
    for (var i = histStart; i < Math.min(s.history.length, histStart + 5); i++) {
      var hy = y + (i - histStart) * histRowH;
      ctx.setAlpha(0.6);
      ctx.fillText(s.history[i].expr + ' =', PAD, hy + Math.floor((histRowH - histLineM.h) / 2));
      ctx.setAlpha(1);
      var rm = ctx.measureText(s.history[i].result);
      ctx.fillText(s.history[i].result, W - rm.w - PAD, hy + Math.floor((histRowH - histLineM.h) / 2));
    }
    if (s.history.length === 0) {
      ctx.setAlpha(0.6);
      ctx.fillText('History empty', PAD, y + Math.floor((histRowH - histLineM.h) / 2));
      ctx.setAlpha(1);
    }
    ctx.unclip();
    y += histH;

    // History scroll
    if (s.history.length > 3) {
      ctx.setFont(16);
      var upM = ctx.measureText('^');
      ctx.fillText('^', W - PAD - upM.w, y - histH + 16);
      env.hitZone(W - PAD * 3, y - histH, PAD * 3, 50, 'hist_up');
      var dnM = ctx.measureText('v');
      ctx.fillText('v', W - PAD - dnM.w, y - 8);
      env.hitZone(W - PAD * 3, y - 50, PAD * 3, 50, 'hist_down');
    }

    ctx.fillRect(PAD, y, W - PAD * 2, 2);
    y += 2 + GAP;

    // Display area
    var dispH = 80;
    if (s.pendingOp) {
      ctx.setFont(18);
      ctx.setAlpha(0.6);
      ctx.fillText(s.pendingVal + ' ' + s.pendingOp, PAD, y + GAP);
      ctx.setAlpha(1);
    }

    ctx.setFont(48);
    var dm = ctx.measureText(s.display);
    ctx.fillText(s.display, W - dm.w - PAD, y + dispH - dm.h - GAP);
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

    var hit = env.input.pressed || env.input.hit;
    ctx.setFont(24);
    for (var r = 0; r < rows; r++) {
      for (var c = 0; c < cols; c++) {
        var label = buttons[r][c];
        if (!label) continue;
        var bx = PAD + c * btnW;
        var by = y + r * btnH;
        var isOp = ['+', '-', '*', '/', '='].indexOf(label) >= 0;
        var pressed = hit === label;

        // Invert on press: filled becomes stroked, stroked becomes filled
        var filled = isOp ? !pressed : pressed;
        if (filled) {
          ctx.fillRect(bx + 2, by + 2, btnW - 4, btnH - 4);
          ctx.setColor('#FFFFFF');
        } else {
          ctx.strokeRect(bx + 2, by + 2, btnW - 4, btnH - 4);
        }
        var lm = ctx.measureText(label);
        ctx.fillText(label, bx + Math.floor((btnW - lm.w) / 2), by + Math.floor((btnH - lm.h) / 2));
        if (filled) ctx.setColor('#000000');

        env.hitZone(bx + 2, by + 2, btnW - 4, btnH - 4, label);
      }
    }
  },

  destroy(env) {
    env.cancelTimers();
  }
};

function evaluate(a, b, op) {
  switch (op) {
    case '+': return a + b;
    case '-': return a - b;
    case '*': return a * b;
    case '/': return b !== 0 ? a / b : 'ERR';
    default: return b;
  }
}
