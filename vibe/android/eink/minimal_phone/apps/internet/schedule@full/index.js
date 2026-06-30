// Schedule — parallel "tracks" timeline, data-driven.
// Reads JSON from the data dir: { title, subtitle, start, end,
//   tracks: [ { name, events: [ { label, start, end, star } ] } ] }
// Hours are 24h; past-midnight = 24..28 (e.g. 26 = 2am). Label lines split on '|'.
//
// Data file resolution (see docs/data-organization.md):
//   param `path`  -> explicit, e.g. summary/2026-06-30/brighton-beach/schedule.json
//   param `plan`  -> legacy bare filename
//   no param      -> summary/<today>/<sole place-combo>/schedule.json
//   fallback      -> flat schedule.json
// [Open map] derives its sibling map.json from this file's own directory.

var _plan = null;
var _planFile = null;
var _planMtime = 0;

// Local date key (YYYY-MM-DD) from the device clock; keys the day's query folder.
function dateKey(env) {
  var t = env.system && env.system.time;
  var d = (t instanceof Date) ? t : (typeof t === 'number' ? new Date(t) : new Date());
  var m = ('0' + (d.getMonth() + 1)).slice(-2);
  var day = ('0' + d.getDate()).slice(-2);
  return d.getFullYear() + '-' + m + '-' + day;
}

// The single sub-directory of `dir`, or null if there are zero or many (then the
// caller can't disambiguate without an explicit path).
function soleSubdir(env, dir) {
  var list = env.fs && env.fs.readDirStat && env.fs.readDirStat(dir);
  if (!list || !list.length) return null;
  var found = null;
  for (var i = 0; i < list.length; i++) {
    if (list[i].isDir) {
      if (found) return null;
      found = list[i].name;
    }
  }
  return found;
}

// Sibling file in the same query folder (map.json next to schedule.json).
function siblingPath(file, name) {
  var i = file.lastIndexOf('/');
  return i < 0 ? name : file.substring(0, i + 1) + name;
}

function planFile(env) {
  var p = env.params || {};
  if (p.path) return p.path;
  if (p.plan) return p.plan;
  var dir = 'summary/' + dateKey(env);
  var combo = soleSubdir(env, dir);
  if (combo) return dir + '/' + combo + '/schedule.json';
  return 'schedule.json';
}

function loadPlan(env) {
  var file = planFile(env);
  var raw = env.fs && env.fs.read(file);
  _planFile = file;
  if (!raw) { _plan = null; _planMtime = 0; return null; }
  try { _plan = JSON.parse(raw); } catch (e) { _plan = null; }
  var st = env.fs && env.fs.stat && env.fs.stat(file);
  _planMtime = (st && st.mtime) || 0;
  return _plan;
}

// Re-read the file when it changes on disk (mtime) so live edits to the
// plan show up without a widget hot-reload. Cheap: render is event-driven.
function freshPlan(env) {
  var file = planFile(env);
  if (_plan == null || file !== _planFile) return loadPlan(env);
  var st = env.fs && env.fs.stat && env.fs.stat(file);
  var mt = (st && st.mtime) || 0;
  if (mt !== _planMtime) return loadPlan(env);
  return _plan;
}

function fmtHour(h) {
  var ih = Math.floor(h);
  var frac = h - ih;
  var hh = (((ih % 24) + 24) % 24);
  var ap = hh < 12 ? 'a' : 'p';
  var d = hh % 12; if (d === 0) d = 12;
  var mm = frac >= 0.5 ? ':30' : '';
  return d + mm + ap;
}

module.exports = {
  init: function (env) {
    loadPlan(env);
  },

  destroy: function (env) {
    _plan = null;
  },

  render: function (ctx, env) {
    ctx.clear('#ffffff');
    if (handleBack(env)) return;

    var plan = freshPlan(env);
    var W = env.w, H = env.h;
    var embedded = isEmbedded(env);
    var title = (plan && plan.title) || 'Schedule';

    var y;
    if (embedded) {
      ctx.setColor('#000000');
      ctx.setFont(FONT.title);
      centerText(ctx, title, PAD, W);
      y = PAD + FONT.title + 6;
    } else {
      y = drawHeader(ctx, env, title);
    }

    if (!plan || !plan.tracks || !plan.tracks.length) {
      ctx.setColor('#000000');
      ctx.setFont(FONT.body);
      centerText(ctx, 'No schedule data', y + 40, W);
      return;
    }

    if (plan.subtitle) {
      ctx.setColor('#000000');
      ctx.setFont(FONT.small);
      centerText(ctx, plan.subtitle, y + 2, W);
      y += FONT.small + 8;
    }

    var start = plan.start != null ? plan.start : 19;
    var end = plan.end != null ? plan.end : 28;
    var tracks = plan.tracks;
    var n = tracks.length;

    var gutterW = 42;
    var trackGap = 6;
    var areaX = PAD + gutterW;
    var areaW = W - PAD - areaX;
    var trackW = (areaW - trackGap * (n - 1)) / n;

    // --- track headers (black bar, white text) ---
    var hdrY = y + 4;
    var hdrH = 26;
    ctx.setFont(FONT.small);
    for (var t = 0; t < n; t++) {
      var tx = areaX + t * (trackW + trackGap);
      ctx.setColor('#000000');
      ctx.fillRect(tx, hdrY, trackW, hdrH);
      ctx.setColor('#ffffff');
      var nm = truncateText(ctx, tracks[t].name, trackW - 8);
      var m = ctx.measureText(nm);
      ctx.fillText(nm, tx + (trackW - m.width) / 2, hdrY + (hdrH - FONT.small) / 2);
    }

    // footer button (non-embedded only)
    var footerH = embedded ? 8 : 48;
    var topY = hdrY + hdrH + 8;
    var bottomY = H - footerH - 4;
    var span = end - start;
    var pxH = (bottomY - topY) / span;

    // --- hour grid + labels ---
    ctx.setFont(FONT.small);
    for (var h = Math.ceil(start); h <= end; h++) {
      var gy = topY + (h - start) * pxH;
      ctx.setColor('#cccccc');
      ctx.setLineWidth(1);
      ctx.drawLine(areaX, gy, areaX + areaW, gy);
      ctx.setColor('#000000');
      ctx.fillText(fmtHour(h), PAD, gy - FONT.small / 2);
    }

    // --- event blocks ---
    for (var ti = 0; ti < n; ti++) {
      var trk = tracks[ti];
      var bx = areaX + ti * (trackW + trackGap);
      var evs = trk.events || [];
      for (var ei = 0; ei < evs.length; ei++) {
        var ev = evs[ei];
        var y0 = topY + (ev.start - start) * pxH;
        var y1 = topY + (ev.end - start) * pxH;
        var bh = y1 - y0;
        if (bh < 4) continue;

        // block: white fill, black border
        ctx.setColor('#ffffff');
        ctx.fillRect(bx + 2, y0 + 1, trackW - 4, bh - 2);
        ctx.setColor('#000000');
        ctx.setLineWidth(RULE);
        ctx.strokeRect(bx + 2, y0 + 1, trackW - 4, bh - 2);

        // star = solid black left bar
        var inset = 8;
        if (ev.star) {
          ctx.fillRect(bx + 2, y0 + 1, 6, bh - 2);
          inset = 13;
        }

        var innerX = bx + inset;
        var innerW = trackW - inset - 6;
        var parts = (ev.label || '').split('|');
        ctx.setColor('#000000');
        ctx.setFont(FONT.small);
        var ty = y0 + 7;
        for (var p = 0; p < parts.length; p++) {
          if (ty + FONT.small > y1 - 20 && p > 0) break;
          ctx.fillText(truncateText(ctx, parts[p], innerW), innerX, ty);
          ty += FONT.small + 2;
        }
        // time range pinned to block bottom
        if (bh > 50) {
          ctx.fillText(fmtHour(ev.start) + '-' + fmtHour(ev.end),
            innerX, y1 - FONT.small - 6);
        }
      }
    }

    // --- footer: open map ---
    if (!embedded) {
      var bw = 160, bh2 = 38;
      var bx2 = (W - bw) / 2, by2 = H - footerH + 4;
      drawButton(ctx, env, 'Open map', bx2, by2, bw, bh2, 'open_map', { filled: true });
      if (env.input.hit === 'open_map') {
        var mapPath = (env.params && env.params.mapPath) || siblingPath(planFile(env), 'map.json');
        env.navigate('app.map@full()', { path: mapPath });
      }
    }
  }
};
