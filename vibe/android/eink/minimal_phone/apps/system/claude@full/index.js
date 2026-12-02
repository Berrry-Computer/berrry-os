// Agents — Claude/Codex session browser + launcher.
// Kept as app.claude for launcher compatibility.
var AGENTS = require('_agents');
var CODEX_TITLES = require('_codex_titles');
var SEARCH = require('./_search.js');
var BELL = require('./_termbell.js');
var AGENT_HANDOFF = '.agent-handoff.json';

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
      // Claude blocks are 'text'; Codex response_items use 'input_text'.
      if (b && (b.type === 'text' || b.type === 'input_text') && typeof b.text === 'string') return b.text;
    }
  }
  return null;
}

function _clipTitle(first) {
  first = (first || '').split('\n')[0].replace(/^\s+|\s+$/g, '');
  if (!first) return null;
  return first.length > 80 ? first.substring(0, 77) + '...' : first;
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
      var first = _clipTitle(text);
      if (!first) continue;
      return first;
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

// The provider a New session starts with: the one picked on this screen if it
// is still launchable here, else the host default.
function _newProvider(env) {
  var p = env.state.provider;
  if (p && AGENTS.launchable(env).indexOf(p) >= 0) return p;
  return AGENTS.defaultProvider(env);
}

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
    _listCache = null;
    // Stale-handoff guard: if a previous nav was abandoned, clear before user can re-enter terminal naked.
    env.fs.write(AGENT_HANDOFF, '');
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
          (h.indexOf('sess:') === 0 || h.indexOf('app:') === 0 || h.indexOf('sr:') === 0 || h.indexOf('prov:') === 0)));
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
      // Back: header tap / Escape / hardware back.
      if (handleBack(env)) return true;

      var input = env.input || {};

      // The launcher opened an app match from our search.
      if (input.hit === 'clear_query') { s.query = ''; s.scroll = 0; s.focus = null; return true; }

      // Provider picker: which CLI a New session starts with (persisted).
      if (typeof input.hit === 'string' && input.hit.indexOf('prov:') === 0) {
        s.provider = input.hit.slice(5);
        return true;
      }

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
    var sessions = this._claudeSessions(env).concat(this._codexSessions(env), this._fxSessions(env));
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
      var c = titles[id];
      var title;
      if (c && c.mtime === mtime) {
        title = c.title;
      } else {
        var head = env.fs.readHead(SESSIONS_DIR + '/' + fn, TITLE_HEAD_BYTES);
        title = (head && _extractTitle(head)) || '(no prompt)';
        titles[id] = { title: title, mtime: mtime };
      }
      out.push({ provider: 'claude', id: id, title: title, mtime: mtime });
    }
    env.cache('titles', titles);
    out.sort(function(a, b) { return b.mtime - a.mtime; });  // newest first
    return out;
  },

  _codexSessions: function(env) {
    var CODEX_SESSIONS_DIR = AGENTS.sessionsDir(env, 'codex');
    if (!CODEX_SESSIONS_DIR) return [];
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
    env.fs.write(AGENT_HANDOFF, JSON.stringify({
      provider: provider,
      action: action,
      sessionId: id,
      prompt: prompt || '',
      cwd: AGENTS.agentCwd(env, provider),
      ts: Date.now()
    }));
    env.navigate('app.terminal@full()');
  },

  // Retained tree (uiTreeMode): header, hint, prompt row and session list
  // as cards. Embedded (home page -1) and hosts without a layer engine paint
  // the same tree from render().
  layout(env) { return uiTreeMode(env) ? agentTree(this, env) : null; },

  render(ctx, env) {
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, agentTree(this, env));
  },

  destroy(env) { env.cancelTimers(); }
};

// Press feedback dep: where the finger landed, while it is down inside the
// rect (pressing() reads the same held-finger state).
function _pressSig(env, x, y, w, h) {
  var t = env.input && env.input.touch;
  return t && pressing(env, x, y, w, h) ? t.downX + ',' + t.downY : null;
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

  var mc = env._ctx;
  mc.save();

  // Header + hint (full app only). Embedded on home page -1 it is a plain
  // search bar: no title, the field sits at the top.
  var ly;
  if (compact) {
    ly = layoutY(GAP * 2);
  } else {
    ly = layoutY(uiHeaderHeight(env));
    ly.gap();
  }
  var hintTop = uiHeaderHeight(env);
  mc.setFont(FONT.small);
  var hintLines = compact ? [] : wrapText(mc, HINT, W - PAD * 2).slice(0, 2);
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
  // Field flexes; new sessions default to Claude. Existing session rows keep
  // their own provider, so Claude resumes still go through Claude.
  var newLabel = s.fxSessionId ? 'Resume' : 'New';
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

  // Provider picker: one button per installed CLI, the current one filled.
  var provs = AGENTS.launchable(env);
  var showProvs = provs.length > 1 && !s.fxSessionId;
  var curProv = showProvs ? _newProvider(env) : null;
  var provY = showProvs ? ly.reserve(keyH) : 0;
  if (showProvs) ly.gap(GAP * 2);

  // Search results: matching apps (Berrry, then Android) as an icon strip
  // like the dashboard's recents, then contact / note groups, then sessions.
  var q = (fs.query || '').toLowerCase();
  var found = SEARCH.results(env, q);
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
  var focused = autoFocus || fs.focus === 'search';
  if (focused && env.showKeyboard) env.showKeyboard('prose');

  var kids = [];
  if (!compact) kids.push(ui.header(env, 'Agent'));
  if (!compact) kids.push(ui.canvas({
    key: 'hint', x: 0, y: hintTop, w: W, h: Math.max(1, fieldY - hintTop), origin: 'widget', zones: true,
    deps: [W, hintTop, hintY, fieldY, hintLines], transition: _UI_CUT,
    draw: function(ctx) {
      ctx.setColor('#FFFFFF'); ctx.fillRect(0, hintTop, W, fieldY - hintTop);   // opaque card
      ctx.setColor('#000000');
      ctx.setFont(FONT.small);
      for (var hi = 0; hi < hintLines.length; hi++) ctx.fillText(hintLines[hi], PAD, hintY + hi * hintLH);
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
      ctx.setColor('#FFFFFF'); ctx.fillRect(0, fieldY, W, rowH);   // opaque card
      ctx.setColor('#000000');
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

  if (showProvs) {
    kids.push(ui.canvas({
      key: 'provs', x: 0, y: provY, w: W, h: keyH, origin: 'widget', zones: true,
      deps: [W, provY, keyH, provs.join(','), curProv, _pressSig(env, 0, provY, W, keyH)],
      transition: _UI_CUT,
      draw: function(ctx) {
        ctx.setColor('#FFFFFF'); ctx.fillRect(0, provY, W, keyH);   // opaque card
        ctx.setColor('#000000');
        var pw = Math.floor((W - PAD * 2 - GAP * (provs.length - 1)) / provs.length);
        for (var pi = 0; pi < provs.length; pi++) {
          drawButton(ctx, env, AGENTS.label(provs[pi]), PAD + pi * (pw + GAP), provY, pw, keyH,
            'prov:' + provs[pi], { filled: provs[pi] === curProv, size: FONT.small });
        }
      }
    }).enter({ opacity: 1, scale: 1 }));
  }

  if (appMatches.length) {
    var appSig = appMatches.map(function(a) {
      return [a.hit, a.pkg ? !!SEARCH.droidIcon(env, a.pkg) : 1];
    });
    kids.push(ui.canvas({
      key: 'apps', x: 0, y: stripY, w: W, h: stripH, origin: 'widget', zones: true,
      deps: [W, stripY, stripH, iconSize, slotW, appSig, _pressSig(env, 0, stripY, W, stripH)],
      transition: _UI_CUT,
      draw: function(ctx) {
        ctx.setColor('#FFFFFF'); ctx.fillRect(0, stripY, W, stripH);   // opaque card
        for (var ai = 0; ai < appMatches.length; ai++) {
          var a = appMatches[ai], sx = PAD + ai * slotW;
          var ix = sx + Math.floor((slotW - iconSize) / 2);
          if (pressing(env, sx, stripY, slotW, stripH - RULE)) {
            var pp = Math.max(2, Math.floor(iconSize / 12));
            ctx.setColor('#d0d0d0'); ctx.fillRect(ix - pp, stripY - pp, iconSize + pp * 2, iconSize + pp * 2);
          }
          if (a.spec) env.renderIcon(a.spec, { x: ix, y: stripY, w: iconSize, h: iconSize });
          else _droidTile(ctx, env, a, ix, stripY, iconSize);
          ctx.setColor('#000000');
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
        ctx.setColor('#FFFFFF'); ctx.fillRect(0, groupsY, W, groupsH);   // opaque card
        ctx.setColor('#000000');
        var gy = groupsY;
        for (var g = 0; g < groups.length; g++) {
          ctx.setFont(FONT.small);
          sectionLabel(ctx, env, groups[g].label, gy);
          gy += labelH;
          for (var r = 0; r < groups[g].rows.length; r++) {
            var row = groups[g].rows[r];
            var down = pressing(env, 0, gy, W, resRowH);
            if (down) { ctx.fillRect(0, gy, W, resRowH); ctx.setColor('#FFFFFF'); }
            ctx.setFont(FONT.small);
            var metaW = row.meta ? ctx.measureText(row.meta).width : 0;
            if (row.meta) rightText(ctx, row.meta, gy + Math.floor((resRowH - FONT.small) / 2), W);
            ctx.setFont(FONT.body);
            ctx.fillText(truncateText(ctx, row.title, W - PAD * 2 - metaW - GAP * 2), PAD,
                         gy + Math.floor((resRowH - FONT.body) / 2));
            if (down) ctx.setColor('#000000');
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
      ctx.setColor('#FFFFFF'); ctx.fillRect(0, listTop, W, H - listTop);   // opaque card
      ctx.setColor('#000000');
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
  ctx.setColor('#000000');
  ctx.setLineWidth(RULE); ctx.strokeRect(x, y, size, size); ctx.setLineWidth(1);
  ctx.setFont(FONT.title, 'bold');
  var ch = String(a.title || '?').charAt(0).toUpperCase();
  ctx.fillText(ch, x + Math.floor((size - ctx.measureText(ch).width) / 2), y + Math.floor((size - FONT.title) / 2));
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

  if (filtered.length === 0) {
    ctx.setFont(FONT.small);
    var msg = sessions.length === 0
      ? 'No sessions yet. Your agent conversations will show up here.'
      : 'No matches for "' + o.query + '".';
    var maxW = W - PAD * 2;
    var words = msg.split(' ');
    var line = '';
    var yy = o.listTop;
    var lineH = FONT.small + 4;
    for (var wi = 0; wi < words.length; wi++) {
      probe = line ? line + ' ' + words[wi] : words[wi];
      if (ctx.measureText(probe).width > maxW && line) {
        ctx.fillText(line, PAD, yy);
        yy += lineH;
        line = words[wi];
      } else {
        line = probe;
      }
    }
    if (line) ctx.fillText(line, PAD, yy);
    probe = o.probe;
    if (sessions.length === 0 && probe) ctx.fillText(truncateText(ctx, probe, W - PAD * 2), PAD, yy + lineH);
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
    // pressing() reads the held-finger state (touch.down + local downX/downY),
    // which survives the input reset before render; env.input.pressed is a
    // per-event pulse that onInput already consumed, so it would never light.
    var isPressed = pressing(env, 0, iy, W, sessionRowH);
    var isLive = !!(live && live[rowKey]);

    if (isPressed) {
      ctx.fillRect(0, iy, W, sessionRowH);
      ctx.setColor('#FFFFFF');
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

    if (isPressed) ctx.setColor('#000000');
    env.hitZone(0, iy, W, sessionRowH, 'sess:' + rowKey);
  }
  ctx.unclip();
}
