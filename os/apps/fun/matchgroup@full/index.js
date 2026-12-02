// app.matchgroup@full — live Group D table (Paraguay's group at WC 2026).
// Pulls standings from ESPN's keyless summary feed for the PAR-TUR fixture.
// Top 2 advance: a heavy rule splits the qualify zone from the rest.
// E-ink: black/white only, fat rows.

var FEED = 'https://site.api.espn.com/apis/site/v2/sports/soccer/fifa.world/summary?event=760443';
var POLL_MS = 60000;
var AB = { 'United States': 'USA', 'Australia': 'AUS', 'Paraguay': 'PAR', 'Türkiye': 'TUR', 'Turkiye': 'TUR' };

module.exports = {
  init: function (env) { env.cache('groupDue', 0); },

  // Retained tree (uiTreeMode): header card + the table as one card. The
  // poll runs in groupTree, once per frame on either path.
  layout: function (env) { return uiTreeMode(env) ? groupTree(env) : null; },

  render: function (ctx, env) {
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, groupTree(env));
  },

  // Input lives here; render() is draw-only.
  onInput: function (events, env) {
    return eachInputEvent(env, events, function (env) {
      return handleBack(env);
    });
  },

  destroy: function (env) { env.cancelTimers(); },
};

function groupTree(env) {
  var W = env.w, H = env.h, now = env.system.time;
  var top = uiHeaderHeight(env);

  // ── poll ──
  var due = env.cache('groupDue') || 0;
  if (now >= due) { env.cache('groupDue', now + POLL_MS); fetchGroup(env); }
  env.timer(!layersAnimate(env) ? 10000 : 2000);
  var gd = env.cache('group');
  var rows = (gd && gd.ok) ? gd.rows : null;

  return ui.zstack({ key: 'group' }, [ui.header(env, 'Group D'), ui.canvas({
    key: 'table', x: 0, y: top, w: W, h: H - top, origin: 'widget', zones: true,
    deps: [W, H, top, JSON.stringify(gd || null)], transition: _UI_CUT,
    draw: function (ctx) {
      ctx.setColor('#FFFFFF'); ctx.fillRect(0, top, W, H - top);   // opaque card
      ctx.setColor('#000000');
      var y = top;
      // column right-edges (numeric cols), team flexes on the left
      var rPad = W - PAD, colW = uiPx(env, 44);
      var cols = [
        { k: 'pts', x: rPad,            h: 'Pts' },
        { k: 'gd',  x: rPad - colW,     h: 'GD' },
        { k: 'l',   x: rPad - colW * 2, h: 'L' },
        { k: 'd',   x: rPad - colW * 3, h: 'D' },
        { k: 'w',   x: rPad - colW * 4, h: 'W' },
        { k: 'gp',  x: rPad - colW * 5, h: 'P' },
      ];
      var xRank = PAD + uiPx(env, 8), xTeam = PAD + uiPx(env, 36);

      // ── column header (round 4: plain small captions, no caps) ──
      // drawHeader's rule is the only rule above the table; the column caption
      // row is followed by a light row rule like every other row.
      ctx.setFont(FONT.small);
      ctx.fillText('Team', xTeam, y);
      for (var c = 0; c < cols.length; c++) rightAt(ctx, cols[c].h, cols[c].x, y);
      y += textHeight(ctx) + GAP;
      ctx.fillRect(PAD, y, W - PAD * 2, uiLine(env, 2));
      y += uiLine(env, 2);

      if (!rows) {
        ctx.setFont(FONT.body);
        centerW(ctx, gd ? 'No data' : 'Loading group…', y + GAP * 5, W);
        return;
      }

      // ── rows ──
      // Rows keep a natural height (a touch-target-plus); a tall screen leaves
      // the air below the legend instead of stretching four rows.
      var n = rows.length;
      var rowH = Math.max(uiPx(env, 64), Math.min(uiPx(env, 88), Math.floor((H - y - uiPx(env, 56)) / n)));
      for (var i = 0; i < n; i++) {
        var r = rows[i], ry = y + i * rowH, mid = ry + rowH / 2;
        // qualify-zone marker: solid square-cornered bar on the top 2
        if (i < 2) ctx.fillRect(PAD, ry + GAP, uiPx(env, 4), rowH - GAP * 2);
        ctx.setFont(FONT.body);
        textMid(ctx, String(i + 1), xRank, mid);
        // Code + name when it fits, else the name alone, else the code (a
        // dense phone's scaled columns leave less room than 600px did).
        var teamW = cols[5].x - Math.floor(colW * 0.75) - xTeam;
        var cands = AB[r.name] ? [AB[r.name] + '  ' + r.name, r.name, AB[r.name]] : [r.name];
        var nm = cands[cands.length - 1];
        for (var ci = 0; ci < cands.length; ci++) if (ctx.measureText(cands[ci]).width <= teamW) { nm = cands[ci]; break; }
        textMid(ctx, truncateText(ctx, nm, teamW), xTeam, mid);
        for (var c2 = 0; c2 < cols.length; c2++) {
          // Points are the row's key number: bold.
          if (cols[c2].k === 'pts') ctx.setFont(FONT.body, 'bold'); else ctx.setFont(FONT.small);
          rightMid(ctx, String(r[cols[c2].k]), cols[c2].x, mid);
        }
        // separator: heavy after row 2 (qualify line), thin elsewhere
        if (i < n - 1) {
          var ly = ry + rowH;
          ctx.fillRect(PAD, ly - (i === 1 ? RULE - 1 : 0), W - PAD * 2, i === 1 ? RULE : 1);
        }
      }

      // ── legend ──
      ctx.setFont(FONT.small);
      var ly2 = y + n * rowH + GAP * 2, lh = textHeight(ctx), sw = uiPx(env, 4);
      ctx.fillRect(PAD, ly2, sw, lh);
      ctx.fillText('Top 2 advance to Round of 32', PAD + sw + GAP, ly2);
      if (gd.md) rightText(ctx, 'After MD' + gd.md, ly2, W - PAD * 2 + PAD);
    }
  }).enter({ opacity: 1, scale: 1 })]);
}

function fetchGroup(env) {
  env.http(FEED, function (resp) {
    var t = env.system.time;
    if (!resp || resp.error || !resp.json) { env.cache('group', { ok: false }); return; }
    var grp = (((resp.json.standings || {}).groups) || [])[0];
    var entries = grp && grp.standings && grp.standings.entries;
    if (!entries || !entries.length) { env.cache('group', { ok: false }); return; }
    function stat(e, name) {
      for (var i = 0; i < e.stats.length; i++) if (e.stats[i].name === name) return e.stats[i].displayValue;
      return '0';
    }
    var rows = entries.map(function (e) {
      return {
        name: e.team,
        gp: stat(e, 'gamesPlayed'),
        w: stat(e, 'wins'),
        d: stat(e, 'ties'),
        l: stat(e, 'losses'),
        gd: stat(e, 'pointDifferential'),
        pts: stat(e, 'points'),
      };
    });
    env.cache('group', { ok: true, rows: rows, md: rows[0] ? rows[0].gp : '', ts: t });
  });
}

function centerW(ctx, txt, y, w) { var m = ctx.measureText(txt); ctx.fillText(txt, Math.floor((w - m.width) / 2), Math.floor(y)); }
function rightAt(ctx, txt, xRight, y) { var m = ctx.measureText(txt); ctx.fillText(txt, Math.floor(xRight - m.width), Math.floor(y)); }
function textMid(ctx, txt, x, midY) { ctx.fillText(txt, x, Math.floor(midY - textHeight(ctx) / 2)); }
function rightMid(ctx, txt, xRight, midY) { var m = ctx.measureText(txt); ctx.fillText(txt, Math.floor(xRight - m.width), Math.floor(midY - textHeight(ctx) / 2)); }
