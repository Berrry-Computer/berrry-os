// Middle of the chain. Owns no zone of its own, so today it can never see the
// tap: delivery goes to the leaf (owner) and to the nav-stack widget, and the
// middle is skipped entirely. Under bubbling it should see an event the leaf
// declined.
module.exports = {
  name: 'app.bubble_mid',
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
    ctx.setColor('#000000'); ctx.setFont(FONT.small);
    ctx.fillText('mid saw=' + (env.state.saw || 0) + ' keys=' + (env.state.keys || 0), 8, 4);
    env.render('app.bubble_leaf@full()', {
      x: 0, y: 24, w: env.w, h: env.h - 24, embedded: true,
      params: { handles: (env.params || {}).handles || '0' }
    });
  },
  destroy(env) {}
}
