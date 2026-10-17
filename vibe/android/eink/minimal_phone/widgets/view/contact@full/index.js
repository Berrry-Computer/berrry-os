module.exports = {
  name: 'view.contact',

  init(env) {
    var p = env.params || {};
    env.state.name = p.name || '';
    env.state.phone = p.phone || '';
    env.state.email = p.email || '';
  },

  // Input only; render() draws. Back must be claimed-or-bubbled from here, not
  // from the draw pass.
  onInput(events, env) {
    return eachInputEvent(env, events, function(env) {
      var s = env.state;
      if (handleBack(env)) return true;

      var hit = (env.input || {}).hit;
      if (hit === 'call_btn') {
        if (s.phone && env.openUrl) { env.openUrl('tel:' + s.phone.replace(/[^0-9+]/g, '')); return true; }
        // Dialing is JNI-only; on a host without it the button is inert.
        if (s.phone && hasJni(env)) {
          var uri = 'tel:' + s.phone.replace(/[^0-9+]/g, '');
          env.jni.callStatic('android/net/Uri', 'parse', '(Ljava/lang/String;)Landroid/net/Uri;', [uri], function(err, uriHandle) {
            if (err || !uriHandle) return;
            env.jni.newObject('android/content/Intent', '(Ljava/lang/String;Landroid/net/Uri;)V', ['android.intent.action.CALL', uriHandle], function(err2, intent) {
              if (err2 || !intent) return;
              var activity = env.jni.getActivity();
              env.jni.call(activity, 'startActivity', '(Landroid/content/Intent;)V', [intent], function() {});
            });
          });
        }
        return true;
      }

      if (hit === 'sms_btn') {
        if (s.phone && env.openUrl) env.openUrl('sms:' + s.phone.replace(/[^0-9+]/g, ''));
        else if (hasJni(env)) env.navigate('app.sms@full()');
        return true;
      }
      return false;
    });
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'CONTACT');

    y += GAP * 2;

    var avSize = 80;
    var detailName = typeof s.name === 'string' ? s.name : String(s.name || '');
    ctx.setFont(FONT.hero);
    var im = ctx.measureText(detailName.charAt(0) || '?');
    ctx.fillText(detailName.charAt(0) || '?', Math.floor(W / 2) - Math.floor(im.width / 2), y + Math.floor((avSize - im.height) / 2));
    y += avSize + GAP * 2;

    ctx.setFont(FONT.heading);
    centerText(ctx, s.name, y, W);
    y += FONT.heading + GAP;

    y += GAP * 2;

    if (s.phone) {
      ctx.setFont(FONT.label);
      ctx.fillText('PHONE', PAD, y);
      y += FONT.label + GAP;
      ctx.setFont(FONT.section);
      ctx.fillText(s.phone, PAD, y);
      y += FONT.section + GAP * 2;
    }

    if (s.email) {
      ctx.setFont(FONT.label);
      ctx.fillText('EMAIL', PAD, y);
      y += FONT.label + GAP;
      ctx.setFont(FONT.section);
      ctx.fillText(s.email, PAD, y);
      y += FONT.section + GAP * 2;
    }

    y += GAP;
    var btnW = Math.floor((W - PAD * 2 - GAP) / 2);
    if (s.phone) {
      drawButton(ctx, env, 'Call', PAD, y, btnW, 52, 'call_btn', { filled: true });
      drawButton(ctx, env, 'SMS', PAD + btnW + GAP, y, btnW, 52, 'sms_btn');
    }
  },

  destroy(env) {}
};
