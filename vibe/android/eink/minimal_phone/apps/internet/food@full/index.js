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

  for (var d = 0; d < dates.length; d++) {
    var base = joinPath('summary', dates[d]);
    var slugs = readDir(env, base).sort();
    for (var s = 0; s < slugs.length; s++) {
      var rel = base + '/' + slugs[s] + '/food.json';
      if (hasFile(env, rel)) return rel;
    }
  }
  return null;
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
  if (!file) { _food = null; _foodMtime = 0; return null; }
  var raw = env.fs && env.fs.read && env.fs.read(file);
  if (!raw) { _food = null; _foodMtime = 0; return null; }
  try { _food = JSON.parse(raw); } catch (e) { _food = null; }
  var st = env.fs && env.fs.stat && env.fs.stat(file);
  _foodMtime = (st && st.mtime) || 0;
  return _food;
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

function drawFoodRow(ctx, env, it, idx, x, y, w, h) {
  var id = 'food_' + idx;
  env.hitZone(x, y, w, h, id);
  if (env.input.hit === id && _foodFile) {
    env.navigate('app.map@full()', { path: siblingPath(_foodFile, 'map.json') });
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

  var line3 = it.open_hint || it.hours || (it.verified ? 'verified' : 'unverified hours');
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
    var y = drawHeader(ctx, env, (food && food.title) || 'Food', subtitle ? { subtitle: subtitle } : null);

    var W = env.w, H = env.h;
    var items = (food && food.items) || [];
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
    var listBottom = mapY - GAP;
    var rowH = 84;
    var gap = 8;
    var maxRows = Math.max(1, Math.floor((listBottom - y) / (rowH + gap)));
    var count = Math.min(items.length, maxRows);

    for (var i = 0; i < count; i++) {
      if (drawFoodRow(ctx, env, items[i], i, PAD, y + i * (rowH + gap), W - PAD * 2, rowH)) return;
    }

    ctx.setColor('#000000');
    drawButton(ctx, env, 'Open map', (W - btnW) / 2, mapY, btnW, btnH, 'open_map', { filled: true });
    if (env.input.hit === 'open_map' && _foodFile) {
      env.navigate('app.map@full()', { path: siblingPath(_foodFile, 'map.json') });
    }
  }
};
