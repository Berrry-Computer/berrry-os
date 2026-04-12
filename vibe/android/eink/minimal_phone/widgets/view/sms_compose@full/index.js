var smsProvider = require('./sms');

var _sending = false;

module.exports = {
  name: 'view.sms.compose',

  init(env) {
    initState(env, {
      composeNumber: '',
      msgBuf: '',
      composeFocus: 'number'
    });
  },

  render(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;

    if (handleBack(env)) return;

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
    drawTextField(ctx, env, s.composeNumber, PAD, y, W - PAD * 2, 48, 'to_field', { focused: s.composeFocus === 'number', placeholder: 'Phone number' });
    if (env.input.hit === 'to_field') s.composeFocus = 'number';
    y += 48 + GAP * 2;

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

    function doSend(number, message) {
      _sending = true;
      smsProvider.send(env, number, message).then(function() {
        _sending = false;
        env.back();
      })['catch'](function() { _sending = false; });
    }

    if (env.input.hit === 'send_btn' && canSend) {
      doSend(s.composeNumber.trim(), s.msgBuf.trim());
      s.msgBuf = '';
    }

    if (env.input.key === 'Enter' && s.composeFocus === 'message' && canSend) {
      doSend(s.composeNumber.trim(), s.msgBuf.trim());
      s.msgBuf = '';
    }
  },

  destroy(env) { env.cancelTimers(); }
};
