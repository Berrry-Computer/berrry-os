module.exports = {
  name: 'app.sysinfo',
  params: {},

  init(env) {
    initState(env, {
      initTime: Date.now()
    });
  },

  // Input is handled here; render() is draw-only.
  onInput(events, env) {
    return eachInputEvent(env, events, function() {
      return handleBack(env);
    });
  },

  // Retained tree (uiTreeMode): header, then one card per section, so the
  // ticking ones (Time every second, Uptime) repaint alone. Without a layer
  // engine render() paints the same tree.
  layout(env) { return uiTreeMode(env) ? sysTree(env) : null; },

  render(ctx, env) {
    ctx.clear(THEME.bg);
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, sysTree(env));
  },

  destroy(env) {
    env.cancelTimers();
  }
};

// One retained block: the old immediate draw code in widget coordinates,
// repainted only when deps change. Above the header card (z 20): the first
// section label starts inside the header's blank band, as it did when it was
// drawn after the header.
function card(key, x, y, w, h, deps, draw) {
  return ui.canvas({ key: key, x: x, y: y, w: w, h: h, z: 21, origin: 'widget', zones: true,
                     deps: deps, transition: _UI_CUT, draw: draw }).enter({ opacity: 1, scale: 1 });
}

function sysTree(env) {
  var W = env.w;
  var contentW = W - PAD * 2;
  var y0 = uiHeaderHeight(env) - GAP;

  var rowH = uiSize(36, env, { min: 36, max: 50 });
  var sectionH = uiSize(36, env, { min: 36, max: 52 });
  var barH = uiSize(14, env, { min: 14, max: 22 });
  var columns = layoutX(PAD, contentW).split([
    // Labels are one or two short words: past a third of the row the
    // column only crowds the values (truncated on a dense phone).
    Math.min(uiSize(190, env, { min: 180, max: 260 }), Math.floor(contentW * 0.34)),
    -1
  ], GAP * 2);

  // The page is a fixed list -- 5 sections, 9 rows, 4 dividers -- and nothing
  // here scrolls, so it has to be fitted to the panel. At the phone's dpi the
  // scaled rows added up to just over 800px and Uptime fell off the bottom.
  var SECTIONS = 5, ROWS = 10, DIVIDERS = 4;
  var avail = env.h - y0 - GAP - DIVIDERS * (GAP * 2);
  var needed = SECTIONS * sectionH + ROWS * rowH;
  if (needed > avail && avail > 0) {
    var fit = avail / needed;
    rowH = Math.max(FONT.body + GAP / 2, Math.floor(rowH * fit));
    sectionH = Math.max(FONT.label + GAP * 1.5, Math.floor(sectionH * fit));
  }
  var geo = [W, env.h, y0, rowH, sectionH, barH];

  function drawRow(ctx, ly, label, value) {
    var rowY = ly.reserve(rowH);
    ctx.setFont(FONT.small);
    ctx.setColor(THEME.ink);
    var labelM = ctx.measureText(label);
    ctx.fillText(label, columns[0].x, rowY + Math.floor((rowH - labelM.height) / 2));

    ctx.setFont(FONT.body);
    var fitted = truncateText(ctx, value, columns[1].w);
    var valueM = ctx.measureText(fitted);
    ctx.fillText(fitted, columns[1].x, rowY + Math.floor((rowH - valueM.height) / 2));
  }

  function drawSection(ctx, ly, title) {
    var sectionY = ly.reserve(sectionH);
    sectionLabel(ctx, env, title, sectionY + sectionH - FONT.label - GAP);
  }

  // A card for one stretch of the page, starting where the last one ended.
  // Round 4: groups are separated by air, not extra rules (the header's is
  // the one rule), and each opens with a bold caps section label.
  var kids = [ui.header(env, 'System')], cy = y0;
  function block(key, h, deps, draw) {
    var top = cy;
    // GAP of slack each side: a tight fitted row may hang a glyph past its
    // block, and the cards are transparent where they overlap.
    kids.push(card(key, 0, top - GAP, W, h + GAP * 2, geo.concat(deps), function(ctx) {
      ctx.setColor(THEME.ink);
      draw(ctx, layoutY(top));
    }));
    cy += h;
  }
  var divider = GAP * 2;

  // Battery section
  var bat = batteryLevel(env);  // null until JNI read lands -> shows N/A
  block('battery', sectionH + rowH + divider, [bat], function(ctx, ly) {
    drawSection(ctx, ly, 'Battery');
    var batText = bat == null ? 'N/A' : bat + '%';
    var batY = ly.reserve(rowH);
    ctx.setFont(FONT.body);
    var batM = ctx.measureText(batText);
    var batCols = layoutX(PAD, contentW).split([Math.ceil(batM.width), -1], GAP * 3);
    ctx.fillText(batText, batCols[0].x, batY + Math.floor((rowH - batM.height) / 2));

    var bx = batCols[1].x;
    var by = batY + Math.floor((rowH - barH) / 2);
    var barW = batCols[1].w;
    ctx.setLineWidth(uiLine(env, 2));   // plain 2px edge, like a key
    ctx.strokeRect(bx, by, barW, barH);
    ctx.setLineWidth(1);
    var fill = bat == null ? 0 : Math.round((clamp(bat, 0, 100) / 100) * barW);
    ctx.fillRect(bx, by, fill, barH);
  });

  // Date & Time: the date card turns daily, the time card every second.
  var now = env.system.time;
  var days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var months = MONTH_ABBR;
  var dateStr = days[now.getDay()] + ', ' + now.getDate() + ' ' + months[now.getMonth()] + ' ' + now.getFullYear();
  var timeStr = pad2(now.getHours()) + ':' + pad2(now.getMinutes()) + ':' + pad2(now.getSeconds());
  block('date', sectionH + rowH, [dateStr], function(ctx, ly) {
    drawSection(ctx, ly, 'Date & Time');
    drawRow(ctx, ly, 'Date', dateStr);
  });
  block('time', rowH + divider, [timeStr], function(ctx, ly) {
    drawRow(ctx, ly, 'Time', timeStr);
  });

  // Device info
  // Everything here used to be hardcoded to the Minimal Phone, so the Kindle
  // reported someone else's hardware. Read the panel and capabilities instead.
  var kindle = isKindle(env);
  var caps = env.capabilities || {};
  var scr = env.screen || {};
  var dpi = scr.dpi ? ' @' + scr.dpi + 'dpi' : '';
  var eink = isEinkSlow(env);
  // env.system.hardwareKeyboard is the live answer where the host has one
  // (Android, iOS); Android leaves capabilities unset, so caps alone said
  // QWERTY on a touch-only phone.
  var sysKeys = env.system && env.system.hardwareKeyboard;
  var keys = typeof sysKeys === 'boolean' ? sysKeys : caps.hardwareKeyboard !== false;
  var input = keys ? 'Keyboard + Touch' : 'Touch';
  if (eink && keys && !caps.ios && !kindle) input = 'QWERTY + Touch';
  if (!keys && caps.overlayKeyboard) input = 'Touch + on-screen keys';
  // Same reasoning for the panel: a fast colour phone is not an e-ink one,
  // and Model must not claim "Minimal Phone" on hardware that isn't.
  var ios = !!caps.ios;
  var model = kindle ? 'Kindle' : ios ? ((env.system && env.system.model) || 'iOS device')
    : (eink ? 'Minimal Phone' : 'Android phone');
  var display = env.w + ' x ' + env.h + dpi + (eink ? ' e-ink' : ' LCD');
  // Kindle and iOS share the QuickJS runner; Android leaves capabilities unset.
  // What each host actually puts on glass: the Kindle's eips framebuffer is
  // 8-bit gray; iOS shows the engine's RGBA buffer through UIKit in color;
  // Android copies it into an ANativeWindow (RGBA) on e-ink or LCD.
  var renderer = kindle ? 'Framebuffer / 8-bit gray' : ios ? 'UIKit / RGBA color'
    : 'ANativeWindow / RGBA' + (eink ? ', e-ink' : '');
  block('device', (sectionH + rowH * 3 + divider) * 2, [model, display, input, renderer], function(ctx, ly) {
    drawSection(ctx, ly, 'Device');
    drawRow(ctx, ly, 'Model', model);
    drawRow(ctx, ly, 'Display', display);
    drawRow(ctx, ly, 'Input', input);
    ly.gap(divider);

    // Software
    drawSection(ctx, ly, 'Software');
    drawRow(ctx, ly, 'OS', 'Berrry OS v0.1');
    drawRow(ctx, ly, 'Renderer', renderer);
    drawRow(ctx, ly, 'Scripting', 'QuickJS');
  });

  // Uptime
  var elapsed = Date.now() - env.state.initTime;
  var uptimeStr = formatSec(Math.floor(elapsed / 1000));
  block('uptime', sectionH + rowH, [uptimeStr], function(ctx, ly) {
    drawSection(ctx, ly, 'Uptime');
    var uptimeY = ly.reserve(rowH);
    ctx.setFont(FONT.body);
    var uptimeM = ctx.measureText(uptimeStr);
    ctx.fillText(uptimeStr, PAD, uptimeY + Math.floor((rowH - uptimeM.height) / 2));
  });

  env.timer(1000);
  return ui.zstack({ key: 'sysinfo' }, kids);
}
