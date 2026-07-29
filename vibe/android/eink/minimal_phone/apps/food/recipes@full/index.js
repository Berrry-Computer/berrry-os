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
  ctx.setFont(FONT.title);
  var tl = wrapText(ctx, r.title || 'Recipe', W - PAD * 2);
  for (var i = 0; i < tl.length; i++) { ctx.fillText(tl[i], PAD, y); y += FONT.title + 2; }
  y += 2;
  ctx.setFont(FONT.small);
  var meta = [];
  if (r.servings) meta.push(r.servings);
  if (r.oven) meta.push(r.oven);
  if (meta.length) { ctx.fillText(meta.join('  •  '), PAD, y); y += FONT.small + GAP; }

  ctx.fillRect(PAD, y, W - PAD * 2, RULE); y += RULE + GAP;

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
function renderList(ctx, env, recipes) {
  var y = drawHeader(ctx, env, 'Recipes');
  var W = env.w, H = env.h;
  if (!recipes.length) {
    ctx.setColor('#000000'); ctx.setFont(FONT.body);
    ctx.fillText('No recipes in vibe/data/recipes/', PAD, y + GAP);
    return;
  }
  var rowH = 92;
  scrollList(ctx, env, {
    items: recipes,
    y: y,
    h: H - y - PAD,
    rowH: rowH,
    stateKey: 'listScroll',
    renderItem: function (i, x, ry, w) {
      var r = recipes[i];
      ctx.setColor('#000000');
      ctx.setFont(FONT.title);
      ctx.fillText(truncateText(ctx, r.title || 'Recipe', w - PAD), x, ry + 8);
      ctx.setFont(FONT.small);
      var meta = [];
      if (r.servings) meta.push(r.servings);
      if (r.steps) meta.push(r.steps.length + ' steps');
      ctx.fillText(truncateText(ctx, meta.join('  •  '), w - PAD), x, ry + 8 + FONT.title + 6);
      ctx.setLineWidth(RULE);
      ctx.fillRect(x, ry + rowH - RULE, w, RULE);
      env.hitZone(x, ry, w, rowH - 4, 'open:' + r.slug);
    }
  });
  var hit = env.input.hit;
  if (hit && hit.indexOf('open:') === 0) {
    env.state.slug = hit.slice(5);
    env.state.view = 'detail';
    env.state.scrollY = 0;
    env.scratch('detScroll', 0);
  }
}

// ── process matrix (the layout from the source photo) ───────────────────────
// Ingredients down the left; merged action/process cells flow across the grid.
// Model in recipe.matrix: { colw:[..per column incl. ingredient col..],
//   banner:[full-width rows], cells:[{c:gridColIdx, r:[r0,r1], t:text}] }.
function buildMatrix(ctx, r, w) {
  var m = r.matrix, R = r.ingredients.length, cols = m.colw.length;
  var Fi = 13, LHi = 15, Fc = 12, LHc = 14, Fb = 14, bH = 22, pad = 4;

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
    var h = Math.max(30, lines.length * LHi + 2 * pad);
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

// ── detail card (scrollable) ────────────────────────────────────────────────
function detailBlocks(ctx, env, r, W) {
  // Build a flat list of {kind, ...} render blocks with measured heights.
  var innerW = W - PAD * 2;
  var blocks = [];
  ctx.setFont(FONT.title);
  var tl = wrapText(ctx, r.title || 'Recipe', innerW);
  blocks.push({ h: tl.length * (FONT.title + 3) + 4, draw: function (x, y) {
    ctx.setColor('#000000'); ctx.setFont(FONT.title);
    for (var i = 0; i < tl.length; i++) { ctx.fillText(tl[i], x, y + i * (FONT.title + 3)); }
  }});

  var meta = [];
  if (r.servings) meta.push(r.servings);
  if (r.oven) meta.push('Oven ' + r.oven);
  if (meta.length) blocks.push({ h: FONT.small + GAP, draw: function (x, y) {
    ctx.setColor('#000000'); ctx.setFont(FONT.small);
    ctx.fillText(truncateText(ctx, meta.join('  •  '), innerW), x, y);
  }});

  blocks.push(ruleBlock(innerW));

  if (r.matrix && r.ingredients) {
    // The process-matrix layout from the source photo.
    var mx = buildMatrix(ctx, r, innerW);
    blocks.push({ h: mx.height + GAP, draw: function (x, y) { mx.draw(x, y); } });
  } else {
    blocks.push(headingBlock('Ingredients'));
    var ings = r.ingredients || [];
    for (var k = 0; k < ings.length; k++) {
      (function (it) {
        ctx.setFont(FONT.body);
        var label = (it.amt ? it.amt + '  ' : '') + it.item;
        var lines = wrapText(ctx, label, innerW - 14);
        var tag = it.action;
        blocks.push({ h: lines.length * (FONT.body + 4) + 4, draw: function (x, y) {
          ctx.setColor('#000000'); ctx.setFont(FONT.body);
          ctx.fillCircle(x + 3, y + FONT.body / 2, 2);
          for (var i = 0; i < lines.length; i++) ctx.fillText(lines[i], x + 14, y + i * (FONT.body + 4));
          if (tag) {
            ctx.setFont(FONT.small);
            var tw = ctx.measureText(tag).width;
            ctx.fillText(tag, x + innerW - tw, y + 2);
          }
        }});
      })(ings[k]);
    }
  }

  blocks.push(ruleBlock(innerW));
  blocks.push(headingBlock('Method'));

  var steps = r.steps || [];
  for (var s = 0; s < steps.length; s++) {
    (function (n, txt) {
      ctx.setFont(FONT.body);
      var lines = wrapText(ctx, txt, innerW - 30);
      blocks.push({ h: lines.length * (FONT.body + 5) + 8, draw: function (x, y) {
        ctx.setColor('#000000'); ctx.setFont(FONT.body);
        ctx.fillText(n + '.', x, y);
        for (var i = 0; i < lines.length; i++) ctx.fillText(lines[i], x + 30, y + i * (FONT.body + 5));
      }});
    })(s + 1, steps[s]);
  }

  if (r.source) {
    blocks.push({ h: GAP, draw: function () {} });
    ctx.setFont(FONT.small);
    var sl = wrapText(ctx, 'Source: ' + r.source, innerW);
    blocks.push({ h: sl.length * (FONT.small + 3) + 4, draw: function (x, y) {
      ctx.setColor('#000000'); ctx.setFont(FONT.small);
      for (var i = 0; i < sl.length; i++) ctx.fillText(sl[i], x, y + i * (FONT.small + 3));
    }});
  }
  return blocks;

  function ruleBlock(w) {
    return { h: RULE + GAP * 2, draw: function (x, y) {
      ctx.setColor('#000000'); ctx.setLineWidth(RULE);
      ctx.fillRect(x, y + GAP, w, RULE);
    }};
  }
  function headingBlock(t) {
    return { h: FONT.body + GAP, draw: function (x, y) {
      ctx.setColor('#000000'); ctx.setFont(FONT.body);
      ctx.fillText(t.toUpperCase(), x, y);
    }};
  }
}

function renderDetail(ctx, env, recipes, slug) {
  slug = slug || env.state.slug;
  var r = null;
  for (var i = 0; i < recipes.length; i++) if (recipes[i].slug === slug) { r = recipes[i]; break; }
  if (!r && recipes.length) r = recipes[0];
  if (!r) { if (!isEmbedded(env)) { env.state.view = 'list'; renderList(ctx, env, recipes); } return; }

  var top = drawHeader(ctx, env, r.title || 'Recipe');
  var W = env.w, H = env.h;
  var viewH = H - top - PAD;
  var blocks = detailBlocks(ctx, env, r, W);
  var total = 0;
  for (var b = 0; b < blocks.length; b++) total += blocks[b].h;

  // scroll input
  var sc = env.scratch('detScroll') || 0;
  var sw = env.input.swipe;
  if (sw && sw.active) { if (sw.dir === 'up') sc += 120; else if (sw.dir === 'down') sc -= 120; }
  var dr = env.input.drag;
  if (dr && dr.active) { sc -= (dr.y - (env.scratch('dragPrev') || dr.y)); }
  env.scratch('dragPrev', dr && dr.active ? dr.y : 0);
  if (env.input.key === 'ArrowDown') sc += 60;
  if (env.input.key === 'ArrowUp') sc -= 60;
  var maxSc = Math.max(0, total - viewH);
  if (sc < 0) sc = 0; if (sc > maxSc) sc = maxSc;
  env.scratch('detScroll', sc);

  ctx.clip(0, top, W, viewH);
  var y = top - sc;
  for (var j = 0; j < blocks.length; j++) {
    var blk = blocks[j];
    if (y + blk.h >= top && y <= top + viewH) blk.draw(PAD, y);
    y += blk.h;
  }
  ctx.unclip();

  // scrollbar
  if (maxSc > 0) {
    var trackH = viewH, thumbH = Math.max(24, trackH * viewH / total);
    var thumbY = top + (trackH - thumbH) * (sc / maxSc);
    ctx.setColor('#000000');
    ctx.fillRect(W - 4, thumbY, 3, thumbH);
  }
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
  // Opened full-screen with a slug param (e.g. navigate) -> jump to detail once.
  if (pslug && !env.scratch('paramApplied')) {
    env.state.view = 'detail'; env.state.slug = pslug; env.scratch('paramApplied', 1);
  }

  // Back from detail -> list (before header consumes it in list view)
  if (env.state.view === 'detail') {
    if (backPressed(env)) { env.state.view = 'list'; return; }
    renderDetail(ctx, env, recipes);
  } else {
    if (handleBack(env)) return;
    renderList(ctx, env, recipes);
  }
}

module.exports = { init: init, render: render };
