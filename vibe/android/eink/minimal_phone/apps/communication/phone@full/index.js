var calllog = require('./calllog');
var android = require('./_android.js');

var _callLog = null;
var _callLogGen = 0;   // bumped by each load: part of the page version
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
    _callLogGen++;
    _loadingLog = false;
  })['catch'](function() {
    _callLog = [];
    _callLogGen++;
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

    if (!hasCallLog(env)) {
      renderDialer(ctx, env, s, W, H, y);
      return;
    }

    // Round 4: Dialer/Recent as joined plain keys, the current one on.
    var tabH = uiPx(env, 44);
    drawSegmented(ctx, env, ['Dialer', 'Recent'], PAD, y, W - PAD * 2, tabH,
                  s.mode === 'dialer' ? 0 : 1, ['tab_dialer', 'tab_recent']);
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

  // Round 4 (the calculator's keypad): plain 2px keys at their natural size
  // (uiKeyHeight), anchored to the bottom with Call as the one black key under
  // them. A tall screen gives its extra height to the number, never the keys.
  var inner = W - PAD * 2;
  var cellW = Math.floor((inner - GAP * 2) / 3);
  var keyH = uiKeyHeight(env, cellW, { max: 88 });
  var hasHint = hasKeys(env);
  ctx.setFont(FONT.small);
  var hintH = hasHint ? textHeight(ctx) + GAP : 0;
  var bottom = H - PAD - hintH;
  var callY = bottom - keyH;
  var padY = callY - GAP - (keyH * 4 + GAP * 3);
  var numTop = y, numH = padY - GAP * 2 - numTop;

  // Number display: bold, centred in whatever room the pad leaves, with the
  // display's rule on its baseline so an empty number is not just a void.
  var numDisplay = s.number || '';
  if (numDisplay) {
    var numFont = FONT.jumbo;
    ctx.setFont(numFont, 'bold');
    while (numFont > FONT.body && (ctx.measureText(numDisplay).width > inner ||
                                   textHeight(ctx) > numH - GAP * 2)) {
      numFont -= 2;
      ctx.setFont(numFont, 'bold');
    }
    var nm = ctx.measureText(numDisplay);
    ctx.fillText(numDisplay, Math.floor((W - nm.width) / 2), midTextY(ctx, numTop, numH - RULE));
  }
  drawRule(ctx, env, numTop + numH - RULE);

  ctx.setFont(FONT.small);
  var subH = textHeight(ctx);
  ctx.setFont(FONT.key);
  var digitH = textHeight(ctx);

  for (var row = 0; row < padKeys.length; row++) {
    for (var col = 0; col < 3; col++) {
      var cx = PAD + col * (cellW + GAP);
      var cy = padY + row * (keyH + GAP);
      var digit = padKeys[row][col];
      var sub = padSub[row][col];
      (function(digit, sub) {
        drawKey(ctx, env, null, cx, cy, cellW, keyH, 'key_' + digit, {
          draw: function(x0, y0, w0, h0) {
            var gap = sub ? Math.floor(GAP / 2) : 0;
            var stackH = digitH + (sub ? subH + gap : 0);
            var top = y0 + Math.floor((h0 - stackH) / 2);
            ctx.setFont(FONT.key);
            var dm = ctx.measureText(digit);
            ctx.fillText(digit, x0 + Math.floor((w0 - dm.width) / 2), top);
            if (sub) {
              ctx.setFont(FONT.small);
              var sm = ctx.measureText(sub);
              ctx.fillText(sub, x0 + Math.floor((w0 - sm.width) / 2), top + digitH + gap);
            }
          }
        });
      })(digit, sub);
    }
  }

  // Call: the primary action, the one key that is on.
  drawKey(ctx, env, 'Call', PAD, callY, inner, keyH, 'call_btn', { on: true, size: FONT.title });

  if (hasHint) {
    ctx.setFont(FONT.small);
    centerText(ctx, 'Backspace to delete, Enter to call', callY + keyH + GAP, W);
  }
}

// Physical keys? env.system.hardwareKeyboard when the host reports it (Android,
// iOS), else the capability (the Kindle runner: false). Key hints only then.
function hasKeys(env) {
  var sys = env.system;
  if (sys && typeof sys.hardwareKeyboard === 'boolean') return sys.hardwareKeyboard;
  return !(env.capabilities && env.capabilities.hardwareKeyboard === false);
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

  // Round 4: name (bold when missed) over a plain caption; time on the right.
  ctx.setFont(FONT.body);
  var nameLH = textHeight(ctx);
  ctx.setFont(FONT.small);
  var capLH = textHeight(ctx);
  var rowH = Math.max(nameLH + capLH + GAP * 4, uiPx(env, 64), uiMinTouchPx(env));
  pageList(ctx, env, {
    items: _callLog.length, y: y, h: H - y - GAP - uiPagerHeight(env), rowH: rowH, stateKey: 'scrollY',
    managed: true,
    version: [_callLogGen, clockUses24h(env)],   // kept pages
    renderItem: function(i, ix, iy, iw) {
      var entry = _callLog[i];
      var hitId = 'log_' + i;
      var pressed = env.input.pressed === hitId;
      if (pressed) { ctx.fillRect(ix, iy, iw, rowH); ctx.setColor('#FFFFFF'); }

      var missed = entry.type === calllog.TYPE_MISSED;
      var typeStr = entry.type === calllog.TYPE_INCOMING ? 'Incoming'
        : entry.type === calllog.TYPE_OUTGOING ? 'Outgoing' : missed ? 'Missed' : 'Call';
      if (entry.duration > 0) typeStr += '  ' + String.fromCharCode(183) + '  ' + formatSec(entry.duration);
      var top = iy + Math.floor((rowH - nameLH - capLH - GAP) / 2);

      var d = new Date(entry.date);
      var dateStr = formatClockTime(env, d);
      ctx.setFont(FONT.small);
      var dw = ctx.measureText(dateStr).width;
      rightText(ctx, dateStr, top + Math.floor((nameLH - capLH) / 2), ix + iw);

      ctx.setFont(FONT.body, missed ? 'bold' : undefined);
      var display = entry.name || entry.number;
      ctx.fillText(truncateText(ctx, display, iw - dw - GAP * 2), ix, top);

      ctx.setFont(FONT.small);
      ctx.fillText(typeStr, ix, top + nameLH + GAP);

      if (pressed) ctx.setColor('#000000');
      ctx.fillRect(ix, iy + rowH - RULE, iw, RULE);
      env.hitZone(ix, iy, iw, rowH, hitId);
    }
  });
}
