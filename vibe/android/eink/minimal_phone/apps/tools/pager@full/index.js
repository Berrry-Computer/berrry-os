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
  if (isSlidePage(page)) {
    var slideParams = {};
    for (var sk in page) slideParams[sk] = page[sk];
    return { slide: true, params: slideParams };
  }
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

function isSlidePage(page) {
  if (!page) return false;
  if (page.type === 'slide' || page.type === 'presentation') return true;
  return !!(page.heading || page.body || page.bullets || page.footer);
}

function pageTitle(page, idx, total) {
  var title = (page && (page.title || page.heading)) || 'Page';
  if (total > 1) return title + ' ' + (idx + 1) + '/' + total;
  return title;
}

function controlsEnabled(p) {
  var v = p && (p.controls != null ? p.controls : p.pageControls);
  return !(v === false || v === 0 || v === '0' || v === 'false' || v === 'swipe');
}

function drawSlide(ctx, env, slide, x, y, w, h) {
  slide = slide || {};
  ctx.setColor('#000000');

  var inset = Math.max(PAD, Math.floor(Math.min(w, h) * 0.045));
  var cx = x + inset;
  var cy = y + inset;
  var cw = Math.max(1, w - inset * 2);
  var bottom = y + h - inset;
  var footer = slide.footer ? String(slide.footer) : '';
  var footerH = 0;

  if (footer) {
    ctx.setFont(FONT.small);
    footerH = ctx.measureText('Mg').height + GAP;
  }

  var heading = slide.heading || slide.title || '';
  if (heading) {
    ctx.setFont(FONT.title, 'bold');
    var headingLines = wrapText(ctx, String(heading), cw);
    var headingH = ctx.measureText('Mg').height;
    for (var hi = 0; hi < headingLines.length; hi++) {
      ctx.fillText(headingLines[hi], cx, cy);
      cy += headingH + Math.max(2, Math.floor(GAP / 2));
    }
    cy += GAP;
  }

  if (slide.body) {
    ctx.setFont(FONT.body);
    var bodyLines = wrapText(ctx, String(slide.body), cw);
    var bodyH = ctx.measureText('Mg').height;
    for (var bi = 0; bi < bodyLines.length; bi++) {
      ctx.fillText(bodyLines[bi], cx, cy);
      cy += bodyH + Math.max(2, Math.floor(GAP / 2));
    }
    cy += GAP;
  }

  var bullets = slide.bullets || [];
  if (bullets && bullets.length) {
    ctx.setFont(FONT.body);
    var bulletH = ctx.measureText('Mg').height;
    var markW = ctx.measureText('- ').width;
    for (var i = 0; i < bullets.length && cy < bottom - footerH; i++) {
      var text = String(bullets[i]);
      var lines = wrapText(ctx, text, Math.max(1, cw - markW));
      ctx.fillText('-', cx, cy);
      for (var li = 0; li < lines.length && cy < bottom - footerH; li++) {
        ctx.fillText(lines[li], cx + markW, cy);
        cy += bulletH + Math.max(2, Math.floor(GAP / 2));
      }
      cy += Math.max(2, Math.floor(GAP / 2));
    }
  }

  if (slide.spec) {
    var childTop = cy + GAP;
    var childBottom = bottom - footerH;
    if (childBottom - childTop > uiTouchSize(env, 96, { min: 80, max: 180 })) {
      env.render(slide.spec, {
        x: cx,
        y: childTop,
        w: cw,
        h: childBottom - childTop,
        embedded: true,
        params: slide.params || slide.props || {}
      });
    }
  }

  if (footer) {
    ctx.setFont(FONT.small);
    var fy = bottom - footerH + GAP;
    var footerLines = wrapText(ctx, footer, cw);
    var fh = ctx.measureText('Mg').height;
    for (var fi = 0; fi < footerLines.length && fy < bottom; fi++) {
      ctx.fillText(footerLines[fi], cx, fy);
      fy += fh + 2;
    }
  }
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
        if (child.slide) {
          drawSlide(ctx, env, child.params, x, y, w, contentH);
          return;
        }
        child.params = child.params || {};
        child.params._pageKey = pages[i].id || pages[i].title || String(i);
        var embedId = null;
        if (env.params && env.params._embedId) {
          embedId = env.params._embedId + ':page:' + i;
          child.params._embedId = embedId;
        }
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
