// Child for app.conform_core@full (web conformance micro-fixture): one
// instance per params.tag, each with its own env.state, scratch and cache.
module.exports = {
  init(env) {
    env.state.inits = (env.state.inits || 0) + 1;
    env.log('child_init tag=' + (env.params && env.params.tag) + ' inits=' + env.state.inits);
  },
  onInput(events, env) {
    for (var i = 0; i < events.length; i++) {
      if (events[i].hit === 'bump') {
        env.state.n = (env.state.n || 0) + 1;
        env.scratch('pressed', (env.scratch('pressed') || 0) + 1);
        env.cache('n', env.state.n);
        return true;
      }
    }
    return { handled: false };
  },
  render(ctx, env) {
    var tag = (env.params && env.params.tag) || '?';
    ctx.setColor('#000000');
    ctx.strokeRect(0, 0, env.w, env.h);
    ctx.setFont(FONT.small);
    ctx.fillText(tag + ' n=' + (env.state.n || 0) + ' scratch=' + (env.scratch('pressed') || 0) +
      ' cache=' + env.cache('n') + ' id=' + env.instanceId + ' emb=' + env.embedded, 8, 8, env.w - 16);
    env.hitZone(env.w - 90, 0, 90, env.h, 'bump');
    ctx.fillText('bump', env.w - 70, 8);
  },
  destroy(env) {
    env.log('child_destroy tag=' + (env.params && env.params.tag));
  },
};
