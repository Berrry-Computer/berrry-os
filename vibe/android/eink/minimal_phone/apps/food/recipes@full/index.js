// app.recipes@full — recipe cards captured from photos of recipes.
// Reads curated JSON from vibe/data/recipes/. List view -> tap -> detail card.
// Embedded (widget) mode shows a compact preview of the most recent recipe.

var DIR = VIBE_DATA + '/recipes';

function loadRecipes(env) {
  var out = [];
  var names = env.fs.readDir(DIR) || [];
  for (var i = 0; i < names.length; i++) {
    var n = names[i];
    if (n[0] === '.' || n.slice(-5) !== '.json' || n === 'index.json') continue;
    var raw = env.fs.read('recipes/' + n);
    if (!raw) continue;
    try {
      var r = JSON.parse(raw);
      r._file = n;
      out.push(r);
    } catch (e) {}
  }
  out.sort(function (a, b) {
    return String(a.title || '').localeCompare(String(b.title || ''));
  });
  return out;
}

function init(env) {
  initState(env, { view: 'list', slug: null, scrollY: 0 });
}

// ── compact preview for embedded / widget use ──────────────────────────────
function renderEmbedded(ctx, env, recipes) {
  var W = env.w, H = env.h;
  ctx.clear('#FFFFFF');
  var r = recipes[0];
  if (!r) {
    ctx.setColor('#000000'); ctx.setFont(FONT.body);
    ctx.fillText('No recipes yet', PAD, PAD);
    return;
  }
  var y = PAD;
  ctx.setColor('#000000');
  ctx.setFont(FONT.title, 'bold');
  var tl = wrapText(ctx, r.title || 'Recipe', W - PAD * 2);
  for (var i = 0; i < tl.length; i++) { ctx.fillText(tl[i], PAD, y); y += FONT.title + 2; }
  y += GAP;
  ctx.setFont(FONT.small);
  var meta = [];
  if (r.servings) meta.push(r.servings);
  if (r.oven) meta.push(r.oven);
  if (meta.length) { ctx.fillText(meta.join('  •  '), PAD, y); y += FONT.small + GAP; }

  y = drawRule(ctx, env, y) + GAP * 2;

  ctx.setFont(FONT.body);
  var ings = r.ingredients || [];
  var room = H - y - PAD - FONT.small - 4;
  var maxRows = Math.max(1, Math.floor(room / (FONT.body + 4)));
  var shown = Math.min(ings.length, maxRows);
  for (var j = 0; j < shown; j++) {
    var it = ings[j];
    var line = (it.amt ? it.amt + '  ' : '') + it.item;
    ctx.fillText(truncateText(ctx, line, W - PAD * 2), PAD, y);
    y += FONT.body + 4;
  }
  ctx.setFont(FONT.small);
  var more = ings.length - shown;
  var foot = (more > 0 ? '+' + more + ' more • ' : '') + (r.steps ? r.steps.length + ' steps' : '');
  ctx.fillText(foot, PAD, H - PAD - FONT.small);

  // whole card taps through to the full app
  env.hitZone(0, 0, W, H, 'open');
  if (env.input.hit === 'open') env.navigate('app.recipes@full()');
}

// ── list view ──────────────────────────────────────────────────────────────
// A recipes/ dir usually holds one or two files, so the list is mostly empty
// space. Rows are a single fixed-height touch target with a rule under each,
// and a hint is docked at the bottom of the list area: the gap then reads as
// "this is the whole list" rather than "the screen failed to draw".
// Where the user drops files differs per host: iOS exposes Documents through
// the Files app, the Kindle and Android show the real folder.
function listHint(env) {
  if (env.capabilities && env.capabilities.ios) return 'Add .json recipes in Files > Berrry > data/recipes';
  if (isKindle(env)) return 'Drop .json recipes into ' + DIR;
  return 'Drop .json recipes into ' + DIR.replace(/^\/storage\/emulated\/0/, '/sdcard');
}

function renderList(ctx, env, recipes) {
  var y = drawHeader(ctx, env, 'Recipes');
  var W = env.w, H = env.h;
  var hintH = FONT.small + GAP * 2;
  var hintY = H - PAD - FONT.small;

  ctx.setColor('#000000');

  if (!recipes.length) {
    drawEmptyState(ctx, env, y, {
      title: 'No recipes yet',
      body: 'Recipes are cards captured from a photo or a web page. Ask the agent in the Terminal to save one, or drop a .json file into the recipes folder.',
      action: hostSupports(env, 'pty') ? { label: 'Open Terminal', id: 'empty_action' } : null,
      hint: listHint(env)
    });
    return;
  }

  var rowH = uiTouchSize(env, 56, { min: 56, max: 96 });
  var ruleH = uiLine(env, 2);
  var listY = y;
  var listH = H - listY - hintH - uiPagerHeight(env);

  // drawHeader already rules the top edge; rows only carry their own.
  pageList(ctx, env, {
    items: recipes,
    y: listY,
    h: listH,
    rowH: rowH,
    stateKey: 'listScroll',
    managed: true,
    renderItem: function (i, x, ry, w) {
      var r = recipes[i];
      var id = 'open:' + r.slug;
      var pressed = env.input.pressed === id;
      if (pressed) { ctx.fillRect(x, ry, w, rowH - ruleH); ctx.setColor('#FFFFFF'); }

      // Title left, meta right, both on the one line the row height allows.
      // Round 4: the title is the row's key text; meta is a plain caption on
      // the right margin.
      ctx.setFont(FONT.small);
      var meta = [];
      if (r.servings) meta.push(r.servings);
      if (r.steps) meta.push(r.steps.length + ' steps');
      var metaTxt = meta.join('  •  ');
      var metaTW = metaTxt ? ctx.measureText(metaTxt).width : 0;
      var metaW = metaTxt ? metaTW + GAP * 2 : 0;
      if (metaTxt) {
        ctx.fillText(metaTxt, x + w - metaTW, midTextY(ctx, ry, rowH - ruleH));
      }

      ctx.setFont(FONT.body);
      ctx.fillText(truncateText(ctx, r.title || 'Recipe', w - metaW),
                   x, midTextY(ctx, ry, rowH - ruleH));

      if (pressed) ctx.setColor('#000000');
      ctx.fillRect(x, ry + rowH - ruleH, w, ruleH);
      env.hitZone(x, ry, w, rowH, id);
    }
  });

  ctx.setColor('#000000');
  drawHint(ctx, env, W, hintY);
}

// The hint is a path, so it cannot be wrapped or elided without becoming
// useless; step the font down until it fits the width instead.
function drawHint(ctx, env, W, y) {
  var hint = listHint(env);
  var sizes = [FONT.small, FONT.tiny];
  for (var i = 0; i < sizes.length; i++) {
    ctx.setFont(sizes[i]);
    if (ctx.measureText(hint).width <= W - PAD * 2 || i === sizes.length - 1) break;
  }
  centerText(ctx, hint, y, W);
}

// ── process matrix (the layout from the source photo) ───────────────────────
// Ingredients down the left; merged action/process cells flow across the grid.
// Model in recipe.matrix: { colw:[..per column incl. ingredient col..],
//   banner:[full-width rows], cells:[{c:gridColIdx, r:[r0,r1], t:text}] }.
function buildMatrix(ctx, env, r, w) {
  var m = r.matrix, R = r.ingredients.length, cols = m.colw.length;
  // These were raw point sizes, so they bypassed the scaled FONT table and
  // rendered tiny on a 300dpi panel. Scale them like everything else.
  var Fi = uiSize(16, env), LHi = uiSize(20, env);
  var Fc = uiSize(14, env), LHc = uiSize(16, env);
  var Fb = uiSize(17, env), bH = uiSize(30, env), pad = uiSize(6, env);

  // scale column weights to available width
  var sum = 0, i;
  for (i = 0; i < cols; i++) sum += m.colw[i];
  var colX = [0], colW = [];
  for (i = 0; i < cols; i++) colW[i] = Math.round(m.colw[i] * w / sum);
  var acc = 0;
  for (i = 0; i < cols; i++) { colX[i] = acc; acc += colW[i]; }
  colX[cols] = w; colW[cols - 1] = w - colX[cols - 1];

  // ingredient wrap + per-row heights
  ctx.setFont(Fi);
  var ingLines = [], rowH = [], totalRows = 0;
  for (i = 0; i < R; i++) {
    var it = r.ingredients[i];
    var lines = wrapText(ctx, (it.amt ? it.amt + ' ' : '') + it.item, colW[0] - 8);
    ingLines.push(lines);
    var h = Math.max(46, lines.length * LHi + 2 * pad);
    rowH.push(h); totalRows += h;
  }
  var bannerN = (m.banner || []).length;
  var height = bannerN * bH + totalRows;

  function cellsFor(c) {
    if (c === 0) {
      var a = [];
      for (var j = 0; j < R; j++) a.push({ r0: j, r1: j, ing: j });
      return a;
    }
    var list = (m.cells || []).filter(function (x) { return x.c === c; })
      .map(function (x) { return { r0: x.r[0], r1: x.r[1], t: x.t }; });
    list.sort(function (a, b) { return a.r0 - b.r0; });
    var full = [], next = 0;
    for (var k = 0; k < list.length; k++) {
      if (list[k].r0 > next) full.push({ r0: next, r1: list[k].r0 - 1, t: '' });
      full.push(list[k]); next = list[k].r1 + 1;
    }
    if (next < R) full.push({ r0: next, r1: R - 1, t: '' });
    return full;
  }

  function draw(x, y) {
    ctx.setColor('#000000'); ctx.setLineWidth(1);
    var by = y;
    for (var b = 0; b < bannerN; b++) {
      ctx.setFont(Fb);
      var t = m.banner[b], tw = ctx.measureText(t).width;
      ctx.fillText(t, x + (w - tw) / 2, by + (bH - Fb) / 2);
      ctx.fillRect(x, by + bH, w, 1);
      by += bH;
    }
    var gridTop = by, rowY = [gridTop];
    for (var i2 = 0; i2 < R; i2++) rowY.push(rowY[i2] + rowH[i2]);
    var gridBottom = rowY[R];
    // outer border
    ctx.fillRect(x, y, w, 1);
    ctx.fillRect(x, gridBottom, w, 1);
    ctx.fillRect(x, y, 1, gridBottom - y);
    ctx.fillRect(x + w - 1, y, 1, gridBottom - y);
    // vertical separators (grid area only — banner rows are full width)
    for (var c = 1; c < cols; c++) ctx.fillRect(x + colX[c], gridTop, 1, gridBottom - gridTop);
    // cells per column
    for (var cc = 0; cc < cols; cc++) {
      var cellList = cellsFor(cc), cx = x + colX[cc], cw = colW[cc];
      for (var k = 0; k < cellList.length; k++) {
        var cell = cellList[k];
        var ct = rowY[cell.r0], cb = rowY[cell.r1 + 1], chh = cb - ct;
        if (cell.r1 < R - 1) ctx.fillRect(cx, cb, cw, 1);   // cell bottom border
        if (cc === 0) {
          ctx.setFont(Fi);
          var ln = ingLines[cell.ing], ty = ct + (chh - ln.length * LHi) / 2;
          for (var li = 0; li < ln.length; li++) ctx.fillText(ln[li], cx + 5, ty + li * LHi);
        } else if (cell.t) {
          ctx.setFont(Fc);
          var ln2 = wrapText(ctx, cell.t, cw - 6), ty2 = ct + (chh - ln2.length * LHc) / 2;
          for (var lj = 0; lj < ln2.length; lj++) {
            var lw = ctx.measureText(ln2[lj]).width;
            ctx.fillText(ln2[lj], cx + (cw - lw) / 2, ty2 + lj * LHc);
          }
        }
      }
    }
  }
  return { height: height, draw: draw };
}

// ── detail: paged (page 1 = process matrix, following pages = method) ────────
// Bigger fonts than a scroll view allows, since each page holds less.
// Method step font / line height / number gutter, scaled per device.
function methodMetrics(env) {
  return { f: uiSize(20, env), lh: uiSize(26, env), gut: uiSize(34, env) };
}

function metaBlock(ctx, r, innerW) {
  var meta = [];
  if (r.servings) meta.push(r.servings);
  if (r.oven) meta.push('Oven ' + r.oven);
  if (!meta.length) return null;
  var txt = meta.join('  •  ');
  return { h: FONT.body + GAP * 2, draw: function (x, y) {
    ctx.setColor('#000000'); ctx.setFont(FONT.body);
    ctx.fillText(truncateText(ctx, txt, innerW), x, y);
  }};
}

function matrixPageBlocks(ctx, env, r, innerW) {
  var blocks = [];
  var mb = metaBlock(ctx, r, innerW);
  if (mb) blocks.push(mb);
  if (r.matrix && r.ingredients) {
    var mx = buildMatrix(ctx, env, r, innerW);
    blocks.push({ h: mx.height, draw: function (x, y) { mx.draw(x, y); } });
  } else {
    // Fallback ingredient list at body font.
    var ings = r.ingredients || [];
    for (var k = 0; k < ings.length; k++) {
      (function (it) {
        ctx.setFont(FONT.body);
        var label = (it.amt ? it.amt + '  ' : '') + it.item + (it.action ? '  — ' + it.action : '');
        var lines = wrapText(ctx, label, innerW - 16);
        blocks.push({ h: lines.length * (FONT.body + 6) + 4, draw: function (x, y) {
          ctx.setColor('#000000'); ctx.setFont(FONT.body);
          ctx.fillCircle(x + 3, y + FONT.body / 2, 2);
          for (var i = 0; i < lines.length; i++) ctx.fillText(lines[i], x + 16, y + i * (FONT.body + 6));
        }});
      })(ings[k]);
    }
  }
  return blocks;
}

function methodBlocks(ctx, env, r, innerW) {
  var blocks = [];
  // Round 4: a caps section label, no rule of its own under it.
  blocks.push({ h: FONT.label + GAP * 2, draw: function (x, y) {
    sectionLabel(ctx, env, 'Method', y, { x: x, w: innerW });
  }});
  var steps = r.steps || [];
  for (var s = 0; s < steps.length; s++) {
    (function (n, txt) {
      var MM = methodMetrics(env);
      ctx.setFont(MM.f);
      var lines = wrapText(ctx, txt, innerW - MM.gut);
      blocks.push({ h: lines.length * MM.lh + GAP + 4, draw: function (x, y) {
        ctx.setColor('#000000'); ctx.setFont(MM.f, 'bold');
        ctx.fillText(n + '.', x, y);
        ctx.setFont(MM.f);
        for (var i = 0; i < lines.length; i++) ctx.fillText(lines[i], x + MM.gut, y + i * MM.lh);
      }});
    })(s + 1, steps[s]);
  }
  if (r.source) {
    ctx.setFont(FONT.small);
    var sl = wrapText(ctx, 'Source: ' + r.source, innerW);
    blocks.push({ h: sl.length * (FONT.small + 3) + GAP, draw: function (x, y) {
      ctx.setColor('#000000'); ctx.setFont(FONT.small);
      for (var i = 0; i < sl.length; i++) ctx.fillText(sl[i], x, y + GAP + i * (FONT.small + 3));
    }});
  }
  return blocks;
}

// Greedy pack blocks into pages that each fit within maxH.
function packPages(blocks, maxH) {
  var pages = [], cur = [], h = 0;
  for (var i = 0; i < blocks.length; i++) {
    var bh = blocks[i].h;
    if (cur.length && h + bh > maxH) { pages.push(cur); cur = []; h = 0; }
    cur.push(blocks[i]); h += bh;
  }
  if (cur.length) pages.push(cur);
  return pages.length ? pages : [[]];
}

function renderDetail(ctx, env, recipes, slug) {
  slug = slug || env.state.slug;
  var r = null;
  for (var i = 0; i < recipes.length; i++) if (recipes[i].slug === slug) { r = recipes[i]; break; }
  if (!r && recipes.length) r = recipes[0];
  if (!r) { if (!isEmbedded(env)) { env.state.view = 'list'; renderList(ctx, env, recipes); } return; }

  var top = drawHeader(ctx, env, r.title || 'Recipe');
  var W = env.w, H = env.h, innerW = W - PAD * 2;
  var pagerH = uiCompactPagerHeight(env);
  var contentTop = top;
  var contentH = H - contentTop - pagerH - GAP;

  // Build pages: matrix (its own page) then paginated method.
  var pages = [ matrixPageBlocks(ctx, env, r, innerW) ];
  var mPages = packPages(methodBlocks(ctx, env, r, innerW), contentH);
  for (var p = 0; p < mPages.length; p++) pages.push(mPages[p]);
  var total = pages.length;

  // Page count depends on measured block layout, so publish it for onInput.
  var page = env.scratch('detPage') || 0;
  if (page < 0) page = 0; if (page > total - 1) page = total - 1;
  env.scratch('detPage', page);
  env.cache('detTotalPages', total);

  ctx.clip(0, contentTop, W, contentH);
  var y = contentTop, blks = pages[page];
  for (var j = 0; j < blks.length; j++) { blks[j].draw(PAD, y); y += blks[j].h; }
  ctx.unclip();

  drawPageIndicator(ctx, env, page, total, PAD, H - GAP - pagerH, innerW, pagerH);
}

// Top level is a retained tree (uiTreeMode): header + cards, the list as a
// ui.pageList. Embedded (the compact preview, or a slug's detail in
// modal_host) stays immediate: layout returns null there.
function layout(env) {
  return uiTreeMode(env) ? recipesTree(env) : null;
}

function render(ctx, env) {
  var recipes = loadRecipes(env);
  var pslug = env.params && env.params.slug;

  // Embedded (modal_host / inline): a slug shows the full matrix detail;
  // otherwise a compact preview of the most recent recipe.
  if (isEmbedded(env)) {
    ctx.clear('#FFFFFF');
    if (pslug) renderDetail(ctx, env, recipes, pslug);
    else renderEmbedded(ctx, env, recipes);
    return;
  }

  ctx.clear('#FFFFFF');
  if (!uiTreeMode(env)) uiPaintTree(ctx, env, recipesTree(env, recipes));
}

function recipesTree(env, recipes) {
  recipes = recipes || loadRecipes(env);
  var pslug = env.params && env.params.slug;
  // Opened full-screen with a slug param (e.g. navigate) -> jump to detail once.
  if (pslug && !env.scratch('paramApplied')) {
    env.state.view = 'detail'; env.state.slug = pslug; env.scratch('paramApplied', 1);
  }
  if (env.state.view === 'detail') {
    var r = findRecipe(recipes, env.state.slug);
    if (r) return detailTree(env, r);
    env.state.view = 'list';
  }
  return listTree(env, recipes);
}

function findRecipe(recipes, slug) {
  for (var i = 0; i < recipes.length; i++) if (recipes[i].slug === slug) return recipes[i];
  return recipes[0] || null;
}

function listTree(env, recipes) {
  var W = env.w, H = env.h;
  var top = uiHeaderHeight(env);
  var kids = [ui.header(env, 'Recipes')];

  if (!recipes.length) {
    var pty = hostSupports(env, 'pty');
    var t = env.input && env.input.touch;
    var pr = t && t.down ? t.downX + ',' + t.downY : null;   // lint-render-input: allow
    kids.push(ui.canvas({
      key: 'empty', x: 0, y: top, w: W, h: Math.max(1, H - top), origin: 'widget', zones: true,
      deps: [W, H, top, pty, listHint(env), pr], transition: _UI_CUT,
      draw: function (ctx) {
        ctx.setColor('#FFFFFF'); ctx.fillRect(0, top, W, H - top);   // opaque card
        ctx.setColor('#000000');
        drawEmptyState(ctx, env, top, {
          title: 'No recipes yet',
          body: 'Recipes are cards captured from a photo or a web page. Ask the agent in the Terminal to save one, or drop a .json file into the recipes folder.',
          action: pty ? { label: 'Open Terminal', id: 'empty_action' } : null,
          hint: listHint(env)
        });
      }
    }).enter({ opacity: 1, scale: 1 }));
    return ui.zstack({ key: 'recipes' }, kids);
  }

  var hintH = FONT.small + GAP * 2;
  var hintY = H - PAD - FONT.small;
  var rowH = uiTouchSize(env, 56, { min: 56, max: 96 });
  var ruleH = uiLine(env, 2);
  var listY = top;
  var listH = H - listY - hintH - uiPagerHeight(env);
  var bandTop = listY + listH;

  // The hint band below the list (the pager draws over it).
  kids.push(ui.canvas({
    key: 'hint', x: 0, y: bandTop, w: W, h: Math.max(1, H - bandTop), origin: 'widget', zones: true,
    deps: [W, H, bandTop, hintY, listHint(env)], transition: _UI_CUT,
    draw: function (ctx) {
      ctx.setColor('#FFFFFF'); ctx.fillRect(0, bandTop, W, H - bandTop);   // opaque card
      ctx.setColor('#000000');
      drawHint(ctx, env, W, hintY);
    }
  }).enter({ opacity: 1, scale: 1 }));

  // Painted (no layer engine): the indicator exactly as pageList drew it.
  var tree = uiTreeMode(env);
  if (!tree) {
    var perPage = Math.max(1, Math.floor(listH / rowH));
    var total = Math.max(1, Math.ceil(recipes.length / perPage));
    var page = Math.max(0, Math.min(total - 1, env.state.listScroll | 0));
    var ipr = env.input.pressed || null;  // lint-render-input: allow
    kids.push(ui.canvas({
      key: 'ind', x: 0, y: 0, w: W, h: H, origin: 'widget', zones: true,
      deps: [W, H, bandTop, page, total, ipr], transition: _UI_CUT,
      draw: function (ctx) {
        drawPageIndicator(ctx, env, page, total, PAD, bandTop, W - PAD * 2, uiPagerHeight(env));
      }
    }).enter({ opacity: 1, scale: 1 }));
  }

  // drawHeader already rules the top edge; rows only carry their own.
  kids.push(ui.pageList(env, {
    items: recipes,
    y: listY,
    h: listH,
    rowH: rowH,
    cols: 1,
    stateKey: 'listScroll',
    indicator: tree,
    version: [W, rowH, ruleH, recipes.map(function (r) {
      return [r.slug, r.title, r.servings, r.steps ? r.steps.length : null];
    })],
    renderItem: function (i, x, ry, w, ctx) {
      var r = recipes[i];
      var id = 'open:' + r.slug;
      var pressed = env.input.pressed === id;  // lint-render-input: allow
      if (pressed) { ctx.fillRect(x, ry, w, rowH - ruleH); ctx.setColor('#FFFFFF'); }

      // Title left, meta right, both on the one line the row height allows.
      // Round 4: the title is the row's key text; meta is a plain caption on
      // the right margin.
      ctx.setFont(FONT.small);
      var meta = [];
      if (r.servings) meta.push(r.servings);
      if (r.steps) meta.push(r.steps.length + ' steps');
      var metaTxt = meta.join('  •  ');
      var metaTW = metaTxt ? ctx.measureText(metaTxt).width : 0;
      var metaW = metaTxt ? metaTW + GAP * 2 : 0;
      if (metaTxt) {
        ctx.fillText(metaTxt, x + w - metaTW, midTextY(ctx, ry, rowH - ruleH));
      }

      ctx.setFont(FONT.body);
      ctx.fillText(truncateText(ctx, r.title || 'Recipe', w - metaW),
                   x, midTextY(ctx, ry, rowH - ruleH));

      if (pressed) ctx.setColor('#000000');
      ctx.fillRect(x, ry + rowH - ruleH, w, ruleH);
      env.hitZone(x, ry, w, rowH, id);
    }
  }));
  return ui.zstack({ key: 'recipes' }, kids);
}

// Detail as cards: header, the page's blocks, and the pager. Pagination is
// measured here (with the layout ctx) so the page count reaches onInput.
function detailTree(env, r) {
  var W = env.w, H = env.h, innerW = W - PAD * 2;
  var top = uiHeaderHeight(env);
  var pagerH = uiCompactPagerHeight(env);
  var contentTop = top;
  var contentH = H - contentTop - pagerH - GAP;

  var mc = env._ctx;
  mc.save();
  var total = detailPages(mc, env, r, innerW, contentH).length;
  mc.restore();

  var page = env.scratch('detPage') || 0;
  if (page < 0) page = 0; if (page > total - 1) page = total - 1;
  env.scratch('detPage', page);
  env.cache('detTotalPages', total);

  var tree = uiTreeMode(env);
  var pagerY = H - GAP - pagerH;
  var kids = [ui.header(env, r.title || 'Recipe')];
  kids.push(ui.canvas({
    key: 'detail', x: 0, y: 0, w: W, h: H, origin: 'widget', zones: true,
    deps: [W, H, contentTop, contentH, page, total, JSON.stringify(r),
           tree ? null : (env.input.pressed || null)],  // lint-render-input: allow
    transition: _UI_CUT,
    draw: function (ctx) {
      ctx.setColor('#FFFFFF'); ctx.fillRect(0, contentTop, W, H - contentTop);   // opaque below the header
      ctx.setColor('#000000');
      var pages = detailPages(ctx, env, r, innerW, contentH);
      ctx.clip(0, contentTop, W, contentH);
      var y = contentTop, blks = pages[page] || [];
      for (var j = 0; j < blks.length; j++) { blks[j].draw(PAD, y); y += blks[j].h; }
      ctx.unclip();
      if (!tree) drawPageIndicator(ctx, env, page, total, PAD, pagerY, innerW, pagerH);
    }
  }).enter({ opacity: 1, scale: 1 }));
  if (tree) kids.push(ui.pagerIndicator(env, { key: 'ind', page: page, count: total,
                                               x: PAD, y: pagerY, w: innerW, h: pagerH }));
  return ui.zstack({ key: 'recipe' }, kids);
}

// Build pages: matrix (its own page) then paginated method.
function detailPages(ctx, env, r, innerW, contentH) {
  var pages = [ matrixPageBlocks(ctx, env, r, innerW) ];
  var mPages = packPages(methodBlocks(ctx, env, r, innerW), contentH);
  for (var p = 0; p < mPages.length; p++) pages.push(mPages[p]);
  return pages;
}

// Input is handled here; render() is draw-only. Row ids carry the recipe slug,
// and the detail page count comes back through env.cache because only render
// can measure how the method blocks paginate.
function onInput(events, env) {
  return eachInputEvent(env, events, function(env) {
    var s = env.state;
    var hit = (env.input || {}).hit;

    if (s.view === 'detail') {
      if (backPressed(env)) { s.view = 'list'; return claimed(); }
      var total = env.cache('detTotalPages') || 1;
      var page = env.scratch('detPage') || 0;
      var before = page;
      var sw = (env.input || {}).swipe;
      if (sw && sw.active) { if (sw.dir === 'left') page++; else if (sw.dir === 'right') page--; }
      if (env.input.key === 'ArrowRight' || hit === '_page_next') page++;
      if (env.input.key === 'ArrowLeft' || hit === '_page_prev') page--;
      page = Math.max(0, Math.min(page, total - 1));
      env.scratch('detPage', page);
      return page !== before;
    }

    if (handleBack(env)) return true;
    if (hit === 'empty_action') { env.navigate('app.terminal@full()'); return true; }
    if (hit && hit.indexOf('open:') === 0) {
      s.slug = hit.slice(5);
      s.view = 'detail';
      env.scratch('detPage', 0);
      return true;
    }
    return pageListInput(env, { stateKey: 'listScroll' });
  });
}

module.exports = { init: init, layout: layout, render: render, onInput: onInput };
