// Deepest level of the bubbling fixture. Registers the zone that gets tapped
// and records that it saw the event. params.handles decides whether it claims
// the event ("handled") or passes on it -- which is the whole question step 5
// answers: an unhandled event should continue up the chain.
module.exports = {
  name: 'app.bubble_leaf',
  init(env) { initState(env, { saw: 0, keys: 0 }) },
  onInput(events, env) {
    var s = env.state;
    var handles = String((env.params || {}).handles) === '1';
    return eachInputEvent(env, events, function (env) {
      // Keys too: a key goes to the focused widget (the leaf, once tapped)
      // and must climb the same chain when it is declined -- up to the nav
      // top, which stepped aside for the focused child.
      var inp = env.input || {};
      if (inp.text || inp.key) {
        s.keys = (s.keys || 0) + 1;
        return { handled: handles, repaint: true };
      }
      if (inp.hit !== 'target') return false;
      s.saw = (s.saw || 0) + 1;
      return { handled: handles, repaint: true };
    });
  },
  render(ctx, env) {
    ctx.setColor('#000000'); ctx.setFont(FONT.small);
    ctx.fillText('leaf saw=' + (env.state.saw || 0) + ' keys=' + (env.state.keys || 0), 8, 4);
    drawButton(ctx, env, 'target', 8, 28, env.w - 16, 70, 'target');
  },
  destroy(env) {}
}
