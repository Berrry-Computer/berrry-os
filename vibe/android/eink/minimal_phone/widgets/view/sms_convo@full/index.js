var _conversation = null;
var _loadingConvo = false;
var _sending = false;

function loadConversation(env, threadId) {
  if (_loadingConvo) return;
  _loadingConvo = true;
  _conversation = [];

  var activity = env.jni.getActivity();
  env.jni.call(activity, 'getContentResolver', '()Landroid/content/ContentResolver;', [], function(err, resolver) {
    if (err || !resolver) { _loadingConvo = false; return; }
    env.jni.callStatic('android/net/Uri', 'parse', '(Ljava/lang/String;)Landroid/net/Uri;', ['content://sms'], function(err2, uri) {
      if (err2 || !uri) { _loadingConvo = false; env.jni.release(resolver); return; }
      env.jni.newArray('java/lang/String', ['address', 'body', 'date', 'type'], function(err3, proj) {
        if (err3) { _loadingConvo = false; env.jni.release(resolver); env.jni.release(uri); return; }
        var selection = 'thread_id = ' + threadId;
        env.jni.call(resolver, 'query',
          '(Landroid/net/Uri;[Ljava/lang/String;Ljava/lang/String;[Ljava/lang/String;Ljava/lang/String;)Landroid/database/Cursor;',
          [uri, proj, selection, null, 'date ASC'], function(err4, cursor) {
            env.jni.release(proj); env.jni.release(uri);
            if (err4 || !cursor) { _loadingConvo = false; env.jni.release(resolver); return; }
            readConversation(env, cursor, resolver);
          });
      });
    });
  });
}

function readConversation(env, cursor, resolver) {
  _conversation = [];
  function readNext() {
    if (_conversation.length >= 100) { finish(); return; }
    env.jni.call(cursor, 'moveToNext', '()Z', [], function(err, hasNext) {
      if (err || !hasNext) { finish(); return; }
      env.jni.call(cursor, 'getString', '(I)Ljava/lang/String;', [0], function(e1, addr) {
        env.jni.call(cursor, 'getString', '(I)Ljava/lang/String;', [1], function(e2, body) {
          env.jni.call(cursor, 'getLong', '(I)J', [2], function(e3, date) {
            env.jni.call(cursor, 'getInt', '(I)I', [3], function(e4, type) {
              _conversation.push({ address: addr, body: body || '', date: date || 0, type: type || 1 });
              readNext();
            });
          });
        });
      });
    });
  }
  function finish() {
    env.jni.call(cursor, 'close', '()V', [], function() {});
    env.jni.release(cursor); env.jni.release(resolver);
    _loadingConvo = false;
  }
  readNext();
}

function sendSms(env, number, message, callback) {
  _sending = true;
  env.jni.callStatic('android/telephony/SmsManager', 'getDefault', '()Landroid/telephony/SmsManager;', [], function(err, mgr) {
    if (err || !mgr) { _sending = false; callback(err || 'No SMS manager'); return; }
    env.jni.call(mgr, 'sendTextMessage', '(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Landroid/app/PendingIntent;Landroid/app/PendingIntent;)V',
      [number, null, message, null, null], function(err2) {
        env.jni.release(mgr);
        _sending = false;
        callback(err2);
      });
  });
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
  name: 'view.sms.convo',

  init(env) {
    var p = env.params || {};
    initState(env, {
      threadId: p.threadId || 0,
      address: p.address || 'Unknown',
      msgBuf: '',
      convoScroll: 0
    });
    loadConversation(env, env.state.threadId);
  },

  render(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;

    if (handleBack(env)) return;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, s.address);
    y += GAP;

    if (_loadingConvo) {
      ctx.setFont(FONT.body);
      centerText(ctx, 'Loading...', y + 40, W);
      env.timer(300);
      return;
    }

    var inputH = 48;
    var sendBtnW = 72;
    var inputY = H - inputH - PAD;

    var msgs = _conversation || [];
    var listH = inputY - y - GAP;
    var rowH = 52;

    if (msgs.length > 0) {
      scrollList(ctx, env, {
        items: msgs.length, y: y, h: listH, rowH: rowH, stateKey: 'convoScroll',
        renderItem: function(i, ix, iy, iw) {
          var m = msgs[i];
          var isSent = m.type === 2;
          var msgW = Math.min(iw * 0.75, ctx.measureText(m.body).width + PAD * 2);

          if (isSent) {
            var mx = ix + iw - msgW;
            ctx.fillRect(mx, iy + 2, msgW, rowH - 6);
            ctx.setColor('#FFFFFF');
            ctx.setFont(FONT.body);
            ctx.fillText(truncateText(ctx, m.body, msgW - PAD), mx + GAP, iy + GAP + 2);
            ctx.setFont(FONT.small);
            ctx.fillText(formatTime(m.date), mx + GAP, iy + rowH - FONT.small - 4);
            ctx.setColor('#000000');
          } else {
            ctx.strokeRect(ix, iy + 2, msgW, rowH - 6);
            ctx.setFont(FONT.body);
            ctx.fillText(truncateText(ctx, m.body, msgW - PAD), ix + GAP, iy + GAP + 2);
            ctx.setFont(FONT.small);
            ctx.fillText(formatTime(m.date), ix + GAP, iy + rowH - FONT.small - 4);
          }
        }
      });
    }

    if (env.input.key === 'Backspace') s.msgBuf = s.msgBuf.slice(0, -1);
    else if (env.input.key === 'Enter' && s.msgBuf.trim()) {
      var msg = s.msgBuf.trim();
      s.msgBuf = '';
      sendSms(env, s.address, msg, function(err) {
        if (!err) {
          if (!_conversation) _conversation = [];
          _conversation.push({ address: s.address, body: msg, date: Date.now(), type: 2 });
        }
      });
    } else if (env.input.text) s.msgBuf += env.input.text;

    drawTextField(ctx, env, s.msgBuf, PAD, inputY, W - PAD * 2 - sendBtnW - GAP, inputH, 'msg_input', { focused: true, placeholder: 'Type message...' });
    drawButton(ctx, env, 'Send', W - PAD - sendBtnW, inputY, sendBtnW, inputH, 'send_btn', { filled: s.msgBuf.length > 0 });

    if (env.input.hit === 'send_btn' && s.msgBuf.trim()) {
      var msg2 = s.msgBuf.trim();
      s.msgBuf = '';
      sendSms(env, s.address, msg2, function(err) {
        if (!err && _conversation) {
          _conversation.push({ address: s.address, body: msg2, date: Date.now(), type: 2 });
        }
      });
    }

    if (_sending) env.timer(300);
  },

  destroy(env) { env.cancelTimers(); }
};
