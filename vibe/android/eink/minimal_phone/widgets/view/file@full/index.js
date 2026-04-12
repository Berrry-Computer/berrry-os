module.exports = {
  name: 'view.file',

  init(env) {
    var p = env.params || {};
    initState(env, {
      path: p.path || '',
      content: null,
      scrollY: 0
    });
    var s = env.state;
    if (s.content === null && s.path) {
      var text = env.fs.read(s.path);
      s.content = (text != null) ? text : '(Could not read file)';
    }
  },

  render(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;

    if (handleBack(env)) return;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, s.path);
    y += GAP;

    var key = env.input.key;
    if (key === 'ArrowDown' || key === 'j') s.scrollY += 40;
    if (key === 'ArrowUp' || key === 'k') s.scrollY -= 40;
    if (key === 'Page_Down' || key === ' ') s.scrollY += H - 120;
    if (key === 'Page_Up') s.scrollY -= (H - 120);
    if (s.scrollY < 0) s.scrollY = 0;

    ctx.setFont(FONT.small);
    var lineM = ctx.measureText('M');
    var lineH = lineM.height + GAP;
    var lines = (s.content || '(empty)').split('\n');
    var visibleStart = Math.floor(s.scrollY / lineH);
    var visibleCount = Math.floor((H - y - PAD) / lineH) + 1;

    ctx.clip(0, y, W, H - y);
    for (var i = visibleStart; i < Math.min(lines.length, visibleStart + visibleCount); i++) {
      var ly = y + (i - visibleStart) * lineH;
      ctx.setColor('#000000');
      ctx.setFont(FONT.small);
      var numStr = '' + (i + 1);
      var numM = ctx.measureText(numStr);
      ctx.fillText(numStr, PAD + 24 - numM.width, ly);
      var line = lines[i];
      if (line.length > 70) line = line.substring(0, 70) + '...';
      ctx.fillText(line, PAD + 32, ly);
    }
    ctx.unclip();

    if (lines.length * lineH > H - y) {
      var totalH = lines.length * lineH;
      var viewH = H - y - PAD;
      var barH = Math.max(20, Math.floor(viewH * viewH / totalH));
      var maxScroll = totalH - viewH;
      if (maxScroll < 1) maxScroll = 1;
      var barY = y + Math.floor((s.scrollY / maxScroll) * (viewH - barH));
      ctx.fillRect(W - 6, barY, 4, barH);
    }
  },

  destroy(env) {}
};
