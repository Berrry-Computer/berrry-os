// app.pager@full - generic paged shell for page widgets.
// Pages are JSON entries with {title, spec, params}. Shorthands like
// {type:'mermaid', mermaid, text} are normalized into widget pages.

function loadPagesFile(env, path) {
  if (!path || !env.fs || !env.fs.read) return null;
  var raw = env.fs.read(path);
  if (!raw) return null;
  try {
    var parsed = JSON.parse(raw);
    if (parsed && parsed.pages && parsed.pages.length) return parsed.pages;
    if (parsed && parsed.length) return parsed;
  } catch (e) {}
  return null;
}

function pagesFor(env) {
  var p = env.params || {};
  if (p.pages && p.pages.length) return p.pages;
  var fromFile = loadPagesFile(env, p.path || p.pagesPath || 'ui/chords-audio/pages.json');
  if (fromFile) return fromFile;
  return [{
    title: 'Pager',
    spec: 'view.mermaid@full()',
    params: {
      mermaid: 'flowchart TD\n  empty["No pages"]\n',
      text: 'Pass pages: [{title, spec, params}]'
    }
  }];
}

function widgetForPage(page) {
  if (page.spec) {
    var src = page.params || page.props || {};
    var params = {};
    for (var k in src) params[k] = src[k];
    return { spec: page.spec, params: params };
  }
  if (page.type === 'mermaid' || page.mermaid || /^sequenceDiagram\b|^flowchart\b/i.test(page.body || '')) {
    return { spec: 'view.mermaid@full()', params: { page: page } };
  }
  return {
    spec: 'view.mermaid@full()',
    params: {
      page: {
        mermaid: 'flowchart TD\n  page["Unsupported page"]\n',
        text: 'Page needs a widget spec.'
      }
    }
  };
}

function pageTitle(page, idx, total) {
  var title = (page && page.title) || 'Page';
  if (total > 1) return title + ' ' + (idx + 1) + '/' + total;
  return title;
}

function controlsEnabled(p) {
  var v = p && (p.controls != null ? p.controls : p.pageControls);
  return !(v === false || v === 0 || v === '0' || v === 'false' || v === 'swipe');
}

module.exports = {
  name: 'app.pager',
  params: {},

  init: function(env) {
    initState(env, { page: 0 });
  },

  // Paging moved out of render. pageList() still lays the page out, but the
  // gesture that turns it is decided here, once per event, instead of as a side
  // effect of drawing. `handled` stays true at the first and last page -- the
  // swipe was consumed by the pager even when the page could not move, and
  // saying otherwise would let a stuck edge swipe fall through to the nav stack.
  onInput: function(events, env) {
    var total = pagesFor(env).length;
    return eachInputEvent(env, events, function(env) {
      return pageListInput(env, {
        totalPages: total,
        stateKey: 'page',
        wrap: false
      });
    });
  },

  render: function(ctx, env) {
    var pages = pagesFor(env), s = env.state, p = env.params || {};
    if (s.page >= pages.length) s.page = 0;
    if (s.page < 0) s.page = 0;
    if (env.cacheShared) env.cacheShared('_modalHdr', { title: pageTitle(pages[s.page], s.page, pages.length) });
    ctx.clear('#FFFFFF');

    var showControls = controlsEnabled(p);
    var pagerH = showControls ? uiCompactPagerHeight(env) : 0;
    var contentH = showControls ? (env.h - pagerH - GAP * 3) : env.h;
    var areaH = contentH;
    var res = pageList(ctx, env, {
      items: pages.length,
      y: 0,
      h: contentH,
      rowH: contentH,
      cols: 1,
      margin: p.margin != null ? p.margin : PAD,
      stateKey: 'page',
      wrap: false,
      indicator: false,
      // onInput already turned the page. Without this, pageList's own
      // render-time input handling turns it a SECOND time -- one swipe jumped
      // from page 1 to page 3.
      managed: true,
      renderItem: function(i, x, y, w) {
        var child = widgetForPage(pages[i]);
        child.params = child.params || {};
        child.params._pageKey = pages[i].id || pages[i].title || String(i);
        var embedId = null;
        if (env.params && env.params._embedId) {
          embedId = env.params._embedId + ':page:' + i;
          child.params._embedId = embedId;
        }
        child.params._hitOffsetX = ((env.params && env.params._hitOffsetX) || 0) + x;
        child.params._hitOffsetY = ((env.params && env.params._hitOffsetY) || 0) + y;
        if (env.params && env.params._focused != null) child.params._focused = env.params._focused;
        env.render(child.spec, {
          x: x,
          y: y,
          w: w,
          h: contentH,
          embedded: true,
          params: child.params
        });
        if (embedId) {
          var result = takeEmbedResult(env, embedId);
          if (result) emitEmbedResult(env, result);
        }
      }
    });

    if (env.cacheShared) {
      env.cacheShared('_modalHdr', { title: pageTitle(pages[res.page], res.page, pages.length) });
    }
    if (showControls) {
      drawPageIndicator(ctx, env, res.page, res.totalPages, PAD, env.h - GAP - pagerH, env.w - PAD * 2, pagerH);
    }
  }
};
