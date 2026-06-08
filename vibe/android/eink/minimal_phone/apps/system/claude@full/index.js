// Claude — session browser + launcher.
// Scans /sdcard/berry-os/.claude/projects/-storage-emulated-0-berry-os/*.jsonl,
// extracts a title from the first real user message and the latest activity
// timestamp from the last line. Tapping a row writes the session id to a
// hand-off file and navigates to the terminal, which picks it up and runs
// `claude --resume <id>`.
var SESSIONS_DIR = '/sdcard/berry-os/.claude/projects/-storage-emulated-0-berry-os';
var RESUME_HANDOFF = '.term-resume-id';  // resolved under vibe/data/

var META_PREFIXES = [
  '<command-name>', '<command-message>', '<command-args>',
  '<local-command-caveat>', '<system-reminder>', '<no-input>',
  'Caveat:'
];

function _isMetaContent(s) {
  if (!s) return true;
  for (var i = 0; i < META_PREFIXES.length; i++) {
    if (s.indexOf(META_PREFIXES[i]) === 0) return true;
  }
  return false;
}

function _firstTextFromContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    for (var i = 0; i < content.length; i++) {
      var b = content[i];
      if (b && b.type === 'text' && typeof b.text === 'string') return b.text;
    }
  }
  return null;
}

function _extractTitle(data) {
  // Walk lines until we find a real user message. Bail early once found.
  var i = 0, n = data.length;
  while (i < n) {
    var nl = data.indexOf('\n', i);
    var end = nl < 0 ? n : nl;
    var line = data.substring(i, end);
    i = end + 1;
    if (!line || line.charAt(0) !== '{') continue;
    if (line.indexOf('"type":"user"') < 0) continue;
    if (line.indexOf('"isMeta":true') >= 0) continue;
    try {
      var rec = JSON.parse(line);
      if (rec.type !== 'user' || rec.isMeta) continue;
      var text = _firstTextFromContent(rec.message && rec.message.content);
      if (!text || _isMetaContent(text)) continue;
      // First line of the message, trimmed.
      var first = text.split('\n')[0].replace(/^\s+|\s+$/g, '');
      if (!first) continue;
      return first.length > 80 ? first.substring(0, 77) + '...' : first;
    } catch (e) {}
  }
  return null;
}

function _formatAge(ms, nowMs) {
  // ms = file mtime (epoch ms from fs.readDirStat).
  if (!ms) return '';
  var diffMin = Math.floor((nowMs - ms) / 60000);
  if (diffMin < 1) return 'now';
  if (diffMin < 60) return diffMin + 'm ago';
  var diffH = Math.floor(diffMin / 60);
  if (diffH < 24) return diffH + 'h ago';
  var diffD = Math.floor(diffH / 24);
  if (diffD < 7) return diffD + 'd ago';
  var d = new Date(ms);
  var months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  return months[d.getMonth()] + ' ' + d.getDate();
}

// RFC4122 v4 uuid (Math.random — fine for naming a session). Used to mint the
// id for a NEW session so we (and the terminal) know it before claude starts.
function _uuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
    var r = Math.random() * 16 | 0;
    return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
  });
}

// Title window: read only the head of each jsonl. Big enough to skip past the
// meta preamble (injected CLAUDE.md / memory) and reach the first real user
// message, but far cheaper than reading a multi-MB file whole.
var TITLE_HEAD_BYTES = 65536;

// Live-session map: which session ids currently have an alive terminal tab.
// Terminal publishes {sessionId: tabIdx} into env.cacheShared('sessionTabs');
// we filter by env.termAlive(tabIdx) since the map can hold stale slots after
// claude exits but bash stays.
function _liveSessions(env) {
  var map = env.cacheShared('sessionTabs');
  if (!map || typeof map !== 'object') return null;
  var live = {};
  for (var id in map) {
    var tab = map[id];
    if (typeof tab === 'number' && env.termAlive(tab)) live[id] = true;
  }
  return live;
}

module.exports = {
  name: 'app.claude',
  params: {},

  init(env) {
    initState(env, {
      query: '',
      scroll: 0
    });
    // Stale-handoff guard: if a previous nav was abandoned, clear before user can re-enter terminal naked.
    env.fs.write(RESUME_HANDOFF, '');
  },

  _sessions: function(env) {
    // Per-file title cache keyed by (id, mtime). readDirStat is cheap; the
    // 64KB readHead + JSON.parse per file is not — at ~40+ sessions, doing
    // it every frame during a swipe burns enough alloc to push JSC into a
    // GC/JIT failure. Cache survives hot reload, dies on process restart.
    var entries = env.fs.readDirStat(SESSIONS_DIR);
    if (!entries) {
      env.scratch('sessionsError', 'Sessions dir not found');
      return [];
    }
    env.scratch('sessionsError', null);

    var titles = env.cache('titles') || {};
    var out = [];
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i];
      var fn = e.name;
      if (e.isDir) continue;
      if (fn.length < 7 || fn.substring(fn.length - 6) !== '.jsonl') continue;
      var id = fn.substring(0, fn.length - 6);
      var mtime = e.mtime || 0;
      var c = titles[id];
      var title;
      if (c && c.mtime === mtime) {
        title = c.title;
      } else {
        var head = env.fs.readHead(SESSIONS_DIR + '/' + fn, TITLE_HEAD_BYTES);
        title = (head && _extractTitle(head)) || '(no prompt)';
        titles[id] = { title: title, mtime: mtime };
      }
      out.push({ id: id, title: title, mtime: mtime });
    }
    env.cache('titles', titles);
    out.sort(function(a, b) { return b.mtime - a.mtime; });  // newest first
    return out;
  },

  _launchSession: function(env, sessionId, prompt) {
    // Hand off to the terminal via .term-resume-id:
    //   "<id>"     → resume that existing session (`claude --resume <id>`)
    //   "NEW:<id>" → start a new session with a minted id (`claude --session-id <id>`)
    // An optional initial prompt is appended after a newline; the terminal
    // shell-quotes it onto the claude command line so it's the first message.
    // Minting the id here means both this list and the terminal know it up
    // front, so no wrapper script is needed to discover it after the fact.
    var handoff = sessionId ? sessionId : 'NEW:' + _uuid();
    if (prompt && prompt.length > 0) handoff += '\n' + prompt;
    env.fs.write(RESUME_HANDOFF, handoff);
    env.navigate('app.terminal@full()');
  },

  render(ctx, env) {
    var s = env.state;
    var W = env.w, H = env.h;
    var compact = isEmbedded(env);

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    if (!compact && handleBack(env)) return;

    var headerBaseY = compact ? PAD : drawHeader(ctx, env, 'CLAUDE');
    var ly = layoutY(headerBaseY);

    if (compact) {
      ctx.setFont(FONT.section);
      ly.text(ctx, 'CLAUDE', { x: PAD });
      ly.gap(GAP);
    } else {
      ly.gap();
    }

    // Prompt field + new-session button share one row. Typing filters the
    // list; Enter (or tapping + New) kicks off a session, using the query as
    // the initial prompt (empty query = plain shell start). The field
    // auto-expands as a long prompt wraps; the button stays anchored top-right.
    if (env.input.key === 'Backspace') {
      s.query = s.query.slice(0, -1);
      s.scroll = 0;
    } else if (env.input.key === 'Enter') {
      var prompt = s.query;
      s.query = '';
      s.scroll = 0;
      this._launchSession(env, '', prompt);
      return;
    } else if (env.input.text && env.input.text.length === 1) {
      s.query += env.input.text;
      s.scroll = 0;
    }

    ctx.setFont(FONT.body);
    var maxLines = compact ? 3 : 5;
    // Field flexes; the New button sizes to its label so it never ellipsizes.
    var newLabel = '+ New';
    var row = layoutX(PAD, W - PAD * 2).split([-1, buttonWidth(ctx, newLabel)], GAP);
    var fieldX = row[0].x, fieldW = row[0].w;
    var fieldOpts = { focused: true, multiline: true, maxLines: maxLines,
      placeholder: 'Type prompt + Enter, or search' };
    var rowH = Math.max(48, textFieldHeight(ctx, s.query, fieldW, fieldOpts));

    var ry = ly.reserve(rowH);
    drawTextField(ctx, env, s.query, fieldX, ry, fieldW, rowH, 'search', fieldOpts);
    if (drawButton(ctx, env, newLabel, row[1].x, ry, row[1].w, 48, 'new_session', { filled: true })) {
      var prompt = s.query;
      s.query = '';
      s.scroll = 0;
      this._launchSession(env, '', prompt);
      return;
    }
    ly.gap(GAP * 2);

    var sessions = this._sessions(env);
    var err = env.scratch('sessionsError');
    var q = (s.query || '').toLowerCase();
    var filtered = sessions.filter(function(it) {
      if (!q) return true;
      return ((it.title || '') + ' ' + it.id).toLowerCase().indexOf(q) >= 0;
    });

    if (err) {
      ctx.setFont(FONT.small);
      ctx.fillText(err, PAD, ly.y);
      return;
    }

    if (filtered.length === 0) {
      ctx.setFont(FONT.small);
      var msg = sessions.length === 0
        ? 'No sessions yet. Tap "+ New session" to start one.'
        : 'No matches for "' + s.query + '".';
      var maxW = W - PAD * 2;
      var words = msg.split(' ');
      var line = '';
      var yy = ly.y;
      var lineH = FONT.small + 4;
      for (var wi = 0; wi < words.length; wi++) {
        var probe = line ? line + ' ' + words[wi] : words[wi];
        if (ctx.measureText(probe).width > maxW && line) {
          ctx.fillText(line, PAD, yy);
          yy += lineH;
          line = words[wi];
        } else {
          line = probe;
        }
      }
      if (line) ctx.fillText(line, PAD, yy);
      return;
    }

    // RECENT header
    ctx.setFont(FONT.small);
    ctx.fillText('RECENT', PAD, ly.y);
    ly.gap(GAP + 4);

    var minRowH = compact ? 56 : 72;
    var availH = H - ly.y - PAD;
    var maxRows = Math.max(1, Math.floor(availH / minRowH));
    // expand rows to fill the full vertical space when the list is full
    var sessionRowH = filtered.length >= maxRows ? Math.floor(availH / maxRows) : minRowH;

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

    var now = env.system && env.system.time
      ? (env.system.time instanceof Date ? env.system.time : new Date(env.system.time))
      : new Date();

    var live = _liveSessions(env);

    ctx.clip(0, ly.y, W, availH);
    for (var vi = 0; vi < maxRows && vi + scroll < filtered.length; vi++) {
      var it = filtered[vi + scroll];
      var iy = ly.y + vi * sessionRowH;
      var isPressed = env.input.pressed === 'sess:' + it.id;
      var isLive = !!(live && live[it.id]);

      if (isPressed) {
        ctx.fillRect(0, iy, W, sessionRowH);
        ctx.setColor('#FFFFFF');
      }

      var dateStr = _formatAge(it.mtime, now.getTime());
      ctx.setFont(compact ? FONT.small : FONT.body);
      var tm = ctx.measureText('Mg');
      var titleY = iy + Math.floor((sessionRowH - tm.height) / 2);

      ctx.setFont(FONT.small);
      var dateW = dateStr ? ctx.measureText(dateStr).width : 0;
      var dateGap = dateStr ? GAP : 0;

      if (isLive) {
        ctx.fillCircle(PAD / 2, iy + Math.floor(sessionRowH / 2), 3);
      }

      ctx.setFont(compact ? FONT.small : FONT.body);
      var title = truncateText(ctx, it.title, W - PAD * 2 - dateW - dateGap);
      ctx.fillText(title, PAD, titleY);

      if (dateStr) {
        ctx.setFont(FONT.small);
        ctx.fillText(dateStr, W - PAD - dateW, titleY + 2);
      }

      if (isPressed) ctx.setColor('#000000');
      env.hitZone(0, iy, W, sessionRowH, 'sess:' + it.id);

      if (env.input.hit === 'sess:' + it.id) {
        ctx.unclip();
        this._launchSession(env, it.id);
        return;
      }
    }
    ctx.unclip();
  },

  destroy(env) { env.cancelTimers(); }
};
