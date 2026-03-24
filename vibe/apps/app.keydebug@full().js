module.exports = {
  name: 'app.keydebug',
  params: {},

  init(env) {
    initState(env, { events: [] });
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    if (handleBack(env)) return;
    if (env.input.hit === 'clear_btn') { s.events = []; }

    // Log any input event
    var entry = null;
    if (env.input.key) {
      entry = 'key="' + env.input.key + '" code=' + env.input.keyCode;
    } else if (env.input.keyCode) {
      entry = 'UNKNOWN code=' + env.input.keyCode;
    }
    if (env.input.text) {
      var t = 'text: "' + env.input.text + '"';
      if (entry) entry += '  ' + t;
      else entry = t;
    }
    if (env.input.hit) {
      var h = 'hit: "' + env.input.hit + '"';
      if (entry) entry += '  ' + h;
      else entry = h;
    }
    if (env.input.touch && env.input.touch.active) {
      var tc = 'touch: ' + env.input.touch.type + ' (' + env.input.touch.x + ',' + env.input.touch.y + ')';
      if (entry) entry += '  ' + tc;
      else entry = tc;
    }
    if (env.input.swipe && env.input.swipe.active) {
      var sw = 'swipe: ' + env.input.swipe.dir;
      if (entry) entry += '  ' + sw;
      else entry = sw;
    }

    if (entry) {
      env.log(entry);
      s.events.push(entry);
      if (s.events.length > 100) s.events.shift();
    }

    // Draw
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = PAD;
    ctx.setFont(FONT.back);
    drawIcon(ctx, 'back', PAD, y - 2, 16, 20);
    ctx.fillText('Back', PAD + 18, y);
    env.hitZone(0, 0, 120, 48, 'back_btn');

    ctx.setFont(FONT.title);
    centerText(ctx, 'KEY DEBUG', y, W);

    ctx.setFont(FONT.small);
    var clrM = ctx.measureText('CLEAR');
    ctx.fillText('CLEAR', W - PAD - clrM.width, y);
    env.hitZone(W - PAD - clrM.width - 10, 0, clrM.width + 20, 48, 'clear_btn');

    var tm = ctx.measureText('KEY DEBUG');
    y += tm.height + 6;
    ctx.fillRect(PAD, y, W - PAD * 2, 2);
    y += 2 + 6;

    // Show events (newest at top)
    ctx.setFont(FONT.small);
    var lineM = ctx.measureText('Mg');
    var lineH = lineM.height + 4;
    var maxLines = Math.floor((H - y - PAD) / lineH);

    var start = Math.max(0, s.events.length - maxLines);
    for (var i = s.events.length - 1; i >= start; i--) {
      ctx.fillText(s.events[i], PAD, y);
      y += lineH;
      if (y + lineH > H) break;
    }
  },

  destroy(env) {
    env.cancelTimers();
  }
};
