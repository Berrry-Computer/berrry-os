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
      if (hit === 'open_contacts') {
        env.navigate('app.contacts@full()');
        return true;
      }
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

    ctx.clear(THEME.bg);
    ctx.setColor(THEME.ink);

    var y = drawHeader(ctx, env, 'Contact');

    if (!s.name && !s.phone && !s.email) {
      drawEmptyState(ctx, env, y, {
        title: 'No contact selected',
        body: 'Open Contacts and choose a person to see their details.',
        action: { label: 'Open contacts', id: 'open_contacts' }
      });
      return;
    }

    y += GAP * 2;

    var avSize = 80;
    var detailName = typeof s.name === 'string' ? s.name : String(s.name || '');
    ctx.setFont(FONT.hero, 'bold');
    var im = ctx.measureText(detailName.charAt(0) || '?');
    ctx.fillText(detailName.charAt(0) || '?', Math.floor(W / 2) - Math.floor(im.width / 2), y + Math.floor((avSize - im.height) / 2));
    y += avSize + GAP * 2;

    ctx.setFont(FONT.heading, 'bold');
    centerText(ctx, truncateText(ctx, s.name || 'Unnamed contact', W - PAD * 2), y, W);
    y += FONT.heading + GAP;

    y += GAP * 2;

    {
      y = sectionLabel(ctx, env, 'Phone', y);
      ctx.setFont(FONT.title);
      ctx.fillText(truncateText(ctx, s.phone || 'No phone number saved', W - PAD * 2), PAD, y);
      y += FONT.title + GAP * 3;
    }

    {
      y = sectionLabel(ctx, env, 'Email', y);
      ctx.setFont(FONT.title);
      ctx.fillText(truncateText(ctx, s.email || 'No email address provided', W - PAD * 2), PAD, y);
      y += FONT.title + GAP * 3;
    }

    y += GAP;
    var btnW = Math.floor((W - PAD * 2 - GAP) / 2);
    if (s.phone) {
      drawButton(ctx, env, 'Call', PAD, y, btnW, 52, 'call_btn', { filled: true, size: FONT.body });
      drawButton(ctx, env, 'SMS', PAD + btnW + GAP, y, btnW, 52, 'sms_btn', { size: FONT.body });
    }
  },

  destroy(env) {}
};
