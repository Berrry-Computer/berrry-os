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

// onChild(rect) gets the embedded child's rect (slide.spec) when it fits; the
// tree renders it as a ui.widget, so drawing never renders a child itself.
function drawSlide(ctx, env, slide, x, y, w, h, onChild) {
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

  // slide.image: a picture under the text (path relative to the deck's
  // folder, or data-relative; app.deck resolves .pptx pictures before Present).
  if (slide.image && env.image) {
    var imgTop = cy + GAP, imgBottom = bottom - footerH;
    if (imgBottom - imgTop > uiTouchSize(env, 64, { min: 48, max: 160 })) {
      var dir = env.params && env.params.path ? String(env.params.path).replace(/[^\/]*$/, '') : '';
      var src = String(slide.image), ip = /^(\/|office\/|ui\/)/.test(src) ? src : dir + src;
      env.image(ip, cx, imgTop, cw, imgBottom - imgTop, env.screen && env.screen.eink ? { dither: 'atkinson' } : undefined);
    }
  }

  if (slide.spec) {
    var childTop = cy + GAP;
    var childBottom = bottom - footerH;
    if (childBottom - childTop > uiTouchSize(env, 96, { min: 80, max: 180 }) && onChild) {
      onChild({ x: cx, y: childTop, w: cw, h: childBottom - childTop });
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
  // Shown by agents and apps in app.modal_host or inline in the terminal,
  // which draw the way out; not a launcher app (tools/audit-back.sh).
  modalChild: true,
  params: {},

  init: function(env) {
    initState(env, { page: 0 });
    // params.start: open on that page (0-based), e.g. app.deck presenting
    // from the selected slide.
    var st = env.params && env.params.start;
    if (st != null && isFinite(+st)) env.state.page = Math.max(0, +st);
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

  // Retained tree (uiTreeMode, i.e. standalone): the pages as a ui.pager --
  // a widget page is a ui.widget, a slide is a card with its embedded child
  // as a ui.widget in the hole it leaves -- and the indicator. Embedded (the
  // usual case: structure, mermaid, modal_host) and without a layer engine
  // render() paints the same tree, children last.
  layout: function(env) { return uiTreeMode(env) ? pagerTree(env) : null; },

  render: function(ctx, env) {
    ctx.clear('#FFFFFF');
    // Embedded (modal_host), a swipe that starts on bare space is addressed to
    // whoever owns the zone under it: with no zone of ours there it goes to the
    // host and never reaches onInput. Own the whole rect; page zones drawn
    // later still win.
    if (env.embedded) env.hitZone(0, 0, env.w, env.h, '_pager_bg');
    if (uiTreeMode(env)) return;
    uiPaintTree(ctx, env, pagerTree(env));
    // Immediate (embedded): the indicator as drawPageIndicator draws it.
    var ind = env.cache('pagerIndicator');
    if (ind) drawPageIndicator(ctx, env, env.state.page || 0, ind.total, ind.x, ind.y, ind.w, ind.h);
    // The children have rendered: forward what they reported.
    var ids = env.cache('pagerEmbedIds') || [];
    for (var i = 0; i < ids.length; i++) {
      var result = takeEmbedResult(env, ids[i]);
      if (result) emitEmbedResult(env, result);
    }
  }
};

// A ctx that measures but draws nothing: lays a slide out to find its child.
function measureCtx(mc) {
  return {
    setFont: function(size, face) { mc.setFont(size, face); },
    measureText: function(t) { return mc.measureText(t); },
    setColor: function() {}, fillText: function() {}, fillRect: function() {}
  };
}

function pagerTree(env) {
  var pages = pagesFor(env), s = env.state, p = env.params || {};
  if (s.page >= pages.length) s.page = 0;
  if (s.page < 0) s.page = 0;
  if (env.cacheShared) {
    // A retained child renders after its host has drawn its header, so a new
    // title asks for one more frame for the host to show it (app.structure).
    var title = pageTitle(pages[s.page], s.page, pages.length), was = env.cacheShared('_modalHdr');
    if (env.retained && (!was || was.title !== title)) env.timeout(1);
    env.cacheShared('_modalHdr', { title: title });
  }

  var W = env.w, H = env.h;
  var showControls = controlsEnabled(p);
  var pagerH = showControls ? uiCompactPagerHeight(env) : 0;
  var contentH = showControls ? (H - pagerH - GAP * 3) : H;
  var margin = p.margin != null ? p.margin : PAD;
  var cellW = Math.floor(W - margin * 2);
  var embedIds = [];
  var retained = uiTreeMode(env);
  var indRect = { x: PAD, y: H - GAP - pagerH, w: W - PAD * 2, h: pagerH };
  env.cache('pagerIndicator', showControls && !retained ?
    { total: pages.length, x: indRect.x, y: indRect.y, w: indRect.w, h: indRect.h } : null);

  var pager = ui.pager(env, {
    key: 'page', stateKey: 'page', count: pages.length, wrap: false,
    x: 0, y: 0, w: W, h: contentH,
    indicator: showControls && retained ? indRect : false
  }, function(i) {
    var child = widgetForPage(pages[i]);
    if (child.slide) return slideNode(env, child.params, margin, cellW, W, contentH);
    child.params = child.params || {};
    child.params._pageKey = pages[i].id || pages[i].title || String(i);
    if (env.params && env.params._embedId) {
      child.params._embedId = env.params._embedId + ':page:' + i;
      embedIds.push(child.params._embedId);
    }
    return ui.widget(child.spec, { key: 'child', x: margin, y: 0, w: cellW, h: contentH,
                                   params: child.params });
  });
  env.cache('pagerEmbedIds', embedIds);
  return ui.zstack({ key: 'pager' }, [pager]);
}

// A slide page: the text as a card, the embedded child (slide.spec) as a
// ui.widget in a hole the card leaves unpainted (cards sit over children).
function slideNode(env, slide, x, w, W, h) {
  var mc = env._ctx, hole = null;
  mc.save();
  drawSlide(measureCtx(mc), env, slide, x, 0, w, h, function(r) { hole = r; });
  mc.restore();
  var kids = [ui.canvas({
    key: 'slide', x: 0, y: 0, w: W, h: h, origin: 'widget', zones: true,
    deps: [JSON.stringify(slide), x, w, W, h, hole], transition: _UI_CUT,
    draw: function(ctx) {
      ctx.setColor('#FFFFFF');
      if (!hole) ctx.fillRect(0, 0, W, h);
      else {
        ctx.fillRect(0, 0, W, hole.y);
        ctx.fillRect(0, hole.y + hole.h, W, h - hole.y - hole.h);
        ctx.fillRect(0, hole.y, hole.x, hole.h);
        ctx.fillRect(hole.x + hole.w, hole.y, W - hole.x - hole.w, hole.h);
      }
      drawSlide(ctx, env, slide, x, 0, w, h, null);
    }
  }).enter({ opacity: 1, scale: 1 })];
  if (hole) kids.push(ui.widget(slide.spec, { key: 'child', x: hole.x, y: hole.y, w: hole.w, h: hole.h,
                                              params: slide.params || slide.props || {} }));
  return ui.zstack({ key: 'slide' }, kids);
}
