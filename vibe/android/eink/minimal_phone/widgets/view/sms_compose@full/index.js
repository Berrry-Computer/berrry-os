var _sending = false;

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

    if (env.input.hit === 'send_btn' && canSend) {
      var number = s.composeNumber.trim();
      var message = s.msgBuf.trim();
      sendSms(env, number, message, function(err) {
        if (!err) env.back();
      });
    }

    if (env.input.key === 'Enter' && s.composeFocus === 'message' && canSend) {
      var number2 = s.composeNumber.trim();
      var message2 = s.msgBuf.trim();
      sendSms(env, number2, message2, function(err) {
        if (!err) env.back();
      });
    }
  },

  destroy(env) { env.cancelTimers(); }
};
