// Home — horizontally paginated launcher.
//   page -1: Claude (search/launch sessions)
//   page  0: dashboard (status + todos + calendar + recent apps)
//   page 1..N: 4-col app grid (all apps; recents strip is in addition)
// Swipe/arrow/chevron-tap navigates between pages.

var _days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
var _daysShort = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
var _months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function _pushRecent(s, spec) {
  if (!s.recent) s.recent = [];
  var i = s.recent.indexOf(spec);
  if (i >= 0) s.recent.splice(i, 1);
  s.recent.unshift(spec);
  if (s.recent.length > 5) s.recent.length = 5;
}

function _labelForSpec(apps, spec) {
  for (var i = 0; i < apps.length; i++) if (apps[i].spec === spec) return apps[i].label;
  return spec;
}

function _pruneRecent(s, apps) {
  if (!s.recent || !s.recent.length) return;
  var keep = [];
  for (var i = 0; i < s.recent.length; i++) {
    var spec = s.recent[i];
    if (_labelForSpec(apps, spec) !== spec) keep.push(spec);
  }
  s.recent = keep;
}

function _fitText(ctx, text, maxW) {
  if (maxW <= 0) return '';
  if (ctx.measureText(text).width <= maxW) return text;
  if (ctx.measureText('...').width > maxW) return '';
  return truncateText(ctx, text, maxW);
}

function _launcherIconSize(env, cols) {
  cols = cols || 4;
  var colW = Math.floor((env.w - PAD * 2) / cols);
  return clamp(Math.floor(colW * 0.42), 72, 104);
}

module.exports = {
  name: 'app.home.launcher',
  params: { columns: 4 },

  init(env) {
    var s = env.state;
    if (s.page == null) s.page = 0;
    if (!s.recent) s.recent = [];
    s.apps = [
      // Communication
      { spec: 'app.phone@full()', label: 'Phone' },
      { spec: 'app.sms@full()', label: 'SMS' },
      { spec: 'app.contacts@full()', label: 'Contacts' },
      { spec: 'app.email@full()', label: 'Email' },
      // Productivity
      { spec: 'app.todo@full()', label: 'Todo' },
      { spec: 'app.notes@full()', label: 'Notes' },
      { spec: 'interactive.calculator@full+history+scientific()', label: 'Calc' },
      { spec: 'app.calendar@full()', label: 'Calendar' },
      { spec: 'app.clock@full()', label: 'Clock' },
      { spec: 'app.habits@full()', label: 'Habits' },
      // Media
      { spec: 'app.camera@full()', label: 'Camera' },
      { spec: 'app.gallery@full()', label: 'Gallery' },
      { spec: 'app.music@full()', label: 'Music' },
      { spec: 'input.radio@full()', label: 'Radio' },
      { spec: 'app.recorder@full()', label: 'Record' },
      { spec: 'app.tuner@full()', label: 'Tuner' },
      { spec: 'app.chords@full()', label: 'Chords' },
      { spec: 'app.reader@full()', label: 'Reader' },
      // Internet
      { spec: 'app.browser@full()', label: 'Browser' },
      { spec: 'app.weather@full()', label: 'Weather' },
      { spec: 'app.map@full()', label: 'Map' },
      { spec: 'app.food@full()', label: 'Food' },
      { spec: 'app.sfevents@full()', label: 'Bay Events' },
      { spec: 'app.soccer@full()', label: 'Soccer' },
      { spec: 'app.dictionary@full()', label: 'Dict' },
      // Tools
      { spec: 'app.flashlight@full()', label: 'Light' },
      { spec: 'app.files@full()', label: 'Files' },
      { spec: 'app.structure@full()', label: 'Structure' },
      { spec: 'app.converter@full()', label: 'Convert' },
      { spec: 'app.grill@full()', label: 'Grill' },
      // System
      { spec: 'app.sound@full()', label: 'Sound' },
      { spec: 'app.wifi@full()', label: 'WiFi/BT' },
      { spec: 'app.settings@full()', label: 'Settings' },
      { spec: 'app.sysinfo@full()', label: 'System' },
      { spec: 'app.terminal@full()', label: 'Terminal' },
      // Games
      { spec: 'app.roguelike@full()', label: 'Rogue' },
      { spec: 'app.wordchain@full()', label: 'Words' },
      { spec: 'app.chess@full()', label: 'Chess' },
      { spec: 'app.typingrpg@full()', label: 'TypeRPG' },
      { spec: 'app.battleship@full()', label: 'Sea Battle' },
      { spec: 'app.solitaire@full()', label: 'Solitaire' },
      { spec: 'app.minesweeper@full()', label: 'Mines' },
      { spec: 'app.paperciv@full()', label: 'PaperCiv' },
      { spec: 'app.simcity@full()', label: 'SimCity' },
      // Dev
      { spec: 'app.manual@full()', label: 'Manual' },
      { spec: 'app.techdemo@full()', label: 'Demos' },
      { spec: 'app.einkfx@full()', label: 'E-Ink FX' },
      { spec: 'app.keydebug@full()', label: 'KeyDbg' },
      { spec: 'tool.fonttest@full()', label: 'FontTest' },
      { spec: 'test.egl-service@full()', label: 'EGL Test' }
    ];
    s.apps.sort(function(a, b) { return a.label.toLowerCase().localeCompare(b.label.toLowerCase()); });
    _pruneRecent(s, s.apps);
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    // The launcher is the nav root, so it owns the default recents-card label.
    setAppTask(env, 'Vibe OS');
    _pruneRecent(s, s.apps);

    var SECTION = 24;
    var STRIP_H = RULE + uiCompactPagerHeight(env);  // separator rule + tap-target pager
    var NAV_BOTTOM_PAD = uiFooterBottomPad(env);  // keep pager clear of rounded corners / gesture area
    var STATUS_H_RESERVE = 60; // status strip + rule + spacing

    // ── Handle launch hits ──
    if (env.input.hit && env.input.hit.startsWith('app:')) {
      var launchSpec = s.apps[parseInt(env.input.hit.slice(4))].spec;
      _pushRecent(s, launchSpec);
      env.navigate(launchSpec);
      return;
    }
    if (env.input.hit && env.input.hit.startsWith('recent:')) {
      var rspec = s.recent[parseInt(env.input.hit.slice(7))];
      if (rspec) {
        _pushRecent(s, rspec);
        env.navigate(rspec);
      }
      return;
    }

    // System Back / Escape at the nav root: background the task like a normal
    // Android app instead of dead-ending. moveTaskToBack keeps state + process
    // alive so reopening resumes instantly.
    if (env.input.key === 'Back' || env.input.key === 'Escape') {
      minimizeApp(env);
      return;
    }

    // ── Compute layout + apps for grid pages ──
    var cols = (env.params && env.params.columns) || 4;
    var iconSize = _launcherIconSize(env, cols);

    // Vertical budget: replicate the status-strip + nav-strip reservations here so
    // we can auto-fit as many grid rows as the screen allows (was a hardcoded 3).
    ctx.setFont(FONT.body);
    var statusH = ctx.measureText('Mg').height;
    var contentY = SECTION + statusH + GAP + 3 + GAP;
    var navTop = H - NAV_BOTTOM_PAD - STRIP_H;
    var contentH = Math.max(1, navTop - contentY);

    ctx.setFont(FONT.small);
    var gridLabelH = ctx.measureText('Mg').height;
    // Must match _renderGrid's rowH exactly so rows don't overflow the nav strip.
    var gridRowH = iconSize + GAP + gridLabelH + GAP * 2;
    var gridBodyH = contentH - (FONT.section + GAP * 2);  // minus "APPS / Page N" header
    var rowsPerGridPage = Math.max(1, Math.floor(gridBodyH / gridRowH));
    var perGridPage = cols * rowsPerGridPage;
    var gridApps = s.apps;
    var gridPages = Math.max(1, Math.ceil(gridApps.length / perGridPage));

    // Page range: -1 .. (gridPages)
    var minPage = -1;
    var maxPage = gridPages;  // page 0 = dashboard, pages 1..gridPages = grids

    // ── Page navigation input ──
    var sw = env.input.swipe;
    if (sw && sw.active) {
      if (sw.dir === 'left' && s.page < maxPage) s.page++;
      else if (sw.dir === 'right' && s.page > minPage) s.page--;
    }
    if (env.input.key === 'ArrowRight' && s.page < maxPage) s.page++;
    if (env.input.key === 'ArrowLeft' && s.page > minPage) s.page--;
    if (env.input.hit === '_page_prev' && s.page > minPage) s.page--;
    if (env.input.hit === '_page_next' && s.page < maxPage) s.page++;

    // Clamp (in case maxPage shrinks after a launch)
    if (s.page < minPage) s.page = minPage;
    if (s.page > maxPage) s.page = maxPage;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // ── Status strip (all pages) ──
    var y = SECTION;
    var now = env.system ? env.system.time : new Date();
    var fullDateStr = _days[now.getDay()] + ', ' + _months[now.getMonth()] + ' ' + now.getDate();
    var shortDateStr = _daysShort[now.getDay()] + ', ' + _months[now.getMonth()] + ' ' + now.getDate();
    var hours = now.getHours();
    var minutes = now.getMinutes();
    var h12 = hours % 12 || 12;
    var ampm = hours < 12 ? 'AM' : 'PM';
    var timeStr = h12 + ':' + pad2(minutes) + ' ' + ampm;
    ctx.setFont(FONT.body);
    var timeM = ctx.measureText(timeStr);
    var batSrc = batteryLevel(env);  // null until the JNI read lands -> render blank
    var batStr = null;
    var batm = null;
    var batX = W - PAD;
    if (batSrc != null) {
      batStr = batSrc + '%';
      batm = ctx.measureText(batStr);
      batX = W - batm.width - PAD;
    }
    var timeX = Math.floor((W - timeM.width) / 2);
    var timeRightLimit = batStr ? batX - GAP : W - PAD;
    if (timeX + timeM.width > timeRightLimit) timeX = timeRightLimit - timeM.width;
    if (timeX < PAD) timeX = PAD;
    var dateMaxW = Math.max(0, timeX - PAD - GAP);
    var dateStr = ctx.measureText(fullDateStr).width <= dateMaxW ? fullDateStr : shortDateStr;
    dateStr = _fitText(ctx, dateStr, dateMaxW);
    if (dateStr) ctx.fillText(dateStr, PAD, y);
    ctx.fillText(timeStr, timeX, y);
    if (batStr) {
      ctx.fillText(batStr, batX, y);
    }
    var statusM = ctx.measureText('Mg');
    y += statusM.height + GAP;
    ctx.fillRect(PAD, y, W - PAD * 2, 3);
    y += 3 + GAP;
    // contentY / contentH were computed above (identical to `y` here).

    // ── Page content ──
    if (s.page === -1) {
      this._renderClaude(ctx, env, contentY, contentH);
    } else if (s.page === 0) {
      this._renderDashboard(ctx, env, contentY, contentH);
    } else {
      this._renderGrid(ctx, env, gridApps, s.page - 1, perGridPage, cols, iconSize, contentY, contentH);
    }

    // ── Bottom navigation strip (chevrons + dots) ──
    this._drawNav(ctx, env, s.page, minPage, maxPage, navTop, STRIP_H);

    // Re-arm timer synced to next minute (status)
    var msToNextMin = (60 - now.getSeconds()) * 1000 - now.getMilliseconds();
    env.timer(Math.max(1000, msToNextMin));
  },

  _renderClaude: function(ctx, env, y, h) {
    env.render('app.claude@full()', { x: 0, y: y, w: env.w, h: h, embedded: true });
  },

  _renderDashboard: function(ctx, env, y, h) {
    var W = env.w;
    var s = env.state;

    var recent = this._recentMetrics(ctx, env);
    var bottomPad = GAP * 2;
    var upperH = Math.max(0, h - RULE * 2 - GAP - recent.contentH - bottomPad);
    var todoH = Math.floor(upperH / 2);
    var calH = upperH - todoH;

    // Embedded todo
    env.render('app.todo@full()', { x: 0, y: y, w: W, h: todoH, embedded: true });

    // Thin rule
    var ry = y + todoH;
    ctx.setColor('#000000');
    ctx.fillRect(PAD, ry, W - PAD * 2, RULE);

    // Embedded calendar
    env.render('app.calendar@full()', { x: 0, y: ry + RULE, w: W, h: calH, embedded: true });

    // Thin rule before recents
    var ry2 = y + todoH + RULE + calH;
    ctx.fillRect(PAD, ry2, W - PAD * 2, RULE);

    // Recent apps strip, with measured label height reserved above the pager.
    var stripTop = ry2 + RULE + GAP;
    this._drawRecentStrip(ctx, env, stripTop, recent);
  },

  _recentMetrics: function(ctx, env) {
    ctx.setFont(FONT.small);
    var cols = (env.params && env.params.columns) || 4;
    var iconSize = _launcherIconSize(env, cols);
    var labelM = ctx.measureText('Mg');
    return {
      iconSize: iconSize,
      labelH: labelM.height,
      contentH: iconSize + GAP + labelM.height
    };
  },

  _drawRecentStrip: function(ctx, env, topY, metrics) {
    var W = env.w;
    var s = env.state;
    var iconSize = metrics.iconSize;
    var cols = Math.min(5, s.recent ? s.recent.length : 0);
    if (!cols) return;
    var slotW = Math.floor((W - PAD * 2) / cols);

    ctx.setFont(FONT.small);

    var y = topY;
    var labelY = y + iconSize + GAP;

    for (var ri = 0; ri < cols; ri++) {
      var slotCx = PAD + ri * slotW + Math.floor(slotW / 2);
      var rx = slotCx - Math.floor(iconSize / 2);
      var rspec = s.recent[ri];
      if (rspec) {
        var rPressed = env.input.pressed === 'recent:' + ri;
        if (rPressed) ctx.fillRect(rx, y, iconSize, iconSize);
        env.renderIcon(rspec, { x: rx, y: y, w: iconSize, h: iconSize });
        ctx.setColor('#000000');
        ctx.setFont(FONT.small);
        var rlbl = _fitText(ctx, _labelForSpec(s.apps, rspec), slotW - GAP * 2);
        var rlm = ctx.measureText(rlbl);
        ctx.fillText(rlbl, slotCx - Math.floor(rlm.width / 2), labelY);
        env.hitZone(rx - 4, y, iconSize + 8, metrics.contentH, 'recent:' + ri);
      } else {
        ctx.setColor('#CCCCCC');
        ctx.setLineWidth(1);
        ctx.strokeRect(rx, y, iconSize, iconSize);
        ctx.setColor('#000000');
      }
    }
  },

  _renderGrid: function(ctx, env, gridApps, pageIndex, perPage, cols, iconSize, y, h) {
    var W = env.w;
    var s = env.state;

    ctx.setFont(FONT.section);
    var hdr = 'APPS';
    ctx.fillText(hdr, PAD, y + 4);
    ctx.setFont(FONT.small);
    var pageLbl = 'Page ' + (pageIndex + 1);
    var plm = ctx.measureText(pageLbl);
    ctx.fillText(pageLbl, W - PAD - plm.width, y + 4);
    y += FONT.section + GAP * 2;

    ctx.setFont(FONT.small);
    var labelM = ctx.measureText('Mg');
    var rowH = iconSize + GAP + labelM.height + GAP * 2;
    var iconGap = cols > 1 ? Math.floor((W - PAD * 2 - iconSize) / (cols - 1)) : 0;

    var start = pageIndex * perPage;
    var end = Math.min(start + perPage, gridApps.length);

    for (var i = start; i < end; i++) {
      var pi = i - start;
      var col = pi % cols;
      var row = Math.floor(pi / cols);
      var ix = PAD + col * iconGap;
      var iy = y + row * rowH;

      // hitZone id is based on the underlying s.apps index (not gridApps index)
      // so the launch handler resolves correctly.
      var origIdx = s.apps.indexOf(gridApps[i]);
      var appPressed = env.input.pressed === 'app:' + origIdx;
      if (appPressed) {
        ctx.fillRect(ix, iy, iconSize, iconSize);
      }

      env.renderIcon(gridApps[i].spec, { x: ix, y: iy, w: iconSize, h: iconSize });
      ctx.setColor('#000000');
      ctx.setFont(FONT.small);

      var lm = ctx.measureText(gridApps[i].label);
      var labelCx = ix + Math.floor(iconSize / 2);
      ctx.fillText(gridApps[i].label, labelCx - Math.floor(lm.width / 2), iy + iconSize + GAP);

      env.hitZone(ix - GAP, iy, iconSize + GAP * 2, rowH, 'app:' + origIdx);
    }
  },

  _drawNav: function(ctx, env, page, minPage, maxPage, y, h) {
    var W = env.w;
    var totalPages = maxPage - minPage + 1;
    var pagerH = Math.max(1, h - RULE);
    var inset = PAD;

    // Separator rule above nav strip so the recents bar doesn't visually bleed into the pager
    ctx.setColor('#000000');
    ctx.fillRect(inset, y, W - inset * 2, RULE);

    // Shared pager (small chevrons + dots, matches weather). page is 0-based here.
    drawPageIndicator(ctx, env, page - minPage, totalPages, inset, y + RULE, W - inset * 2, pagerH);
  },

  destroy(env) {
    env.cancelTimers();
  }
};
