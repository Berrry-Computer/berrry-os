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
        // bullet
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

function renderDetail(ctx, env, recipes) {
  var r = null;
  for (var i = 0; i < recipes.length; i++) if (recipes[i].slug === env.state.slug) { r = recipes[i]; break; }
  if (!r) { env.state.view = 'list'; renderList(ctx, env, recipes); return; }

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
  if (isEmbedded(env)) { renderEmbedded(ctx, env, recipes); return; }
  ctx.clear('#FFFFFF');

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
