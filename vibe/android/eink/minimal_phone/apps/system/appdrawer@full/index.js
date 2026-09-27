// app.appdrawer@full - launch other installed Android apps.
//
// Berry claims the HOME/launcher role (manifest) for OOM priority, but had no
// way to open the user's other apps. This is that missing piece: a paged text
// list of every launchable app (LauncherApps enumeration via lib/_android.js),
// tap to open. Text-first on purpose - app icons are Drawable bitmaps, painful
// to rasterize over JNI and noisy on e-ink; a label list reads better here.
//
// requires:['androidJni'] - no LauncherApps on the Kindle host.

var android = require('./_android.js');

// Module vars, not env.state: listApps' results arrive inside jni callbacks
// where env.state/env.cache silently no-op. Singleton widget, so one set.
var _apps = null;     // [{label, pkg}]
var _loading = false;
var _error = null;
var _polling = false;

function startScan(env) {
  if (_loading || !hasJni(env)) return;
  _loading = true;
  _error = null;
  android.listApps(env, function(err, apps) {
    _loading = false;
    if (err) { _error = String(err); _apps = _apps || []; return; }
    _apps = apps || [];
  });
}

module.exports = {
  name: 'app.appdrawer',

  init: function (env) {
    initState(env, { page: 0 });
    // Rescan each open so the list stays current (fast; results cached in
    // module vars). A 500ms poll drives the repaint until data lands, since
    // the jni callback can't safely schedule its own timer.
    _apps = null;
    startScan(env);
    if (hasJni(env)) { env.timer(500); _polling = true; }
  },

  onInput: function (events, env) {
    if (!hasJni(env)) return false;
    return eachInputEvent(env, events, function (env) {
      if (handleBack(env)) return true;
      var hit = env.input.hit;
      if (hit && hit.indexOf('app:') === 0 && _apps) {
        var a = _apps[parseInt(hit.slice(4), 10)];
        if (a && a.pkg) android.launchApp(env, a.pkg);
        return true;
      }
      // Paging: managed pageList, so turn the page here. totalPages comes from
      // the meta pageList publishes during render (read via env.cache).
      var r = pageListInput(env, { stateKey: 'page', wrap: false });
      return r;
    });
  },

  render: function (ctx, env) {
    ctx.clear('#FFFFFF');
    if (!hasJni(env)) {
      drawUnavailable(ctx, env, 'App Drawer', 'Launching other apps needs Android.');
      return;
    }

    var y = drawHeader(ctx, env, 'Apps');

    // Stop the poll timer once the scan has settled (data or error).
    if (_polling && (_apps || _error)) { env.cancelTimers(); _polling = false; }

    if (!_apps) {
      ctx.setColor('#000000');
      ctx.setFont(FONT.body);
      centerText(ctx, 'Scanning apps...', y + 40, env.w);
      return;
    }
    if (_error && !_apps.length) {
      ctx.setColor('#000000');
      ctx.setFont(FONT.body);
      centerText(ctx, 'Could not list apps', y + 40, env.w);
      return;
    }
    if (!_apps.length) {
      ctx.setColor('#000000');
      ctx.setFont(FONT.body);
      centerText(ctx, 'No launchable apps', y + 40, env.w);
      return;
    }

    // Grid of monogram tiles, matching the home launcher's _renderGrid
    // geometry (icon square + centered label + per-cell hitZone). Android apps
    // have no renderIcon spec and real icon bitmaps dither to mud on e-ink, so
    // each tile is a bordered rounded square with the app's initial.
    var cols = env.w >= 900 ? 5 : 4;
    var colW = Math.floor((env.w - PAD * 2) / cols);
    var iconSize = Math.max(72, Math.min(104, Math.floor(colW * 0.42)));
    var r = Math.max(8, Math.floor(iconSize * 0.18));

    ctx.setFont(FONT.small);
    var labelH = ctx.measureText('Mg').height;
    var rowH = iconSize + GAP + labelH + GAP * 2;

    var pagerH = uiCompactPagerHeight(env);
    var gridH = env.h - y - GAP * 2 - pagerH;

    var res = pageList(ctx, env, {
      items: _apps.length,
      y: y,
      h: gridH,
      rowH: rowH,
      cols: cols,
      stateKey: 'page',
      wrap: false,
      indicator: false,
      managed: true,
      renderItem: function (i, x, iy, w) {
        var a = _apps[i];
        var ix = x + Math.floor((w - iconSize) / 2);
        var pressed = env.input.pressed === 'app:' + i;  // lint-render-input: allow

        // Tile: bordered rounded square (filled when pressed).
        ctx.setColor('#000000');
        ctx.fillRoundRect(ix, iy, iconSize, iconSize, r);
        if (!pressed) {
          ctx.setColor('#FFFFFF');
          ctx.fillRoundRect(ix + RULE, iy + RULE, iconSize - RULE * 2, iconSize - RULE * 2, Math.max(4, r - RULE));
        }

        // Initial, centered in the tile.
        var ch = (a.label.charAt(0) || '?').toUpperCase();
        var glyph = Math.floor(iconSize * 0.5);
        ctx.setColor(pressed ? '#FFFFFF' : '#000000');
        ctx.setFont(glyph);
        var cm = ctx.measureText(ch);
        ctx.fillText(ch, ix + Math.floor((iconSize - cm.width) / 2),
          iy + Math.floor((iconSize - glyph) / 2));

        // Label under the tile, centered in the cell.
        ctx.setColor('#000000');
        ctx.setFont(FONT.small);
        var label = truncateText(ctx, a.label, w - GAP * 2);
        var lm = ctx.measureText(label);
        ctx.fillText(label, x + Math.floor((w - lm.width) / 2), iy + iconSize + GAP);

        env.hitZone(x, iy, w, rowH, 'app:' + i);
      }
    });

    drawPageIndicator(ctx, env, res.page, res.totalPages,
      PAD, env.h - GAP - pagerH, env.w - PAD * 2, pagerH);
  }
};
