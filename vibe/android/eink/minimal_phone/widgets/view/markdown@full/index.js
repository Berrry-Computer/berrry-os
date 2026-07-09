function readBody(env, p) {
  if (p.path && env.fs && env.fs.read) {
    var raw = env.fs.read(p.path);
    if (raw) return raw;
  }
  return p.body || p.text || '';
}

function markdownLine(ctx, line, w, scale) {
  var font = Math.max(9, Math.round(FONT.body * scale));
  var text = line;
  if (/^###\s+/.test(line)) { font = Math.max(10, Math.round(FONT.section * scale)); text = line.replace(/^###\s+/, ''); }
  else if (/^##\s+/.test(line)) { font = Math.max(12, Math.round(FONT.heading * scale)); text = line.replace(/^##\s+/, ''); }
  else if (/^#\s+/.test(line)) { font = Math.max(14, Math.round(FONT.title * scale)); text = line.replace(/^#\s+/, ''); }
  else if (/^[-*]\s+/.test(line)) { text = '- ' + line.replace(/^[-*]\s+/, ''); }
  ctx.setFont(font);
  var lines = wrapText(ctx, text, w);
  return { font: font, lines: lines };
}

function measureMarkdown(ctx, src, w, scale) {
  var h = 0;
  for (var i = 0; i < src.length; i++) {
    if (!src[i].trim()) { h += Math.max(4, Math.round(GAP * scale)); continue; }
    var item = markdownLine(ctx, src[i], w, scale);
    h += Math.max(1, item.lines.length) * (item.font + 5) + 3;
  }
  return h;
}

function drawMarkdownLine(ctx, line, x, y, w, scale) {
  var item = markdownLine(ctx, line, w, scale);
  var font = item.font, lines = item.lines;
  for (var i = 0; i < lines.length; i++) ctx.fillText(lines[i], x, y + i * (font + 5));
  return Math.max(1, lines.length) * (font + 5);
}

module.exports = {
  name: 'view.markdown',
  params: {},

  init: function(env) {
    initState(env, { scroll: 0, scrollByKey: {} });
  },

  render: function(ctx, env) {
    var p = env.params || {};
    var key = p._pageKey || p.path || 'default';
    if (!env.state.scrollByKey) env.state.scrollByKey = {};
    if (env.state.scrollByKey[key] == null) env.state.scrollByKey[key] = 0;
    var body = readBody(env, p);
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    var x = PAD, y = PAD, w = env.w - PAD * 2;
    var src = (body || '').split('\n');
    var scale = 1;
    var contentH = env.h - PAD * 2;
    var measured = measureMarkdown(ctx, src, w, scale);
    if (measured > contentH * 1.15) scale = 0.88;
    measured = measureMarkdown(ctx, src, w, scale);

    var maxScroll = Math.max(0, measured - contentH);
    var step = Math.max(48, Math.floor(env.h * 0.22));
    if (env.input.swipe && env.input.swipe.active) {
      if (env.input.swipe.dir === 'up') env.state.scrollByKey[key] += step;
      else if (env.input.swipe.dir === 'down') env.state.scrollByKey[key] -= step;
    }
    if (env.input.key === 'ArrowDown' || env.input.key === 'PageDown' || env.input.key === 'j') env.state.scrollByKey[key] += step;
    if (env.input.key === 'ArrowUp' || env.input.key === 'PageUp' || env.input.key === 'k') env.state.scrollByKey[key] -= step;
    if (env.state.scrollByKey[key] < 0) env.state.scrollByKey[key] = 0;
    if (env.state.scrollByKey[key] > maxScroll) env.state.scrollByKey[key] = maxScroll;
    env.state.scroll = env.state.scrollByKey[key];

    ctx.clip(0, 0, env.w, env.h);
    y = PAD - env.state.scroll;
    for (var i = 0; i < src.length; i++) {
      var line = src[i];
      if (!line.trim()) { y += Math.max(4, Math.round(GAP * scale)); continue; }
      if (y > -40 && y < env.h + 20) y += drawMarkdownLine(ctx, line, x, y, w, scale);
      else y += measureMarkdown(ctx, [line], w, scale);
      y += 3;
    }
    ctx.unclip();

    if (maxScroll > 0) {
      ctx.setColor('#000000');
      var barH = Math.max(24, Math.floor(contentH * contentH / measured));
      var barY = PAD + Math.floor((contentH - barH) * (env.state.scroll / maxScroll));
      ctx.fillRect(env.w - 5, barY, 2, barH);
    }
  }
};
