var _threads = null;
var _loading = false;
var _loadError = null;

function loadThreads(env) {
  if (_loading) return;
  _loading = true;
  _loadError = null;

  var activity = env.jni.getActivity();
  env.jni.call(activity, 'getContentResolver', '()Landroid/content/ContentResolver;', [], function(err, resolver) {
    if (err || !resolver) { _loading = false; _loadError = err; return; }
    env.jni.callStatic('android/net/Uri', 'parse', '(Ljava/lang/String;)Landroid/net/Uri;', ['content://sms/inbox'], function(err2, uri) {
      if (err2 || !uri) { _loading = false; env.jni.release(resolver); return; }
      env.jni.newArray('java/lang/String', ['address', 'body', 'date', 'read', 'thread_id'], function(err3, proj) {
        if (err3) { _loading = false; env.jni.release(resolver); env.jni.release(uri); return; }
        env.jni.call(resolver, 'query',
          '(Landroid/net/Uri;[Ljava/lang/String;Ljava/lang/String;[Ljava/lang/String;Ljava/lang/String;)Landroid/database/Cursor;',
          [uri, proj, null, null, 'date DESC'], function(err4, cursor) {
            env.jni.release(proj); env.jni.release(uri);
            if (err4 || !cursor) { _loading = false; env.jni.release(resolver); return; }
            readSmsThreads(env, cursor, resolver);
          });
      });
    });
  });
}

function readSmsThreads(env, cursor, resolver) {
  var messages = [];

  function readNext() {
    if (messages.length >= 200) { finish(); return; }
    env.jni.call(cursor, 'moveToNext', '()Z', [], function(err, hasNext) {
      if (err || !hasNext) { finish(); return; }
      env.jni.call(cursor, 'getString', '(I)Ljava/lang/String;', [0], function(e1, address) {
        env.jni.call(cursor, 'getString', '(I)Ljava/lang/String;', [1], function(e2, body) {
          env.jni.call(cursor, 'getLong', '(I)J', [2], function(e3, date) {
            env.jni.call(cursor, 'getInt', '(I)I', [3], function(e4, read) {
              env.jni.call(cursor, 'getInt', '(I)I', [4], function(e5, threadId) {
                messages.push({
                  address: address || 'Unknown',
                  body: body || '',
                  date: date || 0,
                  read: read === 1,
                  threadId: threadId || 0,
                  type: 1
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
    _loading = false;

    var threadMap = {};
    for (var i = 0; i < messages.length; i++) {
      var m = messages[i];
      var key = m.threadId || m.address;
      if (!threadMap[key]) {
        threadMap[key] = { address: m.address, threadId: m.threadId, messages: [], lastDate: m.date, lastBody: m.body, unread: 0 };
      }
      threadMap[key].messages.push(m);
      if (!m.read) threadMap[key].unread++;
      if (m.date > threadMap[key].lastDate) {
        threadMap[key].lastDate = m.date;
        threadMap[key].lastBody = m.body;
      }
    }

    _threads = [];
    var keys = Object.keys(threadMap);
    for (var i = 0; i < keys.length; i++) _threads.push(threadMap[keys[i]]);
    _threads.sort(function(a, b) { return b.lastDate - a.lastDate; });
  }

  readNext();
}

function formatTime(ts) {
  var d = new Date(ts);
  var now = Date.now();
  if (now - ts < 86400000) {
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }
  var months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  return months[d.getMonth()] + ' ' + d.getDate();
}

module.exports = {
  name: 'app.sms',
  params: {},

  init(env) {
    initState(env, { scrollY: 0 });
    loadThreads(env);
  },

  render(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;

    if (handleBack(env)) return;

    if (env.input.hit === 'new_btn' || env.input.key === 'n') {
      env.navigate('view.sms.compose@full()');
      return;
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'MESSAGES');
    y += GAP;

    if (_loading) {
      ctx.setFont(FONT.body);
      centerText(ctx, 'Loading messages...', y + 40, W);
      env.timer(300);
      return;
    }

    if (!_threads || _threads.length === 0) {
      ctx.setFont(FONT.body);
      centerText(ctx, 'No messages', y + 40, W);
    } else {
      var rowH = 72;
      var listH = H - y - 60;
      scrollList(ctx, env, {
        items: _threads.length, y: y, h: listH, rowH: rowH, stateKey: 'scrollY',
        renderItem: function(i, ix, iy, iw) {
          var t = _threads[i];
          var hitId = 'thread_' + i;
          var pressed = env.input.pressed === hitId;
          if (pressed) { ctx.fillRect(ix, iy, iw, rowH); ctx.setColor('#FFFFFF'); }

          if (t.unread > 0) ctx.fillCircle(ix + 10, iy + 18, 4);

          ctx.setFont(t.unread > 0 ? FONT.title : FONT.body);
          ctx.fillText(truncateText(ctx, t.address, iw - 100), ix + 24, iy + GAP);

          ctx.setFont(FONT.small);
          rightText(ctx, formatTime(t.lastDate), iy + GAP, ix + iw);

          ctx.setFont(FONT.small);
          ctx.fillText(truncateText(ctx, t.lastBody, iw - 24), ix + 24, iy + GAP + FONT.body + 6);

          if (pressed) ctx.setColor('#000000');
          ctx.fillRect(ix + 24, iy + rowH - RULE, iw - 24, RULE);
          env.hitZone(ix, iy, iw, rowH, hitId);
        }
      });

      for (var i = 0; i < _threads.length; i++) {
        if (env.input.hit === 'thread_' + i) {
          var t = _threads[i];
          env.navigate('view.sms.convo@full()', { threadId: t.threadId, address: t.address });
          break;
        }
      }
    }

    var btnY = H - 52 - PAD;
    drawButton(ctx, env, 'New Message (N)', PAD, btnY, W - PAD * 2, 52, 'new_btn', { filled: true });
  },

  destroy(env) { env.cancelTimers(); }
};
