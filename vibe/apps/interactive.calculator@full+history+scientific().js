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
      }
    }

    // Map bare letters to calculator keys (no Alt needed)
    // Follows Minimal Phone Alt-layer layout so muscle memory transfers
    // Minimal Phone Alt-layer: W1 E2 R3 S4 D5 F6 Z7 X8 C9
    // V=* U=+ Y=- G== H=: B=% (0 and . have dedicated keys)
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

    if (ch) {
      if (ch >= '0' && ch <= '9') {
        if (s.fresh) { s.display = ch; s.fresh = false; }
        else { s.display = s.display === '0' ? ch : s.display + ch; }
      } else if (ch === '.') {
        if (!s.display.includes('.')) { s.display += '.'; s.fresh = false; }
      } else if (['+', '-', '*', '/'].indexOf(ch) >= 0) {
        if (s.pendingOp && !s.fresh) {
          s.display = String(evaluate(s.pendingVal, parseFloat(s.display), s.pendingOp));
        }
        s.pendingVal = parseFloat(s.display);
        s.pendingOp = ch;
        s.fresh = true;
      } else if (ch === '%') {
        s.display = String(parseFloat(s.display) / 100);
        s.fresh = true;
      } else if (ch === 'C') {
        s.display = '0'; s.pendingOp = null; s.pendingVal = null; s.fresh = true;
      } else if (ch === 'CE') {
        s.display = '0'; s.fresh = true;
      } else if (ch === '=') {
        if (s.pendingOp) {
          var a3 = s.pendingVal;
          var b3 = parseFloat(s.display);
          var expr3 = a3 + ' ' + s.pendingOp + ' ' + b3;
          var result3 = evaluate(a3, b3, s.pendingOp);
          if (s.history.length >= 50) s.history.shift();
          s.history.push({ expr: expr3, result: String(result3) });
          s.scrollY = Math.max(0, s.history.length - 3);
          s.display = String(result3);
          s.pendingOp = null;
          s.pendingVal = null;
          s.fresh = true;
        }
      } else if (ch === 'BS') {
        if (s.display.length > 1) { s.display = s.display.slice(0, -1); }
        else { s.display = '0'; s.fresh = true; }
      }
    }


    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // Header
    var y = PAD;
    ctx.setFont(18);
    var backM = ctx.measureText('< Back');
    var backPressed = env.input.pressed === 'back_btn';
    if (backPressed) {
      ctx.fillRect(0, 0, PAD + 100, Math.max(48, backM.h + PAD * 2));
      ctx.setColor('#FFFFFF');
    }
    ctx.fillText('< Back', PAD, y);
    if (backPressed) ctx.setColor('#000000');
    env.hitZone(0, 0, PAD + 100, Math.max(48, backM.h + PAD * 2), 'back_btn');
    ctx.setFont(22);
    var ttm = ctx.measureText('CALCULATOR');
    ctx.fillText('CALCULATOR', Math.floor((W - ttm.w) / 2), y);
    y += ttm.h + GAP;
    ctx.fillRect(PAD, y, W - PAD * 2, 2);
    y += 2 + GAP;

    // History area
    ctx.setFont(18);
    var histLineM = ctx.measureText('Mg');
    var histRowH = histLineM.h + GAP;
    var histVisible = 3;
    var histH = histRowH * histVisible + GAP;
    var hasScroll = s.history.length > histVisible;
    var arrowW = hasScroll ? PAD * 2 : 0;
    var resultRight = W - PAD - arrowW;
    ctx.clip(0, y, W, histH);
    var histStart = s.scrollY;
    for (var i = histStart; i < Math.min(s.history.length, histStart + histVisible); i++) {
      var hy = y + (i - histStart) * histRowH;
      var ty = hy + Math.floor((histRowH - histLineM.h) / 2);
      ctx.fillText(s.history[i].expr + ' =', PAD, ty);
      var rm = ctx.measureText(s.history[i].result);
      ctx.fillText(s.history[i].result, resultRight - rm.w, ty);
    }
    if (s.history.length === 0) {
      ctx.fillText('History empty', PAD, y + Math.floor((histRowH - histLineM.h) / 2));
    }
    ctx.unclip();
    y += histH;

    // History scroll arrows
    if (hasScroll) {
      ctx.setFont(16);
      var halfH = Math.floor(histH / 2);
      var azW = Math.max(48, PAD * 3);
      var azX = W - azW;

      var upPressed = env.input.pressed === 'hist_up';
      if (upPressed) { ctx.fillRect(azX, y - histH, azW, halfH); ctx.setColor('#FFFFFF'); }
      var upM = ctx.measureText('^');
      ctx.fillText('^', azX + Math.floor((azW - upM.w) / 2), y - histH + Math.floor((halfH - upM.h) / 2));
      if (upPressed) ctx.setColor('#000000');
      env.hitZone(azX, y - histH, azW, halfH, 'hist_up');

      var dnPressed = env.input.pressed === 'hist_down';
      if (dnPressed) { ctx.fillRect(azX, y - halfH, azW, halfH); ctx.setColor('#FFFFFF'); }
      var dnM = ctx.measureText('v');
      ctx.fillText('v', azX + Math.floor((azW - dnM.w) / 2), y - halfH + Math.floor((halfH - dnM.h) / 2));
      if (dnPressed) ctx.setColor('#000000');
      env.hitZone(azX, y - halfH, azW, halfH, 'hist_down');
    }

    ctx.fillRect(PAD, y, W - PAD * 2, 2);
    y += 2 + GAP;

    // Display area
    var dispH = 80;
    if (s.pendingOp) {
      ctx.setFont(18);
      ctx.fillText(s.pendingVal + ' ' + s.pendingOp, PAD, y + GAP);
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

        env.hitZone(bx, by, btnW, btnH, label);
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
