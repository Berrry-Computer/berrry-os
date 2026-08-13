// Two instances of this are rendered side by side by dev/collide_host@full.
// Both register the SAME zone id -- which is what any two children sharing a
// stdlib control (drawPageIndicator's "_page_next") do. Under the old
// broadcast both fired on one tap; addressed delivery gives it to the owner.
module.exports = {
  name: 'app.collide_child',
  init(env) { initState(env, { fires: 0, cancels: 0 }) },
  onInput(events, env) {
    var s = env.state;
    return eachInputEvent(env, events, function (env) {
      var touch = (env.input || {}).touch || {};
      if (touch.type === 'cancel') {
        s.cancels = (s.cancels || 0) + 1;
        env.log('owner_lock_cancel=' + (((env.params || {}).tag) || '?'));
        return true;
      }
      if ((env.input || {}).hit !== '_page_next') return false;
      s.fires = (s.fires || 0) + 1;
      return true;
    });
  },
  render(ctx, env) {
    var tag = (env.params || {}).tag || '?';
    ctx.setColor('#000000');
    ctx.setFont(FONT.body);
    ctx.fillText(tag + ' fires=' + (env.state.fires || 0) +
                 ' cancels=' + (env.state.cancels || 0), 8, 8);
    drawButton(ctx, env, 'next', 8, 40, env.w - 16, 80, '_page_next');
  },
  destroy(env) {}
}
