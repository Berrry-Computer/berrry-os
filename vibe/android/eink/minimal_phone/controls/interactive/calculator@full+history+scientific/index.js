module.exports = {
  name: 'interactive.calculator',
  params: {},

  init(env) {
    initState(env, {
      display: '0', history: [], pendingOp: null,
      pendingVal: null, fresh: true, scrollY: 0
    });
  },

  // Input is handled here; render() is draw-only (env.input.pressed for press
  // feedback only).
  onInput(events, env) {
    var self = this;
    return eachInputEvent(env, events, function() {
      return self._handleInput(env);
    });
  },

  _handleInput: function(env) {
    var s = env.state;
    var input = env.input || {};

    if (handleBack(env)) return true;

    var changed = false;

    // Pager for the history list (managed: true on the render side).
    var pager = pageListInput(env, {});
    if (pager.handled) return pager;

    // Handle button hits. Pager zones are consumed above; keyboard-overlay
    // zones arrive as text below.
    var hit = input.hit;
    if (hit && hit.indexOf('kbd:') !== 0 && hit !== 'back_btn') {
      calcInput(s, hit);
      changed = true;
    }

    // Map bare letters to calculator keys
    var letterMap = {
      w:'1',e:'2',r:'3',s:'4',d:'5',f:'6',z:'7',x:'8',c:'9',
      v:'*',u:'+',y:'-',h:'/',g:'=',b:'%',
      q:'C',t:'CE',
      ':':'/'
    };
    var ch = null;
    if (input.text) {
      var raw = input.text;
      ch = (raw in letterMap) ? letterMap[raw] : raw;
    }
    if (input.key === 'Enter') ch = '=';
    if (input.key === 'Backspace') ch = 'BS';
    // pageList handles ArrowUp/Down for history; suppress here
    if (input.key === 'ArrowUp' || input.key === 'ArrowDown') ch = null;

    if (ch) { calcInput(s, ch); changed = true; }

    return changed;
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'CALCULATOR');

    // Layout budget: keypad gets the smaller of (3.2× row touch height) or
    // (remaining height after a reasonable history/display block). Without a
    // cap, on tall screens the keypad row-height balloons to ~360px.
    var rows = 5;
    var btnHMax = Math.max(80, Math.floor(FONT.body * 4));
    var keypadH = btnHMax * rows;

    // History area — fills whatever the keypad + display + rules don't claim.
    ctx.setFont(FONT.body);
    var histLineM = ctx.measureText('Mg');
    var histRowH = histLineM.height + GAP;
    var dispH = Math.max(80, FONT.body * 4 + PAD);
    var rulesH = (2 + GAP) * 2;
    var histH = Math.max(histRowH * 3 + GAP, H - y - dispH - rulesH - keypadH);

    if (s.history.length === 0) {
      ctx.setFont(FONT.small);
      var emptyM = ctx.measureText('History empty');
      ctx.fillText('History empty', PAD, y + Math.floor((histRowH - emptyM.height) / 2));
      ctx.setFont(FONT.body);
    } else {
      pageList(ctx, env, {
        items: s.history, y: y, h: histH, rowH: histRowH, managed: true,
        renderItem: function(i, ix, iy, iw) {
          ctx.setFont(FONT.body);
          var ty = iy + Math.floor((histRowH - histLineM.height) / 2);
          ctx.fillText(s.history[i].expr + ' =', ix, ty);
          var rm = ctx.measureText(s.history[i].result);
          ctx.fillText(s.history[i].result, ix + iw - rm.width, ty);
        }
      });
    }
    y += histH;

    ctx.fillRect(PAD, y, W - PAD * 2, 2);
    y += 2 + GAP;

    // Display area
    if (s.pendingOp) {
      ctx.setFont(FONT.body);
      ctx.fillText(s.pendingVal + ' ' + s.pendingOp, PAD, y + GAP);
    }

    ctx.setFont(Math.max(48, FONT.body * 2)); // calculator result - scales with DPI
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
    // rows already declared above for the layout budget
    var btnW = Math.floor((W - PAD * 2) / cols);
    var btnH = Math.min(btnHMax, Math.floor((H - y - GAP) / rows));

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
          var pressed = env.input.pressed === label;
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
          env.hitZone(bbx, bby, bbw, bbh, label);
        } else {
          drawButton(ctx, env, label, bx + 2, by + 2, btnW - 4, btnH - 4, label);
        }
      }
    }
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
    s.history = []; s.scrollY = 0;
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
