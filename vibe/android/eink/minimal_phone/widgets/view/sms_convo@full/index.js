var smsProvider = require('./sms');

var _conversation = null;
var _loadingConvo = false;
var _sending = false;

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
    _loadingConvo = true;
    smsProvider.messages(env, env.state.threadId, { limit: 100 }).then(function(msgs) {
      _conversation = msgs;
      _loadingConvo = false;
    })['catch'](function() {
      _conversation = [];
      _loadingConvo = false;
    });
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
      _sending = true;
      smsProvider.send(env, s.address, msg).then(function() {
        if (!_conversation) _conversation = [];
        _conversation.push({ address: s.address, body: msg, date: Date.now(), type: 2 });
        _sending = false;
      })['catch'](function() { _sending = false; });
    } else if (env.input.text) s.msgBuf += env.input.text;

    drawTextField(ctx, env, s.msgBuf, PAD, inputY, W - PAD * 2 - sendBtnW - GAP, inputH, 'msg_input', { focused: true, placeholder: 'Type message...' });
    drawButton(ctx, env, 'Send', W - PAD - sendBtnW, inputY, sendBtnW, inputH, 'send_btn', { filled: s.msgBuf.length > 0 });

    if (env.input.hit === 'send_btn' && s.msgBuf.trim()) {
      var msg2 = s.msgBuf.trim();
      s.msgBuf = '';
      _sending = true;
      smsProvider.send(env, s.address, msg2).then(function() {
        if (_conversation) _conversation.push({ address: s.address, body: msg2, date: Date.now(), type: 2 });
        _sending = false;
      })['catch'](function() { _sending = false; });
    }

    if (_sending) env.timer(300);
  },

  destroy(env) { env.cancelTimers(); }
};
