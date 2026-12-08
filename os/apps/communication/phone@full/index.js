var calllog = require('./calllog');
var intents = require('./_intents.js');
var phoneCalls = require('./_calls.js');

var _callLog = null;
var _callLogGen = 0;   // bumped by each load: part of the page version
var _loadingLog = false;

// A number handed over by lib/_intents.js openPhone (Messages' Call): shown as
// a call screen (who, number, Call) instead of the keypad. Transient, so the
// Phone app opened from home is the plain dialer again.
var _contact = null;
function takeHandoff(env) {
  var h = env.cacheShared && env.cacheShared('_phoneNumber');
  // A tel: link that opened us while Berrry is the phone app.
  if (!h) { var tel = phoneCalls.takePendingDial(env); if (tel) h = { number: tel }; }
  if (!h) return;
  env.cacheShared('_phoneNumber', null);
  if (typeof h === 'string') h = { number: h };
  var n = String(h.number || '').replace(/[^0-9+*#]/g, '');
  if (n) _contact = { number: n, name: String(h.name || '') };
}

// The bar under the header: a live call to return to, or the offer to be the
// phone app (then calls show in Berrry's own app.incall, not the system UI).
// isDefault is a JNI round trip: re-asked every few seconds, not per frame.
var _isDefault = null, _defAsked = 0;
function topBar(env) {
  if (!phoneCalls.available(env)) return null;
  var st = phoneCalls.state(env);
  if (st && st.calls && st.calls.length) return { id: 'return_call', label: 'Return to call', filled: true };
  if (Date.now() - _defAsked > 5000) { _defAsked = Date.now(); _isDefault = phoneCalls.isDefault(env); }
  return _isDefault ? null : { id: 'make_default', label: 'Use Berrry for calls' };
}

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

// Places the call (ACTION_CALL); until CALL_PHONE is granted, the system
// dialer opens prefilled and the grant is asked for (lib/_intents.js dial).
function makeCall(env, number) {
  intents.dial(env, number.replace(/[^0-9+*#]/g, ''));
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
      takeHandoff(env);
      if (handleBack(env)) { _contact = null; return true; }

      var input = env.input || {};
      var hit = input.hit;
      if (hit === 'return_call') { env.navigate('app.incall@full()'); return true; }
      if (hit === 'make_default') { phoneCalls.requestDefault(env); _defAsked = 0; return true; }
      if (_contact) {
        if (hit === 'call_btn' || input.key === 'Enter') { makeCall(env, _contact.number); return true; }
        if (hit === 'show_keypad') { s.number = _contact.number; s.mode = 'dialer'; _contact = null; return true; }
        return false;
      }
      if (hit === 'tab_dialer') { s.mode = 'dialer'; return true; }
      if (hit === 'tab_recent' && hasCallLog(env)) { s.mode = 'recent'; if (!_callLog) loadCallLog(env); return true; }

      if (s.mode === 'dialer' || !hasCallLog(env)) return dialerInput(env, s);
      return recentInput(env, s);
    });
  },

  // Retained tree (uiTreeMode): header, the Dialer/Recent keys, then the
  // dialer (number card + keypad card) or the call log (ui.pageList). Without
  // a layer engine render() paints the same tree.
  layout(env) { return uiTreeMode(env) ? phoneTree(env) : null; },

  render(ctx, env) {
    ctx.clear(THEME.bg);
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, phoneTree(env));
  },

  destroy(env) { env.cancelTimers(); _contact = null; }
};

// One retained block: the old immediate draw code in widget coordinates, its
// hit zones kept as layer hits, repainted only when deps change.
function card(key, x, y, w, h, deps, draw) {
  return ui.canvas({ key: key, x: x, y: y, w: w, h: h, origin: 'widget', zones: true,
                     deps: deps, transition: _UI_CUT, draw: draw }).enter({ opacity: 1, scale: 1 });
}

function phoneTree(env) {
  var W = env.w, H = env.h;
  var s = env.state;
  takeHandoff(env);
  var kids = [ui.header(env, 'Phone')];
  var y = uiHeaderHeight(env);
  var bar = topBar(env);
  if (bar) {
    var barH = Math.max(uiPx(env, 48), uiMinTouchPx(env)), barY = y + GAP;
    kids.push(card('bar', PAD, barY, W - PAD * 2, barH,
      [bar.id, W, barY, barH, env.input.pressed], function(ctx) {  // lint-render-input: allow
        drawButton(ctx, env, bar.label, PAD, barY, W - PAD * 2, barH, bar.id, { filled: !!bar.filled, size: FONT.body });
      }));
    y = barY + barH + GAP;
  }
  if (_contact) return ui.zstack({ key: 'phone' }, kids.concat(contactNodes(env, W, H, y)));

  if (!hasCallLog(env)) {
    return ui.zstack({ key: 'phone' }, kids.concat(dialerNodes(env, s, W, H, y)));
  }

  // Round 4: Dialer/Recent as joined plain keys, the current one on.
  var tabH = uiPx(env, 44), tabY = y, sel = s.mode === 'dialer' ? 0 : 1;
  kids.push(card('tabs', PAD, tabY, W - PAD * 2, tabH,
    [sel, W, tabY, tabH, env.input.pressed], function(ctx) {  // lint-render-input: allow
      ctx.setColor(THEME.ink);
      drawSegmented(ctx, env, ['Dialer', 'Recent'], PAD, tabY, W - PAD * 2, tabH,
                    sel, ['tab_dialer', 'tab_recent']);
    }));
  y += tabH + GAP * 2;

  kids = kids.concat(s.mode === 'dialer' ? dialerNodes(env, s, W, H, y) : recentNodes(env, s, W, H, y));
  return ui.zstack({ key: 'phone' }, kids);
}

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

// The call screen for a handed-over number: name (if any) and number in the
// middle, Call as the one black key at the bottom where the dialer has it,
// Keypad above it to edit the number first.
function contactNodes(env, W, H, y) {
  var c = _contact, inner = W - PAD * 2;
  var keyH = Math.max(uiPx(env, 64), uiMinTouchPx(env));
  var callY = H - PAD - keyH, padKeyY = callY - GAP - keyH;
  var infoH = padKeyY - GAP * 2 - y;
  var info = card('who', 0, y, W, infoH, [c.name, c.number, W, y, infoH], function(ctx) {
    ctx.setColor(THEME.ink);
    var lines = [];
    if (c.name && c.name !== c.number) lines.push({ t: c.name, f: FONT.hero, b: 'bold' });
    lines.push({ t: c.number, f: lines.length ? FONT.heading : FONT.hero, b: lines.length ? undefined : 'bold' });
    var hs = [], total = 0;
    for (var i = 0; i < lines.length; i++) {
      var L = lines[i];
      ctx.setFont(L.f, L.b);
      while (L.f > FONT.body && ctx.measureText(L.t).width > inner) { L.f -= 2; ctx.setFont(L.f, L.b); }
      hs.push(textHeight(ctx)); total += hs[i] + (i ? GAP * 2 : 0);
    }
    var ty = y + Math.floor((infoH - total) / 2);
    for (var j = 0; j < lines.length; j++) {
      ctx.setFont(lines[j].f, lines[j].b);
      ctx.fillText(truncateText(ctx, lines[j].t, inner), PAD + Math.floor((inner - Math.min(inner, ctx.measureText(lines[j].t).width)) / 2), ty);
      ty += hs[j] + GAP * 2;
    }
  });
  var keys = card('callkeys', 0, padKeyY, W, H - padKeyY,
    [W, H, padKeyY, keyH, env.input.pressed], function(ctx) {  // lint-render-input: allow
    drawButton(ctx, env, 'Keypad', PAD, padKeyY, inner, keyH, 'show_keypad', { size: FONT.body });
    drawButton(ctx, env, 'Call', PAD, callY, inner, keyH, 'call_btn', { filled: true, size: FONT.body });
  });
  return [info, keys];
}

function dialerNodes(env, s, W, H, y) {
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
  var mc = env._ctx;
  mc.save();
  mc.setFont(FONT.small);
  var hintH = hasHint ? textHeight(mc) + GAP : 0;
  mc.restore();
  var bottom = H - PAD - hintH;
  // Five rows of keys (pad + Call) must leave the number a line of room: a
  // short host (the modal popup, a dense screen) shrinks the keys instead of
  // running the pad up under the tabs.
  var minNumH = uiPx(env, 56);
  var fitH = Math.floor((bottom - y - GAP * 2 - minNumH - GAP * 4) / 5);
  if (keyH > fitH) keyH = Math.max(uiMinTouchPx(env), fitH);
  var callY = bottom - keyH;
  var padY = callY - GAP - (keyH * 4 + GAP * 3);
  var numTop = y, numH = padY - GAP * 2 - numTop;

  // Number display: bold, centred in whatever room the pad leaves, with the
  // display's rule on its baseline so an empty number is not just a void.
  var numDisplay = s.number || '';
  var number = card('number', 0, numTop, W, numH, [numDisplay, W, numTop, numH], function(ctx) {
    ctx.setColor(THEME.ink);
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
    } else {
      // Nothing typed yet: say what the space is for (regular weight, so it
      // never reads as a number).
      ctx.setFont(FONT.heading);
      centerText(ctx, 'Enter a number', midTextY(ctx, numTop, numH - RULE), W);
    }
    drawRule(ctx, env, numTop + numH - RULE);
  });

  var keypad = card('keypad', 0, padY, W, H - padY,
    [W, H, padY, cellW, keyH, hasHint, env.input.pressed], function(ctx) {  // lint-render-input: allow
    ctx.setColor(THEME.ink);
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
  });
  return [number, keypad];
}

// Physical keys? env.system.hardwareKeyboard when the host reports it (Android,
// iOS), else the capability (the Kindle runner: false). Key hints only then.
function hasKeys(env) {
  var sys = env.system;
  if (sys && typeof sys.hardwareKeyboard === 'boolean') return sys.hardwareKeyboard;
  return !(env.capabilities && env.capabilities.hardwareKeyboard === false);
}

function recentNodes(env, s, W, H, y) {
  if (_loadingLog || !_callLog || _callLog.length === 0) {
    var msg = _loadingLog ? 'Loading call log...' : 'No recent calls';
    if (_loadingLog) env.timer(300);
    return [card('msg', 0, y, W, H - y, [msg, W, y], function(ctx) {
      ctx.setColor(THEME.ink);
      ctx.setFont(FONT.body);
      centerText(ctx, msg, y + 40, W);
    })];
  }

  // Round 4: name (bold when missed) over a plain caption; time on the right.
  var mc = env._ctx;
  mc.save();
  mc.setFont(FONT.body);
  var nameLH = textHeight(mc);
  mc.setFont(FONT.small);
  var capLH = textHeight(mc);
  mc.restore();
  var rowH = Math.max(nameLH + capLH + GAP * 4, uiPx(env, 64), uiMinTouchPx(env));
  return [ui.pageList(env, {
    items: _callLog.length, y: y, h: H - y - GAP - uiPagerHeight(env), rowH: rowH, stateKey: 'scrollY',
    version: [_callLogGen, clockUses24h(env), nameLH, capLH],   // kept pages
    renderItem: function(i, ix, iy, iw, ctx) {
      var entry = _callLog[i];
      var hitId = 'log_' + i;
      var pressed = env.input.pressed === hitId;  // lint-render-input: allow
      if (pressed) { ctx.fillRect(ix, iy, iw, rowH); ctx.setColor(THEME.bg); }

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

      if (pressed) ctx.setColor(THEME.ink);
      ctx.fillRect(ix, iy + rowH - RULE, iw, RULE);
      env.hitZone(ix, iy, iw, rowH, hitId);
    }
  })];
}
