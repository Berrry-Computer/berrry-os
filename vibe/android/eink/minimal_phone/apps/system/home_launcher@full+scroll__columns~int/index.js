// Home — horizontally paginated launcher.
//   page -1: Claude (search/launch sessions)
//   page  0: dashboard (status + agent track + recent apps)
//   page 1..N: 4-col app grid (all apps; recents strip is in addition)
// Swipe/arrow/chevron-tap navigates between pages.

var _days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
var _daysShort = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
var _months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
var _agents = require('_agents');
var jobs = require('./_jobs.js');
var _boxTmuxPath = 'agent-track/box-tmux.json';
var _terminalRunnerPath = 'agent-track/terminal-runner.json';
var _metaPrefixes = [
  '<command-name>', '<command-message>', '<command-args>',
  '<local-command-caveat>', '<system-reminder>', '<no-input>',
  '<environment_context>', '<permissions instructions>', 'Caveat:'
];

var _AGENT_HANDOFF = '.agent-handoff.json';

// v4 uuid (Math.random is fine for naming a session).
function _agentUuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
    var r = Math.random() * 16 | 0;
    return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
  });
}

// Launch/resume an agent session from the embedded agent panel. Mirrors
// app.claude._launchSession: embedded children never receive onInput, so the
// home screen (the nav-top onInput owner) has to act on the child's hit zones.
function _launchAgentSession(env, sessionId, prompt, provider) {
  provider = provider || _agents.defaultProvider(env);
  var action = sessionId ? 'resume' : 'new';
  var id = sessionId || (provider === 'claude' ? _agentUuid() : '');
  env.fs.write(_AGENT_HANDOFF, JSON.stringify({
    provider: provider,
    action: action,
    sessionId: id,
    prompt: prompt || '',
    cwd: _agents.agentCwd(env, provider),
    ts: Date.now()
  }));
  env.navigate('app.terminal@full()');
}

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

var _capLabels = {
  callHandoff: 'system dialer',
  messageHandoff: 'system messages',
  networkStatus: 'network status',
  volumeStatus: 'volume status',
  audio: 'audio output',
  audioCapture: 'microphone input',
  browser: 'browser runtime',
  calendarProvider: 'calendar storage',
  camera: 'camera hardware',
  contactsProvider: 'contacts storage',
  emailAccount: 'mail account support',
  gps: 'location support',
  hardwareKeyboard: 'hardware keyboard input',
  maps: 'map backend',
  network: 'network fetch support',
  opengl: 'OpenGL',
  pty: 'terminal PTY',
  sms: 'SMS modem',
  telephony: 'phone modem',
  webview: 'web view',
  wifiControl: 'Wi-Fi/Bluetooth controls'
};

function _cap(env, name) {
  if (!env.capabilities) return true;
  var caps = env.capabilities || {};
  return !!caps[name];
}

function _missingCaps(env, app) {
  if (!env.capabilities || !app || !app.requires || !app.requires.length) return [];
  var missing = [];
  for (var i = 0; i < app.requires.length; i++) {
    if (!_cap(env, app.requires[i])) missing.push(app.requires[i]);
  }
  return missing;
}

function _capReason(missing) {
  var labels = [];
  for (var i = 0; i < missing.length; i++) {
    labels.push(_capLabels[missing[i]] || missing[i]);
  }
  return labels.length ? 'Needs ' + labels.join(', ') + '.' : '';
}

// Tiles marked `dev: true` are developer/test tooling; they only show while
// the "Developer tools" setting (data/settings.json, written by app.settings)
// is on. Re-read every render so toggling it repaints on return.
function _withoutDevApps(env, apps) {
  if (devToolsEnabled(env)) return apps;
  var out = [];
  for (var i = 0; i < apps.length; i++) if (!apps[i].dev) out.push(apps[i]);
  return out;
}

function _appsForEnv(env, apps) {
  apps = _withoutDevApps(env, apps);
  if (!env.capabilities) return apps;
  var visible = [];
  var hidden = [];
  for (var i = 0; i < apps.length; i++) {
    var missing = _missingCaps(env, apps[i]);
    if (missing.length) hidden.push({ spec: apps[i].spec, label: apps[i].label, missing: missing });
    else visible.push(apps[i]);
  }
  if (env.cache) env.cache('homeHiddenApps', hidden);
  return visible;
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

function _horizontalDragDir(env) {
  var d = env.input && env.input.drag;
  if (!d || !d.ended) return null;
  var dx = (d.x || 0) - (d.startX || 0);
  var dy = (d.y || 0) - (d.startY || 0);
  var adx = Math.abs(dx);
  var ady = Math.abs(dy);
  var minPx = env.metrics && env.metrics.comfortableTouchPx ? env.metrics.comfortableTouchPx : 70;
  var threshold = Math.max(70, Math.min(180, minPx));
  if (adx < threshold || adx < ady * 1.5) return null;
  return dx < 0 ? 'left' : 'right';
}

function _isAgentMeta(s) {
  if (!s) return true;
  for (var i = 0; i < _metaPrefixes.length; i++) {
    if (s.indexOf(_metaPrefixes[i]) === 0) return true;
  }
  return false;
}

function _firstAgentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    for (var i = 0; i < content.length; i++) {
      var b = content[i];
      if (b && (b.type === 'text' || b.type === 'input_text') && typeof b.text === 'string') return b.text;
    }
  }
  return null;
}

function _clipAgentTitle(text) {
  text = (text || '').split('\n')[0].replace(/^\s+|\s+$/g, '');
  if (!text) return null;
  return text.length > 90 ? text.substring(0, 87) + '...' : text;
}

function _extractAgentTitle(data, provider) {
  var i = 0, n = data ? data.length : 0;
  while (i < n) {
    var nl = data.indexOf('\n', i);
    var end = nl < 0 ? n : nl;
    var line = data.substring(i, end);
    i = end + 1;
    if (!line || line.charAt(0) !== '{') continue;
    try {
      var rec = JSON.parse(line);
      var text = null;
      if (provider === 'claude') {
        if (rec.type !== 'user' || rec.isMeta) continue;
        text = _firstAgentText(rec.message && rec.message.content);
      } else if (rec.type === 'event_msg' && rec.payload && rec.payload.type === 'user_message') {
        text = rec.payload.message;
      } else if (rec.type === 'response_item' && rec.payload && rec.payload.type === 'message' && rec.payload.role === 'user') {
        text = _firstAgentText(rec.payload.content);
      }
      if (!text || _isAgentMeta(text)) continue;
      var title = _clipAgentTitle(text);
      if (title) return title;
    } catch (e) {}
  }
  return provider === 'codex' ? '(codex session)' : '(no prompt)';
}

function _agentAge(ms, nowMs) {
  if (!ms) return '';
  var diffMin = Math.floor((nowMs - ms) / 60000);
  if (diffMin < 1) return 'now';
  if (diffMin < 60) return diffMin + 'm';
  var diffH = Math.floor(diffMin / 60);
  if (diffH < 24) return diffH + 'h';
  return Math.floor(diffH / 24) + 'd';
}

function _boxTmuxAge(ms, nowMs) {
  if (!ms) return '';
  var diffSec = Math.floor((nowMs - ms) / 1000);
  if (diffSec < 10) return 'now';
  if (diffSec < 60) return diffSec + 's';
  return _agentAge(ms, nowMs);
}

function _boxTrackSignature(st) {
  if (!st || !st.ok || !st.windows) return '';
  var parts = [];
  for (var i = 0; i < st.windows.length; i++) {
    var w = st.windows[i];
    parts.push((w.source || 'box') + ':' + (w.session || '') + ':' + (w.index == null ? '' : w.index) + '=' +
      (w.state || '') + '|' + (w.status || '') + '|' + (w.detail || ''));
  }
  return parts.join('\n');
}

function _boxTrackSort(a, b) {
  var as = a.source === 'local' ? 0 : 1;
  var bs = b.source === 'local' ? 0 : 1;
  if (as !== bs) return as - bs;
  var order = { ORCH: 0, A: 1, O: 2, B: 3, RES: 4, RT: 5, COMP: 6, TG: 7, TGWORK: 8, WD: 9, TGPING: 10, ORCHPING: 11 };
  var av = order[a.name] == null ? 99 + a.index : order[a.name];
  var bv = order[b.name] == null ? 99 + b.index : order[b.name];
  return av - bv;
}

function _boxPathTail(path) {
  path = String(path || '');
  if (!path) return '';
  return path.replace(/^\/home\/user\/work\//, '~/work/').replace(/^\/storage\/emulated\/0\//, '/sdcard/');
}

// Jobs strip under the status line: what is running in the background
// (playback, downloads, agents, a countdown), one row each. Hidden when empty.
var JOBS_STRIP_MAX_ROWS = 3;

function _jobDetail(j) {
  if (j.kind === 'download' && j.progress != null) return Math.round(j.progress * 100) + '%';
  return j.detail || '';
}

// Rows the strip will draw: up to JOBS_STRIP_MAX_ROWS jobs, plus one "+N more".
// skipKind drops one kind (the Claude page already lists live agent tabs).
function _jobsStripRows(env, skipKind) {
  var act = jobs.active(env);
  if (skipKind) act = act.filter(function(j) { return j.kind !== skipKind; });
  if (!act.length) return { jobs: [], more: 0 };
  var shown = act.length > JOBS_STRIP_MAX_ROWS ? act.slice(0, JOBS_STRIP_MAX_ROWS) : act;
  return { jobs: shown, more: act.length - shown.length };
}

function _jobsStripHeight(env, rows) {
  var n = rows.jobs.length + (rows.more ? 1 : 0);
  if (!n) return 0;
  return n * uiTouchSize(env, 40) + RULE + GAP;
}

function _drawJobsStrip(ctx, env, rows, y) {
  var W = env.w;
  var rowH = uiTouchSize(env, 40);
  var n = rows.jobs.length + (rows.more ? 1 : 0);
  ctx.setFont(FONT.body);
  var textH = ctx.measureText('Mg').height;
  var iconW = ctx.measureText('(o)').width + GAP;
  for (var i = 0; i < n; i++) {
    var ry = y + i * rowH;
    var ty = ry + Math.floor((rowH - textH) / 2);
    ctx.setColor('#000000');
    if (i < rows.jobs.length) {
      var j = rows.jobs[i];
      var detail = _jobDetail(j);
      var dm = ctx.measureText(detail);
      var detailW = Math.min(dm.width, Math.floor((W - PAD * 2) * 0.45));
      var detailX = W - PAD - detailW;
      ctx.fillText(jobs.icon(j.kind), PAD, ty);
      var labelX = PAD + iconW;
      var labelW = detailX - GAP - labelX;
      ctx.fillText(truncateText(ctx, String(j.label || j.kind), labelW), labelX, ty);
      if (detail) ctx.fillText(truncateText(ctx, detail, detailW), detailX, ty);
      env.hitZone(0, ry, W, rowH, 'job_' + j.id);
    } else {
      ctx.fillText('+' + rows.more + ' more', PAD + iconW, ty);
      env.hitZone(0, ry, W, rowH, 'job_more');
    }
  }
  var ruleY = y + n * rowH;
  ctx.fillRect(PAD, ruleY, W - PAD * 2, RULE);
  return ruleY + RULE + GAP;
}

function _readJsonFile(env, path, label) {
  var raw = env.fs.read(path);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (e) {
    return { ok: false, error: 'bad ' + label + ' json', ts: 0 };
  }
}

function _mergeAgentTrackState(boxSt, localSt) {
  var hasBox = boxSt && boxSt.ok && boxSt.windows && boxSt.windows.length;
  var hasLocal = localSt && localSt.ok && localSt.windows && localSt.windows.length;
  if (!hasBox && !hasLocal) return boxSt || localSt;

  var windows = [];
  var sessions = [];
  if (hasLocal) {
    for (var li = 0; li < localSt.windows.length; li++) windows.push(localSt.windows[li]);
    sessions.push({ name: 'local', windows: localSt.windows.length });
  }
  if (hasBox) {
    for (var bi = 0; bi < boxSt.windows.length; bi++) windows.push(boxSt.windows[bi]);
    var bs = boxSt.sessions || [];
    for (var si = 0; si < bs.length; si++) sessions.push(bs[si]);
  }
  return {
    ok: true,
    ts: Math.max(boxSt && boxSt.ts || 0, localSt && localSt.ts || 0),
    box: boxSt && boxSt.box,
    sessions: sessions,
    windows: windows,
    runner: localSt && localSt.runner
  };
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
      { spec: 'app.phone@full()', label: 'Phone', requires: ['callHandoff'] },
      { spec: 'app.voicemail@full()', label: 'Voicemail', requires: ['telephony'] },
      { spec: 'app.sms@full()', label: 'SMS', requires: ['messageHandoff'] },
      { spec: 'app.contacts@full()', label: 'Contacts', requires: ['contactsProvider'] },
      { spec: 'app.email@full()', label: 'Email', requires: ['network'] },
      // Productivity
      { spec: 'app.digest@full()', label: 'Digest' },
      { spec: 'app.todo@full()', label: 'Todo' },
      { spec: 'app.notes@full()', label: 'Notes' },
      { spec: 'interactive.calculator@full+history+scientific()', label: 'Calc' },
      { spec: 'app.calendar@full()', label: 'Calendar', requires: ['calendarProvider'] },
      { spec: 'app.clock@full()', label: 'Clock' },
      { spec: 'app.habits@full()', label: 'Habits' },
      // Media
      { spec: 'app.camera@full()', label: 'Camera', requires: ['camera'] },
      { spec: 'app.gallery@full()', label: 'Gallery' },
      { spec: 'app.music@full()', label: 'Music', requires: ['audio'] },
      { spec: 'input.radio@full()', label: 'Radio', requires: ['audio', 'network'] },
      { spec: 'app.recorder@full()', label: 'Record', requires: ['audioCapture'] },
      { spec: 'app.tuner@full()', label: 'Tuner', requires: ['audioCapture'] },
      { spec: 'app.chords@full()', label: 'Chords' },
      { spec: 'app.reader@full()', label: 'Reader' },
      { spec: 'app.storyteller@full()', label: 'Stories' },
      // Internet
      { spec: 'app.browser@full()', label: 'Browser', requires: ['browser'] },
      { spec: 'app.weather@full()', label: 'Weather', requires: ['network'] },
      { spec: 'app.map@full()', label: 'Map', requires: ['network', 'maps'] },
      { spec: 'app.food@full()', label: 'Food' },
      { spec: 'app.recipes@full()', label: 'Recipes' },
      { spec: 'app.sfevents@full()', label: 'Bay Events' },
      { spec: 'app.soccer@full()', label: 'Soccer', requires: ['network'] },
      { spec: 'app.dictionary@full()', label: 'Dict' },
      // Tools
      // Torch is a camera setTorchMode call over JNI; the Kindle has neither,
      // so without this gate the tile opened a permanently "Starting" screen.
      { spec: 'app.flashlight@full()', label: 'Light', requires: ['flashlight'] },
      { spec: 'app.qrscan@full()', label: 'QR Scan', requires: ['camera'] },
      { spec: 'app.files@full()', label: 'Files' },
      { spec: 'app.structure@full()', label: 'Structure' },
      { spec: 'app.converter@full()', label: 'Convert' },
      { spec: 'app.grill@full()', label: 'Grill' },
      // System
      { spec: 'app.sound@full()', label: 'Sound', requires: ['volumeStatus'] },
      { spec: 'app.wifi@full()', label: 'WiFi/BT', requires: ['networkStatus'] },
      { spec: 'app.appdrawer@full()', label: 'Apps', requires: ['appLaunch'] },
      { spec: 'app.refreshlab@full()', label: 'Refresh', requires: ['androidJni'] },
      { spec: 'app.einktune@full()', label: 'E-ink', requires: ['androidJni'] },
      { spec: 'app.settings@full()', label: 'Settings' },
      { spec: 'app.jobs@full()', label: 'Jobs', dev: false },
      { spec: 'app.sysinfo@full()', label: 'System' },
      { spec: 'app.terminal@full()', label: 'Terminal', requires: ['terminal'] },
      // Games
      { spec: 'app.roguelike@full()', label: 'Rogue' },
      { spec: 'app.wordchain@full()', label: 'Words' },
      { spec: 'app.chess@full()', label: 'Chess' },
      { spec: 'app.typingrpg@full()', label: 'TypeRPG' },
      { spec: 'app.battleship@full()', label: 'Sea Battle' },
      { spec: 'app.solitaire@full()', label: 'Solitaire' },
      { spec: 'app.minesweeper@full()', label: 'Mines' },
      { spec: 'app.paperciv@full()', label: 'PaperCiv' },
      { spec: 'app.paperheroes@full()', label: 'Paper Heroes' },
      { spec: 'app.simcity@full()', label: 'SimCity' },
      { spec: 'app.inkas@full()', label: 'Inkas' },
      // Dev -- hidden unless Settings > Developer tools is on (see _withoutDevApps)
      { spec: 'app.manual@full()', label: 'Manual', dev: true },
      { spec: 'app.techdemo@full()', label: 'Demos', dev: true },
      { spec: 'app.present_lab@full()', label: 'Present Lab', dev: true },
      { spec: 'app.einkfx@full()', label: 'E-Ink FX', dev: true },
      { spec: 'app.keydebug@full()', label: 'KeyDbg', dev: true, requires: ['hardwareKeyboard'] },
      { spec: 'tool.fonttest@full()', label: 'FontTest', dev: true },
      { spec: 'test.egl-service@full()', label: 'EGL Test', dev: true, requires: ['opengl'] }
    ];
    s.apps.sort(function(a, b) { return a.label.toLowerCase().localeCompare(b.label.toLowerCase()); });
    _pruneRecent(s, s.apps);
  },

  // All input is handled here; render() is draw-only. Page bounds depend on the
  // measured grid layout, so render publishes them through env.cache.
  onInput(events, env) {
    var self = this;
    return eachInputEvent(env, events, function(e) {
      return self._handleInput(e);
    });
  },

  _handleInput: function(env) {
    var s = env.state;
    var input = env.input || {};

    if (isEmbedded(env) && env.params && env.params.modal === 'box_tracks') {
      return this._handleTrackPageInput(env);
    }

    if (input.hit && input.hit.indexOf('app:') === 0) {
      var launchApp = s.apps[parseInt(input.hit.slice(4))];
      if (!launchApp) return false;
      if (launchApp.dev && !devToolsEnabled(env)) return false;
      var missing = _missingCaps(env, launchApp);
      if (missing.length) {
        env.navigate('app.kindle.unsupported@full()', {
          spec: launchApp.spec,
          reason: _capReason(missing)
        });
        return true;
      }
      _pushRecent(s, launchApp.spec);
      env.navigate(launchApp.spec);
      return true;
    }

    if (input.hit && input.hit.indexOf('recent:') === 0) {
      var rspec = s.recent[parseInt(input.hit.slice(7))];
      if (rspec) {
        _pushRecent(s, rspec);
        env.navigate(rspec);
        return true;
      }
      return false;
    }

    if (input.hit === 'job_more') {
      env.navigate('app.jobs@full()');
      return true;
    }
    if (input.hit && input.hit.indexOf('job_') === 0) {
      var job = jobs.get(env, input.hit.slice(4));
      if (job && job.owner) { env.navigate(job.owner); return true; }
      env.navigate('app.jobs@full()');
      return true;
    }

    // Digest section taps (page 0). The embedded child never gets onInput, so
    // the launcher acts on the dg_* zones it registered.
    if (input.hit === 'dg_cal') {
      _pushRecent(s, 'app.calendar@full()');
      env.navigate('app.calendar@full()');
      return true;
    }
    if (input.hit === 'dg_todo') {
      _pushRecent(s, 'app.todo@full()');
      env.navigate('app.todo@full()');
      return true;
    }

    if (input.hit === 'box_tracks_open') {
      if (env.cacheShared) {
        env.cacheShared('_boxTracksModal', {
          spec: 'app.home.launcher@full+scroll(columns~int)',
          params: { columns: (env.params && env.params.columns) || 4, modal: 'box_tracks' }
        });
        env.cacheShared('_modalHdr', { title: 'Agent Track Status' });
        env.navigate('app.modal_host@full()', { k: '_boxTracksModal' });
        return true;
      }
      return false;
    }

    // The launcher receives panel taps; the child owns prompt and resume state.
    // Deliver the action with the next child render instead of launching with
    // the legacy parent query (which is empty on focus-aware hosts).
    if (input.hit === 'new_agent' || input.hit === 'agent_setup' ||
        (input.hit && input.hit.indexOf('sess:') === 0)) {
      s.agentPanelAction = input.hit;
      return true;
    }

    // Legacy hosts without focus routing need parent-owned prompt input: the
    // embedded panel declines keys there, so we drive its query and hand it
    // down via cacheShared. Modern hosts deliver keys to the panel directly.
    if ((s.page || 0) === -1 && !env.hasFocus) {
      var beforeQ = s.agentQuery || '';
      var res = fieldInput(env, s, 'agentQuery', {
        id: 'search', focused: true, multiline: true, submitOnEnter: true,
        placeholder: 'Type prompt + Enter, or search'
      });
      if (res.submitted) {
        _launchAgentSession(env, '', s.agentQuery || '', _agents.defaultProvider(env));
        s.agentQuery = '';
        return true;
      }
      if ((s.agentQuery || '') !== beforeQ || res.repaint) return true;
      if (input.key === 'ArrowUp' || input.key === 'ArrowDown' || input.key === 'ArrowLeft' || input.key === 'ArrowRight') return true;
    }

    // System Back / Escape at the nav root: background the task like a normal
    // Android app instead of dead-ending. moveTaskToBack keeps state + process
    // alive so reopening resumes instantly.
    if (input.key === 'Back' || input.key === 'Escape') {
      minimizeApp(env);
      return true;
    }

    return this._handlePageInput(env);
  },

  // Page range is -1 (agent browser) .. gridPages; render caches the upper
  // bound after it has measured how many rows fit.
  _handlePageInput: function(env) {
    var s = env.state;
    var input = env.input || {};
    var minPage = -1;
    var maxPage = env.cache('maxPage');
    if (maxPage == null) maxPage = 1;
    var page = s.page || 0;

    var sw = input.swipe;
    if (sw && sw.active) {
      if (sw.dir === 'left') page++;
      else if (sw.dir === 'right') page--;
    }
    var dragDir = _horizontalDragDir(env);
    if (dragDir === 'left') page++;
    else if (dragDir === 'right') page--;
    if (input.key === 'ArrowRight') page++;
    if (input.key === 'ArrowLeft') page--;
    if (input.hit === '_page_prev') page--;
    if (input.hit === '_page_next') page++;

    if (page < minPage) page = minPage;
    if (page > maxPage) page = maxPage;
    if (page === s.page) return false;
    s.page = page;
    return true;
  },

  // Pager for the detailed track list inside the modal host.
  _handleTrackPageInput: function(env) {
    var input = env.input || {};
    var total = env.cache('trackPageCount') || 1;
    var page = env.state.boxTrackPage || 0;

    if (input.hit === '_page_prev') page--;
    if (input.hit === '_page_next') page++;
    var sw = input.swipe;
    if (sw && sw.active) {
      if (sw.dir === 'left') page++;
      else if (sw.dir === 'right') page--;
    }
    var dragDir = _horizontalDragDir(env);
    if (dragDir === 'left') page++;
    else if (dragDir === 'right') page--;

    if (page < 0) page = 0;
    if (page > total - 1) page = total - 1;
    if (page === env.state.boxTrackPage) return false;
    env.state.boxTrackPage = page;
    return true;
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;

    if (isEmbedded(env) && env.params && env.params.modal === 'box_tracks') {
      if (env.cacheShared) env.cacheShared('_modalHdr', { title: 'Agent Track Status' });
      ctx.clear('#FFFFFF');
      this._drawAgentTrack(ctx, env, 0, H, true);
      env.timer(env.scratch('boxTrackFlashActive') ? 500 : 5000);
      return;
    }

    // The launcher is the nav root, so it owns the default recents-card label.
    setAppTask(env, 'Berrry OS');
    var visibleApps = _appsForEnv(env, s.apps);
    _pruneRecent(s, visibleApps);

    // Sparse status chrome can use the lanes beside a center cutout. The
    // full-width content/rule still begins below the physical top shape.
    var SECTION = 24;
    var STRIP_H = RULE + uiCompactPagerHeight(env);  // separator rule + tap-target pager
    var NAV_BOTTOM_PAD = uiFooterBottomPad(env);  // keep pager clear of rounded corners / gesture area
    var STATUS_H_RESERVE = 60; // status strip + rule + spacing

    // ── Compute layout + apps for grid pages ──
    var cols = (env.params && env.params.columns) || 4;
    var iconSize = _launcherIconSize(env, cols);

    // Vertical budget: replicate the status-strip + nav-strip reservations here so
    // we can auto-fit as many grid rows as the screen allows (was a hardcoded 3).
    ctx.setFont(FONT.body);
    var statusH = ctx.measureText('Mg').height;
    var statusRuleY = Math.max(SECTION + statusH + GAP, uiHeaderTopInset(env) + GAP);
    var contentY = statusRuleY + 3 + GAP;
    // Background jobs strip sits between the status rule and the page content
    // on every page; the grid row budget below shrinks by its height.
    // The Claude page marks live agent tabs in its own session list.
    var jobRows = _jobsStripRows(env, s.page === -1 ? 'agent' : null);
    var jobsStripH = _jobsStripHeight(env, jobRows);
    var jobsStripY = contentY;
    contentY += jobsStripH;
    var navTop = H - NAV_BOTTOM_PAD - STRIP_H;
    var contentH = Math.max(1, navTop - contentY);

    ctx.setFont(FONT.small);
    var gridLabelH = ctx.measureText('Mg').height;
    // Must match _renderGrid's rowH exactly so rows don't overflow the nav strip.
    var gridRowH = iconSize + GAP + gridLabelH + GAP * 2;
    var gridBodyH = contentH - (FONT.label + GAP * 3);  // minus "APPS / Page N" section label
    var rowsPerGridPage = Math.max(1, Math.floor(gridBodyH / gridRowH));
    var perGridPage = cols * rowsPerGridPage;
    var gridApps = visibleApps;
    var gridPages = Math.max(1, Math.ceil(gridApps.length / perGridPage));

    // Page range: -1 .. (gridPages)
    var minPage = -1;
    var maxPage = gridPages;  // page 0 = dashboard, pages 1..gridPages = grids
    // onInput cannot measure the grid, so publish the bound it needs to clamp.
    env.cache('maxPage', maxPage);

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
    var compactDateStr = _months[now.getMonth()] + ' ' + now.getDate();  // weekday dropped for tight lanes beside a cutout
    var hours = now.getHours();
    var minutes = now.getMinutes();
    var h12 = hours % 12 || 12;
    var ampm = hours < 12 ? 'AM' : 'PM';
    var timeStr = h12 + ':' + pad2(minutes) + ' ' + ampm;
    ctx.setFont(FONT.body, 'bold');   // round 4: the time is the one bold item
    var timeM = ctx.measureText(timeStr);
    ctx.setFont(FONT.body);
    var batSrc = batteryLevel(env);  // null until the JNI read lands -> render blank
    var batStr = null;
    var batm = null;
    // The arc result is the first geometrically visible pixel. Keep one
    // additional UI gap so glyph antialiasing never rides the physical mask.
    var statusLeft = Math.max(PAD, uiTopCornerSideInset(env, 'left', y) + GAP);
    var statusRight = Math.max(PAD, uiTopCornerSideInset(env, 'right', y) + GAP);
    var batX = W - statusRight;
    if (batSrc != null) {
      batStr = batSrc + '%';
      batm = ctx.measureText(batStr);
      batX = W - batm.width - statusRight;
    }
    var timeRightLimit = batStr ? batX - GAP : W - statusRight;
    var cutout = uiScreenCutout(env);
    var cutoutHitsStatus = cutout && cutout.top < y + statusH && cutout.bottom > y;

    // Time: prefer screen-centered. A cutout only forces a move when the
    // centered glyphs would actually overlap it (an off-center cutout, like
    // the Minimal Phone's at x=97..154, leaves the centered time untouched).
    var timeX = Math.floor((W - timeM.width) / 2);
    if (cutoutHitsStatus &&
        timeX < cutout.right + GAP && timeX + timeM.width > cutout.left - GAP) {
      if (cutout.right + GAP + timeM.width <= timeRightLimit) {
        timeX = cutout.right + GAP;                       // clear to the right of the cutout
      } else if (cutout.left - GAP - timeM.width >= statusLeft) {
        timeX = cutout.left - GAP - timeM.width;          // else to the left
      } else {
        timeX = cutout.right + GAP;                       // best effort
      }
    }
    if (timeX + timeM.width > timeRightLimit) timeX = timeRightLimit - timeM.width;
    if (timeX < statusLeft) timeX = statusLeft;

    // Date: left-aligned region running up to the time. When a cutout splits
    // that region, keep the wider clear sub-lane so the date isn't crammed
    // into a sliver (which truncated "Friday, Aug 14" to "F...").
    var dateX = statusLeft;
    var dateLimit = timeX - GAP;
    if (cutoutHitsStatus && dateLimit > cutout.left - GAP && dateX < cutout.right + GAP) {
      var leftSub = (cutout.left - GAP) - dateX;
      var rightSub = dateLimit - (cutout.right + GAP);
      if (rightSub >= leftSub) dateX = cutout.right + GAP;
      else dateLimit = cutout.left - GAP;
    }
    var dateMaxW = Math.max(0, dateLimit - dateX);
    // Longest date format that fits: full (weekday) -> short (abbrev weekday)
    // -> compact (no weekday) -> truncated.
    var dateStr = ctx.measureText(fullDateStr).width <= dateMaxW ? fullDateStr
                : ctx.measureText(shortDateStr).width <= dateMaxW ? shortDateStr
                : compactDateStr;
    dateStr = _fitText(ctx, dateStr, dateMaxW);
    if (dateStr) ctx.fillText(dateStr, dateX, y);
    ctx.setFont(FONT.body, 'bold');
    ctx.fillText(timeStr, timeX, y);
    ctx.setFont(FONT.body);
    if (batStr) {
      ctx.fillText(batStr, batX, y);
    }
    y = statusRuleY;
    ctx.fillRect(PAD, y, W - PAD * 2, 3);
    y += 3 + GAP;
    if (jobsStripH) y = _drawJobsStrip(ctx, env, jobRows, jobsStripY);
    // contentY / contentH were computed above (identical to `y` here).

    // ── Page content ──
    if (s.page === -1) {
      this._renderClaude(ctx, env, contentY, contentH);
    } else if (s.page === 0) {
      this._renderDashboard(ctx, env, contentY, contentH, visibleApps);
    } else {
      this._renderGrid(ctx, env, gridApps, s.page - 1, perGridPage, cols, iconSize, contentY, contentH);
    }

    // ── Bottom navigation strip (chevrons + dots) ──
    this._drawNav(ctx, env, s.page, minPage, maxPage, navTop, STRIP_H);

    // Dashboard agent status needs a live-ish pulse; other pages can tick at minute boundaries.
    if (s.page === 0) {
      env.timer(env.scratch('boxTrackFlashActive') ? 500 : 5000);
    } else {
      var msToNextMin = (60 - now.getSeconds()) * 1000 - now.getMilliseconds();
      env.timer(Math.max(1000, msToNextMin));
    }
    // A visible jobs strip carries positions and countdowns: keep it fresh.
    if (jobsStripH) env.timer(1000);
  },

  _renderClaude: function(ctx, env, y, h) {
    // Hand the panel its inputs through cacheShared, NOT params: params are part
    // of the instance key, so passing q minted a fresh instance (JS reload, cold
    // title scan, a leaked state file) on every keystroke. Focus-aware hosts
    // deliver keys to the panel (seeded with focus), which owns its prompt;
    // legacy hosts need the parent-owned query mirrored down.
    if (!env.hasFocus) env.cacheShared('agentQuery', env.state.agentQuery || '');
    if (env.state.agentPanelAction) {
      env.cacheShared('agentPanelAction', env.state.agentPanelAction);
      if (!env.hasFocus && env.state.agentPanelAction === 'new_agent') env.state.agentQuery = '';
      env.state.agentPanelAction = null;
    }
    env.render('app.claude@full()', { x: 0, y: y, w: env.w, h: h, embedded: true,
      focus: !!env.hasFocus });
  },

  // Page 0 is the daily digest: today's remaining events + open tasks, with a
  // one-line agent-track summary and the recent-apps strip beneath it. The app
  // grid lives on pages 1..N, one swipe away.
  _renderDashboard: function(ctx, env, y, h, apps) {
    var W = env.w;
    var s = env.state;

    var recent = this._recentMetrics(ctx, env);
    var hasRecent = !!(s.recent && s.recent.length);
    var bottomPad = GAP * 2;

    ctx.setFont(FONT.small);
    var agentH = ctx.measureText('Mg').height + GAP;
    var stripH = hasRecent ? RULE + GAP + recent.contentH : 0;
    var digestH = Math.max(0, h - agentH - GAP - stripH - bottomPad);

    env.render('app.digest@full()', { x: 0, y: y, w: W, h: digestH, embedded: true });

    var ay = y + digestH + GAP;
    this._drawAgentLine(ctx, env, ay, agentH);

    if (hasRecent) {
      var ry = ay + agentH;
      ctx.setColor('#000000');
      ctx.fillRect(PAD, ry, W - PAD * 2, RULE);
      this._drawRecentStrip(ctx, env, ry + RULE + GAP, recent, apps || s.apps);
    }
  },

  // One-line agent-track summary. The full per-window breakdown still opens in
  // the modal host on tap -- it just no longer owns half the home screen.
  _drawAgentLine: function(ctx, env, y, h) {
    var W = env.w;
    var now = env.system && env.system.time ? env.system.time : new Date();
    var nowMs = now.getTime ? now.getTime() : Date.now();
    var st = _mergeAgentTrackState(this._boxTmux(env), this._terminalRunner(env));

    var label = 'Agent tracks: ';
    var right = '';
    if (!st) {
      label += 'no status yet';
    } else if (!st.ok) {
      label += st.error || 'probe error';
    } else {
      var wins = st.windows || [];
      var counts = {};
      for (var i = 0; i < wins.length; i++) {
        var state = wins[i].state || 'idle';
        counts[state] = (counts[state] || 0) + 1;
      }
      var parts = [];
      for (var k in counts) parts.push(counts[k] + ' ' + k);
      label += wins.length ? wins.length + ' open (' + parts.join(', ') + ')' : 'none';
      right = (!st.ts || nowMs - st.ts > 120000) ? 'stale' : _boxTmuxAge(st.ts, nowMs);
    }

    ctx.setColor('#000000');
    ctx.setFont(FONT.small);
    var rightW = right ? ctx.measureText(right).width : 0;
    ctx.fillText(truncateText(ctx, label, W - PAD * 2 - rightW - (right ? GAP : 0)), PAD, y);
    if (right) ctx.fillText(right, W - PAD - rightW, y);
    env.hitZone(0, y - Math.floor(GAP / 2), W, h + GAP, 'box_tracks_open');
  },

  _agentLive: function(env) {
    var map = env.cacheShared('sessionTabs');
    var live = {};
    var count = 0;
    if (!map || typeof map !== 'object') return { map: live, count: 0 };
    for (var key in map) {
      var tab = map[key];
      if (typeof tab === 'number' && env.termAlive(tab)) {
        live[key] = tab;
        count++;
      }
    }
    return { map: live, count: count };
  },

  _addClaudeSessions: function(env, sessions, titles) {
    var _claudeSessionsDir = _agents.sessionsDir(env, 'claude');
    var dir = env.fs.stat(_claudeSessionsDir);
    if (!dir || !dir.isDir) return;
    var files = env.fs.readDirStat(_claudeSessionsDir) || [];
    for (var i = 0; i < files.length; i++) {
      var e = files[i], fn = e.name || '';
      if (e.isDir || fn.substring(fn.length - 6) !== '.jsonl') continue;
      var id = fn.substring(0, fn.length - 6);
      var key = 'claude:' + id;
      var c = titles[key];
      if (!c || c.mtime !== e.mtime) {
        var head = env.fs.readHead(_claudeSessionsDir + '/' + fn, 65536);
        c = { title: _extractAgentTitle(head, 'claude'), mtime: e.mtime };
        titles[key] = c;
      }
      sessions.push({ provider: 'claude', key: key, title: c.title, mtime: e.mtime || 0 });
    }
  },

  _addCodexSessions: function(env, sessions, titles) {
    var _codexSessionsDir = _agents.sessionsDir(env, 'codex');
    var base = env.fs.stat(_codexSessionsDir);
    if (!base || !base.isDir) return;
    var years = env.fs.readDirStat(_codexSessionsDir) || [];
    for (var yi = 0; yi < years.length; yi++) {
      if (!years[yi].isDir) continue;
      var ydir = _codexSessionsDir + '/' + years[yi].name;
      var months = env.fs.readDirStat(ydir) || [];
      for (var mi = 0; mi < months.length; mi++) {
        if (!months[mi].isDir) continue;
        var mdir = ydir + '/' + months[mi].name;
        var days = env.fs.readDirStat(mdir) || [];
        for (var di = 0; di < days.length; di++) {
          if (!days[di].isDir) continue;
          var ddir = mdir + '/' + days[di].name;
          var files = env.fs.readDirStat(ddir) || [];
          for (var fi = 0; fi < files.length; fi++) {
            var e = files[fi], fn = e.name || '';
            if (e.isDir || fn.indexOf('rollout-') !== 0 || fn.substring(fn.length - 6) !== '.jsonl') continue;
            var m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/.exec(fn);
            if (!m) continue;
            var id = m[1];
            var key = 'codex:' + id;
            var c = titles[key];
            if (!c || c.mtime !== e.mtime) {
              var head = env.fs.readHead(ddir + '/' + fn, 65536);
              c = { title: _extractAgentTitle(head, 'codex'), mtime: e.mtime };
              titles[key] = c;
            }
            sessions.push({ provider: 'codex', key: key, title: c.title, mtime: e.mtime || 0 });
          }
        }
      }
    }
  },

  _agentSessions: function(env) {
    var now = Date.now();
    var cached = env.cache('homeAgentTrack');
    if (cached && now - cached.ts < 5000) return cached.sessions || [];
    var titles = env.cache('homeAgentTitles') || {};
    var sessions = [];
    this._addClaudeSessions(env, sessions, titles);
    this._addCodexSessions(env, sessions, titles);
    sessions.sort(function(a, b) { return b.mtime - a.mtime; });
    if (sessions.length > 8) sessions.length = 8;
    env.cache('homeAgentTitles', titles);
    env.cache('homeAgentTrack', { ts: now, sessions: sessions });
    return sessions;
  },

  _boxTmux: function(env) {
    return _readJsonFile(env, _boxTmuxPath, 'box tmux');
  },

  _terminalRunner: function(env) {
    return _readJsonFile(env, _terminalRunnerPath, 'terminal runner');
  },

  _drawBoxTrackDetailedRow: function(ctx, env, w, y, rowH, nowMs, bold, maxY) {
    var W = env.w;
    var name = w.name || (w.session + ':' + w.index);
    var status = w.status || w.command || '';
    var state = w.state || '';
    var mark = state === 'working' ? '*' : (state === 'blocked' || state === 'auth' ? '!' : (state === 'done' ? '+' : '-'));
    var title = mark + ' ' + name;
    var meta = (state || 'idle') + ' | cmd ' + (w.command || '-') + ' | ' +
      (w.session || '-') + ':' + (w.index == null ? '-' : w.index) + (w.active ? ' active' : '');
    var path = _boxPathTail(w.path || '');
    var detail = w.detail || w.status || '';
    var last = w.last || '';
    if (last === detail) last = '';

    ctx.setFont(FONT.small);
    var statusW = Math.min(W - PAD * 2 - 160, Math.max(0, ctx.measureText(status).width));
    var statusX = W - PAD - statusW;
    ctx.fillText(truncateText(ctx, title, Math.max(120, statusX - PAD - GAP)), PAD, y);
    if (status) ctx.fillText(truncateText(ctx, status, statusW), statusX, y);
    if (bold) {
      ctx.fillText(truncateText(ctx, title, Math.max(120, statusX - PAD - GAP)), PAD + 1, y);
      if (status) ctx.fillText(truncateText(ctx, status, statusW), statusX + 1, y);
    }

    ctx.setFont(Math.max(9, FONT.small - 2));
    var sy = y + FONT.small + 4;
    var lh = FONT.small + 1;
    ctx.fillText(truncateText(ctx, meta, W - PAD * 2 - 18), PAD + 18, sy);
    sy += lh;
    if (path && sy < maxY) {
      ctx.fillText(truncateText(ctx, 'dir ' + path, W - PAD * 2 - 18), PAD + 18, sy);
      sy += lh;
    }
    if (detail && sy < maxY) {
      ctx.fillText(truncateText(ctx, detail, W - PAD * 2 - 18), PAD + 18, sy);
      sy += lh;
    }
    if (last && sy < maxY) {
      ctx.fillText(truncateText(ctx, 'last ' + last, W - PAD * 2 - 18), PAD + 18, sy);
    }
    ctx.setFont(FONT.small);

    var ruleY = y + rowH - RULE;
    if (ruleY < maxY) {
      ctx.fillRect(PAD + 18, ruleY, W - PAD * 2 - 18, RULE);
    }
  },

  _drawBoxTmux: function(ctx, env, st, y, h, nowMs, detailed) {
    var W = env.w;
    var lineH = FONT.small + 10;
    ctx.setFont(FONT.small);

    if (!st) {
      ctx.fillText('Agent tracks: no status yet', PAD, y);
      ctx.fillText('open Terminal or run box probe', PAD, y + lineH);
      return y + lineH * 2;
    }

    var stale = !st.ts || nowMs - st.ts > 120000;
    var right = stale ? 'stale' : (detailed ? _boxTmuxAge(st.ts, nowMs) : '');
    var rightW = right ? ctx.measureText(right).width : 0;
    var label = 'Agent tracks: ';
    if (st.ok) {
      var sessions = st.sessions || [];
      if (sessions.length) {
        var parts = [];
        for (var i = 0; i < sessions.length && i < 2; i++) {
          parts.push(sessions[i].name + ' ' + sessions[i].windows + 'w');
        }
        label += parts.join(', ');
      } else {
        label += 'none';
      }
    } else {
      label += st.error || 'probe error';
    }
    ctx.fillText(truncateText(ctx, label, W - PAD * 2 - rightW - (right ? GAP : 0)), PAD, y);
    if (right) ctx.fillText(right, W - PAD - rightW, y);
    y += lineH;
    if (detailed && st.ok && st.box) {
      var boxLine = (st.box.name || st.box.id || 'box') + ' | ' + (st.box.state || 'state?') +
        (st.box.ip ? ' | ' + st.box.ip : '');
      ctx.fillText(truncateText(ctx, boxLine, W - PAD * 2), PAD, y);
      y += lineH;
    }

    if (st.ok && st.windows && st.windows.length) {
      var prev = env.cache('boxTrackStatusValues') || {};
      var boldUntil = env.cache('boxTrackStatusBoldUntil') || {};
      var next = {};
      var boldMs = 120000;
      var tracks = st.windows.slice(0);
      tracks.sort(_boxTrackSort);
      var compactRowH = FONT.small + 8;
      var detailedRowH = FONT.small * 5 + 22;
      var pagerH = detailed ? uiCompactPagerHeight(env) : 0;
      var listBottom = detailed ? Math.max(y, h - pagerH - GAP) : h;
      var rowH = detailed ? detailedRowH : compactRowH;
      var statusW = detailed ? 0 : ctx.measureText('auth expired').width + GAP;
      var first = 0;
      var totalPages = 1;
      var rowsPerPage = tracks.length;
      if (detailed) {
        rowsPerPage = Math.max(1, Math.floor((listBottom - y) / rowH));
        totalPages = Math.max(1, Math.ceil(tracks.length / rowsPerPage));
        // Paging is handled in onInput; render only clamps to the current fit.
        env.cache('trackPageCount', totalPages);
        var page = env.state.boxTrackPage || 0;
        if (page < 0) page = 0;
        if (page >= totalPages) page = totalPages - 1;
        env.state.boxTrackPage = page;
        first = page * rowsPerPage;
        if (env.cacheShared) env.cacheShared('_modalHdr', {
          title: 'Agent Track Status',
          subtitle: 'Page ' + (page + 1) + '/' + totalPages
        });
      }
      for (var ai = first; ai < tracks.length && ai < first + rowsPerPage && y + rowH <= listBottom; ai++) {
        var w = tracks[ai];
        var name = w.name || (w.session + ':' + w.index);
        var status = w.status || w.command || '';
        var state = w.state || '';
        var mark = state === 'working' ? '*' : (state === 'blocked' || state === 'auth' ? '!' : (state === 'done' ? '+' : '-'));
        var left = mark + ' ' + name;
        var right = status;
        var key = (w.source || 'box') + ':' + (w.session || '') + ':' + (w.index == null ? name : w.index);
        var value = state + '|' + status;
        next[key] = value;
        if (prev[key] && prev[key] !== value) boldUntil[key] = nowMs + boldMs;
        var bold = boldUntil[key] && boldUntil[key] > nowMs;
        if (detailed) {
          this._drawBoxTrackDetailedRow(ctx, env, w, y, rowH, nowMs, bold, listBottom);
          y += rowH;
          continue;
        }
        var nameW = detailed ? 132 : 124;
        var statusX = PAD + nameW + GAP;
        var detailX = statusX + statusW + GAP;
        var leftText = truncateText(ctx, left, nameW);
        var rightText = right;
        var detailText = truncateText(ctx, w.detail || '', W - detailX - PAD);
        ctx.fillText(leftText, PAD, y);
        ctx.fillText(rightText, statusX, y);
        if (!detailed && detailText) ctx.fillText(detailText, detailX, y);
        if (bold) {
          ctx.fillText(leftText, PAD + 1, y);
          ctx.fillText(rightText, statusX + 1, y);
          if (!detailed && detailText) ctx.fillText(detailText, detailX + 1, y);
        }
        y += rowH;
      }
      if (detailed && totalPages > 1) {
        drawPageIndicator(ctx, env, env.state.boxTrackPage || 0, totalPages, PAD, h - pagerH, W - PAD * 2, pagerH);
      }
      for (var fk in boldUntil) {
        if (!next[fk] || boldUntil[fk] <= nowMs) delete boldUntil[fk];
      }
      env.cache('boxTrackStatusValues', next);
      env.cache('boxTrackStatusBoldUntil', boldUntil);
      env.cache('boxTrackValues', null);
      env.cache('boxTrackBoldUntil', null);
    }
    return y;
  },

  _drawAgentTrack: function(ctx, env, y, h, detailed) {
    var W = env.w;
    var now = env.system && env.system.time ? env.system.time : new Date();
    var nowMs = now.getTime ? now.getTime() : Date.now();
    var st = _mergeAgentTrackState(this._boxTmux(env), this._terminalRunner(env));
    var sig = _boxTrackSignature(st);
    var surface = detailed ? 'Modal' : 'Home';
    var sigKey = 'boxTrackSignature' + surface;
    var seenKey = 'boxTrackSeenAt' + surface;
    var flashKey = 'boxTrackFlashUntil' + surface;
    var lastSig = env.cache(sigKey) || '';
    var lastSeenAt = env.cache(seenKey) || 0;
    var flashUntil = env.cache(flashKey) || 0;
    var wasAlreadyVisible = lastSeenAt && nowMs - lastSeenAt < 12000;

    if (sig && lastSig && sig !== lastSig && wasAlreadyVisible) {
      flashUntil = nowMs + 1400;
      env.cache(flashKey, flashUntil);
    }
    if (sig && sig !== lastSig) env.cache(sigKey, sig);
    env.cache(seenKey, nowMs);
    env.cache('boxTrackLastTs', null);

    var inverted = flashUntil > nowMs;
    if (inverted) {
      ctx.setColor('#000000');
      ctx.fillRect(0, y, W, h);
      ctx.setColor('#FFFFFF');
      env.scratch('boxTrackFlashActive', true);
    } else {
      ctx.setColor('#000000');
    }

    var ry;
    if (detailed) {
      ry = y + GAP;
    } else {
      // Round 4: a section label, no second rule under it.
      sectionLabel(ctx, env, 'Agent tracks', y + GAP, { right: 'local + box' });
      ry = y + GAP + FONT.label + GAP * 2;
    }
    ry = this._drawBoxTmux(ctx, env, st, ry, y + h - GAP, nowMs, detailed);
    if (inverted) ctx.setColor('#000000');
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

  _drawRecentStrip: function(ctx, env, topY, metrics, apps) {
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
        var rlbl = _fitText(ctx, _labelForSpec(apps || s.apps, rspec), slotW - GAP * 2);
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

  _renderGrid: function(ctx, env, gridApps, pageIndex, perPage, cols, iconSize, y, h, hdrRight) {
    var W = env.w;
    var s = env.state;

    // Round 4: a bold caps section label with a plain caption on the right.
    // Dashboard passes '' — it is not one of the numbered grid pages.
    var pageLbl = hdrRight == null ? 'Page ' + (pageIndex + 1) : hdrRight;
    sectionLabel(ctx, env, 'Apps', y + GAP, { right: pageLbl || null });
    y += FONT.label + GAP * 3;
    var bodyH = h - (FONT.label + GAP * 3);

    ctx.setFont(FONT.small);
    var labelM = ctx.measureText('Mg');
    var rowH = iconSize + GAP + labelM.height + GAP * 2;
    // Spread the rows over the page body: the leftover (less than one row)
    // goes between rows instead of pooling above the pager.
    var rowsFit = Math.max(1, Math.floor(bodyH / rowH));
    if (rowsFit > 1 && hdrRight == null) rowH = Math.floor(bodyH / rowsFit);
    // Lay the grid out in equal column slots and center each icon in its slot.
    // Spreading the icons edge-to-edge instead (PAD + col * iconGap) leaves the
    // first icon flush against PAD while its label is centered on the icon, so
    // any label wider than the icon runs off the left edge -- visible on the
    // 1084px phone, where iconSize is capped at 104 but the gaps are huge.
    var cellW = Math.floor((W - PAD * 2) / cols);

    var start = pageIndex * perPage;
    var end = Math.min(start + perPage, gridApps.length);

    for (var i = start; i < end; i++) {
      var pi = i - start;
      var col = pi % cols;
      var row = Math.floor(pi / cols);
      var cellX = PAD + col * cellW;
      var ix = cellX + Math.floor((cellW - iconSize) / 2);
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

      var label = _fitText(ctx, gridApps[i].label, cellW - GAP * 2);
      var lm = ctx.measureText(label);
      var labelCx = cellX + Math.floor(cellW / 2);
      ctx.fillText(label, labelCx - Math.floor(lm.width / 2), iy + iconSize + GAP);

      env.hitZone(cellX, iy, cellW, rowH, 'app:' + origIdx);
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
