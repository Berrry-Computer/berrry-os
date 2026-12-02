// Food — cached "eat near me" recommendations from scripts/food-nearby.mjs.
//
// Resolution:
//   param `path`        -> explicit food.json
//   param `date+slug`   -> summary/<date>/<slug>/food.json
//   no param            -> newest summary/*/*/food.json
// Map button opens sibling map.json.

var _food = null;
var _foodFile = null;
var _foodMtime = 0;
var _menu = null;
var _gen = 0;   // bumped on every (re)load (tree deps)

function dateKey(env) {
  var t = env.system && env.system.time;
  var d = (t instanceof Date) ? t : (typeof t === 'number' ? new Date(t) : new Date());
  var m = ('0' + (d.getMonth() + 1)).slice(-2);
  var day = ('0' + d.getDate()).slice(-2);
  return d.getFullYear() + '-' + m + '-' + day;
}

function joinPath(a, b) {
  return a ? (a + '/' + b) : b;
}

function siblingPath(file, name) {
  var i = file.lastIndexOf('/');
  return i < 0 ? name : file.substring(0, i + 1) + name;
}

function readDir(env, rel) {
  try { return (env.fs && env.fs.readDir && env.fs.readDir(rel)) || []; }
  catch (e) { return []; }
}

function hasFile(env, rel) {
  try {
    if (env.fs && env.fs.stat && env.fs.stat(rel)) return true;
  } catch (e) {}
  try { return !!(env.fs && env.fs.read && env.fs.read(rel)); }
  catch (e2) { return false; }
}

function newestFoodFile(env) {
  var dates = readDir(env, 'summary').filter(function(n) {
    return /^\d{4}-\d{2}-\d{2}$/.test(n);
  }).sort().reverse();

  // Prefer today when present, then newest cached day.
  var today = dateKey(env);
  for (var ti = 0; ti < dates.length; ti++) {
    if (dates[ti] === today) {
      dates.splice(ti, 1);
      dates.unshift(today);
      break;
    }
  }

  var best = null;
  var bestMtime = -1;
  for (var d = 0; d < dates.length; d++) {
    var base = joinPath('summary', dates[d]);
    var slugs = readDir(env, base).sort();
    for (var s = 0; s < slugs.length; s++) {
      var rel = base + '/' + slugs[s] + '/food.json';
      if (!hasFile(env, rel)) continue;
      var st = env.fs && env.fs.stat && env.fs.stat(rel);
      var mt = (st && st.mtime) || 0;
      if (!best || mt > bestMtime) {
        best = rel;
        bestMtime = mt;
      }
    }
    if (best && dates[d] === today) return best;
  }
  return best;
}

function foodFile(env) {
  var p = env.params || {};
  if (p.path) return p.path;
  if (p.date && p.slug) return 'summary/' + p.date + '/' + p.slug + '/food.json';
  if (p.slug) return 'summary/' + dateKey(env) + '/' + p.slug + '/food.json';
  return newestFoodFile(env);
}

function loadFood(env) {
  _gen++;
  var file = foodFile(env);
  _foodFile = file;
  _menu = null;
  if (!file) { _food = null; _foodMtime = 0; return null; }
  var raw = env.fs && env.fs.read && env.fs.read(file);
  if (!raw) { _food = null; _foodMtime = 0; return null; }
  try { _food = JSON.parse(raw); } catch (e) { _food = null; }
  loadMenu(env, file);
  var st = env.fs && env.fs.stat && env.fs.stat(file);
  _foodMtime = (st && st.mtime) || 0;
  return _food;
}

function normName(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/\([^)]*\)/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/^\s+|\s+$/g, '');
}

function loadMenu(env, foodPath) {
  _menu = {};
  if (!foodPath) return;
  try {
    var raw = env.fs && env.fs.read && env.fs.read(siblingPath(foodPath, 'menu.json'));
    if (!raw) return;
    var data = JSON.parse(raw);
    var items = (data && data.items) || [];
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      var key = normName(it.name);
      if (key && it.try && it.try.length) _menu[key] = it.try;
    }
  } catch (e) { _menu = {}; }
}

function freshFood(env) {
  var file = foodFile(env);
  if (!_food || file !== _foodFile) return loadFood(env);
  var st = env.fs && env.fs.stat && env.fs.stat(file);
  var mt = (st && st.mtime) || 0;
  if (mt !== _foodMtime) return loadFood(env);
  return _food;
}

function refreshStatus(env) {
  try {
    var s = env.fs && env.fs.read && env.fs.read('sources/_refresh/_food-running.json');
    if (!s) return null;
    var j = JSON.parse(s);
    if (!j || !j.running) return null;
    return { done: j.done || 0, total: j.total || 0 };
  } catch (e) { return null; }
}

function statusText(it) {
  if (it.open_now === true) return 'Open';
  if (it.open_now === false) return 'Closed?';
  return it.open_hint ? 'Hours?' : 'Check';
}

function menuPicks(it) {
  if (!_menu || !it) return null;
  var name = normName(it.name);
  if (_menu[name]) return _menu[name];
  for (var k in _menu) {
    if (!Object.prototype.hasOwnProperty.call(_menu, k)) continue;
    if ((name && k.indexOf(name) >= 0) || (k && name.indexOf(k) >= 0)) return _menu[k];
  }
  return null;
}

function mapParams() {
  var p = siblingPath(_foodFile || '', 'map.json');
  return { path: p, pins: p };
}

function openMap(env) {
  if (!_foodFile) return;
  env.navigate('app.map@full()', mapParams());
}

function isFillerChain(it) {
  var n = normName(it && it.name);
  return n === 'starbucks' || n === 'mcdonald s' || n === 'chipotle' || n === 'jamba';
}

function visibleItems(items) {
  var out = [];
  for (var i = 0; i < items.length; i++) {
    if (!isFillerChain(items[i])) out.push(items[i]);
  }
  return out;
}

function drawFoodRow(ctx, env, it, idx, x, y, w, h) {
  var id = 'food_' + idx;
  registerHitZone(env, x, y, w, h, id);

  ctx.setColor('#000000');
  // Round 4: a plain 2px edge on every card; a starred pick adds a solid
  // black bar down its left edge.
  ctx.setLineWidth(uiLine(env, 2));
  ctx.strokeRect(x, y, w, h);
  ctx.setLineWidth(1);
  var starW = uiPx(env, 6);
  if (it.star) ctx.fillRect(x, y, starW, h);

  var pad = uiSize(12, env, { min: 12, max: 22 });
  var tx = x + pad + (it.star ? starW : 0);
  var rw = w - (tx - x) - pad;
  var badgeW = Math.max(74, ctx.measureText('Closes 00:00').width);
  var nameW = rw - badgeW - 8;

  ctx.setFont(FONT.body, 'bold');
  ctx.setColor('#000000');
  ctx.fillText(truncateText(ctx, it.name || 'Food', nameW), tx, y + pad);

  // Badge box and the two detail lines were placed at fixed offsets sized for
  // an 84px row; once the row scales they no longer line up and the badge was
  // clipped by the row's top edge. Derive everything from the text metrics.
  var st = statusText(it);
  ctx.setFont(FONT.small);
  var smallH = ctx.measureText('Mg').height;
  var badgeH = smallH + GAP;
  var bw = Math.min(badgeW, Math.max(52, ctx.measureText(st).width + 14));
  var bx = x + w - pad - bw;
  var by = y + pad;
  var bty = by + Math.floor((badgeH - smallH) / 2);
  if (it.open_now === true) {
    ctx.fillRect(bx, by, bw, badgeH);
    ctx.setColor('#ffffff');
    ctx.fillText(st, bx + Math.floor((bw - ctx.measureText(st).width) / 2), bty);
    ctx.setColor('#000000');
  } else {
    ctx.setLineWidth(uiLine(env, 2));
    ctx.strokeRect(bx, by, bw, badgeH);
    ctx.setLineWidth(1);
    ctx.fillText(st, bx + Math.floor((bw - ctx.measureText(st).width) / 2), bty);
  }

  var lineY = y + pad + badgeH + GAP;
  var line2 = [it.kind, it.walk, it.addr].filter(Boolean).join(' · ');
  if (line2) {
    ctx.fillText(truncateText(ctx, line2, rw), tx, lineY);
    lineY += smallH + Math.floor(GAP / 2);
  }

  var picks = menuPicks(it);
  var line3 = picks ? ('Meal ideas: ' + picks.slice(0, 3).join(', ')) :
    ('Hours: ' + (it.open_hint || it.hours || (it.verified ? 'verified' : 'unverified')));
  ctx.fillText(truncateText(ctx, line3, rw), tx, lineY);
  return false;
}

module.exports = {
  name: 'app.food',

  init: function(env) {
    loadFood(env);
  },

  destroy: function() {
    _food = null;
    _foodFile = null;
    _menu = null;
  },

  // Input is handled here; render() is draw-only. Tapping any row opens the
  // map, and the page count comes back through env.cache because only render
  // knows how many rows fit.
  onInput: function(events, env) {
    return eachInputEvent(env, events, function(env) {
      if (handleBack(env)) return true;
      var hit = (env.input || {}).hit;
      if (hit === 'empty_action') { env.navigate('app.terminal@full()'); return true; }
      if (hit && hit.indexOf('food_') === 0 && _foodFile) { openMap(env); return true; }
      return pageListInput(env, { stateKey: 'page' });
    });
  },

  // Retained tree (uiTreeMode): header (subtitle carries refresh progress),
  // then the cards as a ui.pageList, or the empty state. Without a layer
  // engine (and embedded in modal_host) render() paints the same tree.
  layout: function(env) { return uiTreeMode(env) ? foodTree(env) : null; },

  render: function(ctx, env) {
    ctx.clear('#ffffff');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, foodTree(env));
  }
};

function foodTree(env) {
  var food = freshFood(env);
  var rs = refreshStatus(env);
  if (rs && env.timer) env.timer(2500);
  else if (env.cancelTimers) env.cancelTimers();

  var subtitle = food && food.subtitle;
  if (rs) subtitle = (subtitle ? subtitle + ' · ' : '') + 'updating ' + rs.done + '/' + rs.total;
  if (env.embedded && env.cacheShared) {
    env.cacheShared('_modalHdr', { title: (food && food.title) || 'Food', subtitle: subtitle || '', action: 'Map' });
    if (env.cacheShared('_modalActionFired')) {
      env.cacheShared('_modalActionFired', null);
      openMap(env);
      return null;
    }
  }
  var hopts = subtitle ? { subtitle: subtitle } : null;
  var hdr = ui.header(env, (food && food.title) || 'Food', hopts);
  var y = uiHeaderHeight(env, hopts);

  var W = env.w, H = env.h;
  var items = visibleItems((food && food.items) || []);
  if (!items.length) {
    // No summary on disk yet. Say where the data comes from (the agent
    // writes it) and offer the Terminal, instead of a bare "No food data".
    // A card from y 0 under the header: untranslated, white from y down.
    var pty = hostSupports(env, 'pty');
    return ui.zstack({ key: 'food' }, [hdr, ui.canvas({
      key: 'empty', x: 0, y: 0, w: W, h: H, origin: 'widget', zones: true,
      deps: [W, H, y, pty, (env.input || {}).pressed || null], transition: _UI_CUT,
      draw: function(ctx) {
        ctx.setColor('#ffffff');
        ctx.fillRect(0, Math.floor(y), W, H - Math.floor(y));
        ctx.setColor('#000000');
        drawEmptyState(ctx, env, y, {
          title: 'Nothing to eat yet',
          body: 'Food shows places to eat that the agent looked up for you. Ask in the Terminal, e.g. "where should I eat near here tonight?", and the list appears here with a map.',
          action: pty ? { label: 'Open Terminal', id: 'empty_action' } : null
        });
      }
    }).enter({ opacity: 1, scale: 1 })]);
  }

  var fpad = uiFooterBottomPad(env);
  var footTop = H - fpad;
  // A row holds the name, the status badge, and two small detail lines;
  // at the default 84px the last line landed on the bottom border. Size the
  // row from the metrics drawFoodRow() actually uses.
  var smallH = uiMeasureText(env, 'Mg', FONT.small).height;
  var rowPad = uiSize(12, env, { min: 12, max: 22 });
  var rowNeed = rowPad * 2 + (smallH + GAP) + GAP + smallH + Math.floor(GAP / 2) + smallH;
  var rowH = Math.max(uiTouchSize(env, 84, { min: 82, max: 148 }), rowNeed);
  var gap = GAP;

  // Rows that fit with no pager vs. with a pager row reserved at the bottom.
  // Tapping a row opens the map, so there's no separate map button.
  var pagerH = uiCompactPagerHeight(env);
  var fitNoPager = Math.max(1, Math.floor((footTop - y) / (rowH + gap)));
  var multiPage = items.length > fitNoPager;
  var listBottom = multiPage ? (footTop - pagerH - GAP) : footTop;

  // Paged as a ui.pageList: a row is a card plus the gap under it.
  return ui.zstack({ key: 'food' }, [hdr, ui.pageList(env, {
    items: items, y: y, h: listBottom - y, rowH: rowH + gap, stateKey: 'page',
    indicator: { x: PAD, y: footTop - pagerH, w: W - PAD * 2, h: pagerH },
    version: _gen,
    renderItem: function(i, x, ry, w, ctx) {
      ctx.setFont(FONT.small);   // drawFoodRow measures its badge before setting a font
      drawFoodRow(ctx, env, items[i], i, x, ry, w, rowH);
    }
  })]);
}
