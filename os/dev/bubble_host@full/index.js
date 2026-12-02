// Top of the chain and the nav-stack widget, so it receives every event today
// regardless of ownership. params.handles is threaded down to the leaf.
module.exports = {
  name: 'app.bubble_host',
  init(env) { initState(env, { saw: 0, keys: 0 }) },
  onInput(events, env) {
    var s = env.state;
    return eachInputEvent(env, events, function (env) {
      // Keys too: a key goes to the focused widget (the leaf, once tapped)
      // and must climb the same chain when it is declined -- up to the nav
      // top, which stepped aside for the focused child.
      var inp = env.input || {};
      if (inp.text || inp.key) {
        s.keys = (s.keys || 0) + 1;
        return { handled: false, repaint: true };
      }
      if (inp.hit !== 'target') return false;
      s.saw = (s.saw || 0) + 1;
      return { handled: false, repaint: true };
    });
  },
  render(ctx, env) {
    ctx.clear('#FFFFFF'); ctx.setColor('#000000');
    var y = drawHeader(ctx, env, 'bubble probe');
    ctx.setFont(FONT.small);
    ctx.fillText('host saw=' + (env.state.saw || 0) + ' keys=' + (env.state.keys || 0), PAD, y + 4);
    env.render('app.bubble_mid@full()', {
      x: 0, y: y + 28, w: env.w, h: env.h - y - 28, embedded: true,
      params: { handles: (env.params || {}).handles || '0' }
    });
  },
  destroy(env) {}
}
