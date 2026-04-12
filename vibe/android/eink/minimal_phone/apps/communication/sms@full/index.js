var smsProvider = require('./sms');

var _threads = null;
var _loading = false;
var _loadError = null;

function loadThreads(env) {
  if (_loading) return;
  _loading = true;
  _loadError = null;

  smsProvider.threads(env, { limit: 200 }).then(function(threads) {
    _threads = threads;
    _loading = false;
  })['catch'](function(err) {
    _loadError = err;
    _loading = false;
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
