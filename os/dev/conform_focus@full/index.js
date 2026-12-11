// Web conformance micro-fixture for W3 keyboard focus (docs/web-berrry-os.md):
// with nothing focused a key goes to the nav top only (neither child),
// a tap focuses the child that owns the zone, a key goes to the focused
// child, a declined key bubbles to the nav top, a tap on empty space blurs,
// and Escape blurs user-set focus before it pops the screen.
module.exports = {
  init(env) { initState(env, { topKeys: '' }); },
  onInput(events, env) {
    var s = env.state, rep = false;
    for (var i = 0; i < events.length; i++) {
      var ev = events[i];
      if (ev.text) { s.topKeys += ev.text; rep = true; }
    }
    return rep;
  },
  render(ctx, env) {
    ctx.clear(THEME.bg);
    ctx.setColor(THEME.ink);
    var y = drawHeader(ctx, env, 'focus probe');
    ctx.setFont(FONT.body);
    ctx.fillText('top keys: ' + env.state.topKeys + (env.hasFocus() ? ' (focus)' : ''), PAD, y + 10);
    env.render('app.conform_field@full()', { x: PAD, y: y + 50, w: env.w - PAD * 2, h: 80, params: { tag: 'A' } });
    env.render('app.conform_field@full()', { x: PAD, y: y + 150, w: env.w - PAD * 2, h: 80, params: { tag: 'B' } });
  },
};
