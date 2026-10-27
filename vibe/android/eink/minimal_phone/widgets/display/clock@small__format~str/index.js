module.exports = {
  name: 'display.clock',
  params: { format: '24h' },

  init(env) {},

  render(ctx, env) {
    var W = env.w;
    var H = env.h;

    ctx.clear('#FFFFFF');

    var now = env.system.time;
    // Re-arm timer synced to top of next minute
    var msToNextMin = (60 - now.getSeconds()) * 1000 - now.getMilliseconds();
    env.timer(Math.max(1000, msToNextMin));
    var hours = now.getHours();
    var minutes = now.getMinutes();

    var display;
    // An explicit format param wins; otherwise follow Settings > Clock format.
    var fmt = env.params.format || (clockUses24h(env) ? '24h' : '12h');
    if (fmt === '12h') {
      var h = hours % 12 || 12;
      var ampm = hours < 12 ? 'AM' : 'PM';
      display = h + ':' + pad2(minutes) + ' ' + ampm;
    } else {
      display = pad2(hours) + ':' + pad2(minutes);
    }

    ctx.setColor('#000000');
    var maxW = Math.max(1, W - PAD * 2);
    var fontSize = FONT.hero;
    while (fontSize > FONT.body) {
      ctx.setFont(fontSize, 'bold');
      if (ctx.measureText(display).width <= maxW) break;
      fontSize -= 2;
    }
    ctx.setFont(fontSize, 'bold');
    var m = ctx.measureText(display);
    ctx.fillText(display, Math.max(PAD, Math.floor((W - m.width) / 2)),
                 Math.floor((H - m.height) / 2));
  },

  destroy(env) {
    env.cancelTimers();
  }
};
