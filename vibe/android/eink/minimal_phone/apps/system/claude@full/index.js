// Claude — session browser + launcher.
// v1: launches a terminal-based Claude session via env.navigate('app.terminal@full()').
// Session list reads from /sdcard/vibe/data/claude-sessions.json when present
// (populated externally). Filename is the only thing we can resolve from JS
// today — directory listing needs a future fs.readDir bridge.
module.exports = {
  name: 'app.claude',
  params: {},

  init(env) {
    initState(env, {
      query: '',
      scroll: 0
    });
    this._loadCache(env);
  },

  _loadCache: function(env) {
    var raw = env.fs.read('claude-sessions.json');
    if (!raw) { env.state.cache = []; env.state.cacheError = null; return; }
    try {
      var arr = JSON.parse(raw);
      env.state.cache = Array.isArray(arr) ? arr : [];
      env.state.cacheError = null;
    } catch (e) {
      env.state.cache = [];
      env.state.cacheError = 'Cache parse error';
    }
  },

  render(ctx, env) {
    var s = env.state;
    var W = env.w, H = env.h;
    var compact = isEmbedded(env);

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    if (!compact && handleBack(env)) return;

    var ly = layoutY(compact ? PAD : drawHeader(ctx, env, 'CLAUDE'));

    if (compact) {
      ctx.setFont(FONT.section);
      ly.text(ctx, 'CLAUDE', { x: PAD });
      ly.gap(GAP);
    } else {
      ly.gap();
    }

    // Search field — typing filters cached sessions, Enter on empty query → new session
    var fieldH = compact ? 40 : 48;
    if (env.input.key === 'Backspace') {
      s.query = s.query.slice(0, -1);
      s.scroll = 0;
    } else if (env.input.key === 'Enter') {
      if (s.query.length === 0) {
        env.navigate('app.terminal@full()');
        return;
      }
    } else if (env.input.text && env.input.text.length === 1) {
      s.query += env.input.text;
      s.scroll = 0;
    }

    var fy = ly.reserve(fieldH);
    drawTextField(ctx, env, s.query, PAD, fy, W - PAD * 2, fieldH, 'search', {
      focused: true, placeholder: 'Search or Enter for new session…'
    });
    ly.gap(GAP);

    // New-session button
    var newBtnH = compact ? 44 : 56;
    var ny = ly.reserve(newBtnH);
    if (drawButton(ctx, env, '+ New session', PAD, ny, W - PAD * 2, newBtnH, 'new_session', { filled: true })) {
      env.navigate('app.terminal@full()');
      return;
    }
    ly.gap(GAP * 2);

    // Cached sessions
    var cache = s.cache || [];
    var q = (s.query || '').toLowerCase();
    var filtered = cache.filter(function(item) {
      if (!q) return true;
      var t = ((item.title || '') + ' ' + (item.id || '')).toLowerCase();
      return t.indexOf(q) >= 0;
    });

    if (s.cacheError) {
      ctx.setFont(FONT.small);
      ctx.fillText(s.cacheError, PAD, ly.y);
      return;
    }

    if (filtered.length === 0) {
      ctx.setFont(FONT.small);
      var msg = cache.length === 0
        ? 'No cached sessions yet. Open Terminal and run `claude` to start one.'
        : 'No matches for "' + s.query + '".';
      var maxW = env.w - PAD * 2;
      var words = msg.split(' ');
      var line = '';
      var yy = ly.y;
      var lineH = FONT.small + 4;
      for (var i = 0; i < words.length; i++) {
        var probe = line ? line + ' ' + words[i] : words[i];
        if (ctx.measureText(probe).width > maxW && line) {
          ctx.fillText(line, PAD, yy);
          yy += lineH;
          line = words[i];
        } else {
          line = probe;
        }
      }
      if (line) ctx.fillText(line, PAD, yy);
      return;
    }

    // Recent sessions header
    ctx.setFont(FONT.small);
    ctx.fillText('RECENT', PAD, ly.y);
    ly.gap(GAP + 4);

    var rowH = compact ? 36 : 52;
    var availH = H - ly.y - PAD;
    var maxRows = Math.max(1, Math.floor(availH / rowH));

    if (!compact) {
      if (env.input.key === 'ArrowDown') s.scroll++;
      if (env.input.key === 'ArrowUp' && s.scroll > 0) s.scroll--;
      var sw = env.input.swipe;
      if (sw && sw.active) {
        if (sw.dir === 'up') s.scroll++;
        if (sw.dir === 'down' && s.scroll > 0) s.scroll--;
      }
      s.scroll = clampScroll(s.scroll, filtered.length, maxRows);
    }
    var scroll = compact ? 0 : s.scroll;

    ctx.clip(0, ly.y, W, availH);
    for (var vi = 0; vi < maxRows && vi + scroll < filtered.length; vi++) {
      var it = filtered[vi + scroll];
      var iy = ly.y + vi * rowH;
      var isPressed = env.input.pressed === 'sess:' + it.id;

      if (isPressed) {
        ctx.fillRect(0, iy, W, rowH);
        ctx.setColor('#FFFFFF');
      }

      // Title (truncated)
      ctx.setFont(compact ? FONT.small : FONT.body);
      var tm = ctx.measureText('Mg');
      var titleY = iy + Math.floor((rowH - tm.height) / 2);
      var dateW = 92;
      var title = truncateText(ctx, it.title || it.id || '(untitled)', W - PAD * 2 - dateW - GAP);
      ctx.fillText(title, PAD, titleY);

      // Date (right-aligned)
      if (it.date) {
        ctx.setFont(FONT.small);
        var dm = ctx.measureText(it.date);
        ctx.fillText(it.date, W - PAD - dm.width, titleY + 2);
      }

      if (isPressed) ctx.setColor('#000000');
      env.hitZone(0, iy, W, rowH, 'sess:' + it.id);

      if (env.input.hit === 'sess:' + it.id) {
        // Future: pass session id to terminal so claude --resume can pick it up.
        env.navigate('app.terminal@full()');
        ctx.unclip();
        return;
      }
    }
    ctx.unclip();
  },

  destroy(env) { env.cancelTimers(); }
};
