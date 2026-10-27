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

  render(ctx, env) {
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var W = env.w;
    var contentW = W - PAD * 2;
    var ly = layoutY(drawHeader(ctx, env, 'System') - GAP);

    var rowH = uiSize(36, env, { min: 36, max: 50 });
    var sectionH = uiSize(36, env, { min: 36, max: 52 });
    var barH = uiSize(14, env, { min: 14, max: 22 });
    var columns = layoutX(PAD, contentW).split([
      uiSize(190, env, { min: 180, max: 260 }),
      -1
    ], GAP * 2);

    // The page is a fixed list -- 5 sections, 9 rows, 4 dividers -- and nothing
    // here scrolls, so it has to be fitted to the panel. At the phone's dpi the
    // scaled rows added up to just over 800px and Uptime fell off the bottom.
    var SECTIONS = 5, ROWS = 10, DIVIDERS = 4;
    var avail = env.h - ly.y - GAP - DIVIDERS * (GAP * 2);
    var needed = SECTIONS * sectionH + ROWS * rowH;
    if (needed > avail && avail > 0) {
      var fit = avail / needed;
      rowH = Math.max(FONT.body + GAP / 2, Math.floor(rowH * fit));
      sectionH = Math.max(FONT.label + GAP * 1.5, Math.floor(sectionH * fit));
    }

    function drawRow(label, value) {
      var rowY = ly.reserve(rowH);
      ctx.setFont(FONT.small);
      ctx.setColor('#000000');
      var labelM = ctx.measureText(label);
      ctx.fillText(label, columns[0].x, rowY + Math.floor((rowH - labelM.height) / 2));

      ctx.setFont(FONT.body);
      var fitted = truncateText(ctx, value, columns[1].w);
      var valueM = ctx.measureText(fitted);
      ctx.fillText(fitted, columns[1].x, rowY + Math.floor((rowH - valueM.height) / 2));
    }

    // Round 4: groups are separated by air, not extra rules (the header's is
    // the one rule), and each opens with a bold caps section label.
    function drawDivider() {
      ly.gap(GAP * 2);
    }

    function drawSection(title) {
      var sectionY = ly.reserve(sectionH);
      sectionLabel(ctx, env, title, sectionY + sectionH - FONT.label - GAP);
    }

    // Battery section
    drawSection('Battery');

    var bat = batteryLevel(env);  // null until JNI read lands -> shows N/A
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

    drawDivider();

    // Date & Time
    drawSection('Date & Time');

    var now = env.system.time;
    var days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    var months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    var dateStr = days[now.getDay()] + ', ' + now.getDate() + ' ' + months[now.getMonth()] + ' ' + now.getFullYear();
    var timeStr = pad2(now.getHours()) + ':' + pad2(now.getMinutes()) + ':' + pad2(now.getSeconds());

    drawRow('Date', dateStr);
    drawRow('Time', timeStr);

    drawDivider();

    // Device info
    drawSection('Device');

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
    drawRow('Model', model);
    drawRow('Display', env.w + ' x ' + env.h + dpi + (eink ? ' e-ink' : ' LCD'));
    drawRow('Input', input);

    drawDivider();

    // Software
    drawSection('Software');

    drawRow('OS', 'Berrry OS v0.1');
    // Kindle and iOS share the QuickJS runner; Android leaves capabilities unset.
    // What each host actually puts on glass: the Kindle's eips framebuffer is
    // 8-bit gray; iOS shows the engine's RGBA buffer through UIKit in color;
    // Android copies it into an ANativeWindow (RGBA) on e-ink or LCD.
    drawRow('Renderer', kindle ? 'Framebuffer / 8-bit gray' : ios ? 'UIKit / RGBA color'
      : 'ANativeWindow / RGBA' + (eink ? ', e-ink' : ''));
    drawRow('Scripting', 'QuickJS');

    drawDivider();

    // Uptime
    var elapsed = Date.now() - env.state.initTime;
    var uptimeStr = formatSec(Math.floor(elapsed / 1000));

    drawSection('Uptime');

    var uptimeY = ly.reserve(rowH);
    ctx.setFont(FONT.body);
    var uptimeM = ctx.measureText(uptimeStr);
    ctx.fillText(uptimeStr, PAD, uptimeY + Math.floor((rowH - uptimeM.height) / 2));

    env.timer(1000);
  },

  destroy(env) {
    env.cancelTimers();
  }
};
