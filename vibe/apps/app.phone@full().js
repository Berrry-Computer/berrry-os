var _callLog = null;
var _loadingLog = false;

function loadCallLog(env) {
  if (_loadingLog) return;
  _loadingLog = true;
  var activity = env.jni.getActivity();
  env.jni.call(activity, 'getContentResolver', '()Landroid/content/ContentResolver;', [], function(err, resolver) {
    if (err || !resolver) { _loadingLog = false; return; }
    env.jni.getStaticField('android/provider/CallLog$Calls', 'CONTENT_URI', 'Landroid/net/Uri;', function(err2, uri) {
      if (err2 || !uri) { _loadingLog = false; env.jni.release(resolver); return; }
      env.jni.newArray('java/lang/String', ['number', 'cached_name', 'type', 'date', 'duration'], function(err3, proj) {
        if (err3) { _loadingLog = false; env.jni.release(resolver); env.jni.release(uri); return; }
        env.jni.call(resolver, 'query',
          '(Landroid/net/Uri;[Ljava/lang/String;Ljava/lang/String;[Ljava/lang/String;Ljava/lang/String;)Landroid/database/Cursor;',
          [uri, proj, null, null, 'date DESC'], function(err4, cursor) {
            env.jni.release(proj); env.jni.release(uri);
            if (err4 || !cursor) { _loadingLog = false; env.jni.release(resolver); return; }
            readCallLog(env, cursor, resolver);
          });
      });
    });
  });
}

function readCallLog(env, cursor, resolver) {
  _callLog = [];
  function readNext() {
    if (_callLog.length >= 30) { finish(); return; }
    env.jni.call(cursor, 'moveToNext', '()Z', [], function(err, hasNext) {
      if (err || !hasNext) { finish(); return; }
      env.jni.call(cursor, 'getString', '(I)Ljava/lang/String;', [0], function(e1, number) {
        env.jni.call(cursor, 'getString', '(I)Ljava/lang/String;', [1], function(e2, name) {
          env.jni.call(cursor, 'getInt', '(I)I', [2], function(e3, type) {
            env.jni.call(cursor, 'getLong', '(I)J', [3], function(e4, date) {
              env.jni.call(cursor, 'getInt', '(I)I', [4], function(e5, duration) {
                _callLog.push({
                  number: number || 'Unknown',
                  name: name || '',
                  type: type || 0,
                  date: date || 0,
                  duration: duration || 0
                });
                readNext();
              });
            });
          });
        });
      });
    });
  }
  function finish() {
    env.jni.call(cursor, 'close', '()V', [], function() {});
    env.jni.release(cursor); env.jni.release(resolver);
    _loadingLog = false;
  }
  readNext();
}

function makeCall(env, number) {
  var uri = 'tel:' + number.replace(/[^0-9+*#]/g, '');
  env.jni.callStatic('android/net/Uri', 'parse', '(Ljava/lang/String;)Landroid/net/Uri;', [uri], function(err, uriHandle) {
    if (err || !uriHandle) return;
    env.jni.newObject('android/content/Intent', '(Ljava/lang/String;Landroid/net/Uri;)V', ['android.intent.action.CALL', uriHandle], function(err2, intent) {
      if (err2 || !intent) return;
      var activity = env.jni.getActivity();
      env.jni.call(activity, 'startActivity', '(Landroid/content/Intent;)V', [intent], function() {});
    });
  });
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

  render(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;

    if (handleBack(env)) return;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'PHONE');
    y += GAP;

    // Tab bar
    var tabW = Math.floor((W - PAD * 2) / 2);
    var tabH = 48;
    drawButton(ctx, env, 'Dialer', PAD, y, tabW - GAP / 2, tabH, 'tab_dialer', { filled: s.mode === 'dialer' });
    drawButton(ctx, env, 'Recent', PAD + tabW + GAP / 2, y, tabW - GAP / 2, tabH, 'tab_recent', { filled: s.mode === 'recent' });
    if (env.input.hit === 'tab_dialer') s.mode = 'dialer';
    if (env.input.hit === 'tab_recent') { s.mode = 'recent'; if (!_callLog) loadCallLog(env); }
    y += tabH + GAP * 2;

    if (s.mode === 'dialer') {
      renderDialer(ctx, env, s, W, H, y);
    } else {
      renderRecent(ctx, env, s, W, H, y);
    }
  },

  destroy(env) { env.cancelTimers(); }
};

function renderDialer(ctx, env, s, W, H, y) {
  // Number display
  ctx.setFont(FONT.heading);
  var numDisplay = s.number || '';
  var nm = ctx.measureText(numDisplay || ' ');
  ctx.fillText(numDisplay, Math.floor((W - (numDisplay ? ctx.measureText(numDisplay).width : 0)) / 2), y);
  y += nm.height + GAP * 2;

  // Keyboard input: digits via Alt-layer, or direct digit keys
  var text = env.input.text;
  var key = env.input.key;
  if (text && text >= '0' && text <= '9') s.number += text;
  else if (text === '+') s.number += '+';
  else if (text === '*') s.number += '*';
  else if (text === '#') s.number += '#';
  if (key === 'Backspace') s.number = s.number.slice(0, -1);
  if (key === 'Enter' && s.number.length > 0) makeCall(env, s.number);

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

  var cellW = Math.floor((W - PAD * 2) / 3);
  var cellH = 56;

  for (var row = 0; row < padKeys.length; row++) {
    for (var col = 0; col < 3; col++) {
      var cx = PAD + col * cellW;
      var cy = y + row * cellH;
      var digit = padKeys[row][col];
      var sub = padSub[row][col];
      var hitId = 'key_' + digit;

      var pressed = env.input.pressed === hitId;
      if (pressed) { ctx.fillRect(cx, cy, cellW, cellH); ctx.setColor('#FFFFFF'); }

      ctx.setFont(FONT.heading);
      var dm = ctx.measureText(digit);
      ctx.fillText(digit, cx + Math.floor((cellW - dm.width) / 2), cy + 8);

      if (sub) {
        ctx.setFont(FONT.small);
        var sm = ctx.measureText(sub);
        ctx.fillText(sub, cx + Math.floor((cellW - sm.width) / 2), cy + 8 + dm.height + 2);
      }

      if (pressed) ctx.setColor('#000000');
      env.hitZone(cx, cy, cellW, cellH, hitId);
      if (env.input.hit === hitId) s.number += digit;
    }
  }
  y += padKeys.length * cellH + GAP * 2;

  // Call button
  var callW = 200;
  var callX = Math.floor((W - callW) / 2);
  drawButton(ctx, env, 'CALL', callX, y, callW, 56, 'call_btn', { filled: s.number.length > 0 });
  if (env.input.hit === 'call_btn' && s.number.length > 0) {
    makeCall(env, s.number);
  }

  // Backspace hint
  y += 56 + GAP;
  ctx.setFont(FONT.small);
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
  scrollList(ctx, env, {
    items: _callLog.length, y: y, h: H - y, rowH: rowH, stateKey: 'scrollY',
    renderItem: function(i, ix, iy, iw) {
      var entry = _callLog[i];
      var hitId = 'log_' + i;
      var pressed = env.input.pressed === hitId;
      if (pressed) { ctx.fillRect(ix, iy, iw, rowH); ctx.setColor('#FFFFFF'); }

      // Type icon
      var typeStr = entry.type === 1 ? 'IN' : entry.type === 2 ? 'OUT' : entry.type === 3 ? 'MISS' : '?';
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

      if (env.input.hit === hitId) {
        makeCall(env, entry.number);
      }
    }
  });
}
