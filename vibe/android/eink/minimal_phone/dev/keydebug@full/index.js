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

    // Log any input event. Build a single line with everything we know
    // about the current input frame so we can correlate name/code/raw/text/mods.
    var i = env.input;
    var hasKey = !!(i.key || i.keyCode || i.rawKeyCode || i.text);
    var hasHit = !!i.hit;
    var hasTouch = i.touch && i.touch.active;
    var hasSwipe = i.swipe && i.swipe.active;

    var entry = null;
    if (hasKey) {
      var name = i.key ? '"' + i.key + '"' : '<unmapped>';
      var parts = [
        'key=' + name,
        'code=' + (i.keyCode || 0),
        'raw=' + (i.rawKeyCode || 0)
      ];
      if (i.text) parts.push('text="' + i.text + '"');
      var mods = [];
      if (i.alt) mods.push('A');
      if (i.sym) mods.push('S');
      if (i.command) mods.push('C');
      if (mods.length) parts.push('mod=' + mods.join('+'));
      entry = parts.join(' ');
    }
    if (hasHit) {
      var h = 'hit="' + i.hit + '"';
      entry = entry ? entry + '  ' + h : h;
    }
    if (hasTouch) {
      var tc = 'touch=' + i.touch.type + '(' + i.touch.x + ',' + i.touch.y + ')';
      entry = entry ? entry + '  ' + tc : tc;
    }
    if (hasSwipe) {
      var sw = 'swipe=' + i.swipe.dir;
      entry = entry ? entry + '  ' + sw : sw;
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
