// Home — horizontally paginated launcher.
//   page -1: Claude (search/launch sessions)
//   page  0: dashboard (status + agent track + recent apps)
//   page 1..N: 4-col app grid (all apps; recents strip is in addition)
// Swipe/arrow/chevron-tap navigates between pages.

var _days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
var _daysShort = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
var _months = MONTH_ABBR;
var _agents = require('_agents');
var _codexTitles = require('_codex_titles');
var _claudeTitles = require('_claude_titles');
var jobs = require('./_jobs.js');
var _androidHome = require('_launcher_android');
var notif = require('./_notif.js');
var _boxTmuxPath = 'agent-track/box-tmux.json';
var _terminalRunnerPath = 'agent-track/terminal-runner.json';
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
  _agents.handoff(env, {
    provider: provider,
    action: action,
    sessionId: id,
    prompt: prompt || '',
    cwd: _agents.agentCwd(env, provider)
  });
  env.navigate('app.terminal@full()');
}

function _pushRecent(s, spec) {
  if (!s.recent) s.recent = [];
  var i = s.recent.indexOf(spec);
  if (i >= 0) s.recent.splice(i, 1);
  s.recent.unshift(spec);
  if (s.recent.length > 6) s.recent.length = 6;
}

function _labelForSpec(apps, spec) {
  for (var i = 0; i < apps.length; i++) if (apps[i].spec === spec) return apps[i].label;
  return spec;
}

var _androidHomeReady = false;
function _recentAvailable(apps, spec) {
  return _labelForSpec(apps, spec) !== spec ||
    (spec.indexOf('android:') === 0 && !_androidHomeReady);
}

function _pruneRecent(s, apps) {
  if (!s.recent || !s.recent.length) return;
  var keep = [];
  for (var i = 0; i < s.recent.length; i++) {
    var spec = s.recent[i];
    if (_recentAvailable(apps, spec)) keep.push(spec);
  }
  s.recent = keep;
}

function _syncRecent(env, apps) {
  if (isEmbedded(env)) return;
  var s = env.state;
  _pruneRecent(s, apps);
  var visits = _androidHome.drain();
  var foreground = env.cacheShared && env.cacheShared('_foregroundVisits');
  if (foreground) {
    Object.keys(foreground).forEach(function(spec) {
      visits.push({ spec: spec, at: foreground[spec] });
    });
    env.cacheShared('_foregroundVisits', null);
  }
  visits.sort(function(a, b) { return a.at - b.at; }).forEach(function(visit) {
    if (_recentAvailable(apps, visit.spec)) _pushRecent(s, visit.spec);
  });
  _publishRecent(env, apps);
}

// data/widgets/recent.json for the iOS recent-apps widget (widgets/home/
// recent@large): Berrry apps only, newest first. Written when it changed.
var _recentPublished = null;
function _publishRecent(env, apps) {
  if (!(env.capabilities && env.capabilities.ios)) return;
  var out = [];
  (env.state.recent || []).forEach(function(spec) {
    if (spec.indexOf('app.') !== 0) return;
    out.push({ spec: spec, label: _labelForSpec(apps, spec) });
  });
  var body = JSON.stringify(out);
  if (body === _recentPublished) return;
  _recentPublished = body;
  env.fs.write('widgets/recent.json', body);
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
  wifiControl: 'Wi-Fi/Bluetooth controls',
  wine: 'a build with Windows programs (BERRRY_WINE=1)'
};

// Opt-in build features: present only in a host built with them, Android
// included, so "capabilities absent = Android has it" does not apply. Judged
// by the env object the feature installs (env.wine: BERRRY_WINE=1 builds).
var _buildCaps = { wine: 'wine' };

function _cap(env, name) {
  if (_buildCaps[name]) return !!env[_buildCaps[name]];
  if (!env.capabilities) return true;
  var caps = env.capabilities || {};
  return !!caps[name];
}

function _missingCaps(env, app) {
  if (!app || !app.requires || !app.requires.length) return [];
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
// `devTree: true` tiles open an app under dev/, whose specs resolve only in
// Dev mode (engine/modules.c): they show whenever the code tree is the Dev one.
function _withoutDevApps(env, apps) {
  var tools = devToolsEnabled(env), tree = devMode(env);
  var out = [];
  for (var i = 0; i < apps.length; i++) {
    if (apps[i].dev && !tools) continue;
    if (apps[i].devTree && !tree) continue;
    out.push(apps[i]);
  }
  return out;
}

// Page-0 agent-track tick: 5 s status pulse; while a changed track flashes
// (1.4 s inverted) a 500 ms tick ends it on time on VSYNC, and on INK one
// 1.5 s tick lands the un-invert in a single panel refresh.
function _boxTrackTickMs(env) {
  if (!env.scratch('boxTrackFlashActive')) return 5000;
  return layersAnimate(env) ? 500 : 1500;
}

function _appsForEnv(env, apps) {
  apps = _withoutDevApps(env, apps);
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

// Grid pages: each section's visible tiles in s.apps order, chunked into
// pages of perPage. A section with nothing visible (Kindle/iOS drop the
// Android-only tiles) gets no page at all, so there are no blank pages.
function _gridPages(apps, perPage) {
  var pages = [];
  var bySection = {};
  var order = [];
  for (var i = 0; i < apps.length; i++) {
    // Android apps live in the Apps drawer; keep their metadata for recents/search.
    if (apps[i].spec.indexOf('android:') === 0) continue;
    var sec = apps[i].section || 'More';
    if (!bySection[sec]) { bySection[sec] = []; order.push(sec); }
    bySection[sec].push(apps[i]);
  }
  for (var si = 0; si < order.length; si++) {
    var list = bySection[order[si]];
    for (var start = 0; start < list.length; start += perPage) {
      pages.push({ label: order[si], apps: list.slice(start, start + perPage) });
    }
  }
  if (!pages.length) pages.push({ label: 'Apps', apps: [] });
  return pages;
}

// Clock format follows Settings (data/settings.json, clockFormat '12h'|'24h').
function _timeString(env, now) {
  var hours = now.getHours();
  var minutes = now.getMinutes();
  if (readSharedSettings(env).clockFormat === '24h') return pad2(hours) + ':' + pad2(minutes);
  return (hours % 12 || 12) + ':' + pad2(minutes) + ' ' + (hours < 12 ? 'AM' : 'PM');
}

// First run: open the welcome flow once, when Settings has no `onboarded`
// flag. The welcome widget sets onboarded:true when finished or skipped; the
// launcher also remembers that it already asked, so a lost flag (or a welcome
// widget that never writes it) cannot loop. If the widget is not installed
// (require of a missing module returns undefined), do nothing.
var WELCOME_SPEC = 'app.welcome@full()';

function _maybeShowWelcome(env) {
  var s = env.state;
  if (s.welcomeShown) return;
  if (readSharedSettings(env).onboarded) return;
  var welcome = null;
  try { welcome = require('../welcome@full/index.js'); } catch (e) { welcome = null; }
  if (!welcome || typeof welcome !== 'object') return;
  s.welcomeShown = true;
  env.navigate(WELCOME_SPEC);
}

// The agent prompt takes keys the moment page -1 shows only on a hardware
// keyboard host. Soft (A142, iOS) and overlay (Kindle) keyboards would cover
// half the page before the user asked for them.
function _agentAutoFocus(env) {
  if (env.capabilities && env.capabilities.overlayKeyboard) return false;
  return !!(env.system && env.system.hardwareKeyboard);
}

function _fitText(ctx, text, maxW) {
  if (maxW <= 0) return '';
  if (ctx.measureText(text).width <= maxW) return text;
  if (ctx.measureText('...').width > maxW) return '';
  return truncateText(ctx, text, maxW);
}

// Pressed tile: a light wash behind the icon plus a frame. A black fill
// would swallow the icon, since every icon draws in black.
function _drawPressed(ctx, x, y, size) {
  var pad = Math.max(2, Math.floor(size / 12));
  ctx.setColor('#d0d0d0');
  ctx.fillRect(x - pad, y - pad, size + pad * 2, size + pad * 2);
  ctx.setColor(THEME.ink);
  ctx.setLineWidth(RULE);
  ctx.strokeRect(x - pad, y - pad, size + pad * 2, size + pad * 2);
  ctx.setLineWidth(1);
}

// A key that should start a home search: one printable character, no Ctrl.
function _searchChar(input) {
  var ch = input && input.text;
  if (!ch || ch.length !== 1 || input.ctrl || input.command) return false;
  return /[0-9A-Za-z\u00C0-\uFFFF]/.test(ch);
}

function _launcherIconSize(env, cols) {
  cols = cols || 4;
  var colW = Math.floor((env.w - PAD * 2) / cols);
  // Scale with density like the label text does (a fixed 104px cap left the
  // icons small next to 2x labels on the iPad), but never past half a column.
  return clamp(uiPx(env, 64), 72, Math.max(72, Math.floor(colW * 0.55)));
}

// Grid columns: at least the `columns` param, more on wide screens so a column
// stays about two icons wide. A fixed 4 left ~150px of dead margin beside the
// outer icons on an iPad (cells ~400px, icons capped at 104), out of line with
// the section label and rules at PAD. The 600px phone keeps 4.
function _gridCols(env) {
  var want = (env.params && env.params.columns) || 4;
  var fit = Math.floor((env.w - PAD * 2) / (_launcherIconSize(env, want) * 2));
  return Math.max(want, fit);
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
// (playback, downloads, a countdown), one row each. Hidden when empty.
var JOBS_STRIP_MAX_ROWS = 3;

function _jobDetail(j) {
  if (j.kind === 'download' && j.progress != null) return Math.round(j.progress * 100) + '%';
  return j.detail || '';
}

// Rows the strip will draw: up to JOBS_STRIP_MAX_ROWS jobs, plus one "+N more".
// The dashboard already summarizes agent activity. Exclude it before counting overflow.
function _jobsStripRows(env) {
  var act = jobs.active(env).filter(function(j) { return j.kind !== "agent"; });
  if (!act.length) return { jobs: [], more: 0 };
  var shown = act.length > JOBS_STRIP_MAX_ROWS ? act.slice(0, JOBS_STRIP_MAX_ROWS) : act;
  return { jobs: shown, more: act.length - shown.length };
}

function _jobsStripHeight(env, rows) {
  var n = rows.jobs.length + (rows.more ? 1 : 0);
  if (!n) return 0;
  return n * uiTouchSize(env, 40) + RULE + GAP;
}

// Notification strip under the jobs strip: what is waiting from other apps
// (lib/_notif.js, kept current by service.notif), newest first, sender in
// bold. Hidden until the listener is bound and something is waiting.
var NOTIF_STRIP_MAX_ROWS = 2;

function _notifStripRows(env) {
  if (!notif.connected(env)) return { items: [], more: 0 };
  var all = notif.list(env).filter(function(n) { return n.clearable && !n.ongoing; });
  var shown = all.slice(0, NOTIF_STRIP_MAX_ROWS);
  return { items: shown, more: all.length - shown.length };
}

function _notifStripHeight(env, rows) {
  var n = rows.items.length + (rows.more ? 1 : 0);
  return n ? n * uiTouchSize(env, 40) + RULE + GAP : 0;
}

function _notifAgo(t) {
  var d = Date.now() - (t || 0);
  if (d < 60000) return 'now';
  if (d < 3600000) return Math.floor(d / 60000) + 'm';
  if (d < 86400000) return Math.floor(d / 3600000) + 'h';
  return Math.floor(d / 86400000) + 'd';
}

function _notifStripNodes(env, rows, y, out) {
  var W = env.w;
  var rowH = uiTouchSize(env, 40);
  var n = rows.items.length + (rows.more ? 1 : 0);
  for (var i = 0; i < n; i++) {
    var it = i < rows.items.length ? rows.items[i] : null;
    var head = it ? notif.headline(it) : '+' + rows.more + ' more';
    var body = it ? notif.bodyText(it).replace(/\s+/g, ' ') : '';
    var ago = it ? _notifAgo(it.when) : '';
    out.push({
      key: 'notif:' + i, x: 0, y: y + i * rowH, w: W, h: rowH, z: 10,
      hit: 'notif_open',
      deps: [W, rowH, head, body, ago],
      draw: (function(head, body, ago) {
        return function(ctx, ox, oy) {
          ctx.setColor(THEME.ink);
          ctx.setFont(FONT.body);
          var ty = oy + Math.floor((rowH - ctx.measureText('Mg').height) / 2);
          ctx.setFont(FONT.small);
          var agoW = ago ? ctx.measureText(ago).width : 0;
          if (ago) ctx.fillText(ago, ox + W - PAD - agoW, ty + 2);
          ctx.setFont(FONT.body, body ? 'bold' : undefined);
          var hx = ox + PAD, maxW = W - PAD * 2 - agoW - GAP * 2;
          var h = truncateText(ctx, head, Math.floor(maxW * 0.45));
          ctx.fillText(h, hx, ty);
          if (!body) return;
          var hw = ctx.measureText(h).width + GAP + 4;
          ctx.setFont(FONT.body);
          ctx.fillText(truncateText(ctx, body, maxW - hw), hx + hw, ty);
        };
      })(head, body, ago)
    });
  }
  out.push(_ruleNode('notifrule', PAD, y + n * rowH, W - PAD * 2, RULE));
}

// ── Retained-tree nodes ──
// A node is { key, x, y, w, h, z, hit, deps, draw(ctx, ox, oy), bg } or, for a
// child widget, { key, widget, x, y, w, h, focus }. In tree mode each becomes
// an env.ui.canvas (draw runs into its texture at ox = oy = 0, repainted only
// when deps change) or an env.ui.widget; without a layer engine render() draws
// the same nodes into the frame at (x, y) and registers hit as a zone.

// Pages cut, as they always did: no FLIP move, no enter fade, and an outgoing
// card goes at once (duration 0 is instant; a swipe retires it via settling()).
var HOME_CUT = { duration: 0, ease: 'linear', enterScale: 1, exitScale: 1 };

function _homeOwner(env) {
  return String(env.spec || '') + '#' + String(env.instanceId || '');
}

// layout() measures and lays out the frame; render() runs right after it and
// reuses that model instead of measuring everything twice.
var _homeFrameModel = null;

function _homeCanvasDraw(n) {
  return function(ctx) {
    ctx.clear(n.bg || '#FFFFFF');
    if (n.draw) n.draw(ctx, 0, 0);
  };
}

function _homeDrawNode(ctx, env, n) {
  if (n.widget) {
    env.render(n.widget, { x: n.x, y: n.y, w: n.w, h: n.h, embedded: true, focus: !!n.focus });
    return;
  }
  if (n.bg) {
    ctx.setColor(n.bg);
    ctx.fillRect(n.x, n.y, n.w, n.h);
  }
  if (n.draw) n.draw(ctx, n.x, n.y);
  if (n.hit) env.hitZone(n.x, n.y, n.w, n.h, n.hit);
}

function _ruleNode(key, x, y, w, h) {
  return { key: key, x: x, y: y, w: w, h: h, z: 10, bg: '#000000', deps: [w, h] };
}

// How far the press wash reaches past the icon (see _drawPressed).
function _pressPad(size) {
  return Math.max(2, Math.floor(size / 12));
}

// Tile label: FONT.small, one step down (FONT.tiny) for a long label that
// would otherwise truncate ("Connectivity" on the scaled-up A142 grid), and
// only then "...". -> { text, size, w }
function _fitLabelInfo(ctx, text, maxW) {
  ctx.setFont(FONT.small);
  var w = ctx.measureText(text).width;
  if (w <= maxW) return { text: text, size: FONT.small, w: w };
  ctx.setFont(FONT.tiny);
  w = ctx.measureText(text).width;
  if (w > maxW) {
    text = _fitText(ctx, text, maxW);
    w = ctx.measureText(text).width;
  }
  return { text: text, size: FONT.tiny, w: w };
}

// A stable short key for an app (layer keys are capped at 64 bytes and the
// longest specs run past that once the tree path is prefixed).
function _appKey(s, spec) {
  for (var i = 0; i < s.apps.length; i++) if (s.apps[i].spec === spec) return String(i);
  return String(spec).slice(0, 40);
}

// An app tile: press wash, icon (env.renderIcon), label. t.iconX/Y and
// t.labelX/Y are tile-local.
function _tileNode(env, t) {
  var nativeTile = t.spec.indexOf('android:') === 0;
  var nativeIcon = nativeTile ? _androidHome.icon(env, t.spec) : null;
  return {
    key: t.key, x: t.x, y: t.y, w: t.w, h: t.h, z: t.z, hit: t.hit,
    deps: [t.w, t.h, t.spec, t.label.text, t.label.size, t.iconX, t.iconY, t.iconSize,
           t.labelX, t.labelY, !!t.pressed, nativeTile ? _androidHome.generation() : 0],
    draw: function(ctx, ox, oy) {
      if (t.pressed) _drawPressed(ctx, ox + t.iconX, oy + t.iconY, t.iconSize);
      if (nativeIcon) {
        ctx.blitLuma(nativeIcon, 96, 96, ox + t.iconX, oy + t.iconY, t.iconSize, t.iconSize, { dither: 'bayer', levels: 4 });
      } else if (nativeTile) {
        ctx.setColor(THEME.ink); ctx.setLineWidth(RULE);
        ctx.strokeRect(ox + t.iconX, oy + t.iconY, t.iconSize, t.iconSize);
        ctx.setFont(Math.floor(t.iconSize / 2));
        var initial = t.label.text.charAt(0).toUpperCase();
        ctx.fillText(initial, ox + t.iconX + (t.iconSize - ctx.measureText(initial).width) / 2, oy + t.iconY + t.iconSize / 4);
      } else env.renderIcon(t.spec, { x: ox + t.iconX, y: oy + t.iconY, w: t.iconSize, h: t.iconSize });
      ctx.setColor(THEME.ink);
      ctx.setFont(t.label.size);
      ctx.fillText(t.label.text, ox + t.labelX, oy + t.labelY);
    }
  };
}

// Jobs strip rows (keyed by row, not job id, so the texture pool stays
// bounded) and the rule under them.
function _jobsStripNodes(env, rows, y, out) {
  var W = env.w;
  var rowH = uiTouchSize(env, 40);
  var n = rows.jobs.length + (rows.more ? 1 : 0);
  for (var i = 0; i < n; i++) {
    var j = i < rows.jobs.length ? rows.jobs[i] : null;
    var icon = j ? jobs.icon(j.kind) : '';
    var label = j ? String(j.label || j.kind) : '+' + rows.more + ' more';
    var detail = j ? _jobDetail(j) : '';
    out.push({
      key: 'job:' + i, x: 0, y: y + i * rowH, w: W, h: rowH, z: 10,
      hit: j ? 'job_' + j.id : 'job_more',
      deps: [W, rowH, icon, label, detail],
      draw: (function(icon, label, detail, isJob) {
        return function(ctx, ox, oy) {
          ctx.setFont(FONT.body);
          ctx.setColor(THEME.ink);
          var textH = ctx.measureText('Mg').height;
          var iconW = ctx.measureText('(o)').width + GAP;
          var ty = oy + Math.floor((rowH - textH) / 2);
          if (!isJob) {
            ctx.fillText(label, ox + PAD + iconW, ty);
            return;
          }
          var dm = ctx.measureText(detail);
          var detailW = Math.min(dm.width, Math.floor((W - PAD * 2) * 0.45));
          var detailX = W - PAD - detailW;
          ctx.fillText(icon, ox + PAD, ty);
          var labelX = PAD + iconW;
          ctx.fillText(truncateText(ctx, label, detailX - GAP - labelX), ox + labelX, ty);
          if (detail) ctx.fillText(truncateText(ctx, detail, detailW), ox + detailX, ty);
        };
      })(icon, label, detail, !!j)
    });
  }
  out.push(_ruleNode('jobrule', PAD, y + n * rowH, W - PAD * 2, RULE));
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

// Append user-installed apps from VIBE_DATA/user_apps.json and VIBE_CODE/apps/user/
// so custom apps survive make push and APK upgrades without editing home_launcher.
function _appendUserApps(env, apps) {
  if (!env || !env.fs) return;
  var seen = {};
  for (var i = 0; i < apps.length; i++) seen[apps[i].spec] = true;
  function add(entry) {
    if (!entry || !entry.spec || seen[entry.spec]) return;
    seen[entry.spec] = true;
    apps.push({
      spec: entry.spec,
      label: entry.label || entry.spec.replace(/^app\.|@.*$/g, ''),
      section: entry.section || 'More'
    });
  }
  if (env.fs.read) {
    try {
      var raw = env.fs.read('user_apps.json');
      if (raw) {
        var list = JSON.parse(raw);
        if (Array.isArray(list)) for (var j = 0; j < list.length; j++) add(list[j]);
      }
    } catch (_) {}
  }
  if (env.fs.readDirStat && typeof VIBE_CODE === 'string') {
    var dir = VIBE_CODE + '/apps/user';
    var ents = env.fs.readDirStat(dir) || [];
    for (var k = 0; k < ents.length; k++) {
      var e = ents[k];
      if (!e.isDir || e.name.charAt(0) === '.' || e.name.indexOf('@') <= 0) continue;
      var base = e.name.split('@')[0].replace(/_/g, '.');
      var meta = null;
      if (env.fs.read) {
        try {
          var mraw = env.fs.read(dir + '/' + e.name + '/app.json');
          if (mraw) meta = JSON.parse(mraw);
        } catch (_) {}
      }
      add({
        spec: 'app.' + base + '@full()',
        label: (meta && meta.label) || base.charAt(0).toUpperCase() + base.slice(1),
        section: (meta && meta.section) || 'More'
      });
    }
  }
}

module.exports = {
  name: 'app.home.launcher',
  params: { columns: 4 },

  init(env) {
    var s = env.state;
    // env.cache outlives this JS context (hot reload), and a texture id it
    // remembers may still bind to pixels painted by the old icon code: start
    // the reconciler's texture map empty so this context paints its own.
    if (env.cache) env.cache('_ui.textures', null);
    if (s.page == null) s.page = 0;
    if (!s.recent) s.recent = [];
    // A panel tap is a one-shot: one left in the saved state by a frame that
    // never came must not launch a session on the next boot.
    s.agentPanelAction = null;
    // Each section starts a new grid page. _gridPages skips empty sections
    // and preserves tile order after capability and developer filtering.
    s.apps = [
      // Essentials
      { spec: 'app.phone@full()', label: 'Phone', section: 'Essentials', requires: ['callHandoff'] },
      { spec: 'app.sms@full()', label: 'Messages', section: 'Essentials', requires: ['messageHandoff'] },
      { spec: 'app.contacts@full()', label: 'Contacts', section: 'Essentials', requires: ['contactsProvider'] },
      { spec: 'app.notifications@full()', label: 'Notifications', section: 'Essentials', requires: ['androidJni'] },
      { spec: 'app.calendar@full()', label: 'Calendar', section: 'Essentials', requires: ['calendarProvider'] },
      { spec: 'app.clock@full()', label: 'Clock', section: 'Essentials' },
      { spec: 'app.notes@full()', label: 'Notes', section: 'Essentials' },
      { spec: 'app.todo@full()', label: 'Todo', section: 'Essentials' },
      { spec: 'app.browser@full()', label: 'Browser', section: 'Essentials', requires: ['browser'] },
      { spec: 'app.weather@full()', label: 'Weather', section: 'Essentials', requires: ['network'] },
      { spec: 'app.map@full()', label: 'Map', section: 'Essentials', requires: ['network', 'maps'] },
      // Torch is a camera setTorchMode call over JNI; the Kindle has neither,
      // so without this gate the tile opened a permanently "Starting" screen.
      { spec: 'app.flashlight@full()', label: 'Flashlight', section: 'Essentials', requires: ['flashlight'] },
      { spec: 'app.appdrawer@full()', label: 'Apps', section: 'Essentials', requires: ['appLaunch'] },
      // The agent session browser (also launcher page -1). Sessions run in a
      // terminal tab, so it needs the same PTY the Terminal tile does.
      { spec: 'app.claude@full()', label: 'Agent', section: 'Essentials', requires: ['terminal'] },
      { spec: 'app.terminal@full()', label: 'Terminal', section: 'Essentials', requires: ['terminal'] },
      { spec: 'app.settings@full()', label: 'Settings', section: 'Essentials' },
      // Daily life
      { spec: 'app.schedule@full()', label: 'Schedule', section: 'Daily life' },
      { spec: 'app.sfevents@full()', label: 'Bay Events', section: 'Daily life' },
      { spec: 'app.food@full()', label: 'Nearby food', section: 'Daily life' },
      { spec: 'app.recipes@full()', label: 'Recipes', section: 'Daily life' },
      { spec: 'app.grill@full()', label: 'Grill', section: 'Daily life' },
      { spec: 'app.soccer@full()', label: 'Soccer', section: 'Daily life', requires: ['network'] },
      { spec: 'app.habits@full()', label: 'Habits', section: 'Daily life' },
      // Media & reading
      { spec: 'app.music@full()', label: 'Music', section: 'Media & reading', requires: ['audio'] },
      { spec: 'input.radio@full()', label: 'Radio', section: 'Media & reading', requires: ['audio', 'network'] },
      { spec: 'app.camera@full()', label: 'Camera', section: 'Media & reading', requires: ['camera'] },
      { spec: 'app.gallery@full()', label: 'Gallery', section: 'Media & reading' },
      { spec: 'app.recorder@full()', label: 'Recorder', section: 'Media & reading', requires: ['audioCapture'] },
      { spec: 'app.chords@full()', label: 'Chords', section: 'Media & reading' },
      { spec: 'app.tuner@full()', label: 'Tuner', section: 'Media & reading', requires: ['audioCapture'] },
      { spec: 'app.reader@full()', label: 'Reader', section: 'Media & reading' },
      // Looks words up on Wiktionary: nothing works offline.
      { spec: 'app.dictionary@full()', label: 'Dictionary', section: 'Media & reading', requires: ['network'] },
      { spec: 'app.storyteller@full()', label: 'Stories', section: 'Media & reading' },
      // Work & tools
      { spec: 'app.files@full()', label: 'Files', section: 'Work & tools' },
      { spec: 'app.doc@full()', label: 'Docs', section: 'Work & tools' },
      { spec: 'app.sheet@full()', label: 'Sheets', section: 'Work & tools' },
      { spec: 'app.deck@full()', label: 'Decks', section: 'Work & tools' },
      { spec: 'app.sheetapp@full()', label: 'Sheet apps', section: 'Work & tools' },
      { spec: 'interactive.calculator@full+history+scientific()', label: 'Calculator', section: 'Work & tools' },
      { spec: 'app.converter@full()', label: 'Converter', section: 'Work & tools' },
      // Windows programs (docs/berrry-wine.md); only hosts built with the guest.
      { spec: 'app.wine@full()', label: 'Windows', section: 'Work & tools', requires: ['wine'] },
      { spec: 'app.qrscan@full()', label: 'QR Scan', section: 'Work & tools', requires: ['camera'] },
      { spec: 'app.shareberry@full()', label: 'Share Berrry', section: 'Work & tools' },
      { spec: 'app.wifi@full()', label: 'Connectivity', section: 'Work & tools', requires: ['networkStatus'] },
      { spec: 'app.sound@full()', label: 'Sound', section: 'Work & tools', requires: ['volumeStatus'] },
      { spec: 'app.sysinfo@full()', label: 'System info', section: 'Work & tools' },
      { spec: 'app.sysmon@full()', label: 'Monitor', section: 'Work & tools' },
      { spec: 'app.tokens@full()', label: 'Tokens', section: 'Work & tools' },
      // The interactive manual (dev/manual@full): out of Developer tools so it
      // is findable, but it lives in the Dev-mode tree (devTree).
      { spec: 'app.manual@full()', label: 'Help', section: 'Work & tools', devTree: true },
      // Games
      { spec: 'app.solitaire@full()', label: 'Solitaire', section: 'Games' },
      { spec: 'app.chess@full()', label: 'Chess', section: 'Games' },
      { spec: 'app.minesweeper@full()', label: 'Mines', section: 'Games' },
      { spec: 'app.wordchain@full()', label: 'Word Chain', section: 'Games' },
      { spec: 'app.battleship@full()', label: 'Sea Battle', section: 'Games' },
      { spec: 'app.roguelike@full()', label: 'Rogue', section: 'Games' },
      { spec: 'app.typingrpg@full()', label: 'TypeRPG', section: 'Games' },
      { spec: 'app.papercity@full()', label: 'Paper City', section: 'Games' },
      { spec: 'app.paperciv@full()', label: 'PaperCiv', section: 'Games' },
      { spec: 'app.paperheroes@full()', label: 'Paper Heroes', section: 'Games' },
      { spec: 'app.inkas@full()', label: 'Inkas', section: 'Games' },
      { spec: 'app.synthwave@full()', label: 'Synthwave', section: 'Games' },
      { spec: 'app.neonvice@full()', label: 'Neon Vice', section: 'Games' },
      { spec: 'app.lighthouse@full()', label: 'Lighthouse', section: 'Games' },
      { spec: 'app.forthstation@full()', label: 'ForthStation', section: 'Games' },
      // Visual demos
      { spec: 'app.lantern@full()', label: 'Lantern', section: 'Visual demos' },
      { spec: 'app.tidepool@full()', label: 'Tide Garden', section: 'Visual demos' },
      { spec: 'app.orrery@full()', label: 'Orrery', section: 'Visual demos' },
      { spec: 'app.lavalamp@full()', label: 'Lava Lamp', section: 'Visual demos' },
      // Tech demos are visible with Developer tools enabled.
      { spec: 'app.canvas@full()', label: 'Canvas', section: 'Tech demos', dev: true },
      { spec: 'app.present_lab@full()', label: 'Present Lab', section: 'Tech demos', dev: true },
      { spec: 'app.diorama@full()', label: 'Diorama', section: 'Tech demos', dev: true, requires: ['layers'] },
      { spec: 'app.techdemo@full()', label: 'Mini demos', section: 'Tech demos', dev: true },
      { spec: 'app.einkfx@full()', label: 'E-Ink FX', section: 'Tech demos', dev: true },
      // Dev -- hidden unless Settings > Developer tools is on (see _withoutDevApps).
      // Hidden for release, code kept: Voicemail (a design doc, not an app),
      // Email (needs a self-hosted proxy), Digest (same content as home page 0),
      // Structure (a repo map), Refresh (a test rig), E-ink tune (a Settings
      // row now) and Jobs (already a Settings row).
      { spec: 'app.voicemail@full()', label: 'Voicemail', section: 'Developer', dev: true, requires: ['telephony'] },
      { spec: 'app.email@full()', label: 'Email', section: 'Developer', dev: true, requires: ['network'] },
      { spec: 'app.digest@full()', label: 'Digest', section: 'Developer', dev: true },
      { spec: 'app.structure@full()', label: 'Structure', section: 'Developer', dev: true },
      { spec: 'app.refreshlab@full()', label: 'Refresh', section: 'Developer', dev: true, requires: ['androidJni'] },
      { spec: 'app.einktune@full()', label: 'E-ink', section: 'Developer', dev: true, requires: ['androidJni'] },
      { spec: 'app.inklab@full()', label: 'Ink Lab', section: 'Developer', dev: true },
      { spec: 'app.jobs@full()', label: 'Jobs', section: 'Developer', dev: true },
      { spec: 'app.keydebug@full()', label: 'KeyDbg', section: 'Developer', dev: true, requires: ['hardwareKeyboard'] },
      { spec: 'tool.fonttest@full()', label: 'FontTest', section: 'Developer', dev: true },
      { spec: 'test.egl-service@full()', label: 'EGL Test', section: 'Developer', dev: true, requires: ['opengl'] }
    ];
    _appendUserApps(env, s.apps);
    _androidHomeReady = false;
    _pruneRecent(s, s.apps);
    _maybeShowWelcome(env);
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
      if (launchApp.devTree && !devMode(env)) return false;
      var missing = _missingCaps(env, launchApp);
      if (missing.length) {
        env.navigate('app.kindle.unsupported@full()', {
          spec: launchApp.spec,
          reason: _capReason(missing)
        });
        return true;
      }
      if (_androidHome.launch(env, launchApp.spec)) return true;
      // Launched from the page -1 search: clear the panel's query with it.
      if ((s.page || 0) === -1) { s.agentPanelAction = 'clear_query'; s.agentQuery = ''; }
      env.navigate(launchApp.spec);
      return true;
    }

    if (input.hit && input.hit.indexOf('recent:') === 0) {
      var rspec = s.recent[parseInt(input.hit.slice(7))];
      if (rspec) {
        if (_androidHome.launch(env, rspec)) return true;
        env.navigate(rspec);
        return true;
      }
      return false;
    }

    if (input.hit === 'notif_open') {
      env.navigate('app.notifications@full()');
      return true;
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
      env.navigate('app.calendar@full()');
      return true;
    }
    if (input.hit === 'dg_todo') {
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
        (input.hit && (input.hit.indexOf('sess:') === 0 || input.hit.indexOf('sr:') === 0 || input.hit.indexOf('prov:') === 0))) {
      s.agentPanelAction = input.hit;
      return true;
    }

    // Legacy hosts without focus routing need parent-owned prompt input: the
    // embedded panel declines keys there, so we drive its query and hand it
    // down via cacheShared. Modern hosts deliver keys to the panel directly.
    if ((s.page || 0) === -1 && !env.hasFocus) {
      var beforeQ = s.agentQuery || '';
      // Only a hardware keyboard gets the prompt focused up front; a soft or
      // overlay keyboard waits for a tap on the field (see app.claude).
      var res = fieldInput(env, s, 'agentQuery', {
        id: 'search', focused: _agentAutoFocus(env), focusKey: 'agentFocus',
        multiline: true, submitOnEnter: true, prose: true,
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

    // Type anywhere: a printable key on the dashboard or an app grid jumps to
    // the search page (-1). With nothing focused the key is ours alone (the
    // kernel hands an unfocused key to the nav top only), so pass it to the
    // panel, which types it when it renders this frame and takes focus from
    // then on (it is rendered with focus: true). Legacy hosts keep the query
    // here. Clearing the query returns to s.searchFrom.
    if ((s.page || 0) !== -1 && _searchChar(input)) {
      s.searchFrom = s.page || 0;
      if (!env.hasFocus) s.agentQuery = (s.agentQuery || '') + input.text;
      else env.cacheShared('agentPanelType', { key: input.key, text: input.text,
                                               keyCode: input.keyCode, rawKeyCode: input.rawKeyCode,
                                               ts: Date.now() });
      env.cacheShared('agentQueryCleared', null);
      s.page = -1;
      return true;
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

    // On an LCD the page follows the finger and settles (stdlib
    // pageSwipeInput, the compositor moves two bitmaps); on e-ink it returns
    // null and the one-refresh swipe below pages on release. The band is the
    // page content: the status strip, jobs strip and nav dots stay put.
    // No layerKey: the page is tree cards, not an env.layer bitmap, so the
    // neighbor renders on the reveal (its textures prewarmed, see
    // _prewarmNeighbours) and the reconcile seeds it at rest while C slides.
    var band = env.cache('pageBand');
    if (band && typeof pageSwipeInput === 'function') {
      var live = pageSwipeInput(env, { stateKey: 'page', min: minPage, max: maxPage,
                                       y: band.y, h: band.h });
      if (live) {
        if (live.changed && page === -1) env.cacheShared('agentPanelBlur', true);
        return { handled: live.handled, repaint: live.repaint };
      }
    }
    // One finger, one page: a fling or dragend reported for a finger that
    // already turned the page live must not turn it again.
    var sw = input.swipe;
    if (((sw && sw.active) || (input.drag && input.drag.ended)) && gestureSpent(env)) {
      return { handled: true, repaint: false };
    }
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
    s.searchFrom = null;   // paged by hand: no type-anywhere return trip
    // Leaving the agent page drops its prompt focus, so coming back does not
    // reopen a soft/overlay keyboard the user never asked for.
    if (s.page === -1) env.cacheShared('agentPanelBlur', true);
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

  // ── Retained tree ──
  // layout() declares the screen as an env.ui tree: the status strip, the jobs
  // strip, the page contents (tiles, section label, dashboard lines) are
  // ui.canvas cards with their own textures and hit ids, and the embedded
  // digest / agent panel are ui.widget children. render() keeps the parts that
  // are not tree nodes yet: the white base, timers, the pager (stdlib
  // drawPageIndicator owns its own retained arrows and footer hit zones) and
  // the agent panel's cacheShared hand-off. The page swipe stays imperative
  // (onInput -> pageSwipeInput); a swipe renders the neighbor while the finger
  // is down and the reconcile seeds its cards at rest (settling()).
  // A type-anywhere search whose query was cleared (Backspace to empty,
  // Escape, or a result opened) goes back to the page it jumped from.
  _searchReturn(env) {
    var s = env.state;
    if (!env.cacheShared || !env.cacheShared('agentQueryCleared')) return;
    env.cacheShared('agentQueryCleared', null);
    if (s.page !== -1 || s.searchFrom == null) return;
    s.page = s.searchFrom;
    s.searchFrom = null;
    env.cacheShared('agentPanelBlur', true);
  },

  layout(env) {
    this._searchReturn(env);
    if (!this._treeMode(env)) return null;
    // Before the panel lays out in this same frame: from render() (after the
    // tree) a tap ran a frame late, and on INK the next frame is the next tap.
    if (env.state.page === -1) this._agentPanelSync(env);
    var c = env._ctx;
    c.save();
    var m = this._model(env, c);
    var nodes = this._chromeNodes(env, m).concat(
      this._pageNodes(env, c, m, env.state.page, env.input && env.input.pressed || null));
    c.restore();
    _homeFrameModel = { owner: _homeOwner(env), m: m };
    return this._tree(env, nodes);
  },

  // Tree mode needs the layer engine (cards) and a ctx to measure text with
  // before render runs. Everything else draws the same nodes by hand.
  _treeMode(env) {
    if (isEmbedded(env) && env.params && env.params.modal === 'box_tracks') return false;
    // Snapshot/inline parents copy framebuffer pixels, not retained cards.
    // Use the immediate node renderer unless the parent opted into layers.
    if (isEmbedded(env) && !env.retained) return false;
    return !!(env.ui && env.layers && env.layers.card && env.layers.paint && env._ctx);
  },

  _tree(env, nodes) {
    var kids = [];
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (n.widget) {
        kids.push(env.ui.widget(n.widget, { key: n.key, x: n.x, y: n.y, w: n.w, h: n.h,
                                            focus: !!n.focus }));
        continue;
      }
      kids.push(env.ui.canvas({
        key: n.key, x: n.x, y: n.y, w: n.w, h: n.h, z: n.z || 10, hit: n.hit || '',
        deps: n.deps, draw: _homeCanvasDraw(n),
        // Pages cut, as they always did: no FLIP move, no enter fade, and an
        // outgoing card is gone at once (a swipe retires it via settling()).
        transition: HOME_CUT
      }).enter({ opacity: 1, scale: 1 }));
    }
    return env.ui.zstack({ key: 'h' }, kids);
  },

  // Everything both layout() and render() need: what is visible, where the
  // bands are, the page bounds. ctx is only measured with.
  _model(env, ctx) {
    var W = env.w;
    var H = env.h;
    var s = env.state;
    var nativeApps = _androidHome.sync(env);
    if (nativeApps) {
      _androidHomeReady = true;
      s.apps = s.apps.filter(function(a) { return a.spec.indexOf('android:') !== 0; });
      var insertAt = 0;
      while (insertAt < s.apps.length && s.apps[insertAt].section === 'Essentials') insertAt++;
      s.apps = s.apps.slice(0, insertAt).concat(nativeApps, s.apps.slice(insertAt));
    }
    var visibleApps = _appsForEnv(env, s.apps);
    _syncRecent(env, visibleApps);

    // Sparse status chrome can use the lanes beside a center cutout. The
    // full-width content/rule still begins below the physical top shape.
    var SECTION = 24;
    var STRIP_H = RULE + uiCompactPagerHeight(env);  // separator rule + tap-target pager
    var NAV_BOTTOM_PAD = uiFooterBottomPad(env);  // keep pager clear of rounded corners / gesture area

    var iconSize = _launcherIconSize(env, (env.params && env.params.columns) || 4);
    var cols = _gridCols(env);

    ctx.setFont(FONT.body);
    var statusH = ctx.measureText('Mg').height;
    var statusRuleY = Math.max(SECTION + statusH + GAP, uiHeaderTopInset(env) + GAP);
    var contentY = statusRuleY + 3 + GAP;
    // Background jobs strip sits between the status rule and the page content
    // on every page; the grid row budget below shrinks by its height.
    var jobRows = _jobsStripRows(env);
    var jobsStripH = _jobsStripHeight(env, jobRows);
    var jobsStripY = contentY;
    contentY += jobsStripH;
    var notifRows = _notifStripRows(env);
    var notifStripH = _notifStripHeight(env, notifRows);
    var notifStripY = contentY;
    contentY += notifStripH;
    var navTop = H - NAV_BOTTOM_PAD - STRIP_H;
    var contentH = Math.max(1, navTop - contentY);
    // The band a live page drag slides (onInput -> pageSwipeInput).
    env.cache('pageBand', { y: contentY, h: contentH });

    ctx.setFont(FONT.small);
    var gridLabelH = ctx.measureText('Mg').height;
    // Must match _gridNodes' rowH exactly so rows don't overflow the nav strip.
    var gridRowH = iconSize + GAP + gridLabelH + GAP * 2;
    var gridBodyH = contentH - (FONT.label + GAP * 3);  // minus the section label
    var rowsPerGridPage = Math.max(1, Math.floor(gridBodyH / gridRowH));
    var pages = _gridPages(visibleApps, cols * rowsPerGridPage);
    // Page -1's search bar matches apps too: hand it the visible tiles, keyed
    // by their s.apps index so a tap lands on the launcher's own app:<i> path.
    if (s.page === -1 && env.cacheShared) {
      var searchApps = [];
      for (var ai = 0; ai < visibleApps.length; ai++) {
        // Search owns its Android source, icons and launch handler.
        if (visibleApps[ai].spec.indexOf('android:') === 0) continue;
        var sai = s.apps.indexOf(visibleApps[ai]);
        if (sai >= 0) searchApps.push({ i: sai, label: visibleApps[ai].label, spec: visibleApps[ai].spec });
      }
      env.cacheShared('homeSearchApps', { iconSize: iconSize, apps: searchApps });
    }
    var minPage = -1;
    var maxPage = pages.length;  // page 0 = dashboard, pages 1..N = grids
    // onInput cannot measure the grid, so publish the bound it needs to clamp.
    env.cache('maxPage', maxPage);
    if (s.page < minPage) s.page = minPage;
    if (s.page > maxPage) s.page = maxPage;

    var now = env.system ? env.system.time : new Date();
    return {
      W: W, H: H, visibleApps: visibleApps, SECTION: SECTION, STRIP_H: STRIP_H,
      iconSize: iconSize, cols: cols, statusH: statusH, statusRuleY: statusRuleY,
      jobRows: jobRows, jobsStripH: jobsStripH, jobsStripY: jobsStripY,
      notifRows: notifRows, notifStripH: notifStripH, notifStripY: notifStripY,
      contentY: contentY, contentH: contentH, navTop: navTop, gridLabelH: gridLabelH,
      pages: pages, gridPages: pages.length, minPage: minPage, maxPage: maxPage,
      now: now, status: this._statusGeom(env, ctx, now, SECTION, statusH, statusRuleY)
    };
  },

  // Date (left), time (bold, right of it) and battery, kept clear of a cutout
  // and the rounded top corners.
  _statusGeom(env, ctx, now, y, statusH, ruleY) {
    var W = env.w;
    var fullDateStr = _days[now.getDay()] + ', ' + _months[now.getMonth()] + ' ' + now.getDate();
    var shortDateStr = _daysShort[now.getDay()] + ', ' + _months[now.getMonth()] + ' ' + now.getDate();
    var compactDateStr = _months[now.getMonth()] + ' ' + now.getDate();  // weekday dropped for tight lanes beside a cutout
    var timeStr = _timeString(env, now);
    ctx.setFont(FONT.body, 'bold');   // round 4: the time is the one bold item
    var timeM = ctx.measureText(timeStr);
    ctx.setFont(FONT.body);
    var batSrc = batteryLevel(env);  // null until the JNI read lands -> render blank
    var batStr = null;
    // The arc result is the first geometrically visible pixel. Keep one
    // additional UI gap so glyph antialiasing never rides the physical mask.
    var statusLeft = Math.max(PAD, uiTopCornerSideInset(env, 'left', y) + GAP);
    var statusRight = Math.max(PAD, uiTopCornerSideInset(env, 'right', y) + GAP);
    var batX = W - statusRight;
    if (batSrc != null) {
      batStr = batSrc + '%';
      batX = W - ctx.measureText(batStr).width - statusRight;
    }
    var timeRightLimit = batStr ? batX - GAP : W - statusRight;
    var cutout = uiScreenCutout(env);
    var cutoutHitsStatus = cutout && cutout.top < y + statusH && cutout.bottom > y;

    // Time: right-aligned (just left of the battery), date on the left. A
    // cutout only forces a move when the time would actually overlap it.
    var timeX = timeRightLimit - timeM.width;
    if (cutoutHitsStatus &&
        timeX < cutout.right + GAP && timeX + timeM.width > cutout.left - GAP) {
      if (cutout.left - GAP - timeM.width >= statusLeft) {
        timeX = cutout.left - GAP - timeM.width;          // clear to the left of the cutout
      } else {
        timeX = cutout.right + GAP;                       // best effort
      }
    }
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
    return { y: y, ruleY: ruleY, dateStr: dateStr, dateX: dateX, timeStr: timeStr,
             timeX: Math.round(timeX), batStr: batStr, batX: Math.round(batX) };
  },

  // Status strip + jobs strip: on every page, outside the swipe band.
  _chromeNodes(env, m) {
    var W = m.W;
    var st = m.status;
    // Android's VibeNativeActivity shows the system status bar while the soft
    // keyboard is up (so Gboard won't paint a #F0F0F7 strip over the cutout
    // row). Suppress Berrry's status text in that row so the two don't collide.
    // Other hosts (Kindle, iOS, desktop) show no second bar: keep it there.
    var showText = !(env.system && env.system.platform === 'android' && env.system.keyboardInset > 0);
    var nodes = [{
      key: 'status', x: 0, y: 0, w: W, h: st.ruleY + 3, z: 10,
      deps: [W, showText, st.dateStr, st.dateX, st.timeStr, st.timeX, st.batStr, st.batX, st.y, st.ruleY],
      draw: function(ctx, ox, oy) {
        ctx.setColor(THEME.ink);
        if (showText) {
          ctx.setFont(FONT.body);
          if (st.dateStr) ctx.fillText(st.dateStr, ox + st.dateX, oy + st.y);
          ctx.setFont(FONT.body, 'bold');
          ctx.fillText(st.timeStr, ox + st.timeX, oy + st.y);
          ctx.setFont(FONT.body);
          if (st.batStr) ctx.fillText(st.batStr, ox + st.batX, oy + st.y);
        }
        ctx.fillRect(ox + PAD, oy + st.ruleY, W - PAD * 2, 3);
      }
    }];
    if (m.jobsStripH) _jobsStripNodes(env, m.jobRows, m.jobsStripY, nodes);
    if (m.notifStripH) _notifStripNodes(env, m.notifRows, m.notifStripY, nodes);
    return nodes;
  },

  // The swipe band's contents for page p. pressed is the held zone id (press
  // feedback is part of a tile's deps); the prewarm passes null.
  _pageNodes(env, ctx, m, p, pressed) {
    if (p === -1) {
      return [{ key: 'agent', widget: 'app.claude@full()', x: 0, y: m.contentY, w: m.W,
                h: m.contentH, focus: !!env.hasFocus }];
    }
    if (p === 0) return this._dashboardNodes(env, ctx, m, pressed);
    return this._gridNodes(env, ctx, m, p, pressed);
  },

  // Page 0 is the daily digest: today's remaining events + open tasks, a
  // one-line agent-track summary (only while a track exists) and the
  // recent-apps strip pinned to the bottom. The app grid lives on pages
  // 1..N, one swipe away.
  _dashboardNodes(env, ctx, m, pressed) {
    var W = m.W;
    var s = env.state;
    var y = m.contentY;
    var bottom = y + m.contentH;
    var nodes = [];

    var track = this._agentTrackSummary(env);
    ctx.setFont(FONT.small);
    var labelH = ctx.measureText('Mg').height;
    var agentH = track ? labelH + GAP : 0;

    var recentSpecs = (s.recent || []).slice(0, 5);
    var iconSize = _launcherIconSize(env, (env.params && env.params.columns) || 4);
    var recentContentH = iconSize + GAP + labelH;
    var stripH = recentSpecs.length ? RULE + GAP + recentContentH + GAP : 0;

    var digestH = Math.max(0, bottom - y - GAP - agentH - stripH);
    nodes.push({ key: 'digest', widget: 'app.digest@full()', x: 0, y: y, w: W, h: Math.max(1, digestH) });

    var ay = y + digestH + GAP;
    if (track) {
      // One-line agent-track summary. The full per-window breakdown still
      // opens in the modal host on tap.
      var zoneY = ay - Math.floor(GAP / 2);
      var label = track.label, right = track.right || '';
      nodes.push({
        key: 'agentline', x: 0, y: zoneY, w: W, h: agentH + GAP, z: 10, hit: 'box_tracks_open',
        deps: [W, label, right],
        draw: function(c, ox, oy) {
          c.setColor(THEME.ink);
          c.setFont(FONT.small);
          var rightW = right ? c.measureText(right).width : 0;
          var ty = oy + Math.floor(GAP / 2);
          c.fillText(truncateText(c, label, W - PAD * 2 - rightW - (right ? GAP : 0)), ox + PAD, ty);
          if (right) c.fillText(right, ox + W - PAD - rightW, ty);
        }
      });
    }
    ay += agentH;

    if (recentSpecs.length) {
      nodes.push(_ruleNode('recentrule', PAD, ay, W - PAD * 2, RULE));
      var topY = ay + RULE + GAP;
      var n = recentSpecs.length;
      var slotW = Math.floor((W - PAD * 2) / n);
      var pad = _pressPad(iconSize);
      for (var ri = 0; ri < n; ri++) {
        var spec = recentSpecs[ri];
        var hit = 'recent:' + ri;
        var lbl = _fitLabelInfo(ctx, _labelForSpec(m.visibleApps, spec), slotW - GAP * 2);
        var slotX = PAD + ri * slotW;
        var iconX = Math.floor(slotW / 2) - Math.floor(iconSize / 2);
        nodes.push(_tileNode(env, {
          key: 'r:' + _appKey(s, spec), hit: hit, spec: spec, z: 20,
          x: slotX, y: topY - pad, w: slotW, h: recentContentH + pad,
          iconX: iconX, iconY: pad, iconSize: iconSize, label: lbl,
          labelX: Math.floor(slotW / 2) - Math.floor(lbl.w / 2), labelY: pad + iconSize + GAP,
          pressed: pressed === hit
        }));
      }
    }
    return nodes;
  },

  // Grid page p (1..N): a bold caps section label with the page number on
  // the right, then the tiles. The number counts every launcher page (search
  // and dashboard too), the same scale as the pager dots below, so "3/6"
  // matches the third of six dots (it used to count grid pages only: "1/4"
  // over a pager showing dot 3 of 6).
  _gridNodes(env, ctx, m, p, pressed) {
    var W = m.W;
    var s = env.state;
    var page = m.pages[p - 1];
    var apps = page ? page.apps : [];
    var cols = m.cols;
    var iconSize = m.iconSize;
    var y = m.contentY;
    var nodes = [];
    var label = page ? page.label : 'Apps';
    var navTotal = m.maxPage - m.minPage + 1;
    var right = navTotal > 1 ? (p - m.minPage + 1) + '/' + navTotal : null;
    var headH = FONT.label + GAP * 3;
    nodes.push({
      key: 'sec:' + p, x: 0, y: y, w: W, h: headH, z: 10, deps: [W, label, right],
      draw: function(c, ox, oy) { sectionLabel(c, env, label, oy + GAP, { x: ox + PAD, w: W - PAD * 2, right: right }); }
    });
    y += headH;
    var bodyH = m.contentH - headH;

    var rowH = iconSize + GAP + m.gridLabelH + GAP * 2;
    // Spread the rows over the page body: the leftover (less than one row)
    // goes between rows instead of pooling above the pager.
    var rowsFit = Math.max(1, Math.floor(bodyH / rowH));
    if (rowsFit > 1) rowH = Math.floor(bodyH / rowsFit);
    // Spread the columns so the outer icons sit on the PAD margins like the
    // section label and rules. Labels stay centered under their icon. Each
    // owns the span between the midpoints to its neighbours; an edge column's
    // span runs out to a small screen inset, past PAD, so "Connectivity" keeps
    // full size there. A label only shifts off-center when centering would
    // cross that inset.
    var edge = Math.max(2, Math.round(GAP / 2));
    var pitch = cols > 1 ? (W - PAD * 2 - iconSize) / (cols - 1) : 0;
    var pad = _pressPad(iconSize);

    for (var pi = 0; pi < apps.length; pi++) {
      var col = pi % cols;
      var row = Math.floor(pi / cols);
      var centerX = Math.round(PAD + iconSize / 2 + col * pitch);
      var ix = centerX - Math.floor(iconSize / 2);
      var iy = y + row * rowH;
      // The hit id is the s.apps index so the launch handler resolves it.
      var origIdx = s.apps.indexOf(apps[pi]);
      var hit = 'app:' + origIdx;
      var half = cols > 1 ? Math.floor((pitch - GAP) / 2) : W;
      var spanL = col === 0 ? edge : centerX - half;
      var spanR = col === cols - 1 ? W - edge : centerX + half;
      var lbl = _fitLabelInfo(ctx, apps[pi].label, spanR - spanL);
      var lx = centerX - Math.floor(lbl.w / 2);
      lx = Math.max(spanL, Math.min(spanR - Math.ceil(lbl.w), lx));
      // Each column's card runs halfway to its neighbours, edge columns to the
      // screen edge, so the cards tile the row with no dead strips. It starts
      // `pad` above the icon so the press frame fits; that strip overlaps the
      // blank bottom of the row above, which sits higher (z) and keeps it.
      var zx0 = col === 0 ? 0 : Math.round(centerX - pitch / 2);
      var zx1 = col === cols - 1 ? W : Math.round(centerX + pitch / 2);
      var isPressed = pressed === hit;
      nodes.push(_tileNode(env, {
        key: 't:' + origIdx, hit: hit, spec: apps[pi].spec,
        z: isPressed ? 60 : 40 - Math.min(row, 20),
        x: zx0, y: iy - pad, w: zx1 - zx0, h: rowH + pad,
        iconX: ix - zx0, iconY: pad, iconSize: iconSize, label: lbl,
        labelX: lx - zx0, labelY: pad + iconSize + GAP, pressed: isPressed
      }));
    }
    return nodes;
  },

  // Agent page hand-off. Hand the panel its inputs through cacheShared, NOT
  // params: params are part of the instance key, so passing q minted a fresh
  // instance (JS reload, cold title scan, a leaked state file) on every
  // keystroke. Focus-aware hosts deliver keys to the panel (seeded with
  // focus), which owns its prompt; legacy hosts need the parent-owned query
  // mirrored down. Runs before the panel lays out (tree: from layout()).
  _agentPanelSync(env) {
    if (!env.hasFocus) env.cacheShared('agentQuery', env.state.agentQuery || '');
    if (env.state.agentPanelAction) {
      env.cacheShared('agentPanelAction', env.state.agentPanelAction);
      if (!env.hasFocus && env.state.agentPanelAction === 'new_agent') env.state.agentQuery = '';
      env.state.agentPanelAction = null;
    }
  },

  // On an LCD the pages either side are painted ahead, while nothing moves,
  // so the frame a swipe lands on binds textures instead of rasterising a
  // page of icons. The reconcile keeps every texture id by key, so a page
  // that comes back binds what was painted here.
  _prewarmNeighbours(env, ctx, m) {
    if (!layersAnimate(env) || typeof uiPrewarm !== 'function') return;
    if (env.layers.settling && env.layers.settling()) {
      if (env.layers.whenIdle) env.layers.whenIdle();
      return;
    }
    var page = env.state.page || 0;
    ctx.save();
    for (var nb = page - 1; nb <= page + 1; nb += 2) {
      // Grid pages only: the dashboard's lines change on their own clock, and
      // the agent page is a child widget with nothing to paint ahead.
      if (nb < 1 || nb > m.maxPage) continue;
      uiPrewarm(env, this._tree(env, this._pageNodes(env, ctx, m, nb, null)));
    }
    ctx.restore();
  },

  // Tell the engine where the page band is (every frame, as stdlib pageList
  // does), so a finger moving sideways in it starts the slide on the frame
  // clock. Without it the page sat still until JS reached the drag event,
  // and a slow-starting finger's press feedback render (~50 ms on a 5X) was
  // queued ahead of it: the drag began with a stall, then a jump. INK and
  // narrow (embedded) launchers keep the JS path, same as pageSwipeInput.
  _declareSwipeBand(env, m) {
    var L = env.layers;
    if (!L || typeof L.swipeBand !== 'function' || !layersAnimate(env)) return;
    if (env.screen && env.screen.w && env.w < env.screen.w) return;
    var band = env.cache('pageBand');
    if (!band) return;
    var page = env.state.page || 0;
    var dirs = (page < m.maxPage ? 1 : 0) | (page > m.minPage ? 2 : 0);
    if (dirs) L.swipeBand(band.y, band.h, dirs, typeof _swipeFar === 'function' ? _swipeFar(env) : Math.round(env.w / 2));
  },

  render(ctx, env) {
    this._searchReturn(env);
    var s = env.state;

    if (isEmbedded(env) && env.params && env.params.modal === 'box_tracks') {
      if (env.cacheShared) env.cacheShared('_modalHdr', { title: 'Agent Track Status' });
      ctx.clear(THEME.bg);
      this._drawAgentTrack(ctx, env, 0, env.h, true);
      env.timer(_boxTrackTickMs(env));
      return;
    }

    // The launcher is the nav root, so it owns the default recents-card label.
    setAppTask(env, 'Berrry OS');
    var tree = this._treeMode(env);
    var m = null;
    if (tree && _homeFrameModel && _homeFrameModel.owner === _homeOwner(env)) m = _homeFrameModel.m;
    _homeFrameModel = null;
    if (!m) { ctx.save(); m = this._model(env, ctx); ctx.restore(); }

    ctx.clear(THEME.bg);
    ctx.setColor(THEME.ink);

    // The runner has one timer and the last env.timer() wins, so set ours
    // before the page draws: a child that needs a faster tick (the agent
    // prompt's caret blink) then overrides it for this frame.
    // Dashboard agent status needs a live-ish pulse; other pages can tick at minute boundaries.
    var now = m.now;
    if (s.page === 0) {
      env.timer(_boxTrackTickMs(env));
    } else {
      var msToNextMin = (60 - now.getSeconds()) * 1000 - now.getMilliseconds();
      env.timer(Math.max(1000, msToNextMin));
    }
    // A visible jobs strip carries positions and countdowns: keep it fresh.
    if (m.jobsStripH) env.timer(1000);

    if (s.page === -1) this._agentPanelSync(env);

    if (!tree) {
      // No layer engine: the same nodes, drawn into the frame with hit zones.
      var nodes = this._chromeNodes(env, m).concat(
        this._pageNodes(env, ctx, m, s.page, env.input && env.input.pressed || null));
      for (var i = 0; i < nodes.length; i++) _homeDrawNode(ctx, env, nodes[i]);
    }

    // ── Bottom navigation strip (chevrons + dots) ──
    this._drawNav(ctx, env, s.page, m.minPage, m.maxPage, m.navTop, m.STRIP_H);

    if (tree) this._prewarmNeighbours(env, ctx, m);
    this._declareSwipeBand(env, m);
    if (_androidHome.pending()) env.timer(500);
    if (_androidHome.error()) {
      ctx.setColor(THEME.bg); ctx.fillRect(0, m.navTop - FONT.small - GAP * 2, env.w, FONT.small + GAP * 2);
      ctx.setColor(THEME.ink); ctx.setFont(FONT.small);
      ctx.fillText(truncateText(ctx, _androidHome.error(), env.w - PAD * 2), PAD, m.navTop - FONT.small - GAP);
    }
  },

  // Agent-track summary for the dashboard line, or null when there is no
  // track to report (no status file, or a probe that lists no windows):
  // "Agent tracks: none" is internal jargon a new user should never see.
  _agentTrackSummary: function(env) {
    var st = _mergeAgentTrackState(this._boxTmux(env), this._terminalRunner(env));
    if (!st || !st.ok) return null;
    var wins = st.windows || [];
    if (!wins.length) return null;
    var now = env.system && env.system.time ? env.system.time : new Date();
    var nowMs = now.getTime ? now.getTime() : Date.now();
    var counts = {};
    for (var i = 0; i < wins.length; i++) {
      var state = wins[i].state || 'idle';
      counts[state] = (counts[state] || 0) + 1;
    }
    var parts = [];
    for (var k in counts) parts.push(counts[k] + ' ' + k);
    return {
      label: 'Agent tracks: ' + wins.length + ' open (' + parts.join(', ') + ')',
      right: (!st.ts || nowMs - st.ts > 120000) ? 'stale' : _boxTmuxAge(st.ts, nowMs)
    };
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
      var c = _claudeTitles.title(env, _claudeSessionsDir + '/' + fn, e.mtime || 0, titles[key]);
      titles[key] = c;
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
            var c = _codexTitles.title(env, ddir + '/' + fn, e.mtime || 0, titles[key]);
            titles[key] = c;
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
      ctx.setColor(THEME.ink);
      ctx.fillRect(0, y, W, h);
      ctx.setColor(THEME.bg);
      env.scratch('boxTrackFlashActive', true);
    } else {
      ctx.setColor(THEME.ink);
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
    if (inverted) ctx.setColor(THEME.ink);
  },

  _drawNav: function(ctx, env, page, minPage, maxPage, y, h) {
    var W = env.w;
    var totalPages = maxPage - minPage + 1;
    var pagerH = Math.max(1, h - RULE);
    var inset = PAD;

    // Separator rule above nav strip so the recents bar doesn't visually bleed into the pager
    ctx.setColor(THEME.ink);
    ctx.fillRect(inset, y, W - inset * 2, RULE);

    // Shared pager (small chevrons + dots, matches weather). page is 0-based here.
    drawPageIndicator(ctx, env, page - minPage, totalPages, inset, y + RULE, W - inset * 2, pagerH);
  },

  destroy(env) {
    env.cancelTimers();
  }
};
