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
  if (it.open_now === true) return 'open';
  if (it.open_now === false) return 'closed?';
  return it.open_hint ? 'hours?' : 'check';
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
  if (env.input.hit === id && _foodFile) {
    openMap(env);
    return true;
  }

  ctx.setColor('#000000');
  ctx.setLineWidth(it.star ? 3 : 1);
  ctx.strokeRect(x, y, w, h);
  ctx.setLineWidth(1);
  if (it.star) ctx.fillRect(x, y, 6, h);

  var pad = 12;
  var tx = x + pad + (it.star ? 8 : 0);
  var rw = w - (tx - x) - pad;
  var badgeW = 74;
  var nameW = rw - badgeW - 8;

  ctx.setFont(FONT.body);
  ctx.setColor('#000000');
  ctx.fillText(truncateText(ctx, it.name || 'Food', nameW), tx, y + 8);

  var st = statusText(it);
  ctx.setFont(FONT.small);
  var bw = Math.min(badgeW, Math.max(52, ctx.measureText(st).width + 14));
  var bx = x + w - pad - bw;
  var by = y + 8;
  if (it.open_now === true) {
    ctx.fillRect(bx, by, bw, 22);
    ctx.setColor('#ffffff');
    ctx.fillText(st, bx + Math.floor((bw - ctx.measureText(st).width) / 2), by + 3);
    ctx.setColor('#000000');
  } else {
    ctx.strokeRect(bx, by, bw, 22);
    ctx.fillText(st, bx + Math.floor((bw - ctx.measureText(st).width) / 2), by + 3);
  }

  var line2 = [it.kind, it.walk, it.addr].filter(Boolean).join(' · ');
  ctx.fillText(truncateText(ctx, line2, rw), tx, y + 38);

  var picks = menuPicks(it);
  var line3 = picks ? ('Meal ideas: ' + picks.slice(0, 3).join(', ')) :
    ('Hours: ' + (it.open_hint || it.hours || (it.verified ? 'verified' : 'unverified')));
  ctx.fillText(truncateText(ctx, line3, rw), tx, y + 60);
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

  render: function(ctx, env) {
    ctx.clear('#ffffff');
    if (handleBack(env)) return;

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
        return;
      }
    }
    var y = drawHeader(ctx, env, (food && food.title) || 'Food', subtitle ? { subtitle: subtitle } : null);

    var W = env.w, H = env.h;
    var items = visibleItems((food && food.items) || []);
    if (!items.length) {
      ctx.setColor('#000000');
      ctx.setFont(FONT.body);
      centerText(ctx, 'No food data', y + 60, W);
      ctx.setFont(FONT.small);
      centerText(ctx, 'Run food-nearby.mjs --write', y + 92, W);
      return;
    }

    var fpad = uiFooterBottomPad(env);
    var btnH = 42;
    var btnW = 150;
    var mapY = H - fpad - btnH;
    var rowH = 84;
    var gap = 8;

    // Rows that fit without a pager vs. with a pager row reserved above the map button.
    var pagerH = uiCompactPagerHeight(env);
    var fitNoPager = Math.max(1, Math.floor((mapY - GAP - y) / (rowH + gap)));
    var multiPage = items.length > fitNoPager;
    var listBottom = multiPage ? (mapY - GAP - pagerH - GAP) : (mapY - GAP);
    var rowsPerPage = Math.max(1, Math.floor((listBottom - y) / (rowH + gap)));
    var totalPages = Math.max(1, Math.ceil(items.length / rowsPerPage));

    // Page state + input (swipe, arrow keys, indicator taps).
    var s = env.state;
    if (s.page == null) s.page = 0;
    var sw = env.input.swipe;
    if (sw && sw.active) {
      if (sw.dir === 'left') s.page++;
      else if (sw.dir === 'right') s.page--;
    }
    var pk = env.input.key;
    if (pk === 'ArrowRight' || pk === 'ArrowDown') s.page++;
    else if (pk === 'ArrowLeft' || pk === 'ArrowUp') s.page--;
    if (env.input.hit === '_page_next') s.page++;
    else if (env.input.hit === '_page_prev') s.page--;
    if (s.page < 0) s.page = 0;
    if (s.page >= totalPages) s.page = totalPages - 1;
    var page = s.page;

    var start = page * rowsPerPage;
    var end = Math.min(start + rowsPerPage, items.length);
    for (var i = start; i < end; i++) {
      var ry = y + (i - start) * (rowH + gap);
      if (drawFoodRow(ctx, env, items[i], i, PAD, ry, W - PAD * 2, rowH)) return;
    }

    ctx.setColor('#000000');
    if (totalPages > 1) {
      drawPageIndicator(ctx, env, page, totalPages, PAD, mapY - GAP - pagerH, W - PAD * 2, pagerH);
    }

    ctx.setColor('#000000');
    drawButton(ctx, env, 'Open map', (W - btnW) / 2, mapY, btnW, btnH, 'open_map', { filled: true });
    if (env.input.hit === 'open_map' && _foodFile) {
      openMap(env);
    }
  }
};
