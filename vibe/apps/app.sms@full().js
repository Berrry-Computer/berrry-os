var _threads = null;
var _loading = false;
var _loadError = null;
var _sending = false;
var _conversation = null;
var _loadingConvo = false;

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
  var seen = {};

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

    // Group by thread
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

function loadConversation(env, threadId, address) {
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
  name: 'app.sms',
  params: {},

  init(env) {
    initState(env, {
      mode: 'threads',
      selectedThread: null,
      selectedAddress: '',
      msgBuf: '',
      composeNumber: '',
      composeFocus: 'number',
      scrollY: 0,
      convoScroll: 0
    });
    loadThreads(env);
  },

  render(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;

    if (s.mode === 'convo') {
      renderConversation(ctx, env, s, W, H);
    } else if (s.mode === 'compose') {
      renderNewMessage(ctx, env, s, W, H);
    } else {
      renderThreadList(ctx, env, s, W, H);
    }
  },

  destroy(env) { env.cancelTimers(); }
};

function renderThreadList(ctx, env, s, W, H) {
  if (handleBack(env)) return;

  if (env.input.hit === 'new_btn' || env.input.key === 'n') {
    s.mode = 'compose'; s.composeNumber = ''; s.msgBuf = ''; s.composeFocus = 'number';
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
    var rowH = 64;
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
        ctx.fillRect(ix + 24, iy + rowH - 1, iw - 24, 1);
        env.hitZone(ix, iy, iw, rowH, hitId);

        if (env.input.hit === hitId) {
          s.mode = 'convo';
          s.selectedThread = t.threadId;
          s.selectedAddress = t.address;
          s.convoScroll = 0;
          s.msgBuf = '';
          loadConversation(env, t.threadId, t.address);
        }
      }
    });
  }

  // New message button
  var btnY = H - 52 - PAD;
  drawButton(ctx, env, 'New Message (N)', PAD, btnY, W - PAD * 2, 52, 'new_btn', { filled: true });
}

function renderConversation(ctx, env, s, W, H) {
  if (env.input.key === 'Escape' || env.input.hit === 'back_btn') {
    s.mode = 'threads';
    _conversation = null;
    loadThreads(env);
    return;
  }

  ctx.clear('#FFFFFF');
  ctx.setColor('#000000');

  var y = drawHeader(ctx, env, s.selectedAddress);
  y += GAP;

  if (_loadingConvo) {
    ctx.setFont(FONT.body);
    centerText(ctx, 'Loading...', y + 40, W);
    env.timer(300);
    return;
  }

  // Input area at bottom
  var inputH = 44;
  var sendBtnW = 60;
  var inputY = H - inputH - PAD;

  // Message list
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

  // Text input + send
  if (env.input.key === 'Backspace') s.msgBuf = s.msgBuf.slice(0, -1);
  else if (env.input.key === 'Enter' && s.msgBuf.trim()) {
    var msg = s.msgBuf.trim();
    s.msgBuf = '';
    sendSms(env, s.selectedAddress, msg, function(err) {
      if (!err) {
        if (!_conversation) _conversation = [];
        _conversation.push({ address: s.selectedAddress, body: msg, date: Date.now(), type: 2 });
      }
    });
  } else if (env.input.text) s.msgBuf += env.input.text;

  drawTextField(ctx, env, s.msgBuf, PAD, inputY, W - PAD * 2 - sendBtnW - GAP, inputH, 'msg_input', { focused: true, placeholder: 'Type message...' });
  drawButton(ctx, env, 'Send', W - PAD - sendBtnW, inputY, sendBtnW, inputH, 'send_btn', { filled: s.msgBuf.length > 0 });

  if (env.input.hit === 'send_btn' && s.msgBuf.trim()) {
    var msg2 = s.msgBuf.trim();
    s.msgBuf = '';
    sendSms(env, s.selectedAddress, msg2, function(err) {
      if (!err && _conversation) {
        _conversation.push({ address: s.selectedAddress, body: msg2, date: Date.now(), type: 2 });
      }
    });
  }

  if (_sending) env.timer(300);
}

function renderNewMessage(ctx, env, s, W, H) {
  if (env.input.key === 'Escape' || env.input.hit === 'back_btn') {
    s.mode = 'threads'; return;
  }

  ctx.clear('#FFFFFF');
  ctx.setColor('#000000');

  var y = drawHeader(ctx, env, 'New Message');
  y += GAP * 2;

  if (env.input.key === 'Tab') {
    s.composeFocus = s.composeFocus === 'number' ? 'message' : 'number';
  }

  ctx.setFont(FONT.label);
  ctx.fillText('TO', PAD, y);
  y += FONT.label + GAP;

  if (s.composeFocus === 'number') {
    if (env.input.key === 'Backspace') s.composeNumber = s.composeNumber.slice(0, -1);
    else if (env.input.key === 'Enter') s.composeFocus = 'message';
    else if (env.input.text) s.composeNumber += env.input.text;
  }
  drawTextField(ctx, env, s.composeNumber, PAD, y, W - PAD * 2, 40, 'to_field', { focused: s.composeFocus === 'number', placeholder: 'Phone number' });
  if (env.input.hit === 'to_field') s.composeFocus = 'number';
  y += 40 + GAP * 2;

  ctx.setFont(FONT.label);
  ctx.fillText('MESSAGE', PAD, y);
  y += FONT.label + GAP;

  if (s.composeFocus === 'message') {
    if (env.input.key === 'Backspace') s.msgBuf = s.msgBuf.slice(0, -1);
    else if (env.input.text && env.input.key !== 'Tab') s.msgBuf += env.input.text;
  }
  drawTextField(ctx, env, s.msgBuf, PAD, y, W - PAD * 2, 120, 'msg_field', { focused: s.composeFocus === 'message', placeholder: 'Type message...' });
  if (env.input.hit === 'msg_field') s.composeFocus = 'message';
  y += 120 + GAP * 2;

  var canSend = s.composeNumber.trim().length > 0 && s.msgBuf.trim().length > 0;
  drawButton(ctx, env, _sending ? 'Sending...' : 'Send', PAD, y, W - PAD * 2, 52, 'send_btn', { filled: canSend });

  if (env.input.hit === 'send_btn' && canSend) {
    var number = s.composeNumber.trim();
    var message = s.msgBuf.trim();
    sendSms(env, number, message, function(err) {
      if (!err) {
        s.mode = 'threads';
        s.msgBuf = '';
        loadThreads(env);
      }
    });
  }

  if (env.input.key === 'Enter' && s.composeFocus === 'message' && canSend) {
    var number2 = s.composeNumber.trim();
    var message2 = s.msgBuf.trim();
    sendSms(env, number2, message2, function(err) {
      if (!err) { s.mode = 'threads'; s.msgBuf = ''; loadThreads(env); }
    });
  }
}
