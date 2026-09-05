module.exports = {
  name: 'view.file',

  init(env) {
    var p = env.params || {};
    initState(env, {
      path: p.path || '',
      page: 0
    });
    if (env.state.content !== undefined) delete env.state.content;
  },

  // Input is handled here; render() is draw-only. Only render can measure how
  // many lines fit, so it publishes the page count through env.cache for this
  // to clamp against (the scrollListInput/pageListInput handoff).
  onInput(events, env) {
    return eachInputEvent(env, events, function(env) {
      if (handleBack(env)) return true;
      var s = env.state;
      // Unknown before the first render of a process; render clamps the top
      // end again anyway, so don't pin the page to 0 here.
      var cachedPages = env.cache && env.cache('_filePages');
      var totalPages = cachedPages ? Math.max(1, cachedPages) : Infinity;
      var input = env.input || {};
      var before = s.page || 0;
      var page = before;
      var handled = false;

      var sw = input.swipe;
      if (sw && sw.active) {
        if (sw.dir === 'left' || sw.dir === 'up') { page++; handled = true; }
        if (sw.dir === 'right' || sw.dir === 'down') { page--; handled = true; }
      }
      var key = input.key;
      if (key === 'ArrowRight' || key === 'ArrowDown' || key === 'Page_Down' || key === ' ' || key === 'j') {
        page++; handled = true;
      }
      if (key === 'ArrowLeft' || key === 'ArrowUp' || key === 'Page_Up' || key === 'k') {
        page--; handled = true;
      }
      if (input.hit === '_page_next') { page++; handled = true; }
      if (input.hit === '_page_prev') { page--; handled = true; }

      s.page = Math.max(0, Math.min(page, totalPages - 1));
      return { handled: handled, repaint: s.page !== before };
    });
  },

  render(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;
    var path = s.path || '';

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, path);
    y += GAP;

    ctx.setFont(FONT.small);
    var lineM = ctx.measureText('M');
    var lineGap = uiSize(GAP, env, { min: GAP, max: GAP * 2 });
    var lineH = lineM.height + lineGap;
    var content = readFile(env, path);
    var lines = (content || '(empty)').split('\n');
    var pagerH = uiCompactPagerHeight(env);
    var viewH = H - y - GAP - pagerH;
    var visibleCount = Math.max(1, Math.floor(viewH / lineH));
    var totalPages = Math.max(1, Math.ceil(lines.length / visibleCount));
    if (s.page == null) s.page = 0;
    if (s.page >= totalPages) s.page = totalPages - 1;
    if (s.page < 0) s.page = 0;
    // Publish the page count for onInput to clamp against.
    if (env.cache) env.cache('_filePages', totalPages);

    var visibleStart = s.page * visibleCount;
    var lastVisible = Math.min(lines.length, visibleStart + visibleCount);
    var gutterLabel = '' + Math.max(1, lastVisible);
    var gutterW = Math.max(ctx.measureText(gutterLabel).width + GAP * 2, uiSize(44, env, { min: 40, max: 64 }));
    var textX = PAD + gutterW;
    var textW = Math.max(1, W - textX - PAD);

    ctx.clip(0, y, W, viewH);
    for (var i = visibleStart; i < lastVisible; i++) {
      var ly = y + (i - visibleStart) * lineH;
      ctx.setColor('#000000');
      ctx.setFont(FONT.small);
      var numStr = '' + (i + 1);
      var numM = ctx.measureText(numStr);
      ctx.fillText(numStr, PAD + gutterW - GAP - numM.width, ly);
      var line = truncateText(ctx, lines[i], textW);
      ctx.fillText(line, textX, ly);
    }
    ctx.unclip();

    drawPageIndicator(ctx, env, s.page, totalPages, PAD, H - GAP - pagerH, W - PAD * 2, pagerH);
  },

  destroy(env) {}
};

function readFile(env, path) {
  if (!path) return '(No file selected)';
  var st = env.fs.stat(path);
  var key = path + '|' + (st ? st.mtime : 0) + '|' + (st ? st.size : 0);
  var cached = env.cache('fileContent');
  if (cached && cached.key === key) return cached.text;
  var text = path[0] === '/' ? env.fs.readAbs(path) : env.fs.read(path);
  if (text == null) text = '(Could not read file)';
  env.cache('fileContent', { key: key, text: text });
  return text;
}
