// app.appdrawer@full - launch other installed Android apps.
//
// Berry claims the HOME/launcher role (manifest) for OOM priority, but had no
// way to open the user's other apps. This is that missing piece: a paged grid
// of every launchable app (LauncherApps enumeration via lib/_android.js), tap
// to open. Same tile geometry as home_launcher's _renderGrid. Each tile shows
// the app's real launcher icon, rasterized to grayscale and dithered onto the
// e-ink fb (android.appIconLuma + ctx.blitLuma); a monogram shows while the
// icon loads or if rasterization fails.
//
// iOS cannot enumerate apps: env.apps.list() returns the installed entries of
// a fixed URL-scheme catalog (NativeServices.m), and env.apps.open launches
// one. Those tiles have no icon (iOS gives no access), so they use monograms.
//
// requires:['appLaunch'] - no app launching on the Kindle host.

var android = require('./_android.js');

// Module vars, not env.state: listApps' results arrive inside jni callbacks
// where env.state/env.cache silently no-op. Singleton widget, so one set.
var _apps = null;     // [{label, pkg}]
var _loading = false;
var _error = null;
var _polling = false;

// pkg -> Uint8Array luma (ready) | 'pending' | 'fail'. Icons don't change, so
// this cache survives across opens (module lifetime). Rasterized at a fixed
// size and scaled per tile by blitLuma.
var _icons = {};
var _ICON_S = 96;
var _iconGen = 0;     // bumped as each icon lands: part of the page version
var _appsGen = 0;     // bumped by each scan result

function iconFor(env, pkg) {
  if (!pkg) return null;
  var ic = _icons[pkg];
  if (ic instanceof Uint8Array) return ic;
  if (ic === 'fail') return null;
  if (ic === undefined) {
    _icons[pkg] = 'pending';
    android.appIconLuma(env, pkg, _ICON_S, function (err, luma) {
      _icons[pkg] = (err || !luma) ? 'fail' : luma;   // module var: jni-cb safe
      _iconGen++;
    });
  }
  return null;
}

function iconsPending() {
  for (var k in _icons) if (_icons[k] === 'pending') return true;
  return false;
}

function iosCatalog(env) { return !!(env.apps && env.apps.list); }
function canLaunch(env) { return hasJni(env) || iosCatalog(env); }

function startScan(env) {
  if (iosCatalog(env)) { _apps = env.apps.list() || []; _appsGen++; return; }
  if (_loading || !hasJni(env)) return;
  _loading = true;
  _error = null;
  android.listApps(env, function(err, apps) {
    _loading = false;
    if (err) { _error = String(err); _apps = _apps || []; _appsGen++; return; }
    _apps = apps || [];
    _appsGen++;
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
    if (!canLaunch(env)) return false;
    return eachInputEvent(env, events, function (env) {
      if (handleBack(env)) return true;
      var hit = env.input.hit;
      if (hit && hit.indexOf('app:') === 0 && _apps) {
        var a = _apps[parseInt(hit.slice(4), 10)];
        if (a && a.pkg) android.launchApp(env, a.pkg);
        else if (a && a.url) env.apps.open(a.url);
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
    if (!canLaunch(env)) {
      drawUnavailable(ctx, env, 'Apps', 'Launching other apps needs Android or iOS.');
      return;
    }

    var y = drawHeader(ctx, env, 'Apps');

    // While scanning, the init poll timer keeps driving repaints.
    if (!_apps) {
      ctx.setColor('#000000');
      ctx.setFont(FONT.body);
      centerText(ctx, 'Scanning apps...', y + 40, env.w);
      return;
    }
    if (_error && !_apps.length) {
      if (_polling) { env.cancelTimers(); _polling = false; }
      ctx.setColor('#000000');
      ctx.setFont(FONT.body);
      centerText(ctx, 'Could not list apps', y + 40, env.w);
      return;
    }
    if (!_apps.length) {
      if (_polling) { env.cancelTimers(); _polling = false; }
      ctx.setColor('#000000');
      ctx.setFont(FONT.body);
      centerText(ctx, 'No launchable apps', y + 40, env.w);
      return;
    }

    // Grid matching the home launcher's _renderGrid geometry (icon square +
    // centered label + per-cell hitZone). Each tile is the app's real launcher
    // icon (grayscale, dithered); a monogram covers the load/failure case.
    var cols = env.w >= 900 ? 5 : 4;
    var colW = Math.floor((env.w - PAD * 2) / cols);
    var iconSize = Math.max(72, Math.min(104, Math.floor(colW * 0.42)));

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
      // Pages are kept layers: redrawn when the list or a landed icon changes
      // them (a page drawn ahead kicks its icons' loads too).
      version: [_appsGen, _iconGen],
      renderItem: function (i, x, iy, w) {
        var a = _apps[i];
        var ix = x + Math.floor((w - iconSize) / 2);
        var pressed = env.input.pressed === 'app:' + i;  // lint-render-input: allow
        var luma = iconFor(env, a.pkg);

        if (luma) {
          // Real icon: dither the grayscale raster into the tile.
          ctx.blitLuma(luma, _ICON_S, _ICON_S, ix, iy, iconSize, iconSize,
            { dither: 'bayer', levels: 4 });
          if (pressed) {   // frame it (blitLuma overwrote the tile)
            ctx.setColor('#000000');
            ctx.setLineWidth(uiLine(env, 2));
            ctx.strokeRect(ix, iy, iconSize, iconSize);
            ctx.setLineWidth(1);
          }
        } else {
          // Monogram fallback (loading or rasterization failed): a square
          // tile with a plain 2px edge and the app's initial in bold (round
          // 4: square corners on blocks), inverted on press.
          drawKey(ctx, env, null, ix, iy, iconSize, iconSize, null, { pressed: pressed });
          var ch = (a.label.charAt(0) || '?').toUpperCase();
          var glyph = Math.floor(iconSize * 0.5);
          ctx.setColor(pressed ? '#FFFFFF' : '#000000');
          ctx.setFont(glyph, 'bold');
          var cm = ctx.measureText(ch);
          ctx.fillText(ch, ix + Math.floor((iconSize - cm.width) / 2),
            iy + Math.floor((iconSize - glyph) / 2));
        }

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

    // Keep repainting while any icon is still rasterizing; stop once they
    // have all landed (e-ink: no idle refresh).
    var pending = iconsPending();
    if (pending && !_polling) { env.timer(300); _polling = true; }
    else if (!pending && _polling) { env.cancelTimers(); _polling = false; }
  }
};
