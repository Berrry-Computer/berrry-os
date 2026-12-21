// Agents — Claude/Codex session browser + launcher.
// Kept as app.claude for launcher compatibility.
var AGENTS = require('_agents');
var CODEX_TITLES = require('_codex_titles');
var CLAUDE_TITLES = require('_claude_titles');
var SEARCH = require('./_search.js');
var BELL = require('./_termbell.js');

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
  var months = MONTH_ABBR;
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

// Memoized merged session list (see _sessions).
var SESSIONS_TTL_MS = 5000;
var _listCache = null;

// The prompt takes keys the moment the page shows only on a hardware keyboard
// host. A soft (A142, iOS) or overlay (Kindle) keyboard would cover half the
// screen before the user asked for it, so there the field waits for a tap.
function _autoFocus(env) {
  if (env.capabilities && env.capabilities.overlayKeyboard) return false;
  return !!(env.system && env.system.hardwareKeyboard);
}

var HINT = 'Type a question and tap New, or resume a session below.';

// Live-session map: which session ids currently have an alive terminal tab.
// Terminal publishes {"provider:sessionId": tabIdx} into
// env.cacheShared('sessionTabs').
// we filter by env.termAlive(tabIdx) since the map can hold stale slots after
// claude exits but bash stays. A tab whose agent rang for input
// (service.term_bell) maps to 'bell' instead of true.
function _liveSessions(env) {
  var map = env.cacheShared('sessionTabs');
  if (!map || typeof map !== 'object') return null;
  var live = {};
  for (var key in map) {
    var tab = map[key];
    if (typeof tab === 'number' && env.termAlive(tab)) {
      live[key] = BELL.mark(env, tab) ? 'bell' : true;
    }
  }
  return live;
}

// The provider a New session starts with is a setting (Settings > Agent).
function _newProvider(env) { return AGENTS.defaultProvider(env); }

module.exports = {
  name: 'app.claude',
  params: {},

  init(env) {
    initState(env, {
      query: '',
      scroll: 0
    });
    // Field focus is per visit: never reopen a keyboard from a saved state.
    env.state.focus = null;
    env.state.showProjects = false;
    _listCache = null;
    // The provider picker moved to Settings > Agent: carry an old pick over once.
    if (env.state.provider) {
      var shared = readSharedSettings(env);
      if (!shared.agent) { shared.agent = env.state.provider; writeSharedSettings(env, shared); }
      delete env.state.provider;
    }
    // Stale-handoff guard: if a previous nav was abandoned, clear before user can re-enter terminal naked.
    AGENTS.clearHandoff(env);
  },

  // Input runs through onInput so keystrokes arrive on the batch path the runner
  // actively drives (render() is draw-only). The prompt field is driven here via
  // fieldInput; render() paints it with managed:true so it does not re-apply the
  // same keys. Taps resolve against the hit zones the previous render registered.
  onInput(events, env) {
    var before = env.state.query || '';
    var r = this._onInput(events, env);
    // Tell the launcher the search emptied (it returns a type-anywhere jump
    // to the page it came from).
    if (before && !(env.state.query || '') && isEmbedded(env) && env.cacheShared) {
      env.cacheShared('agentQueryCleared', true);
    }
    return r;
  },

  _onInput(events, env) {
    var self = this;
    var s = env.state;
    // Embedded (home page -1), env.render still dispatches our onInput, but the
    // home launcher receives row taps and + New and forwards them once through
    // cacheShared('agentPanelAction'); handling a direct copy too launched a
    // session twice. Keys are ours only on focus-aware hosts (the launcher
    // skips typing there); legacy hosts leave the query to the launcher.
    if (isEmbedded(env) && !events.forwarded) {
      if (!env.hasFocus) return false;
      events = (events || []).filter(function(ev) {
        var h = ev.hit;
        return !(h === 'new_agent' || (typeof h === 'string' &&
          (h.indexOf('sess:') === 0 || h.indexOf('app:') === 0 || h.indexOf('sr:') === 0)));
      });
      if (!events.length) return false;
    }
    return eachInputEvent(env, events, function(env) {
      if (s.fxSessionId && env.input && env.input.key === 'Escape') { s.fxSessionId = null; s.query = ''; return true; }
      // Escape / Back with a tapped-in field closes the keyboard first.
      if (s.focus === 'search' && !_autoFocus(env) && env.input &&
          (env.input.key === 'Escape' || env.input.key === 'Back')) {
        s.focus = null;
        if (env.hideKeyboard) env.hideKeyboard();
        return claimed();
      }
      // Embedded search: Escape / Back clears a typed query first.
      if (isEmbedded(env) && s.query && env.input &&
          (env.input.key === 'Escape' || env.input.key === 'Back')) {
        s.query = ''; s.scroll = 0;
        return claimed();
      }
      // The project list closes before Back leaves the screen.
      if (s.showProjects && env.input && (env.input.key === 'Escape' || env.input.key === 'Back')) {
        s.showProjects = false;
        return claimed();
      }
      // Back: header tap / Escape / hardware back.
      if (handleBack(env)) return true;

      var input = env.input || {};

      // The Mac: project, missing CLI and sign-in buttons (macPanel).
      if (typeof input.hit === 'string' && _macHit(env, s, input.hit)) return true;

      // The launcher opened an app match from our search.
      if (input.hit === 'clear_query') { s.query = ''; s.scroll = 0; s.focus = null; return true; }

      // + New button.
      if (input.hit === 'new_agent') {
        var p = s.query; s.query = ''; s.scroll = 0;
        self._launchSession(env, s.fxSessionId || '', p, _newProvider(env));
        return true;
      }

      // Search result (Android app, contact, note).
      if (typeof input.hit === 'string' && input.hit.indexOf('sr:') === 0) {
        if (SEARCH.open(env, input.hit)) { s.query = ''; s.scroll = 0; s.focus = null; }
        return true;
      }

      // App match row (full app; embedded, the launcher opens it).
      if (typeof input.hit === 'string' && input.hit.indexOf('app:') === 0) {
        var apps = (env.cacheShared('homeSearchApps') || {}).apps || [];
        var ai = parseInt(input.hit.slice(4), 10);
        for (var aj = 0; aj < apps.length; aj++) {
          if (apps[aj].i === ai) { s.query = ''; env.navigate(apps[aj].spec); return true; }
        }
        return false;
      }

      // Existing session row -> resume that provider's session.
      if (typeof input.hit === 'string' && input.hit.indexOf('sess:') === 0) {
        var rowKey = input.hit.slice(5);
        var ci = rowKey.indexOf(':');
        if (ci > 0) {
          self._launchSession(env, rowKey.slice(ci + 1), '', rowKey.slice(0, ci));
          return true;
        }
      }

      // Prompt field keystrokes (input half; render draws it managed).
      var before = s.query;
      var res = fieldInput(env, s, 'query', {
        id: 'search', focused: _autoFocus(env), multiline: true, submitOnEnter: true, prose: true,
        placeholder: s.fxSessionId ? 'Continuation prompt + Enter' : 'Search apps, or prompt + Enter'
      });
      if (res.submitted) {
        var p2 = s.query; s.query = ''; s.scroll = 0;
        self._launchSession(env, s.fxSessionId || '', p2, _newProvider(env));
        return true;
      }
      if (s.query !== before) { s.scroll = 0; return true; }
      if (res.repaint || ((input.key === 'ArrowUp' || input.key === 'ArrowDown') && s.query)) return true;

      // List scroll.
      if (input.key === 'ArrowDown') { s.scroll++; return true; }
      if (input.key === 'ArrowUp' && s.scroll > 0) { s.scroll--; return true; }
      var sw = input.swipe;
      if (sw && sw.active) {
        if (sw.dir === 'up') { s.scroll++; return true; }
        if (sw.dir === 'down' && s.scroll > 0) { s.scroll--; return true; }
      }
      return false;
    });
  },

  // Rescanning both session trees (FUSE readDirStat + the codex y/m/d walk +
  // the title-map env.cache round-trip) on every render made typing in the
  // query field lag behind the keyboard. Keystrokes only filter, so reuse the
  // list for a few seconds; init() drops it so re-entering the app is fresh.
  _sessions: function(env) {
    var now = Date.now();
    if (_listCache && now - _listCache.at < SESSIONS_TTL_MS) return _listCache.list;
    var sessions = this._claudeSessions(env).concat(this._codexSessions(env), this._fxSessions(env), AGENTS.antigravitySessions(env), AGENTS.grokSessions(env));
    sessions.sort(function(a, b) { return b.mtime - a.mtime; });
    for (var i = 0; i < sessions.length; i++) {
      var it = sessions[i];
      it.hay = ((it.title || '') + ' ' + it.id + ' ' + it.provider).toLowerCase();
    }
    _listCache = { at: now, list: sessions };
    return sessions;
  },

  _fxSessions: function(env) {
    var root = AGENTS.sessionsDir(env, 'fx');
    if (!root) return [];
    var entries = env.fs.readDirStat(root) || [], out = [];
    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i], id = entry.name;
      if (!entry.isDir || typeof id !== 'string' || !/^[A-Za-z0-9_.-]{1,255}$/.test(id) || id === '.' || id === '..') continue;
      try {
        var path = root + '/' + id;
        var manifest = JSON.parse(env.fs.readHead(path + '/session.json', 65537) || 'null');
        // Fx 0.4.x wrote schema 3 (event_log_v1) with the title in display.json;
        // Fx v0.0.14 writes schema 4 with the title in the manifest itself.
        if (!manifest || manifest.id !== id || typeof manifest.updated_at_ms !== 'number' || !isFinite(manifest.updated_at_ms)) continue;
        if (!(manifest.schema_version === 3 && manifest.storage_format === 'event_log_v1') && manifest.schema_version !== 4) continue;
        var title = 'Untitled session';
        if (typeof manifest.title === 'string' && manifest.title.trim()) title = manifest.title.slice(0,240);
        try {
          var display = JSON.parse(env.fs.readHead(path + '/display.json', 16385) || 'null');
          if (display && display.schema_version === 1 && typeof display.title === 'string' && display.title.trim()) title = display.title.slice(0,240);
        } catch (_) {}
        out.push({provider:'fx', id:id, title:title, mtime:manifest.updated_at_ms});
      } catch (_) { /* Concurrent writes and incomplete sessions are retried next render. */ }
    }
    return out.concat(this._fxLogSessions(env, root + '/v2'));
  },

  // Fx v0.0.20 keeps each session as one append-only log,
  // sessions/v2/<id>/log.jsonl: lines {"v":1,"seq":N,"ts":ms,"kind":...}.
  // The first is session_created (id, role); the title is a `set` line with
  // key "title" and a JSON string value, the newest one wins.
  _fxLogSessions: function(env, root) {
    var entries = env.fs.readDirStat(root) || [], out = [];
    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i], id = entry.name;
      if (!entry.isDir || typeof id !== 'string' || !/^[A-Za-z0-9_.-]{1,255}$/.test(id) || id === '.' || id === '..') continue;
      try {
        var path = root + '/' + id + '/log.jsonl';
        var head = env.fs.readHead(path, 65536) || '';
        var tail = env.fs.readTail ? (env.fs.readTail(path, 65536) || '') : '';
        var first = JSON.parse(head.split('\n')[0] || 'null');
        if (!first || first.v !== 1 || first.kind !== 'session_created' || first.id !== id) continue;
        if (first.role && first.role !== 'root') continue;
        var title = 'Untitled session', mtime = typeof first.ts === 'number' ? first.ts : 0;
        // A cut line at either end of a window fails to parse and is skipped.
        var lines = head.split('\n').concat(tail.split('\n'));
        for (var j = 0; j < lines.length; j++) {
          if (!lines[j] || lines[j].charAt(0) !== '{') continue;
          var line;
          try { line = JSON.parse(lines[j]); } catch (_) { continue; }
          if (!line || line.v !== 1) continue;
          if (typeof line.ts === 'number' && isFinite(line.ts) && line.ts > mtime) mtime = line.ts;
          if (line.kind === 'set' && line.key === 'title' && typeof line.value === 'string' && line.value.trim()) title = line.value.slice(0,240);
        }
        out.push({provider:'fx', id:id, title:title, mtime:mtime});
      } catch (_) { /* Retried next render. */ }
    }
    return out;
  },

  _claudeSessions: function(env) {
    var SESSIONS_DIR = AGENTS.sessionsDir(env, 'claude');
    if (!SESSIONS_DIR) return [];
    // Per-file title cache keyed by (id, mtime). readDirStat is cheap; the
    // 64KB readHead + JSON.parse per file is not — at ~40+ sessions, doing
    // it every frame during a swipe burned enough alloc to push the old JSC
    // engine into a GC/JIT failure. Cache survives hot reload, dies on process restart.
    var dir = env.fs.stat(SESSIONS_DIR);
    if (!dir || !dir.isDir) {
      env.scratch('claudeSessionsError', null);
      return [];
    }
    var entries = env.fs.readDirStat(SESSIONS_DIR);
    if (!entries) {
      env.scratch('claudeSessionsError', 'Claude sessions not readable');
      return [];
    }
    env.scratch('claudeSessionsError', null);

    var titles = env.cache('titles') || {};
    var out = [];
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i];
      var fn = e.name;
      if (e.isDir) continue;
      if (fn.length < 7 || fn.substring(fn.length - 6) !== '.jsonl') continue;
      var id = fn.substring(0, fn.length - 6);
      var mtime = e.mtime || 0;
      var c = CLAUDE_TITLES.title(env, SESSIONS_DIR + '/' + fn, mtime, titles[id]);
      titles[id] = c;
      var title = c.title;
      out.push({ provider: 'claude', id: id, title: title, mtime: mtime });
    }
    env.cache('titles', titles);
    out.sort(function(a, b) { return b.mtime - a.mtime; });  // newest first
    return out;
  },

  _codexSessions: function(env) {
    var CODEX_SESSIONS_DIR = AGENTS.sessionsDir(env, 'codex');
    if (!CODEX_SESSIONS_DIR) return [];
    // The Mac: Codex's own thread index (state_5.sqlite, read only by the
    // host), filtered to this window's project; the rollout walk below when
    // there is no index. No project: nothing to list.
    var cwdOnly = null;
    if (AGENTS.platformOf(env) === 'mac') {
      cwdOnly = AGENTS.agentCwd(env, 'codex');
      if (!cwdOnly) return [];
      var threads = env.agentHost && env.agentHost.codexThreads
        ? env.agentHost.codexThreads(AGENTS.codexHome(env), cwdOnly) : null;
      if (threads && threads.length !== undefined) {
        return threads.map(function(t) {
          return { provider: 'codex', id: t.id, title: t.title || '(codex session)', mtime: t.mtime || 0 };
        });
      }
    }
    var out = [];
    var base = env.fs.stat(CODEX_SESSIONS_DIR);
    if (!base || !base.isDir) {
      env.scratch('codexProbe', null);
      env.scratch('codexSessionsError', null);
      return out;
    }
    var years = env.fs.readDirStat(CODEX_SESSIONS_DIR);
    if (!years) {
      env.scratch('codexProbe', 'readDirStat returned null for ' + CODEX_SESSIONS_DIR);
      env.scratch('codexSessionsError', 'Codex sessions not readable');
      return out;
    }
    env.scratch('codexSessionsError', null);

    var titles = env.cache('codexTitles:v3') || {};
    var rolloutCount = 0;
    for (var yi = 0; yi < years.length; yi++) {
      if (!years[yi].isDir) continue;
      var yname = years[yi].name || '';
      if (!yname) continue;
      var ydir = CODEX_SESSIONS_DIR + '/' + yname;
      var months = env.fs.readDirStat(ydir) || [];
      for (var mi = 0; mi < months.length; mi++) {
        if (!months[mi].isDir) continue;
        var mname = months[mi].name || '';
        if (!mname) continue;
        var mdir = ydir + '/' + mname;
        var days = env.fs.readDirStat(mdir) || [];
        for (var di = 0; di < days.length; di++) {
          if (!days[di].isDir) continue;
          var dname = days[di].name || '';
          if (!dname) continue;
          var ddir = mdir + '/' + dname;
          var files = env.fs.readDirStat(ddir) || [];
          for (var fi = 0; fi < files.length; fi++) {
            var e = files[fi];
            var fn = e.name || '';
            if (e.isDir || fn.indexOf('rollout-') !== 0 || fn.substring(fn.length - 6) !== '.jsonl') continue;
            rolloutCount++;
            var m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/.exec(fn);
            if (!m) continue;
            var id = m[1];
            var path = ddir + '/' + fn;
            var mtime = e.mtime || 0;
            var c = CODEX_TITLES.title(env, path, mtime, titles[id]);
            if (cwdOnly) {
              // session_meta, the rollout's first line, names its cwd.
              if (c.cwd === undefined) {
                var m0 = /"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec((env.fs.readHead(path, 16384) || '').split('\n')[0]);
                try { c.cwd = m0 ? JSON.parse('"' + m0[1] + '"') : null; } catch (_) { c.cwd = null; }
              }
              titles[id] = c;
              if (c.cwd !== cwdOnly) continue;
            }
            titles[id] = c;
            out.push({ provider: 'codex', id: id, title: c.title, mtime: mtime });
          }
        }
      }
    }
    env.cache('codexTitles:v3', titles);
    out.sort(function(a, b) { return b.mtime - a.mtime; });
    env.scratch('codexProbe', 'years=' + years.length + ' rollouts=' + rolloutCount + ' sessions=' + out.length);
    return out;
  },

  _launchSession: function(env, sessionId, prompt, provider) {
    provider = provider || AGENTS.defaultProvider(env);
    if (provider === 'fx' && sessionId && !(prompt || '').trim()) {
      env.state.fxSessionId = sessionId;
      env.state.query = '';
      env.state.focus = 'search';
      if (env.showKeyboard) env.showKeyboard('prose');
      return;
    }
    env.state.fxSessionId = null;
    env.state.focus = null;
    var action = sessionId ? 'resume' : 'new';
    var id = sessionId || (provider === 'claude' ? _uuid() : '');
    AGENTS.handoff(env, {
      provider: provider,
      action: action,
      sessionId: id,
      prompt: prompt || '',
      cwd: AGENTS.agentCwd(env, provider)
    });
    env.navigate('app.terminal@full()');
  },

  // Retained tree (uiTreeMode): header, hint, prompt row and session list
  // as cards. Embedded (home page -1) and hosts without a layer engine paint
  // the same tree from render().
  layout(env) { return uiTreeMode(env) ? agentTree(this, env) : null; },

  render(ctx, env) {
    ctx.clear(THEME.bg);
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, agentTree(this, env));
  },

  destroy(env) { env.cancelTimers(); }
};

// Press feedback dep: where the finger landed, while it is down inside the
// rect (pressing() reads the same held-finger state), or the zone a still
// finger holds: Android clears touch.down before a frame, so a held row only
// shows through pressedId(), the input kernel's finger.
function _pressSig(env, x, y, w, h) {
  var t = env.input && env.input.touch;
  if (t && pressing(env, x, y, w, h)) return t.downX + ',' + t.downY;
  var f = typeof __runtime !== 'undefined' && __runtime.finger ? __runtime.finger() : null;
  return f && f.hit && !f.drag ? 'held:' + f.hit : null;
}

function agentTree(self, env) {
  var s = env.state;
  var W = env.w, H = env.h;
  var compact = isEmbedded(env);

  // Embedded (home page -1). Focus-aware hosts deliver keys to this panel, so
  // the prompt lives in our state. Legacy hosts (no env.hasFocus) leave input
  // to the launcher, which publishes its query as cacheShared('agentQuery');
  // read it into a view object, since the embedded panel and the full app are
  // the same singleton. Panel taps the launcher received arrive through
  // cacheShared('agentPanelAction') and run through our onInput.
  var fs = s;
  if (compact && !env.hasFocus) {
    var hq = env.cacheShared('agentQuery');
    fs = { query: typeof hq === 'string' ? hq : '' };
  }
  // The launcher left page -1: drop the tapped-in focus with it.
  if (compact && env.cacheShared('agentPanelBlur')) {
    env.cacheShared('agentPanelBlur', null);
    s.focus = null;
  }
  var panelAction = compact ? env.cacheShared('agentPanelAction') : null;
  if (panelAction) {
    env.cacheShared('agentPanelAction', null);
    if (fs !== s && panelAction === 'new_agent') s.query = fs.query;
    var forwarded = [{ hit: panelAction }];
    forwarded.forwarded = true;
    self.onInput(forwarded, env);
  }
  // Type anywhere: the launcher jumped to this page on a printable key. That
  // key was the nav top's (nothing was focused yet; our {focus:true} seed
  // lands in this very render), so it hands it over to be typed here.
  var typed = compact && fs === s ? env.cacheShared('agentPanelType') : null;
  if (typed) env.cacheShared('agentPanelType', null);
  // Only this frame's key: one left over (the jump was overtaken by a
  // navigation before we rendered) must not type itself later.
  if (typed && !(Date.now() - (typed.ts || 0) < 2000)) typed = null;
  if (typed) {
    var fwdKey = [{ kind: 'key', key: typed.key, text: typed.text,
                    keyCode: typed.keyCode, rawKeyCode: typed.rawKeyCode }];
    fwdKey.forwarded = true;
    self.onInput(fwdKey, env);
  }

  var mc = env._ctx;
  mc.save();

  // Header + hint (full app only). Embedded on home page -1 it is a plain
  // search bar: no title, the field sits at the top.
  var ly;
  if (compact) {
    ly = layoutY(GAP * 2);
  } else {
    ly = layoutY(uiHeaderHeight(env, _headerOpts(env)));
    ly.gap();
  }
  var hintTop = uiHeaderHeight(env, _headerOpts(env));
  // The Mac: no project / no CLI / the project list take the whole body.
  var panel = compact ? null : macPanel(env, s);
  if (panel && panel.full) {
    return ui.zstack({ key: 'agent' }, [
      ui.header(env, 'Agent', _headerOpts(env)),
      _panelCard(env, panel, hintTop, H - hintTop)
    ]);
  }
  mc.setFont(FONT.small);
  var hintText = panel && panel.line ? panel.line : HINT;
  var hintLines = compact ? [] : wrapText(mc, hintText, W - PAD * 2).slice(0, 2);
  var hintLH = textHeight(mc) + 4;
  var hintY = ly.y;
  if (!compact) {
    ly.gap(hintLH * hintLines.length);
    ly.gap(GAP);
  }

  // Prompt field + new-session button share one row. Typing filters the
  // list; Enter (or tapping + New) kicks off a session, using the query as
  // the initial prompt (empty query = plain shell start). The field
  // auto-expands as a long prompt wraps; the button stays anchored top-right.
  var maxLines = compact ? 3 : 5;
  // Field flexes; New starts the Settings > Agent provider (named on the key
  // when more than one is installed). Existing session rows keep their own.
  var newLabel = s.fxSessionId ? 'Resume'
    : (AGENTS.launchable(env).length > 1 ? 'New ' + AGENTS.shortLabel(_newProvider(env)) : 'New');
  mc.setFont(FONT.body, 'bold');   // the New key's label is bold (filled)
  var row = layoutX(PAD, W - PAD * 2).split([-1, buttonWidth(mc, newLabel)], GAP);
  mc.setFont(FONT.body);
  var fieldX = row[0].x, fieldW = row[0].w;
  var autoFocus = _autoFocus(env);
  var placeholder = s.fxSessionId ? 'Continuation prompt + Enter' : 'Search apps, or prompt + Enter';
  var fieldOpts = { focused: autoFocus, multiline: true, maxLines: maxLines, placeholder: placeholder };
  // One line of field == the New key's height, so the pair reads as one
  // bar; extra wrapped lines grow the field downward only.
  var keyH = Math.max(48, FONT.body + PAD);
  var fieldH = Math.max(keyH, textFieldHeight(mc, fs.query, fieldW, fieldOpts));
  var fieldY = ly.reserve(fieldH);
  var rowH = Math.max(fieldH, keyH);
  ly.gap(GAP * 2);

  // Search results: matching apps (Berrry, then Android) as an icon strip
  // like the dashboard's recents, then contact / note groups, then sessions.
  var q = (fs.query || '').toLowerCase();
  // The Mac app searches its sessions only (no launcher, contacts or notes).
  var found = env.projects ? { strip: [], iconSize: 72, groups: [] } : SEARCH.results(env, q);
  var appMatches = found.strip;
  var stripY = ly.y, stripH = 0, iconSize = 0, slotW = 0;
  if (appMatches.length) {
    iconSize = found.iconSize;
    slotW = Math.floor((W - PAD * 2) / SEARCH.STRIP_MAX);
    mc.setFont(FONT.small);
    stripH = iconSize + GAP + textHeight(mc) + GAP + RULE;
    ly.gap(stripH);
    ly.gap(GAP * 2);
  }
  var groupsY = ly.y, groupsH = 0;
  var resRowH = Math.max(52, Math.min(80, uiMinTouchPx(env)));
  mc.setFont(FONT.small);
  var labelH = textHeight(mc) + GAP;
  for (var gi = 0; gi < found.groups.length; gi++) groupsH += labelH + found.groups[gi].rows.length * resRowH + GAP;
  if (groupsH) { groupsH += RULE; ly.gap(groupsH); ly.gap(GAP * 2); }
  // Android lists, contacts and icons land asynchronously: tick until done.
  if (q && SEARCH.pending()) env.timer(400);
  var listTop = ly.y;

  var sessions = self._sessions(env);
  var claudeErr = env.scratch('claudeSessionsError');
  var codexErr = env.scratch('codexSessionsError');
  var err = sessions.length === 0 ? (claudeErr || codexErr) : null;
  var probe = env.scratch('codexProbe');
  var filtered = sessions.filter(function(it) {
    if (!q) return true;
    return it.hay.indexOf(q) >= 0;
  });

  // Session rows should meet the physical touch target on high-density LCDs,
  // but keep the established compact sizes on the 600x800 baseline.
  // Rows start one gap below the top of the Recent label (as before: its
  // height is not added).
  var rowsTop = listTop + GAP + 4;
  var baseRowH = compact ? 56 : 72;
  var lcdRowH = compact ? 92 : 112;
  var minRowH = Math.max(baseRowH, Math.min(lcdRowH, uiMinTouchPx(env)));
  var availH = H - rowsTop - PAD;
  var maxRows = Math.max(1, Math.floor(availH / minRowH));
  // expand rows to fill the full vertical space when the list is full
  var sessionRowH = filtered.length >= maxRows ? Math.floor(availH / maxRows) : minRowH;

  var showList = !err && filtered.length > 0;
  if (showList && !compact) s.scroll = clampScroll(s.scroll, filtered.length, maxRows);
  var scroll = compact ? 0 : s.scroll;

  var now = env.system && env.system.time
    ? (env.system.time instanceof Date ? env.system.time : new Date(env.system.time))
    : new Date();
  var live = _liveSessions(env);
  var visible = showList ? filtered.slice(scroll, scroll + maxRows) : [];
  mc.restore();

  // A tapped-in field asserts the keyboard every frame (inputField does it
  // while drawing; a retained card does not draw every frame).
  // A Home Screen widget's search bar / Spotlight (app.agentlink@full?search=1)
  // asks for the field with the keyboard up, once.
  var wantSearch = env.cacheShared && env.cacheShared('_agentSearchFocus');
  if (wantSearch && !isEmbedded(env)) {
    env.cacheShared('_agentSearchFocus', null);
    if (Date.now() - wantSearch < 10000) fs.focus = 'search';
  }
  var focused = autoFocus || fs.focus === 'search';
  if (focused && env.showKeyboard) env.showKeyboard('prose');

  var kids = [];
  if (!compact) kids.push(ui.header(env, 'Agent', _headerOpts(env)));
  if (!compact) kids.push(ui.canvas({
    key: 'hint', x: 0, y: hintTop, w: W, h: Math.max(1, fieldY - hintTop), origin: 'widget', zones: true,
    deps: [W, hintTop, hintY, fieldY, hintLines, panel ? panel.lineHit || '' : ''], transition: _UI_CUT,
    draw: function(ctx) {
      ctx.setColor(THEME.bg); ctx.fillRect(0, hintTop, W, fieldY - hintTop);   // opaque card
      ctx.setColor(THEME.ink);
      ctx.setFont(FONT.small, panel && panel.line ? 'bold' : undefined);
      for (var hi = 0; hi < hintLines.length; hi++) ctx.fillText(hintLines[hi], PAD, hintY + hi * hintLH);
      // A one-line notice (not signed in) is the hint itself: tap = its action.
      if (panel && panel.line && panel.lineHit) env.hitZone(0, hintTop, W, fieldY - hintTop, panel.lineHit);
    }
  }).enter({ opacity: 1, scale: 1 }));

  kids.push(ui.canvas({
    key: 'prompt', x: 0, y: fieldY, w: W, h: rowH, origin: 'widget', zones: true,
    deps: [W, fieldY, fieldX, fieldW, fieldH, keyH, row[1].x, row[1].w, newLabel, fs.query, focused,
           placeholder, maxLines,
           JSON.stringify(env.cache('_fieldCursor:search') || null),
           JSON.stringify(env.cache('_fieldSelection:search') || null),
           _pressSig(env, 0, fieldY, W, rowH)],
    transition: _UI_CUT,
    draw: function(ctx) {
      ctx.setColor(THEME.bg); ctx.fillRect(0, fieldY, W, rowH);   // opaque card
      ctx.setColor(THEME.ink);
      ctx.setFont(FONT.body);
      inputField(ctx, env, fs, 'query', {
        id: 'search',
        x: fieldX,
        y: fieldY,
        w: fieldW,
        h: fieldH,
        focused: autoFocus,
        multiline: true,
        prose: true,
        maxLines: maxLines,
        managed: true,
        placeholder: placeholder
      });
      drawButton(ctx, env, newLabel, row[1].x, fieldY, row[1].w, keyH, 'new_agent', { filled: true, size: FONT.body });
    }
  }).enter({ opacity: 1, scale: 1 }));

  if (appMatches.length) {
    var appSig = appMatches.map(function(a) {
      return [a.hit, a.pkg ? !!SEARCH.droidIcon(env, a.pkg) : 1];
    });
    kids.push(ui.canvas({
      key: 'apps', x: 0, y: stripY, w: W, h: stripH, origin: 'widget', zones: true,
      deps: [W, stripY, stripH, iconSize, slotW, appSig, _pressSig(env, 0, stripY, W, stripH)],
      transition: _UI_CUT,
      draw: function(ctx) {
        ctx.setColor(THEME.bg); ctx.fillRect(0, stripY, W, stripH);   // opaque card
        for (var ai = 0; ai < appMatches.length; ai++) {
          var a = appMatches[ai], sx = PAD + ai * slotW;
          var ix = sx + Math.floor((slotW - iconSize) / 2);
          if (pressing(env, sx, stripY, slotW, stripH - RULE) || pressedId(env, a.hit)) {
            var pp = Math.max(2, Math.floor(iconSize / 12));
            ctx.setColor('#d0d0d0'); ctx.fillRect(ix - pp, stripY - pp, iconSize + pp * 2, iconSize + pp * 2);
          }
          if (a.spec) env.renderIcon(a.spec, { x: ix, y: stripY, w: iconSize, h: iconSize });
          else _droidTile(ctx, env, a, ix, stripY, iconSize);
          ctx.setColor(THEME.ink);
          ctx.setFont(FONT.small);
          var lab = truncateText(ctx, a.title, slotW - GAP);
          ctx.fillText(lab, sx + Math.floor((slotW - ctx.measureText(lab).width) / 2), stripY + iconSize + GAP);
          env.hitZone(sx, stripY, slotW, stripH - RULE, a.hit);
        }
        ctx.fillRect(PAD, stripY + stripH - RULE, W - PAD * 2, RULE);
      }
    }).enter({ opacity: 1, scale: 1 }));
  }

  if (groupsH) {
    var groups = found.groups;
    kids.push(ui.canvas({
      key: 'results', x: 0, y: groupsY, w: W, h: groupsH, origin: 'widget', zones: true,
      deps: [W, groupsY, groupsH, resRowH, JSON.stringify(groups), _pressSig(env, 0, groupsY, W, groupsH)],
      transition: _UI_CUT,
      draw: function(ctx) {
        ctx.setColor(THEME.bg); ctx.fillRect(0, groupsY, W, groupsH);   // opaque card
        ctx.setColor(THEME.ink);
        var gy = groupsY;
        for (var g = 0; g < groups.length; g++) {
          ctx.setFont(FONT.small);
          sectionLabel(ctx, env, groups[g].label, gy);
          gy += labelH;
          for (var r = 0; r < groups[g].rows.length; r++) {
            var row = groups[g].rows[r];
            var down = pressing(env, 0, gy, W, resRowH) || pressedId(env, row.hit);
            if (down) { ctx.fillRect(0, gy, W, resRowH); ctx.setColor(THEME.bg); }
            ctx.setFont(FONT.small);
            var metaW = row.meta ? ctx.measureText(row.meta).width : 0;
            if (row.meta) rightText(ctx, row.meta, gy + Math.floor((resRowH - FONT.small) / 2), W);
            ctx.setFont(FONT.body);
            ctx.fillText(truncateText(ctx, row.title, W - PAD * 2 - metaW - GAP * 2), PAD,
                         gy + Math.floor((resRowH - FONT.body) / 2));
            if (down) ctx.setColor(THEME.ink);
            env.hitZone(0, gy, W, resRowH, row.hit);
            gy += resRowH;
          }
          gy += GAP;
        }
        ctx.fillRect(PAD, groupsY + groupsH - RULE, W - PAD * 2, RULE);
      }
    }).enter({ opacity: 1, scale: 1 }));
  }

  var rowSig = visible.map(function(it) {
    var rowKey = it.provider + ':' + it.id;
    return [rowKey, it.title, _formatAge(it.mtime, now.getTime()), live ? live[rowKey] || false : false];
  });
  kids.push(ui.canvas({
    key: 'list', x: 0, y: listTop, w: W, h: Math.max(1, H - listTop), origin: 'widget', zones: true,
    deps: [W, H, listTop, compact, err, probe, sessions.length, filtered.length, fs.query, scroll,
           sessionRowH, maxRows, rowSig, _pressSig(env, 0, rowsTop, W, availH)],
    transition: _UI_CUT,
    draw: function(ctx) {
      ctx.setColor(THEME.bg); ctx.fillRect(0, listTop, W, H - listTop);   // opaque card
      ctx.setColor(THEME.ink);
      drawSessionList(ctx, env, {
        compact: compact, err: err, probe: probe, sessions: sessions, filtered: filtered,
        query: fs.query, listTop: listTop, rowsTop: rowsTop, availH: availH, maxRows: maxRows,
        sessionRowH: sessionRowH, scroll: scroll, now: now, live: live
      });
    }
  }).enter({ opacity: 1, scale: 1 }));
  return ui.zstack({ key: 'agent' }, kids);
}

// An Android app in the search strip: its launcher icon as dithered luma,
// or a monogram while it loads (or if it can't be rasterized).
function _droidTile(ctx, env, a, x, y, size) {
  var luma = SEARCH.droidIcon(env, a.pkg);
  if (luma) {
    ctx.blitLuma(luma, SEARCH.ICON_S, SEARCH.ICON_S, x, y, size, size, { dither: 'bayer', levels: 4 });
    return;
  }
  ctx.setColor(THEME.ink);
  ctx.setLineWidth(RULE); ctx.strokeRect(x, y, size, size); ctx.setLineWidth(1);
  ctx.setFont(FONT.title, 'bold');
  var ch = String(a.title || '?').charAt(0).toUpperCase();
  ctx.fillText(ch, x + Math.floor((size - ctx.measureText(ch).width) / 2), y + Math.floor((size - FONT.title) / 2));
}

// ---- the Mac (Berrry Agent.app): project, missing CLI, sign-in ------------
// docs/mac-berrry-os.md section 6. One window = one project; the header
// names it and opens the project list. Gated on env.projects (the Mac host).

function _headerOpts(env) {
  if (!env.projects || isEmbedded(env)) return undefined;
  var i = AGENTS.macInfo(env);
  return { subtitle: i && i.project ? _tildePath(i.project, i.home) : 'No project',
           action: { id: 'proj_menu', label: 'Projects' } };
}

function _tildePath(p, home) {
  return home && p.indexOf(home + '/') === 0 ? '~' + p.slice(home.length) : p;
}

// null, or {full: true, title, body, buttons: [{label, id, filled}],
// rows: [{label, meta, id}], hint} for the whole body, or {line, lineHit}
// for a one-line notice above the prompt.
function macPanel(env, s) {
  if (!env.projects || AGENTS.platformOf(env) !== 'mac') return null;
  var i = AGENTS.macInfo(env) || {};
  var recent = (s.showProjects || !i.project) ? (env.projects.recent() || []) : [];
  var rows = recent.filter(function(r) { return r.path !== i.project; }).slice(0, 8).map(function(r, k) {
    return { label: r.name, meta: (r.open ? 'open · ' : '') + _tildePath(r.path, i.home), id: 'proj:' + k, path: r.path };
  });
  if (s.showProjects || !i.project) {
    env.scratch('projRows', rows);
    return { full: true, title: i.project ? 'Projects' : 'Open a project',
      body: 'Each project opens in its own window. The agent works in that folder, and its sessions are listed there.',
      buttons: [{ label: 'Open Folder…', id: 'proj_pick', filled: true }].concat(
        i.project ? [{ label: 'Back to ' + i.projectName, id: 'proj_close' }] : []),
      rows: rows, rowsLabel: rows.length ? 'Recent' : null };
  }
  if (!i.probed && i.probing) {
    env.timeout(500);
    return { line: 'Looking for claude, codex and grok in your login shell…' };
  }
  var have = AGENTS.launchable(env);
  if (!have.length) {
    var c = AGENTS.INSTALL.claude, x = AGENTS.INSTALL.codex;
    return { full: true, title: 'No agent CLI detected',
      body: 'Berrry Agent runs the claude, codex or grok command you install yourself, with your own login. Install one in Terminal, then re-detect.',
      buttons: [{ label: 'Copy install command', id: 'cli_copy:claude', filled: true },
                { label: 'Open install page', id: 'cli_page:claude' },
                { label: 'Copy Codex install', id: 'cli_copy:codex' },
                { label: 'Copy Grok install', id: 'cli_copy:grok' },
                { label: 'I installed it: re-detect', id: 'cli_redetect' }],
      hint: c.cmd + '   ·   ' + x.cmd };
  }
  var p = _newProvider(env), st = AGENTS.loginState(env, p);
  if (st === 'checking') env.timeout(1000);   // the CLI's status command is running
  if (st === 'out') {
    return { line: AGENTS.INSTALL[p].name + ' is not signed in. Tap here to sign in in a terminal tab.',
             lineHit: 'login:' + p };
  }
  return null;
}

function _macHit(env, s, hit) {
  var i = AGENTS.macInfo(env) || {};
  if (hit === 'proj_menu') { s.showProjects = !s.showProjects || !i.project ? true : false; return true; }
  if (hit === 'proj_close') { s.showProjects = false; return true; }
  if (hit === 'proj_pick') { env.projects.pick(); return true; }
  if (hit.indexOf('proj:') === 0) {
    var row = (env.scratch('projRows') || [])[parseInt(hit.slice(5), 10)];
    if (row) { env.projects.open(row.path); s.showProjects = false; }
    return true;
  }
  var inst = AGENTS.INSTALL[hit.slice(hit.indexOf(':') + 1)];
  if (hit.indexOf('cli_copy:') === 0 && inst) { if (env.clipboard) env.clipboard.set(inst.cmd); return true; }
  if (hit.indexOf('cli_page:') === 0 && inst) { if (env.openUrl) env.openUrl(inst.url); return true; }
  if (hit === 'cli_redetect') { if (env.agentHost) env.agentHost.redetect(); AGENTS.macRefresh(); _listCache = null; env.timer(1000); return true; }
  if (hit.indexOf('login:') === 0 && inst) {
    // The CLI's own login, typed into a tab for the person to drive.
    var p = hit.slice(6), bin = (AGENTS.descriptor(env, p) || {}).bin || p;
    AGENTS.handoff(env, { provider: 'shell', action: 'new', command: "'" + bin.replace(/'/g, "'\\''") + "' " + inst.login });
    env.navigate('app.terminal@full()');
    return true;
  }
  return false;
}

function _panelCard(env, panel, top, h) {
  var W = env.w;
  return ui.canvas({
    key: 'macpanel', x: 0, y: top, w: W, h: Math.max(1, h), origin: 'widget', zones: true,
    deps: [W, top, h, JSON.stringify(panel), _pressSig(env, 0, top, W, h)], transition: _UI_CUT,
    draw: function(ctx) {
      ctx.setColor(THEME.bg); ctx.fillRect(0, top, W, h);
      ctx.setColor(THEME.ink);
      var y = drawEmptyState(ctx, env, top, { title: panel.title, body: panel.body });
      var bh = Math.max(48, uiMinTouchPx(env));
      ctx.setFont(FONT.body);
      var bw = 0;
      for (var b = 0; b < panel.buttons.length; b++) bw = Math.max(bw, buttonWidth(ctx, panel.buttons[b].label) + PAD * 2);
      bw = Math.min(W - PAD * 2, Math.max(bw, 260));
      y += PAD;
      for (b = 0; b < panel.buttons.length; b++) {
        drawButton(ctx, env, panel.buttons[b].label, Math.floor((W - bw) / 2), y, bw, bh, panel.buttons[b].id,
                   { filled: !!panel.buttons[b].filled });
        y += bh + GAP;
      }
      if (panel.hint) {
        ctx.setFont(FONT.small, 'mono');
        y = drawWrapped(ctx, panel.hint, PAD, y + GAP, W - PAD * 2, FONT.small + 6);
      }
      if (panel.rows && panel.rows.length) {
        y += PAD;
        ctx.setFont(FONT.small);
        sectionLabel(ctx, env, panel.rowsLabel || '', y);
        y += textHeight(ctx) + GAP;
        var rh = Math.max(56, uiMinTouchPx(env));
        for (var r = 0; r < panel.rows.length && y + rh <= top + h; r++) {
          var row = panel.rows[r];
          var down = pressing(env, 0, y, W, rh) || pressedId(env, row.id);
          if (down) { ctx.fillRect(0, y, W, rh); ctx.setColor(THEME.bg); }
          ctx.setFont(FONT.body);
          ctx.fillText(truncateText(ctx, row.label, W - PAD * 2), PAD, y + 6);
          ctx.setFont(FONT.small);
          ctx.fillText(truncateText(ctx, row.meta, W - PAD * 2), PAD, y + 8 + FONT.body + 2);
          if (down) ctx.setColor(THEME.ink);
          env.hitZone(0, y, W, rh, row.id);
          y += rh;
        }
      }
    }
  }).enter({ opacity: 1, scale: 1 });
}

function drawSessionList(ctx, env, o) {
  var W = env.w;
  var compact = o.compact, err = o.err, sessions = o.sessions, filtered = o.filtered;
  var probe;
  if (err) {
    ctx.setFont(FONT.small);
    ctx.fillText(err, PAD, o.listTop);
    probe = o.probe;
    if (probe) ctx.fillText(truncateText(ctx, probe, W - PAD * 2), PAD, o.listTop + FONT.small + 6);
    return;
  }

  if (sessions.length === 0 && !compact) {
    // First run: the prompt field above is the way in; say so where the list
    // will be, not in a footnote.
    drawEmptyState(ctx, env, o.listTop, {
      title: 'No conversations yet',
      body: 'Type a question above and tap New to start one. Each conversation runs in its own terminal tab and shows up here to resume.',
      hint: o.probe || null
    });
    return;
  }

  if (filtered.length === 0) {
    ctx.setFont(FONT.small);
    var msg = sessions.length === 0
      ? 'No sessions yet. Your agent conversations will show up here.'
      : 'No matches for "' + o.query + '".';
    var lineH = FONT.small + 4;
    var yy = drawWrapped(ctx, msg, PAD, o.listTop, W - PAD * 2, lineH);
    probe = o.probe;
    if (sessions.length === 0 && probe) ctx.fillText(truncateText(ctx, probe, W - PAD * 2), PAD, yy);
    return;
  }

  // RECENT: a round-4 section label (bold caps, the only capitals).
  ctx.setFont(FONT.small);
  sectionLabel(ctx, env, 'Recent', o.listTop);

  var maxRows = o.maxRows, scroll = o.scroll, sessionRowH = o.sessionRowH;
  var rowsTop = o.rowsTop, availH = o.availH, now = o.now, live = o.live;

  // Provider and age sit in fixed columns sized to the widest visible
  // value, so they line up row to row instead of trailing each title.
  ctx.setFont(FONT.small);
  var modelColW = 0, dateColW = 0;
  for (var ci = 0; ci < maxRows && ci + scroll < filtered.length; ci++) {
    var cit = filtered[ci + scroll];
    modelColW = Math.max(modelColW, ctx.measureText(AGENTS.label(cit.provider)).width);
    var cds = _formatAge(cit.mtime, now.getTime());
    if (cds) dateColW = Math.max(dateColW, ctx.measureText(cds).width);
  }
  var dateColX = W - PAD - dateColW;
  var modelColX = dateColX - (dateColW ? GAP * 2 : 0) - modelColW;
  var titleMaxW = modelColX - GAP * 2 - PAD;

  ctx.clip(0, rowsTop, W, availH);
  for (var vi = 0; vi < maxRows && vi + scroll < filtered.length; vi++) {
    var it = filtered[vi + scroll];
    var iy = rowsTop + vi * sessionRowH;
    var rowKey = it.provider + ':' + it.id;
    // pressing() reads touch.down + local downX/downY; Android clears those
    // before a frame, so a finger held still shows through pressedId (the
    // input kernel's finger). env.input.pressed is a per-event pulse that
    // onInput already consumed, so it would never light.
    var isPressed = pressing(env, 0, iy, W, sessionRowH) || pressedId(env, 'sess:' + rowKey);
    var isLive = !!(live && live[rowKey]);

    if (isPressed) {
      ctx.fillRect(0, iy, W, sessionRowH);
      ctx.setColor(THEME.bg);
    }

    var dateStr = _formatAge(it.mtime, now.getTime());
    ctx.setFont(compact ? FONT.small : FONT.body);
    var tm = ctx.measureText('Mg');
    var titleY = iy + Math.floor((sessionRowH - tm.height) / 2);

    var model = AGENTS.label(it.provider);

    if (isLive && live[rowKey] === 'bell') {
      // Waiting for the user: a bold "!" in the live-dot gutter.
      ctx.setFont(FONT.small, 'bold');
      var bm = ctx.measureText(BELL.MARK);
      ctx.fillText(BELL.MARK, Math.max(1, Math.floor((PAD - bm.width) / 2)), iy + Math.floor((sessionRowH - bm.height) / 2));
    } else if (isLive) {
      ctx.fillCircle(PAD / 2, iy + Math.floor(sessionRowH / 2), 3);
    }

    ctx.setFont(compact ? FONT.small : FONT.body);
    var title = truncateText(ctx, it.title, titleMaxW);
    ctx.fillText(title, PAD, titleY);

    // Small meta text shares the title's baseline.
    var titleAsc = ctx.measureText('Mg').ascent;
    ctx.setFont(FONT.small);
    var metaY = titleY + Math.round(titleAsc - ctx.measureText('Mg').ascent);
    ctx.fillText(model, modelColX, metaY);
    if (dateStr) rightText(ctx, dateStr, metaY, W);

    if (isPressed) ctx.setColor(THEME.ink);
    env.hitZone(0, iy, W, sessionRowH, 'sess:' + rowKey);
  }
  ctx.unclip();
}
