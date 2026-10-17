var calllog = require('./calllog');
var android = require('./_android.js');

var _callLog = null;
var _loadingLog = false;

// Hosts that only hand a dialled number to the system (iOS) have no call log.
function hasCallLog(env) {
  return !env.capabilities || !!env.capabilities.telephony;
}

function loadCallLog(env) {
  if (_loadingLog || !hasCallLog(env)) return;
  _loadingLog = true;
  calllog.list(env, { limit: 30 }).then(function(calls) {
    _callLog = calls;
    _loadingLog = false;
  })['catch'](function() {
    _callLog = [];
    _loadingLog = false;
  });
}

function makeCall(env, number) {
  var uri = 'tel:' + number.replace(/[^0-9+*#]/g, '');
  android.openUrl(env, uri);
}

module.exports = {
  name: 'app.phone',
  params: {},

  init(env) {
    initState(env, {
      number: '',
      mode: 'dialer',
      scrollY: 0
    });
    loadCallLog(env);
  },

  // Input lives here; render() is draw-only (aside from press feedback).
  onInput(events, env) {
    return eachInputEvent(env, events, function(env) {
      var s = env.state;
      if (handleBack(env)) return true;

      var input = env.input || {};
      var hit = input.hit;
      if (hit === 'tab_dialer') { s.mode = 'dialer'; return true; }
      if (hit === 'tab_recent' && hasCallLog(env)) { s.mode = 'recent'; if (!_callLog) loadCallLog(env); return true; }

      if (s.mode === 'dialer' || !hasCallLog(env)) return dialerInput(env, s);
      return recentInput(env, s);
    });
  },

  render(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'Phone');
    y += GAP;

    if (!hasCallLog(env)) {
      renderDialer(ctx, env, s, W, H, y + GAP);
      return;
    }

    // Tab bar
    var tabW = Math.floor((W - PAD * 2) / 2);
    var tabH = 48;
    drawButton(ctx, env, 'Dialer', PAD, y, tabW - GAP / 2, tabH, 'tab_dialer', { filled: s.mode === 'dialer' });
    drawButton(ctx, env, 'Recent', PAD + tabW + GAP / 2, y, tabW - GAP / 2, tabH, 'tab_recent', { filled: s.mode === 'recent' });
    y += tabH + GAP * 2;

    if (s.mode === 'dialer') {
      renderDialer(ctx, env, s, W, H, y);
    } else {
      renderRecent(ctx, env, s, W, H, y);
    }
  },

  destroy(env) { env.cancelTimers(); }
};

// Dialer input: hardware keys plus the on-screen keypad zones ('key_<digit>').
function dialerInput(env, s) {
  var input = env.input || {};
  var text = input.text;
  var key = input.key;
  var changed = false;

  if (text && text >= '0' && text <= '9') { s.number += text; changed = true; }
  else if (text === '+') { s.number += '+'; changed = true; }
  else if (text === '*') { s.number += '*'; changed = true; }
  else if (text === '#') { s.number += '#'; changed = true; }
  if (key === 'Backspace') { s.number = s.number.slice(0, -1); changed = true; }
  if (key === 'Enter' && s.number.length > 0) { makeCall(env, s.number); changed = true; }

  var hit = input.hit;
  if (hit && hit.indexOf('key_') === 0) {
    s.number += hit.slice(4);
    return true;
  }
  if (hit === 'call_btn') {
    if (s.number.length > 0) makeCall(env, s.number);
    return true;
  }
  return changed;
}

// Recent-calls input: pager gestures plus a tap on a log row to redial.
function recentInput(env, s) {
  var input = env.input || {};
  var hit = input.hit;
  if (hit && hit.indexOf('log_') === 0) {
    var entry = _callLog && _callLog[parseInt(hit.slice(4), 10)];
    if (entry) makeCall(env, entry.number);
    return true;
  }
  return pageListInput(env, { stateKey: 'scrollY' });
}

function renderDialer(ctx, env, s, W, H, y) {
  // Dialpad
  var padKeys = [
    ['1','2','3'],
    ['4','5','6'],
    ['7','8','9'],
    ['*','0','#']
  ];
  var padSub = [
    ['','ABC','DEF'],
    ['GHI','JKL','MNO'],
    ['PQRS','TUV','WXYZ'],
    ['','+','']
  ];

  // Size the whole pad from the space actually left below the tabs instead of
  // from fixed pixel constants: on a 1084x2412 panel the old 56px floor left
  // the keypad hugging the top with more than half the screen blank.
  var inner = W - PAD * 2;
  var cellW = Math.floor((inner - GAP * 2) / 3);
  var subFont = Math.max(FONT.small, 14);   // sub-labels stay legible on e-ink
  var hintH = subFont + GAP;
  var gapsV = GAP * 4;                      // number->pad and pad->CALL
  var minNumH = Math.round(FONT.heading * 1.6);
  var minCell = Math.max(uiTouchSize(env, 56), subFont * 3);
  var maxCell = Math.round(cellW * 1.2);
  var avail = (H - PAD - hintH) - y;

  var cellH = Math.floor((avail - gapsV - minNumH) / 5);
  if (cellH < minCell) cellH = minCell;
  if (cellH > maxCell) cellH = maxCell;
  var callH = Math.min(cellH, Math.round(cellW * 0.8));
  if (callH < minCell) callH = Math.min(cellH, minCell);
  var numH = avail - gapsV - cellH * 4 - callH;
  if (numH < minNumH) numH = minNumH;
  if (numH > cellH) numH = cellH;
  // Whatever is still left over (both the keys and the number row are capped)
  // is split above and below so the pad sits centred rather than top-heavy.
  var slack = avail - gapsV - numH - cellH * 4 - callH;
  if (slack > 0) y += Math.floor(slack / 2);

  // Number display: its own tall row between the tabs and the keypad.
  var numDisplay = s.number || '';
  var numFont = FONT.jumbo;
  if (numFont > numH) numFont = FONT.hero;
  if (numFont > numH) numFont = FONT.heading;
  ctx.setFont(numFont);
  while (numDisplay && numFont > FONT.body && ctx.measureText(numDisplay).width > inner) {
    numFont -= 2;
    ctx.setFont(numFont);
  }
  if (numDisplay) {
    var nm = ctx.measureText(numDisplay);
    ctx.fillText(numDisplay, Math.floor((W - nm.width) / 2),
                 y + Math.floor((numH - nm.height) / 2));
  }
  // Underline anchors the display row so an empty number is not just a void.
  ctx.fillRect(PAD, y + numH - RULE, inner, RULE);
  y += numH + GAP * 2;

  var digitFont = Math.max(FONT.heading, Math.min(Math.round(cellH * 0.45), FONT.hero));

  for (var row = 0; row < padKeys.length; row++) {
    for (var col = 0; col < 3; col++) {
      var cx = PAD + col * (cellW + GAP);
      var cy = y + row * cellH;
      var digit = padKeys[row][col];
      var sub = padSub[row][col];
      var hitId = 'key_' + digit;

      var pressed = env.input.pressed === hitId;
      if (pressed) { ctx.fillRect(cx, cy, cellW, cellH); ctx.setColor('#FFFFFF'); }

      ctx.setFont(digitFont);
      var dm = ctx.measureText(digit);
      ctx.setFont(subFont);
      var sm = sub ? ctx.measureText(sub) : { width: 0, height: 0 };
      var stackH = dm.height + (sub ? sm.height + Math.floor(GAP / 2) : 0);
      var top = cy + Math.floor((cellH - stackH) / 2);

      ctx.setFont(digitFont);
      ctx.fillText(digit, cx + Math.floor((cellW - dm.width) / 2), top);
      if (sub) {
        ctx.setFont(subFont);
        ctx.fillText(sub, cx + Math.floor((cellW - sm.width) / 2),
                     top + dm.height + Math.floor(GAP / 2));
      }

      if (pressed) ctx.setColor('#000000');
      env.hitZone(cx, cy, cellW, cellH, hitId);
    }
  }
  y += padKeys.length * cellH + GAP * 2;

  // Call button
  var callW = Math.min(cellW * 2 + GAP, inner);
  var callX = Math.floor((W - callW) / 2);
  drawButton(ctx, env, 'CALL', callX, y, callW, callH, 'call_btn', { filled: s.number.length > 0 });

  // Backspace hint
  y += callH + Math.floor(GAP / 2);
  ctx.setFont(subFont);
  centerText(ctx, 'Backspace to delete, Enter to call', y, W);
}

function renderRecent(ctx, env, s, W, H, y) {
  if (_loadingLog) {
    ctx.setFont(FONT.body);
    centerText(ctx, 'Loading call log...', y + 40, W);
    env.timer(300);
    return;
  }

  if (!_callLog || _callLog.length === 0) {
    ctx.setFont(FONT.body);
    centerText(ctx, 'No recent calls', y + 40, W);
    return;
  }

  var rowH = 56;
  pageList(ctx, env, {
    items: _callLog.length, y: y, h: H - y - GAP - uiPagerHeight(env), rowH: rowH, stateKey: 'scrollY',
    managed: true,
    renderItem: function(i, ix, iy, iw) {
      var entry = _callLog[i];
      var hitId = 'log_' + i;
      var pressed = env.input.pressed === hitId;
      if (pressed) { ctx.fillRect(ix, iy, iw, rowH); ctx.setColor('#FFFFFF'); }

      // Type icon
      var typeStr = entry.type === calllog.TYPE_INCOMING ? 'IN' : entry.type === calllog.TYPE_OUTGOING ? 'OUT' : entry.type === calllog.TYPE_MISSED ? 'MISS' : '?';
      ctx.setFont(FONT.small);
      ctx.fillText(typeStr, ix + GAP, iy + GAP);

      // Name / number
      ctx.setFont(FONT.body);
      var display = entry.name || entry.number;
      ctx.fillText(truncateText(ctx, display, iw - 140), ix + 50, iy + GAP);

      // Date
      ctx.setFont(FONT.small);
      var d = new Date(entry.date);
      var dateStr = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
      rightText(ctx, dateStr, iy + GAP, ix + iw);

      // Duration
      if (entry.duration > 0) {
        ctx.fillText(formatSec(entry.duration), ix + 50, iy + GAP + FONT.body + 4);
      }

      if (pressed) ctx.setColor('#000000');
      ctx.fillRect(ix, iy + rowH - RULE, iw, RULE);
      env.hitZone(ix, iy, iw, rowH, hitId);
    }
  });
}
