// Child for app.conform_focus@full: a tap on it takes keyboard focus (the
// runtime's rule), keys append to its own state; "!" is declined so it
// bubbles to the nav top.
module.exports = {
  onInput(events, env) {
    var s = env.state, rep = false;
    for (var i = 0; i < events.length; i++) {
      var ev = events[i];
      if (ev.hit === 'field') { s.taps = (s.taps || 0) + 1; rep = true; continue; }
      if (ev.text === '!') return { handled: false };
      if (ev.text) { s.text = (s.text || '') + ev.text; rep = true; }
    }
    return rep;
  },
  render(ctx, env) {
    var s = env.state, f = env.hasFocus();
    ctx.setColor('#000000');
    ctx.setLineWidth(f ? 3 : 1);
    ctx.strokeRect(0, 0, env.w, env.h);
    ctx.setLineWidth(1);
    ctx.setFont(FONT.body);
    ctx.fillText((env.params.tag || '?') + ': ' + (s.text || '') + (f ? '|' : '') + '  taps=' + (s.taps || 0), 12, (env.h - FONT.body) / 2);
    env.hitZone(0, 0, env.w, env.h, 'field');
  },
};
