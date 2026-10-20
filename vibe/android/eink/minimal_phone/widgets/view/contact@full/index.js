var intents = require('./_intents.js');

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
        // Dialing is a host handoff (lib/_intents.js); without one the button is inert.
        if (s.phone) intents.dial(env, s.phone);
        return true;
      }

      if (hit === 'sms_btn') {
        // A host with a system composer (iOS) takes it there; Android has app.sms.
        if (!(s.phone && intents.composeSms(env, s.phone)) && hasJni(env)) env.navigate('app.sms@full()');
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
