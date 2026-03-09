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
    const W = env.w;
    const H = env.h; // full = 800
    const s = env.state;

    // Back navigation
    if (env.input.key === 'Escape') { env.back(); return; }
    if (env.input.hit === 'back_btn') { env.back(); return; }

    // Handle button hits
    if (env.input.hit) {
      const id = env.input.hit;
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
      } else if (['+', '-', '*', '/'].includes(id)) {
        if (s.pendingOp && !s.fresh) {
          s.display = String(evaluate(s.pendingVal, parseFloat(s.display), s.pendingOp));
        }
        s.pendingVal = parseFloat(s.display);
        s.pendingOp = id;
        s.fresh = true;
      } else if (id === '=') {
        if (s.pendingOp) {
          const a = s.pendingVal;
          const b = parseFloat(s.display);
          const expr = `${a} ${s.pendingOp} ${b}`;
          const result = evaluate(a, b, s.pendingOp);
          s.history.push({ expr, result: String(result) });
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

    // Also handle keyboard input
    if (env.input.text) {
      const ch = env.input.text;
      if (ch >= '0' && ch <= '9') {
        if (s.fresh) { s.display = ch; s.fresh = false; }
        else { s.display = s.display === '0' ? ch : s.display + ch; }
      } else if (['+', '-', '*', '/'].includes(ch)) {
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
        const a = s.pendingVal;
        const b = parseFloat(s.display);
        const expr = `${a} ${s.pendingOp} ${b}`;
        const result = evaluate(a, b, s.pendingOp);
        s.history.push({ expr, result: String(result) });
        s.display = String(result);
        s.pendingOp = null;
        s.pendingVal = null;
        s.fresh = true;
      }
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    ctx.setAlpha(1);

    // Header with back
    ctx.setFont(18);
    ctx.fillText('< Back', 12, 28);
    env.hitZone(0, 0, 100, 40, 'back_btn');
    const titleStr = 'Calculator';
    const titm = ctx.measureText(titleStr);
    ctx.fillText(titleStr, Math.floor((W - titm.w) / 2), 28);

    // History area
    ctx.setFont(14);
    ctx.clip(0, 40, W, 160);
    const histStart = s.scrollY;
    for (let i = histStart; i < Math.min(s.history.length, histStart + 6); i++) {
      const hy = 10 + (i - histStart) * 28;
      ctx.setAlpha(0.5);
      ctx.fillText(s.history[i].expr + ' =', 16, hy + 12);
      ctx.setAlpha(1);
      const rm = ctx.measureText(s.history[i].result);
      ctx.fillText(s.history[i].result, W - rm.w - 16, hy + 12);
    }
    if (s.history.length === 0) {
      ctx.setAlpha(0.3);
      ctx.fillText('History empty', 16, 24);
      ctx.setAlpha(1);
    }
    ctx.unclip();

    // History scroll buttons
    if (s.history.length > 3) {
      ctx.setFont(16);
      ctx.fillText('\u25B2', W - 24, 50);
      env.hitZone(W - 36, 40, 36, 24, 'hist_up');
      ctx.fillText('\u25BC', W - 24, 190);
      env.hitZone(W - 36, 180, 36, 24, 'hist_down');
    }

    ctx.drawLine(0, 200, W, 200);

    // Display area
    const dispY = 205;
    // Pending operation indicator
    if (s.pendingOp) {
      ctx.setFont(20);
      ctx.setAlpha(0.4);
      ctx.fillText(`${s.pendingVal} ${s.pendingOp}`, 16, dispY + 20);
      ctx.setAlpha(1);
    }

    ctx.setFont(48);
    const dm = ctx.measureText(s.display);
    ctx.fillText(s.display, W - dm.w - 16, dispY + 64);

    ctx.drawLine(0, 285, W, 285);

    // Button grid
    const buttons = [
      ['C',  'CE', '%',  '/'],
      ['7',  '8',  '9',  '*'],
      ['4',  '5',  '6',  '-'],
      ['1',  '2',  '3',  '+'],
      ['+/-','0',  '.', '='],
      ['sqrt', null, null, null],
    ];

    const gridY = 295;
    const cols = 4;
    const rows = buttons.length;
    const btnW = Math.floor((W - 20) / cols);
    const btnH = Math.floor((H - gridY - 10) / rows);

    ctx.setFont(24);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const label = buttons[r][c];
        if (!label) continue;
        const bx = 10 + c * btnW;
        const by = gridY + r * btnH;

        // Highlight operator buttons
        ctx.strokeRect(bx + 2, by + 2, btnW - 4, btnH - 4);

        if (['+', '-', '*', '/', '='].includes(label)) {
          ctx.fillRect(bx + 2, by + 2, btnW - 4, btnH - 4);
          ctx.setColor('#FFFFFF');
          const lm = ctx.measureText(label);
          ctx.fillText(label, bx + Math.floor((btnW - lm.w) / 2), by + Math.floor((btnH + lm.h) / 2));
          ctx.setColor('#000000');
        } else {
          const lm = ctx.measureText(label);
          ctx.fillText(label, bx + Math.floor((btnW - lm.w) / 2), by + Math.floor((btnH + lm.h) / 2));
        }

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
