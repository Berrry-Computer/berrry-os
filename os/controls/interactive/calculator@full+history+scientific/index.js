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
    // Arrows mean nothing to the calculator.
    if (input.key === 'ArrowUp' || input.key === 'ArrowDown') ch = null;

    if (ch) { calcInput(s, ch); changed = true; }

    return changed;
  },

  // Round 4: one display box (history grows up from the result, no caption),
  // then a 4x5 pad of plain 2px keys with "=" on. Keys keep their natural
  // size (uiKeyHeight: ~square, capped at 100dp); a tall screen spends the
  // extra height on more history lines.
  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'Calculator');
    var total = H - PAD - y;
    var gw = Math.floor((W - PAD * 2 - GAP * 3) / 4);
    var kh = uiKeyHeight(env, gw);
    ctx.setFont(FONT.jumbo, 'bold');
    var bigH = textHeight(ctx);
    ctx.setFont(FONT.body);
    var lineH = textHeight(ctx) + GAP;
    // The display always fits the result plus two history lines; on a short
    // screen the keys give up height for that, never below the touch floor.
    var dispMin = GAP * 5 + lineH * 2 + bigH;
    if (total - (kh * 5 + GAP * 4) - GAP * 2 < dispMin) {
      kh = Math.max(uiMinTouchPx(env), Math.floor((total - dispMin - GAP * 2 - GAP * 4) / 5));
    }
    var padH = kh * 5 + GAP * 4;
    var dispH = Math.max(dispMin, total - padH - GAP * 2);

    ctx.setLineWidth(uiLine(env, 2));
    ctx.strokeRect(PAD, y, W - PAD * 2, dispH);
    ctx.setLineWidth(1);
    var xr = W - PAD - GAP * 2;
    var maxW = W - PAD * 2 - GAP * 4;

    ctx.setFont(fitFont(ctx, s.display, maxW, FONT.jumbo), 'bold');
    var resY = y + dispH - GAP * 2 - bigH;
    ctx.fillText(s.display, xr - ctx.measureText(s.display).width, resY + bigH - textHeight(ctx));

    // History, newest at the bottom right above the result. A pending
    // operation is the newest line.
    var lines = [];
    for (var hi = 0; hi < s.history.length; hi++) {
      lines.push(prettyOps(s.history[hi].expr) + ' = ' + s.history[hi].result);
    }
    if (s.pendingOp) lines.push(s.pendingVal + ' ' + prettyOps(s.pendingOp));
    ctx.setFont(FONT.body);
    var n = Math.min(lines.length, Math.max(0, Math.floor((resY - GAP - (y + GAP * 2)) / lineH)));
    for (var i = 0; i < n; i++) {
      var t = truncateText(ctx, lines[lines.length - 1 - i], maxW);
      ctx.fillText(t, xr - ctx.measureText(t).width, resY - GAP - (i + 1) * lineH + GAP);
    }
    y += dispH + GAP * 2;

    // [id, label]: ids stay ASCII (they are what calcInput and the keyboard
    // map speak); labels are the real glyphs.
    var keys = [
      [['C', 'C'], ['CE', 'CE'], ['sqrt', '\u221A'], ['/', '\u00F7']],
      [['7', '7'], ['8', '8'], ['9', '9'], ['*', '\u00D7']],
      [['4', '4'], ['5', '5'], ['6', '6'], ['-', '\u2212']],
      [['1', '1'], ['2', '2'], ['3', '3'], ['+', '+']],
      [['+/-', '\u00B1'], ['0', '0'], ['.', '.'], ['=', '=']]
    ];
    for (var r = 0; r < 5; r++) {
      for (var c = 0; c < 4; c++) {
        var k = keys[r][c];
        var glyph = !/^[0-9.CE]+$/.test(k[1]);
        drawKey(ctx, env, k[1], PAD + c * (gw + GAP), y + r * (kh + GAP), gw, kh, k[0],
          { on: k[0] === '=', bold: true, size: glyph ? FONT.hero : FONT.key });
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

// Display spelling of the ASCII operators kept in state.
function prettyOps(t) {
  return String(t).replace(/\*/g, '\u00D7').replace(/\//g, '\u00F7')
    .replace(/ - /g, ' \u2212 ').replace(/^-$/, '\u2212');
}

// The largest size <= max at which text fits maxW (long results shrink
// instead of running off the display).
function fitFont(ctx, text, maxW, max) {
  for (var sz = max; sz > FONT.body; sz -= 4) {
    ctx.setFont(sz, 'bold');
    if (ctx.measureText(text).width <= maxW) return sz;
  }
  return FONT.body;
}
