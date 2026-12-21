// app.tokens@full — Automatic multi-provider token & quota tracker.
// Automatically detects connected AI services (Antigravity / Google, Claude,
// OpenAI Codex, Grok Build, Gemini CLI, OpenRouter, DeepSeek) and fetches live usage,
// limits, and reset times. Disconnected services stay hidden until discovered
// and connected via the Discover screen.

var P = require('./_tokens_providers.js');

var HOUR_MS = 3600000;
var DAY_MS = 86400000;
var AUTO_REFRESH_TTL_MS = 60000;
var AGY_TIMEOUT_MS = 20000;

var CYCLES = [
  { id: '5h',    label: '5h',    name: '5-hour',  ms: 5 * HOUR_MS,  stepMs: HOUR_MS },
  { id: 'day',   label: 'Day',   name: 'Daily',   ms: DAY_MS,       stepMs: 2 * HOUR_MS },
  { id: 'week',  label: 'Week',  name: 'Weekly',  ms: 7 * DAY_MS,   stepMs: DAY_MS },
  { id: 'month', label: 'Month', name: 'Monthly', ms: 30 * DAY_MS,  stepMs: DAY_MS }
];

var UNITS = [
  { id: 'tokens', label: 'Tokens' },
  { id: 'msgs',   label: 'Msgs' },
  { id: 'usd',    label: '$' },
  { id: 'pct',    label: '%' }
];

var SORT_MODES = [
  { id: 'waste', label: 'Waste Risk' },
  { id: 'used',  label: 'Most Used' },
  { id: 'name',  label: 'A-Z' }
];

var LOG_MODES = [
  { id: 'add', label: '+ Add' },
  { id: 'set', label: 'Set Used' },
  { id: 'pct', label: 'Set %' }
];

var LEGACY_DEFAULT_IDS = { google: 1, claude: 1, openai: 1, grok: 1 };

// Transient in-memory sync state (never persisted to disk).
var _detectCache = null;
var _detectAt = 0;
var _agySync = {
  busy: false,
  reqId: null,
  startedAt: 0
};
var _grokSync = null;
var _httpBusyCount = 0;
var _connectBusy = false;
// Widget state is serialized to disk. Keep account keys and draft text
// in memory only, including while the keyboard is open.
var _apiKeys = {};
var _keyField = { apiKeyInput: '', focus: null };

function isSyncing() {
  return !!_grokSync || _agySync.busy || _httpBusyCount > 0 || _connectBusy;
}

function nowTimeMs(env) {
  if (env && env.system && env.system.time && typeof env.system.time.getTime === 'function') {
    return env.system.time.getTime();
  }
  return Date.now();
}

function softKeyboardHost(env) {
  var caps = env && env.capabilities;
  if (caps && caps.overlayKeyboard) return true;
  return !!(env && env.system && env.system.hardwareKeyboard === false);
}

function keyboardInsetPx(env, H) {
  var ki = (env && env.system && env.system.keyboardInset) || 0;
  if (!ki && env && env.system && env.system.keyboardVisible && env.system.hardwareKeyboard === false) {
    ki = Math.floor(H * 0.42);
  }
  return Math.max(0, Math.min(Math.floor(H * 0.6), ki));
}

function hostHasTerminal(env) {
  if (typeof hostSupports === 'function') return hostSupports(env, 'terminal');
  return !env || !env.capabilities || env.capabilities.terminal !== false;
}

function cycleDef(id) {
  for (var i = 0; i < CYCLES.length; i++) {
    if (CYCLES[i].id === id) return CYCLES[i];
  }
  return CYCLES[2];
}

function cycleIndex(id) {
  for (var i = 0; i < CYCLES.length; i++) {
    if (CYCLES[i].id === id) return i;
  }
  return 2;
}

function unitIndex(id) {
  for (var i = 0; i < UNITS.length; i++) {
    if (UNITS[i].id === id) return i;
  }
  return 0;
}

function sortIndex(id) {
  for (var i = 0; i < SORT_MODES.length; i++) {
    if (SORT_MODES[i].id === id) return i;
  }
  return 0;
}

function logModeIndex(id) {
  for (var i = 0; i < LOG_MODES.length; i++) {
    if (LOG_MODES[i].id === id) return i;
  }
  return 0;
}

function initialCycleBounds(cycleId, nowMs) {
  var d = new Date(nowMs);
  if (cycleId === 'month') {
    var mStart = new Date(d.getFullYear(), d.getMonth(), 1, 0, 0, 0, 0).getTime();
    var mEnd = new Date(d.getFullYear(), d.getMonth() + 1, 1, 0, 0, 0, 0).getTime();
    return { start: mStart, end: mEnd };
  }
  if (cycleId === 'week') {
    var dow = (d.getDay() + 6) % 7;
    var wStart = new Date(d.getFullYear(), d.getMonth(), d.getDate() - dow, 0, 0, 0, 0).getTime();
    return { start: wStart, end: wStart + 7 * DAY_MS };
  }
  if (cycleId === 'day') {
    var dStart = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
    return { start: dStart, end: dStart + DAY_MS };
  }
  var hStart = new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), 0, 0, 0).getTime();
  return { start: hStart, end: hStart + 5 * HOUR_MS };
}

function advanceCycleBounds(cycleId, startMs, endMs, nowMs) {
  var s = startMs, e = endMs;
  if (!(e > s)) return initialCycleBounds(cycleId, nowMs);
  if (cycleId === 'month') {
    var guard = 0;
    while (e <= nowMs && guard < 120) {
      s = e;
      var nd = new Date(e);
      e = new Date(nd.getFullYear(), nd.getMonth() + 1, nd.getDate(), nd.getHours(), nd.getMinutes(), 0, 0).getTime();
      guard++;
    }
    return { start: s, end: e };
  }
  var span = cycleDef(cycleId).ms;
  if (e <= nowMs) {
    var steps = Math.floor((nowMs - e) / span) + 1;
    s = e + (steps - 1) * span;
    e = s + span;
  }
  return { start: s, end: e };
}

function usedTotal(p) {
  return Math.max(0, (p.manualUsed || 0) + (p.autoUsed || 0));
}

function rolloverProviders(s, nowMs) {
  var rolled = [];
  var list = s.providers || [];
  for (var i = 0; i < list.length; i++) {
    var p = list[i];
    // Auto live-quota items get their reset timestamps directly from their provider.
    if (p.usageOnly) {
      if (nowMs >= p.cycleEnd) {
        var bounds = initialCycleBounds(p.cycle, nowMs);
        p.cycleStart = bounds.start;
        p.cycleEnd = bounds.end;
        p.autoUsed = 0;
        p.bucketDesc = 'Sync to load this week’s turns.';
      }
      continue;
    }
    if (p.auto && p.resetKnown === false) continue;
    if (p.auto && p.unit === 'pct') {
      if (p.cycleEnd && nowMs >= p.cycleEnd) {
        // Window expired locally — clear countdown until next live sync confirms.
        p.resetKnown = false;
        p.cycleStart = 0;
        p.cycleEnd = 0;
        p.autoUsed = 0;
      }
      continue;
    }
    if (!p.cycleStart || !p.cycleEnd || p.cycleEnd <= p.cycleStart) {
      var b0 = initialCycleBounds(p.cycle || 'week', nowMs);
      p.cycleStart = b0.start;
      p.cycleEnd = b0.end;
      continue;
    }
    if (nowMs >= p.cycleEnd) {
      var used = usedTotal(p);
      var lim = Math.max(1, p.limit || 1);
      if (!p.history) p.history = [];
      p.history.unshift({
        start: p.cycleStart,
        end: p.cycleEnd,
        used: used,
        limit: lim,
        wasted: Math.max(0, lim - used)
      });
      if (p.history.length > 12) p.history.length = 12;
      var nb = advanceCycleBounds(p.cycle || 'week', p.cycleStart, p.cycleEnd, nowMs);
      p.cycleStart = nb.start;
      p.cycleEnd = nb.end;
      p.manualUsed = 0;
      p.autoUsed = 0;
      p.logs = [];
      rolled.push(p.name);
    }
  }
  if (rolled.length) s.statusMsg = 'Cycle reset: ' + rolled.join(', ');
  return rolled.length > 0;
}

function computeMetrics(p, nowMs) {
  var used = usedTotal(p);
  if (p.usageOnly) return { used: used, status: 'LOCAL', usedFrac: 0, wasteScore: -1,
    resetKnown: true, leftMs: Math.max(0, p.cycleEnd - nowMs) };
  var limit = Math.max(0.0001, p.limit || 1);
  var usedFrac = used / limit;
  var usedPct = Math.round(usedFrac * 100);
  var remaining = Math.max(0, limit - used);
  var remFrac = remaining / limit;
  var remPct = Math.max(0, Math.round(remFrac * 100));

  var resetKnown = p.resetKnown !== false && p.cycleEnd > p.cycleStart;
  var spanMs = resetKnown ? Math.max(60000, p.cycleEnd - p.cycleStart) : cycleDef(p.cycle).ms;
  var elapsedMs = resetKnown ? clamp(nowMs - p.cycleStart, 0, spanMs) : 0;
  var elapsedFrac = resetKnown ? (elapsedMs / spanMs) : 0;
  var elapsedPct = Math.round(elapsedFrac * 100);
  var leftMs = resetKnown ? Math.max(0, p.cycleEnd - nowMs) : spanMs;
  var leftFrac = resetKnown ? (leftMs / spanMs) : 1;

  var status = 'ON PACE';
  if (usedFrac >= 0.98) {
    status = 'FULL';
  } else if (!resetKnown && usedFrac < 0.01) {
    status = 'READY';
  } else if (!resetKnown) {
    status = 'ACTIVE';
  } else if (usedFrac < elapsedFrac - 0.15 && (elapsedFrac >= 0.20 || leftMs <= 6 * HOUR_MS)) {
    status = 'USE IT';
  } else if (usedFrac > elapsedFrac + 0.18) {
    status = 'HOT';
  }

  // Waste-risk score: active countdowns with lots remaining & little time left rank highest.
  // Unstarted rolling windows (!resetKnown) sit below ticking windows so real expiries win.
  var wasteScore = 0;
  if (remaining > 0) {
    if (resetKnown) {
      wasteScore = 2.0 + (remFrac / Math.max(0.05, leftFrac));
      if (usedFrac < elapsedFrac) wasteScore += (elapsedFrac - usedFrac) * 2.0;
      if (leftMs <= DAY_MS) wasteScore += 0.5;
      if (leftMs <= 6 * HOUR_MS) wasteScore += 0.7;
    } else {
      wasteScore = remFrac * 0.5;
    }
  }

  var perHour = leftMs > 60000 ? remaining / (leftMs / HOUR_MS) : remaining;
  var perDay = leftMs > 60000 ? remaining / (leftMs / DAY_MS) : remaining;
  var useHourly = (p.cycle === '5h' || leftMs < DAY_MS);

  return {
    used: used,
    limit: limit,
    usedFrac: usedFrac,
    usedBar: clamp(usedFrac, 0, 1),
    usedPct: usedPct,
    remaining: remaining,
    remFrac: remFrac,
    remPct: remPct,
    resetKnown: resetKnown,
    elapsedFrac: clamp(elapsedFrac, 0, 1),
    elapsedPct: elapsedPct,
    leftMs: leftMs,
    leftFrac: leftFrac,
    status: status,
    wasteScore: wasteScore,
    paceRate: useHourly ? perHour : perDay,
    paceUnit: useHourly ? '/hr' : '/day'
  };
}

function formatAmount(n, unit) {
  if (!isFinite(n) || n < 0) n = 0;
  if (unit === 'usd') {
    if (n >= 100) return '$' + Math.round(n);
    var fixed = n.toFixed(n % 1 === 0 ? 0 : 2).replace(/\.00$/, '');
    return '$' + fixed;
  }
  if (unit === 'pct') {
    if (n > 0 && n < 10 && Math.abs(n - Math.round(n)) >= 0.05) return n.toFixed(1) + '%';
    return Math.round(n) + '%';
  }
  if (unit === 'msgs') {
    if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
    if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'K';
    return String(Math.round(n));
  }
  if (n >= 1e9) return (n / 1e9).toFixed(2).replace(/\.?0+$/, '') + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 10e6 ? 1 : 2).replace(/\.?0+$/, '') + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(n >= 100e3 ? 0 : 1).replace(/\.?0+$/, '') + 'K';
  return String(Math.round(n));
}

function formatLimitInput(n, unit) {
  if (!isFinite(n) || n <= 0) return '';
  if (unit === 'usd') return String(Math.round(n * 100) / 100);
  if (unit === 'pct') return '100';
  if (unit === 'tokens') {
    if (n >= 1e9 && n % 1e8 === 0) return (n / 1e9) + 'B';
    if (n >= 1e6 && n % 1e5 === 0) return (n / 1e6) + 'M';
    if (n >= 1e3 && n % 100 === 0) return (n / 1e3) + 'K';
  }
  return String(Math.round(n));
}

function parseAmount(raw) {
  if (raw == null) return NaN;
  var s = String(raw).trim().replace(/[$,%\s,]/g, '');
  if (!s) return NaN;
  var m = /^([0-9]*\.?[0-9]+)([kmbKMB]?)$/.exec(s);
  if (!m) return NaN;
  var v = parseFloat(m[1]);
  if (!isFinite(v) || v < 0) return NaN;
  var suf = (m[2] || '').toLowerCase();
  if (suf === 'k') v *= 1e3;
  else if (suf === 'm') v *= 1e6;
  else if (suf === 'b') v *= 1e9;
  return v;
}

function formatCountdown(ms) {
  if (ms <= 0) return 'now';
  var mins = Math.ceil(ms / 60000);
  if (mins < 60) return mins + 'm';
  var hrs = Math.floor(mins / 60);
  var remM = mins % 60;
  if (hrs < 24) return remM > 0 ? hrs + 'h ' + remM + 'm' : hrs + 'h';
  var days = Math.floor(hrs / 24);
  var remH = hrs % 24;
  if (days < 10 && remH > 0) return days + 'd ' + remH + 'h';
  return days + 'd';
}

function formatAge(ts, nowMs) {
  if (!ts) return '';
  var diff = Math.max(0, nowMs - ts);
  var mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return mins + 'm ago';
  var hrs = Math.floor(mins / 60);
  if (hrs < 24) return hrs + 'h ago';
  return Math.floor(hrs / 24) + 'd ago';
}

// ---- Provider Visibility & Reconciliation ----

function ensureStateMaps(s) {
  if (!s.providers) s.providers = [];
  if (!s.hiddenServices) s.hiddenServices = {};
  if (!s.hiddenBuckets) s.hiddenBuckets = {};
  if (!s.enabledServices) s.enabledServices = {};
}

function migrateStateV2(s) {
  ensureStateMaps(s);
  if (s.schemaVersion >= 2) return;
  // Drop untouched v1 hardcoded default providers so disconnected services never appear.
  var kept = [];
  for (var i = 0; i < s.providers.length; i++) {
    var p = s.providers[i];
    if (!p) continue;
    var isLegacyDefault = !!LEGACY_DEFAULT_IDS[p.id] && !p.auto;
    var untouched = !(p.manualUsed > 0) && (!p.logs || !p.logs.length) && (!p.history || !p.history.length);
    if (isLegacyDefault && untouched) continue;
    p.auto = !!p.auto;
    if (!p.serviceId) p.serviceId = p.id;
    kept.push(p);
  }
  s.providers = kept;
  s.schemaVersion = 2;
  s.selectedId = null;
  s.page = 0;
}

function getDetection(env, s, force) {
  var now = nowTimeMs(env);
  if (force || !_detectCache || (now - _detectAt) > 15000) {
    _detectCache = P.detectAll(env, s, _apiKeys);
    _detectAt = now;
  }
  return _detectCache;
}

function visibleProviders(s) {
  var out = [];
  var list = s.providers || [];
  var hiddenSvc = s.hiddenServices || {};
  var hiddenBkt = s.hiddenBuckets || {};
  for (var i = 0; i < list.length; i++) {
    var p = list[i];
    if (!p) continue;
    if (p.serviceId && hiddenSvc[p.serviceId]) continue;
    if (hiddenBkt[p.id]) continue;
    out.push(p);
  }
  return out;
}

function countConnectedServices(s) {
  var vis = visibleProviders(s);
  var seen = {};
  var n = 0;
  for (var i = 0; i < vis.length; i++) {
    var k = vis[i].serviceId || vis[i].id;
    if (!seen[k]) { seen[k] = 1; n++; }
  }
  return n;
}

function findProvider(s, id) {
  var list = s.providers || [];
  for (var i = 0; i < list.length; i++) {
    if (list[i].id === id) return list[i];
  }
  return null;
}

function replaceServiceAutoItems(s, serviceId, newItems) {
  var kept = [];
  var list = s.providers || [];
  for (var i = 0; i < list.length; i++) {
    var p = list[i];
    if (p && p.auto && p.serviceId === serviceId) continue;
    kept.push(p);
  }
  for (var j = 0; j < newItems.length; j++) {
    kept.push(newItems[j]);
  }
  s.providers = kept;
}

function sortedProviders(s, nowMs) {
  var arr = visibleProviders(s);
  var mode = s.sortMode || 'waste';
  arr.sort(function(a, b) {
    var ma = computeMetrics(a, nowMs);
    var mb = computeMetrics(b, nowMs);
    if (mode === 'used') {
      if (mb.usedFrac !== ma.usedFrac) return mb.usedFrac - ma.usedFrac;
      return a.name.localeCompare(b.name);
    }
    if (mode === 'name') {
      var cmp = a.name.localeCompare(b.name);
      if (cmp !== 0) return cmp;
      return cycleIndex(a.cycle) - cycleIndex(b.cycle);
    }
    if (mb.wasteScore !== ma.wasteScore) return mb.wasteScore - ma.wasteScore;
    return a.name.localeCompare(b.name);
  });
  return arr;
}

function pickUseNext(s, nowMs) {
  var best = null, bestM = null;
  var list = visibleProviders(s);
  for (var i = 0; i < list.length; i++) {
    var m = computeMetrics(list[i], nowMs);
    if (list[i].usageOnly || m.remaining <= 0) continue;
    if (!bestM || m.wasteScore > bestM.wasteScore) {
      best = list[i];
      bestM = m;
    }
  }
  return best ? { provider: best, metrics: bestM } : null;
}

// ---- Automatic Discovery & Live Sync Engine ----

function applyCachedAgy(env, s, nowMs) {
  var cached = P.readCachedAgyUsage(env, nowMs);
  if (cached && cached.items && cached.items.length) {
    replaceServiceAutoItems(s, 'antigravity', cached.items);
    return cached.mtime;
  }
  return 0;
}

function triggerAgyLiveRefresh(env, s, nowMs) {
  if (_agySync.busy) return true;
  var reqId = 'agy_' + nowMs + '_' + Math.floor(Math.random() * 10000);
  _agySync.busy = true;
  _agySync.reqId = reqId;
  _agySync.startedAt = nowMs;
  var ok = P.startAgyUsageRefresh(env, reqId, function(errMsg) {
    _agySync.busy = false;
    _agySync.reqId = null;
    if (env.log) env.log('tokens: agy refresh failed: ' + errMsg);
    if (!visibleProviders(s).length) s.statusMsg = 'Antigravity sync failed: ' + errMsg;
  });
  if (!ok) {
    _agySync.busy = false;
    _agySync.reqId = null;
    return false;
  }
  if (env.timer) env.timer(600);
  return true;
}

function pollAgyRefresh(env, s) {
  if (!_agySync.busy || !_agySync.reqId) return false;
  var nowMs = nowTimeMs(env);
  var meta = P.readAgyMeta(env);
  if (meta && meta.reqId === _agySync.reqId) {
    _agySync.busy = false;
    _agySync.reqId = null;
    if (meta.ok) {
      var mtime = applyCachedAgy(env, s, nowMs);
      s.lastSyncMs = mtime || nowMs;
      s.statusMsg = 'Synced Antigravity quota';
    } else {
      var errTxt = meta.err ? String(meta.err).slice(0, 60) : ('exit ' + meta.rc);
      s.statusMsg = 'Antigravity sync failed (' + errTxt + ')';
    }
    return true;
  }
  if (nowMs - _agySync.startedAt > AGY_TIMEOUT_MS) {
    _agySync.busy = false;
    _agySync.reqId = null;
    s.statusMsg = 'Antigravity sync timed out';
    return true;
  }
  if (env.timer) env.timer(600);
  return false;
}

// The account allowance and local token totals have different units and periods.
function applyGrokQuota(s, q, now) {
  if (!q || typeof q.used !== 'number' || !(q.used >= 0 && q.used <= 100) ||
      !q.at || now - q.at > 15 * 60000 || (q.cycle !== 'week' && q.cycle !== 'month')) return false;
  var end = 0;
  var match = /^([A-Za-z]+) (\d+), (\d+):(\d+)$/.exec(q.reset || '');
  if (match) {
    var month = 'January February March April May June July August September October November December'.split(' ').indexOf(match[1]);
    if (month >= 0) {
      var year = new Date(q.at).getUTCFullYear();
      end = Date.UTC(year, month, +match[2], +match[3], +match[4]);
      if (month === 0 && new Date(q.at).getUTCMonth() === 11) end = Date.UTC(year + 1, month, +match[2], +match[3], +match[4]);
      if (end <= now) return false;
    }
  }
  s.providers = s.providers.filter(function(p) { return p.id !== 'grok:plan'; });
  s.providers.push({
    id:'grok:plan', serviceId:'grok', serviceName:'Grok Build', name:'Grok plan',
    auto:true, source:'grok_usage', sourceLabel:'Grok /usage', plan:q.plan,
    bucketDesc:q.reset ? 'Resets ' + q.reset + ' (Grok)' : 'Account allowance',
    unit:'pct', limit:100, autoUsed:q.used, manualUsed:0, cycle:q.cycle,
    resetKnown:!!end, cycleStart:end ? end - (q.cycle === 'week' ? 7 : 30) * DAY_MS : 0,
    cycleEnd:end, lastSyncedAt:q.at, logs:[], history:[]
  });
  return true;
}

function pollGrok(env, s) {
  if (!_grokSync) return;
  var q = P.readGrokQuota(env), now = nowTimeMs(env);
  if (q && q.request === _grokSync.id) {
    _grokSync = null;
    if (!s.hiddenServices.grok) s.statusMsg = applyGrokQuota(s, q, now)
      ? 'Synced Grok plan' : 'Grok plan unavailable. Showing local or cached data.';
  } else if (now - _grokSync.start > 20000) {
    _grokSync = null;
    s.statusMsg = 'Grok plan sync timed out';
  } else env.timer(500);
}

function syncConnectedProviders(env, s, nowMs, opts) {
  opts = opts || {};
  ensureStateMaps(s);
  var det = getDetection(env, s, true);
  var hiddenSvc = s.hiddenServices || {};
  var syncedParts = [];

  // 1. Antigravity (Google)
  if (det.antigravity && det.antigravity.connected && !hiddenSvc.antigravity) {
    var cacheMtime = applyCachedAgy(env, s, nowMs);
    var stale = !cacheMtime || (nowMs - cacheMtime) > AUTO_REFRESH_TTL_MS;
    if (opts.force || stale) {
      if (triggerAgyLiveRefresh(env, s, nowMs)) {
        syncedParts.push('Antigravity...');
      } else if (cacheMtime) {
        syncedParts.push('Antigravity (cached)');
      }
    } else {
      syncedParts.push('Antigravity');
    }
  } else {
    replaceServiceAutoItems(s, 'antigravity', []);
  }

  // 2. Claude (Anthropic) — ONLY if actually connected (credentials/account/logs)
  if (det.claude && det.claude.connected && !hiddenSvc.claude) {
    var cBounds = initialCycleBounds('week', nowMs);
    var cLogs = P.scanClaudeTokens(env, cBounds.start);
    var hadOAuth = false;
    if (det.claude.hasOAuthToken && typeof env.http === 'function') {
      hadOAuth = true;
      _httpBusyCount++;
      P.fetchClaudeOAuthUsage(env, nowMs, function(items) {
        _httpBusyCount = Math.max(0, _httpBusyCount - 1);
        if (items && items.length) {
          replaceServiceAutoItems(s, 'claude', items);
          s.lastSyncMs = nowTimeMs(env);
          s.statusMsg = 'Synced Claude quota';
        }
      });
    }
    // Keep/create local log item if no OAuth quota items exist yet.
    var hasClaudeOAuthRows = false;
    for (var ci = 0; ci < s.providers.length; ci++) {
      if (s.providers[ci].serviceId === 'claude' && s.providers[ci].source === 'claude_oauth') {
        hasClaudeOAuthRows = true;
      }
    }
    if (!hasClaudeOAuthRows) {
      replaceServiceAutoItems(s, 'claude', [{
        id: 'claude:local',
        serviceId: 'claude',
        serviceName: 'Claude (Anthropic)',
        auto: true,
        source: 'claude_logs',
        sourceLabel: 'Claude session logs',
        name: 'Claude',
        plan: det.claude.account ? ('Claude Code · ' + det.claude.account) : 'Claude Code',
        bucketDesc: cLogs.files + ' local session file' + (cLogs.files === 1 ? '' : 's') + ' this week',
        unit: 'tokens',
        limit: 5000000,
        manualUsed: 0,
        autoUsed: cLogs.tokens,
        cycle: 'week',
        resetKnown: true,
        cycleStart: cBounds.start,
        cycleEnd: cBounds.end,
        lastSyncedAt: nowMs,
        logs: [],
        history: []
      }]);
    }
    syncedParts.push(hadOAuth ? 'Claude...' : 'Claude');
  } else {
    replaceServiceAutoItems(s, 'claude', []);
  }

  // 3. OpenAI (Codex) — ONLY if actually connected (auth.json or session logs)
  if (det.openai && det.openai.connected && !hiddenSvc.openai) {
    var xBounds = initialCycleBounds('week', nowMs);
    var xData = P.scanCodexData(env, xBounds.start, nowMs);
    if (xData.rateItems && xData.rateItems.length) {
      replaceServiceAutoItems(s, 'openai', xData.rateItems);
    } else {
      replaceServiceAutoItems(s, 'openai', [{
        id: 'codex:local',
        serviceId: 'openai',
        serviceName: 'OpenAI (Codex)',
        auto: true,
        source: 'codex_logs',
        sourceLabel: 'Codex session logs',
        name: 'OpenAI · Codex',
        plan: 'ChatGPT / Codex',
        bucketDesc: xData.files + ' local session file' + (xData.files === 1 ? '' : 's') + ' this week',
        unit: 'tokens',
        limit: 5000000,
        manualUsed: 0,
        autoUsed: xData.tokens,
        cycle: 'week',
        resetKnown: true,
        cycleStart: xBounds.start,
        cycleEnd: xBounds.end,
        lastSyncedAt: nowMs,
        logs: [],
        history: []
      }]);
    }
    syncedParts.push('OpenAI');
  } else {
    replaceServiceAutoItems(s, 'openai', []);
  }

  if (det.grok.connected && !hiddenSvc.grok) {
    var week = initialCycleBounds('week', nowMs);
    var usage = P.scanGrokTokens(env, week.start, nowMs);
    replaceServiceAutoItems(s, 'grok', [{
      id: 'grok:local', serviceId: 'grok', serviceName: 'Grok Build', name: 'Grok Build',
      auto: true, usageOnly: true, source: 'grok_logs', sourceLabel: 'local Grok sessions',
      unit: 'tokens', autoUsed: usage.tokens, manualUsed: 0, cycle: 'week',
      resetKnown: true, cycleStart: week.start, cycleEnd: week.end, lastSyncedAt: nowMs,
      bucketDesc: usage.input + ' input · ' + usage.output + ' output · ' + usage.turns +
        (usage.turns === 1 ? ' turn' : ' turns') + (usage.partial ? ' · Incomplete data' : ''),
      logs: [], history: []
    }]);
    if (env.jni) {
      var quota = P.readGrokQuota(env);
      var cached = applyGrokQuota(s, quota, nowMs);
      if (!_grokSync && (opts.force || !cached || nowMs - quota.at > AUTO_REFRESH_TTL_MS)) {
        _grokSync = { id: 'grok_' + nowMs, start: nowMs };
        if (!P.startGrokQuota(env, _grokSync.id, function() {
          _grokSync = null;
          s.statusMsg = 'Grok plan sync failed';
        })) _grokSync = null;
        if (_grokSync) env.timer(500);
      }
    }
    syncedParts.push('Grok');
  } else {
    replaceServiceAutoItems(s, 'grok', []);
  }

  // 4. Google Gemini CLI — ONLY if it has chat logs or user enabled it
  if (det.gemini_cli && det.gemini_cli.connected && !hiddenSvc.gemini_cli) {
    var gBounds = initialCycleBounds('month', nowMs);
    var gLogs = P.scanGeminiCliTokens(env, gBounds.start);
    replaceServiceAutoItems(s, 'gemini_cli', [{
      id: 'gemini_cli:local',
      serviceId: 'gemini_cli',
      serviceName: 'Google Gemini CLI',
      auto: true,
      source: 'gemini_logs',
      sourceLabel: 'Gemini CLI logs',
      name: 'Gemini CLI',
      plan: det.gemini_cli.account || 'Google AI',
      bucketDesc: gLogs.files + ' chat session' + (gLogs.files === 1 ? '' : 's') + ' this month',
      unit: 'tokens',
      limit: 10000000,
      manualUsed: 0,
      autoUsed: gLogs.tokens,
      cycle: 'month',
      resetKnown: true,
      cycleStart: gBounds.start,
      cycleEnd: gBounds.end,
      lastSyncedAt: nowMs,
      logs: [],
      history: []
    }]);
    syncedParts.push('Gemini CLI');
  } else {
    replaceServiceAutoItems(s, 'gemini_cli', []);
  }

  // 5. OpenRouter (API key)
  if (det.openrouter && det.openrouter.connected && !hiddenSvc.openrouter) {
    var orKey = _apiKeys.openrouter;
    _httpBusyCount++;
    P.fetchOpenRouterUsage(env, orKey, nowMs, function(r) {
      _httpBusyCount = Math.max(0, _httpBusyCount - 1);
      if (r && r.ok && r.item) {
        replaceServiceAutoItems(s, 'openrouter', [r.item]);
        s.lastSyncMs = nowTimeMs(env);
        s.statusMsg = 'Synced OpenRouter';
      } else if (r && r.error) {
        s.statusMsg = 'OpenRouter: ' + r.error;
      }
    });
    syncedParts.push('OpenRouter...');
  } else {
    replaceServiceAutoItems(s, 'openrouter', []);
  }

  // 6. DeepSeek (API key)
  if (det.deepseek && det.deepseek.connected && !hiddenSvc.deepseek) {
    var dsKey = _apiKeys.deepseek;
    _httpBusyCount++;
    P.fetchDeepSeekUsage(env, dsKey, nowMs, function(r) {
      _httpBusyCount = Math.max(0, _httpBusyCount - 1);
      if (r && r.ok && r.item) {
        replaceServiceAutoItems(s, 'deepseek', [r.item]);
        s.lastSyncMs = nowTimeMs(env);
        s.statusMsg = 'Synced DeepSeek';
      } else if (r && r.error) {
        s.statusMsg = 'DeepSeek: ' + r.error;
      }
    });
    syncedParts.push('DeepSeek...');
  } else {
    replaceServiceAutoItems(s, 'deepseek', []);
  }

  s.lastSyncMs = nowMs;
  if (opts.userInitiated) {
    if (syncedParts.length) s.statusMsg = 'Syncing ' + syncedParts.join(', ');
    else s.statusMsg = 'No connected auto-sync services — tap Discover';
  }
}

// ---- Mutations (manual providers & connect flows) ----

function applyUsageEntry(p, mode, rawVal, nowMs) {
  var v = parseAmount(rawVal);
  if (!isFinite(v) || v < 0) return false;
  var prevTotal = usedTotal(p);
  var newManual = p.manualUsed || 0;
  var delta = 0;

  if (mode === 'add') {
    if (v <= 0) return false;
    delta = v;
    newManual = (p.manualUsed || 0) + v;
  } else if (mode === 'set') {
    var target = Math.max(0, v);
    delta = target - prevTotal;
    newManual = Math.max(0, target - (p.autoUsed || 0));
  } else if (mode === 'pct') {
    var pct = clamp(v, 0, 200);
    var targetFromPct = (p.limit || 100) * (pct / 100);
    if (p.unit === 'tokens' || p.unit === 'msgs' || p.unit === 'pct') {
      targetFromPct = Math.round(targetFromPct);
    } else {
      targetFromPct = Math.round(targetFromPct * 100) / 100;
    }
    delta = targetFromPct - prevTotal;
    newManual = Math.max(0, targetFromPct - (p.autoUsed || 0));
  }

  p.manualUsed = newManual;
  var after = usedTotal(p);
  if (!p.logs) p.logs = [];
  p.logs.unshift({
    ts: nowMs,
    delta: delta,
    prevManual: prevTotal - (p.autoUsed || 0),
    totalAfter: after,
    mode: mode
  });
  if (p.logs.length > 30) p.logs.length = 30;
  return true;
}

function undoLastLog(p) {
  if (!p || !p.logs || !p.logs.length) return false;
  var last = p.logs.shift();
  if (typeof last.prevManual === 'number') p.manualUsed = Math.max(0, last.prevManual);
  else p.manualUsed = Math.max(0, (p.manualUsed || 0) - (last.delta || 0));
  return true;
}

function manualResetCycle(p, nowMs) {
  var used = usedTotal(p);
  var lim = Math.max(1, p.limit || 1);
  if (!p.history) p.history = [];
  p.history.unshift({
    start: p.cycleStart || nowMs,
    end: nowMs,
    used: used,
    limit: lim,
    wasted: Math.max(0, lim - used)
  });
  if (p.history.length > 12) p.history.length = 12;
  var span = cycleDef(p.cycle || 'week').ms;
  p.cycleStart = nowMs;
  p.cycleEnd = nowMs + span;
  p.manualUsed = 0;
  p.autoUsed = 0;
  p.logs = [];
}

function openEditDraft(s, p, nowMs, preset, returnView) {
  if (p) {
    var leftMs = Math.max(HOUR_MS, (p.cycleEnd || nowMs) - nowMs);
    s.editDraft = {
      id: p.id,
      serviceId: p.serviceId || p.id,
      isNew: false,
      returnView: returnView || 'detail',
      name: p.name || '',
      plan: p.plan || '',
      unit: p.unit || 'tokens',
      limitText: formatLimitInput(p.limit, p.unit),
      cycle: p.cycle || 'week',
      leftMs: leftMs,
      focus: null
    };
  } else if (preset) {
    var pb = initialCycleBounds(preset.cycle || 'month', nowMs);
    s.editDraft = {
      id: 'm_' + preset.key + '_' + nowMs,
      serviceId: preset.key,
      isNew: true,
      returnView: returnView || 'discover',
      name: preset.name || '',
      plan: preset.plan || '',
      unit: preset.unit || 'tokens',
      limitText: formatLimitInput(preset.limit, preset.unit),
      cycle: preset.cycle || 'month',
      leftMs: Math.max(HOUR_MS, pb.end - nowMs),
      focus: null
    };
  } else {
    var b = initialCycleBounds('month', nowMs);
    s.editDraft = {
      id: 'm_custom_' + nowMs + '_' + Math.floor(Math.random() * 999),
      serviceId: 'custom',
      isNew: true,
      returnView: returnView || 'discover',
      name: '',
      plan: '',
      unit: 'tokens',
      limitText: '5M',
      cycle: 'month',
      leftMs: Math.max(HOUR_MS, b.end - nowMs),
      focus: null
    };
  }
  s.confirmDelete = false;
  s.focus = null;
  s.view = 'edit';
}

function saveEditDraft(s, nowMs) {
  var d = s.editDraft;
  if (!d) return false;
  var name = String(d.name || '').trim();
  if (!name) { s.statusMsg = 'Enter a provider name'; return false; }
  var lim = d.unit === 'pct' ? 100 : parseAmount(d.limitText);
  if (!isFinite(lim) || lim <= 0) {
    s.statusMsg = 'Enter a valid limit (e.g. 5M, 200, 20)';
    return false;
  }
  var cdef = cycleDef(d.cycle);
  var leftMs = clamp(d.leftMs || cdef.ms, HOUR_MS, cdef.ms);
  var cycleEnd = nowMs + leftMs;
  var cycleStart = cycleEnd - cdef.ms;

  if (d.isNew) {
    var np = {
      id: d.id,
      serviceId: d.serviceId || d.id,
      auto: false,
      source: 'manual',
      sourceLabel: 'Manual tracker',
      name: name,
      plan: String(d.plan || '').trim(),
      unit: d.unit,
      limit: lim,
      manualUsed: 0,
      autoUsed: 0,
      cycle: d.cycle,
      resetKnown: true,
      cycleStart: cycleStart,
      cycleEnd: cycleEnd,
      logs: [],
      history: []
    };
    s.providers.push(np);
    s.selectedId = np.id;
    s.editDraft = null;
    s.focus = null;
    s.statusMsg = 'Added ' + np.name;
    s.view = 'detail';
    return true;
  }

  var existing = findProvider(s, d.id);
  if (!existing) {
    s.editDraft = null;
    s.view = 'list';
    return true;
  }
  existing.name = name;
  existing.plan = String(d.plan || '').trim();
  existing.unit = d.unit;
  existing.limit = lim;
  existing.cycle = d.cycle;
  existing.resetKnown = true;
  existing.cycleStart = cycleStart;
  existing.cycleEnd = cycleEnd;
  s.editDraft = null;
  s.focus = null;
  s.statusMsg = 'Saved ' + existing.name;
  s.view = 'detail';
  return true;
}

function openConnectView(s, serviceId) {
  ensureStateMaps(s);
  s.connectId = serviceId;
  _keyField.apiKeyInput = '';
  s.confirmDisconnect = false;
  s.focus = null;
  s.statusMsg = '';
  s.view = 'connect';
}

// ---- Geometry helpers (shared by input & render) ----

function listPageGeom(env, hasBanner, hasStatus) {
  var W = env.w, H = env.h;
  var top = uiHeaderHeight(env);
  var y = top;
  if (hasStatus) y += FONT.small + GAP * 2;
  var bannerH = hasBanner ? (FONT.label + FONT.body + FONT.small + GAP * 5) : 0;
  if (hasBanner) y += bannerH + GAP * 2;
  var sortH = Math.max(uiPx(env, 40), FONT.small + GAP * 2);
  y += sortH + GAP * 2;
  var pagerH = uiCompactPagerHeight(env);
  var rowH = Math.max(uiPx(env, 104), FONT.body + FONT.small + uiPx(env, 26) + GAP * 5);
  var availFull = H - y - uiFooterBottomPad(env);
  var perNoPager = Math.max(1, Math.floor(availFull / rowH));
  var perWithPager = Math.max(1, Math.floor((availFull - pagerH) / rowH));
  return {
    W: W, H: H, top: top, listY: y, bannerH: bannerH, sortH: sortH,
    rowH: rowH, pagerH: pagerH,
    perNoPager: perNoPager, perWithPager: perWithPager
  };
}

function listPagination(env, count, hasBanner, hasStatus) {
  var g = listPageGeom(env, hasBanner, hasStatus);
  var paged = count > g.perNoPager;
  var perPage = paged ? g.perWithPager : g.perNoPager;
  var totalPages = Math.max(1, Math.ceil(count / perPage));
  return { geom: g, paged: paged, perPage: perPage, totalPages: totalPages };
}

function discoverPageGeom(env, hasStatus) {
  var W = env.w, H = env.h;
  var top = uiHeaderHeight(env);
  var y = top;
  if (hasStatus) y += FONT.small + GAP * 2;
  var pagerH = uiCompactPagerHeight(env);
  var rowH = Math.max(uiPx(env, 82), FONT.body + FONT.small + GAP * 4);
  var availFull = H - y - uiFooterBottomPad(env);
  var perNoPager = Math.max(1, Math.floor(availFull / rowH));
  var perWithPager = Math.max(1, Math.floor((availFull - pagerH) / rowH));
  return {
    W: W, H: H, top: top, listY: y, rowH: rowH, pagerH: pagerH,
    perNoPager: perNoPager, perWithPager: perWithPager
  };
}

function discoverPagination(env, count, hasStatus) {
  var g = discoverPageGeom(env, hasStatus);
  var paged = count > g.perNoPager;
  var perPage = paged ? g.perWithPager : g.perNoPager;
  var totalPages = Math.max(1, Math.ceil(count / perPage));
  return { geom: g, paged: paged, perPage: perPage, totalPages: totalPages };
}

// ---- Drawing primitives (monochrome e-ink high contrast) ----

function drawStatusPill(ctx, env, status, rightX, y, filledOverride) {
  ctx.setFont(FONT.tiny, 'bold');
  var padX = Math.max(6, uiPx(env, 8));
  var h = Math.max(uiPx(env, 22), textHeight(ctx) + 6);
  var tw = ctx.measureText(status).width;
  var w = tw + padX * 2;
  var x = rightX - w;
  var filled = filledOverride !== undefined
    ? !!filledOverride
    : (status === 'USE IT' || status === 'FULL' || status === 'CONNECTED');

  if (filled) {
    ctx.setColor(THEME.ink);
    ctx.fillRect(x, y, w, h);
    ctx.setColor(THEME.bg);
    ctx.fillText(status, x + padX, midTextY(ctx, y, h));
    ctx.setColor(THEME.ink);
  } else if (status === 'HOT') {
    ctx.setColor(THEME.bg);
    ctx.fillRect(x, y, w, h);
    ctx.setColor(THEME.ink);
    ctx.setLineWidth(uiLine(env, 2));
    ctx.strokeRect(x, y, w, h);
    ctx.setLineWidth(1);
    ctx.fillText(status, x + padX, midTextY(ctx, y, h));
  } else {
    ctx.setColor(THEME.ink);
    ctx.setLineWidth(1);
    ctx.strokeRect(x, y, w, h);
    ctx.fillText(status, x + padX, midTextY(ctx, y, h));
  }
  return w;
}

function drawAllocationBar(ctx, env, x, y, w, h, usedFrac, elapsedFrac, showPace) {
  var u = clamp(usedFrac, 0, 1);
  var e = clamp(elapsedFrac, 0, 1);
  var usedW = Math.round(w * u);
  var paceX = x + Math.round(w * e);
  var lw = uiLine(env, 2);

  ctx.setColor(THEME.bg);
  ctx.fillRect(x, y, w, h);

  if (showPace && e > u + 0.02) {
    var gx = x + usedW;
    var gw = Math.max(0, paceX - gx);
    if (gw > 2) {
      ctx.setColor(THEME.ink);
      fillHatch(ctx, gx, y + 1, gw, Math.max(1, h - 2));
    }
  }

  if (usedW > 0) {
    ctx.setColor(THEME.ink);
    ctx.fillRect(x, y, usedW, h);
  }

  ctx.setColor(THEME.ink);
  ctx.setLineWidth(lw);
  ctx.strokeRect(x, y, w, h);
  ctx.setLineWidth(1);

  if (showPace) {
    var tickOver = Math.max(3, uiPx(env, 4));
    var tickW = Math.max(2, uiLine(env, 2));
    var px = clamp(paceX, x + 2, x + w - 2 - tickW);
    if (px <= x + usedW) {
      ctx.setColor(THEME.bg);
      ctx.fillRect(px - 1, y + lw, tickW + 2, Math.max(1, h - lw * 2));
    }
    ctx.setColor(THEME.ink);
    ctx.fillRect(px, y - tickOver, tickW, h + tickOver * 2);
  }
}

// ---- Render Views (strictly draw-only: zero env.input reads) ----

function renderList(ctx, env) {
  var s = env.state;
  var nowMs = nowTimeMs(env);
  var W = env.w, H = env.h;
  var cw = W - PAD * 2;

  var top = drawHeader(ctx, env, 'Tokens', {
    actions: [
      { label: isSyncing() ? 'Syncing' : 'Sync', id: 'act_sync' },
      { label: 'Discover', id: 'act_discover', filled: true }
    ]
  });

  var sorted = sortedProviders(s, nowMs);
  var useNext = pickUseNext(s, nowMs);
  var statusLine = isSyncing() ? 'Syncing live quota...' : (s.statusMsg || '');
  var hasStatus = !!statusLine;
  var hasBanner = sorted.length > 0;
  var pg = listPagination(env, sorted.length, hasBanner, hasStatus);
  var g = pg.geom;
  var page = clamp(s.page || 0, 0, pg.totalPages - 1);

  var y = top;

  if (hasStatus) {
    ctx.setColor(THEME.ink);
    ctx.setFont(FONT.small);
    ctx.fillText(truncateText(ctx, statusLine, cw), PAD, y);
    y += FONT.small + GAP * 2;
  }

  // Empty state when no services are connected
  if (!sorted.length) {
    drawEmptyState(ctx, env, y + PAD, {
      title: isSyncing() ? 'Detecting services...' : 'No services connected',
      body: isSyncing()
        ? 'Checking connected AI providers and pulling live token limits.'
        : 'Only connected providers appear here. Discover Antigravity, Claude, Codex, Grok, Gemini, OpenRouter, DeepSeek, or add a tracker.',
      action: isSyncing() ? null : { label: 'Discover Providers', id: 'act_discover' }
    });
    return;
  }

  // Summary "Use Next" banner
  var sumUsedPct = 0, quotas = 0;
  for (var si = 0; si < sorted.length; si++) {
    if (sorted[si].usageOnly) continue;
    quotas++;
    sumUsedPct += Math.min(1, computeMetrics(sorted[si], nowMs).usedFrac);
  }
  var avgPct = Math.round((sumUsedPct / Math.max(1, quotas)) * 100);
  var svcCount = countConnectedServices(s);

  var bx = PAD, by = y, bw = cw, bh = g.bannerH;
  ctx.setColor(THEME.ink);
  ctx.setLineWidth(uiLine(env, 2));
  ctx.strokeRect(bx, by, bw, bh);
  ctx.setLineWidth(1);

  var innerX = bx + GAP * 2;
  var innerW = bw - GAP * 4;
  var iy = by + GAP;

  if (useNext) {
    var up = useNext.provider;
    var um = useNext.metrics;
    drawCaps(ctx, env, 'Use Next', innerX, iy);
    ctx.setFont(FONT.small);
    var rightMeta = svcCount + (svcCount === 1 ? ' service' : ' services') + ' · Avg ' + avgPct + '%';
    ctx.fillText(rightMeta, innerX + innerW - ctx.measureText(rightMeta).width, iy);
    iy += FONT.label + GAP;

    ctx.setFont(FONT.body, 'bold');
    var resetBit = um.resetKnown ? ('resets ' + formatCountdown(um.leftMs)) : 'ready';
    var headline = up.name + ' · ' + um.remPct + '% left · ' + resetBit;
    ctx.fillText(truncateText(ctx, headline, innerW), innerX, iy);
    iy += FONT.body + GAP;

    ctx.setFont(FONT.small);
    var sub;
    if (um.resetKnown) {
      sub = formatAmount(um.remaining, up.unit) + ' left  ·  pace ' +
            formatAmount(um.paceRate, up.unit) + um.paceUnit + ' for zero waste';
    } else {
      sub = formatAmount(um.remaining, up.unit) + ' available  ·  window starts on first use';
    }
    ctx.fillText(truncateText(ctx, sub, innerW), innerX, iy);
    registerHitZone(env, bx, by, bw, bh, 'open:' + up.id);
  } else if (!quotas) {
    drawCaps(ctx, env, 'This week', innerX, iy);
    ctx.setFont(FONT.body, 'bold');
    ctx.fillText(formatAmount(usedTotal(sorted[0]), 'tokens') + ' local tokens', innerX, iy + FONT.label + GAP);
  } else {
    drawCaps(ctx, env, 'Allocations Full', innerX, iy);
    iy += FONT.label + GAP;
    ctx.setFont(FONT.body, 'bold');
    ctx.fillText(truncateText(ctx, 'All connected quotas are at 100%', innerW), innerX, iy);
    iy += FONT.body + GAP;
    ctx.setFont(FONT.small);
    ctx.fillText('Zero wasted quota this cycle.', innerX, iy);
  }
  y += bh + GAP * 2;

  // Sort segmented bar
  var sortLabels = [];
  for (var k = 0; k < SORT_MODES.length; k++) sortLabels.push(SORT_MODES[k].label);
  drawSegmented(ctx, env, sortLabels, PAD, y, cw, g.sortH, sortIndex(s.sortMode), 'sort_', { size: FONT.small });
  y += g.sortH + GAP * 2;

  // Connected provider quota rows
  var startIdx = page * pg.perPage;
  var endIdx = Math.min(sorted.length, startIdx + pg.perPage);
  var barH = Math.max(12, uiPx(env, 14));

  for (var i = startIdx; i < endIdx; i++) {
    var p = sorted[i];
    var m = computeMetrics(p, nowMs);
    var ry = y + (i - startIdx) * g.rowH;

    if (i > startIdx) {
      ctx.setColor(THEME.ink);
      ctx.fillRect(PAD, ry - Math.floor(GAP / 2), cw, 1);
    }

    var rowTop = ry + GAP;
    var pillW = drawStatusPill(ctx, env, m.status, PAD + cw, rowTop);

    ctx.setColor(THEME.ink);
    ctx.setFont(FONT.body, 'bold');
    var nameMaxW = cw - pillW - GAP * 2;
    var nameStr = truncateText(ctx, p.name, Math.min(nameMaxW, Math.floor(cw * 0.52)));
    ctx.fillText(nameStr, PAD, rowTop);
    var nameW = ctx.measureText(nameStr).width;

    ctx.setFont(FONT.small);
    var cycStr = cycleDef(p.cycle).label;
    var timeStr = m.resetKnown ? formatCountdown(m.leftMs) : 'ready';
    var metaStr = p.usageOnly ? ' · This week' : ' · ' + cycStr + ' · ' + timeStr;
    var metaAvail = cw - pillW - nameW - GAP * 2;
    if (metaAvail > 36) {
      ctx.fillText(truncateText(ctx, metaStr, metaAvail), PAD + nameW, rowTop + Math.max(0, Math.floor((FONT.body - FONT.small) / 2)));
    }

    var barY = rowTop + FONT.body + GAP + 2;
    if (!p.usageOnly) drawAllocationBar(ctx, env, PAD, barY, cw, barH, m.usedFrac, m.elapsedFrac, m.resetKnown);

    var infoY = barY + barH + GAP + 2;
    ctx.setColor(THEME.ink);
    ctx.setFont(FONT.small, 'bold');
    var leftTxt;
    if (p.usageOnly) {
      leftTxt = formatAmount(m.used, p.unit) + ' tokens';
    } else if (p.unit === 'pct') {
      leftTxt = formatAmount(m.used, 'pct') + ' used';
    } else if (typeof p.balanceRemaining === 'number') {
      leftTxt = '$' + p.balanceRemaining.toFixed(2) + ' balance';
    } else {
      leftTxt = formatAmount(m.used, p.unit) + ' / ' + formatAmount(m.limit, p.unit) + ' (' + m.usedPct + '%)';
    }
    var leftMaxW = Math.floor(cw * 0.56);
    var leftDrawn = truncateText(ctx, leftTxt, leftMaxW);
    ctx.fillText(leftDrawn, PAD, infoY);
    var leftW = ctx.measureText(leftDrawn).width;

    ctx.setFont(FONT.small);
    var rightTxt;
    if (p.usageOnly) {
      rightTxt = 'synced ' + formatAge(p.lastSyncedAt, nowMs);
    } else if (typeof p.balanceRemaining === 'number') {
      rightTxt = 'live · ' + formatAge(p.lastSyncedAt, nowMs);
    } else if (m.resetKnown) {
      rightTxt = formatAmount(m.remaining, p.unit) + ' left · pace ' + m.elapsedPct + '%';
    } else {
      rightTxt = formatAmount(m.remaining, p.unit) + ' left · starts on use';
    }
    var rAvail = Math.max(40, cw - leftW - GAP * 2);
    var rDraw = truncateText(ctx, rightTxt, rAvail);
    ctx.fillText(rDraw, PAD + cw - ctx.measureText(rDraw).width, infoY);

    registerHitZone(env, PAD, ry, cw, g.rowH - 2, 'open:' + p.id);
  }

  if (pg.paged) {
    var py = H - g.pagerH - uiFooterBottomPad(env) + GAP;
    drawPageIndicator(ctx, env, page, pg.totalPages, PAD, py, cw, g.pagerH - GAP);
  }
}

function renderDetail(ctx, env) {
  var s = env.state;
  var nowMs = nowTimeMs(env);
  var p = findProvider(s, s.selectedId);
  if (!p) { renderList(ctx, env); return; }

  var W = env.w, H = env.h;
  var cw = W - PAD * 2;
  var ki = keyboardInsetPx(env, H);
  var viewH = H - ki;
  var m = computeMetrics(p, nowMs);

  var headerAction = p.auto
    ? { label: isSyncing() ? 'Syncing' : 'Sync', id: 'act_sync_one' }
    : { label: 'Edit', id: 'act_edit' };

  var top = drawHeader(ctx, env, p.name, { actions: [headerAction] });

  var y = top;
  if (s.statusMsg) {
    ctx.setColor(THEME.ink);
    ctx.setFont(FONT.small);
    ctx.fillText(truncateText(ctx, s.statusMsg, cw), PAD, y);
    y += FONT.small + GAP;
  }

  // Subtitle + status pill
  var pillW = drawStatusPill(ctx, env, m.status, PAD + cw, y);
  ctx.setColor(THEME.ink);
  ctx.setFont(FONT.small);
  var resetNote = m.resetKnown ? ('resets in ' + formatCountdown(m.leftMs)) : 'starts on first use';
  var subLine = (p.serviceName || p.plan || '') + (p.serviceName || p.plan ? ' · ' : '') +
                cycleDef(p.cycle).name + ' · ' + resetNote;
  ctx.fillText(truncateText(ctx, subLine, cw - pillW - GAP * 2), PAD, y + 2);
  y += Math.max(FONT.small, uiPx(env, 24)) + GAP;

  // Hero readout
  var heroSize = Math.min(uiSize(28, env, { min: 22, max: 34, px: true }), FONT.title + 8);
  var heroTxt, pctTxt;
  if (p.usageOnly) {
    heroTxt = m.used + ' tokens';
    pctTxt = '';
  } else if (p.unit === 'pct') {
    heroTxt = formatAmount(m.used, 'pct') + ' used';
    pctTxt = formatAmount(m.remaining, 'pct') + ' left';
  } else if (typeof p.balanceRemaining === 'number') {
    heroTxt = '$' + p.balanceRemaining.toFixed(2) + ' left';
    pctTxt = 'LIVE';
  } else {
    heroTxt = formatAmount(m.used, p.unit) + ' / ' + formatAmount(m.limit, p.unit);
    pctTxt = m.usedPct + '%';
  }
  ctx.setFont(FONT.body, 'bold');
  var pctW = ctx.measureText(pctTxt).width;
  ctx.setFont(heroSize, 'bold');
  ctx.fillText(truncateText(ctx, heroTxt, cw - pctW - GAP * 2), PAD, y);
  ctx.setFont(FONT.body, 'bold');
  ctx.fillText(pctTxt, PAD + cw - pctW, y + Math.max(0, Math.floor((heroSize - FONT.body) / 2)));
  y += heroSize + GAP + 2;

  // Large gauge bar
  var barH = Math.max(16, uiPx(env, 20));
  if (!p.usageOnly) {
    drawAllocationBar(ctx, env, PAD, y, cw, barH, m.usedFrac, m.elapsedFrac, m.resetKnown);
    y += barH + GAP + 4;
  }

  // Pacing advice
  ctx.setColor(THEME.ink);
  ctx.setFont(FONT.small);
  var paceMsg;
  if (p.usageOnly) {
    paceMsg = 'Local totals exclude activity on other devices.';
  } else if (m.status === 'FULL') {
    paceMsg = 'Allocation fully utilized — zero waste this cycle.';
  } else if (!m.resetKnown) {
    paceMsg = formatAmount(m.remaining, p.unit) + ' available · rolling window starts when used.';
  } else if (m.status === 'HOT') {
    paceMsg = 'Ahead of pace (+' + (m.usedPct - m.elapsedPct) + '%) · ' + formatAmount(m.remaining, p.unit) + ' left';
  } else {
    paceMsg = 'Left: ' + formatAmount(m.remaining, p.unit) + ' · use ' +
              formatAmount(m.paceRate, p.unit) + m.paceUnit + ' to avoid waste';
  }
  ctx.fillText(truncateText(ctx, paceMsg, cw), PAD, y);
  y += FONT.small + GAP;

  var metaNote = m.resetKnown ? ('Time elapsed: ' + m.elapsedPct + '% (pace tick)') : 'Automatic live quota';
  if (p.auto && p.sourceLabel) {
    metaNote = 'Auto-synced via ' + p.sourceLabel + (p.lastSyncedAt ? (' · ' + formatAge(p.lastSyncedAt, nowMs)) : '');
  }
  ctx.setFont(FONT.tiny);
  ctx.fillText(truncateText(ctx, metaNote, cw), PAD, y);
  y += FONT.tiny + GAP * 2;

  y = drawRule(ctx, env, y) + GAP * 2;

  // ---- Auto-synced provider detail layout (no manual log clutter) ----
  if (p.auto) {
    if (p.bucketDesc) {
      y = sectionLabel(ctx, env, p.usageOnly ? 'This week on this device' : 'Quota Status', y);
      ctx.setFont(FONT.body);
      var dLines = wrapText(ctx, p.bucketDesc, cw);
      var dLh = lineH(FONT.body);
      for (var di = 0; di < dLines.length && di < 4; di++) {
        ctx.fillText(dLines[di], PAD, y);
        y += dLh;
      }
      y += GAP * 2;
    }

    if (p.plan) {
      y = sectionLabel(ctx, env, 'Included Models / Plan', y);
      ctx.setFont(FONT.small);
      var pLines = wrapText(ctx, p.plan, cw);
      var pLh = lineH(FONT.small);
      for (var pi = 0; pi < pLines.length && pi < 4; pi++) {
        ctx.fillText(pLines[pi], PAD, y);
        y += pLh;
      }
      y += GAP * 2;
    }

    var btnH = Math.max(uiPx(env, 48), uiMinTouchPx(env) - GAP);
    var cat = P.catalogById(p.serviceId);
    var isApiKey = !!(cat && cat.kind === 'apikey');
    var bottomPad = uiFooterBottomPad(env);

    // Bottom buttons: Refresh Now + Hide/Disconnect
    var secBtnH = Math.max(uiPx(env, 44), FONT.small + GAP * 2);
    var secY = viewH - secBtnH - bottomPad;
    var priY = secY - btnH - GAP * 2;

    if (priY >= y) {
      drawButton(ctx, env, isSyncing() ? 'Syncing Live Quota...' : 'Refresh Live Quota',
        PAD, priY, cw, btnH, 'act_sync_one', { filled: true, size: FONT.body });
      if (isApiKey) {
        var halfW = Math.floor((cw - GAP) / 2);
        drawButton(ctx, env, 'API Key', PAD, secY, halfW, secBtnH, 'act_open_connect', { size: FONT.small, compact: true });
        var discLbl = s.confirmHide ? 'Confirm Disconnect' : 'Disconnect';
        drawButton(ctx, env, discLbl, PAD + halfW + GAP, secY, cw - halfW - GAP, secBtnH, 'act_hide_bucket', {
          filled: !!s.confirmHide, size: FONT.small, compact: true
        });
      } else {
        var hideLbl = s.confirmHide ? 'Tap again to hide this quota' : 'Hide Quota';
        drawButton(ctx, env, hideLbl, PAD, secY, cw, secBtnH, 'act_hide_bucket', {
          filled: !!s.confirmHide, size: FONT.small, compact: true
        });
      }
    }
    return;
  }

  // ---- Manual provider Quick Log controls ----
  var modeIdx = logModeIndex(s.logMode);
  var segLabels = [];
  for (var li = 0; li < LOG_MODES.length; li++) segLabels.push(LOG_MODES[li].label);
  var segH = Math.max(uiPx(env, 42), FONT.small + GAP * 2);
  drawSegmented(ctx, env, segLabels, PAD, y, cw, segH, modeIdx, 'lmode_', { size: FONT.small });
  y += segH + GAP * 2;

  var qBtns = s.logMode === 'add'
    ? [
        { id: 'q_p5',  label: '+5%' },
        { id: 'q_p10', label: '+10%' },
        { id: 'q_p25', label: '+25%' },
        { id: 'q_undo', label: 'Undo' }
      ]
    : [
        { id: 'q_s25',  label: '25%' },
        { id: 'q_s50',  label: '50%' },
        { id: 'q_s75',  label: '75%' },
        { id: 'q_s100', label: '100%' }
      ];
  var qH = Math.max(uiPx(env, 46), uiMinTouchPx(env) - GAP);
  var qW = Math.floor((cw - GAP * 3) / 4);
  for (var qi = 0; qi < 4; qi++) {
    var qx = PAD + qi * (qW + GAP);
    var bw2 = qi === 3 ? (PAD + cw - qx) : qW;
    drawKey(ctx, env, qBtns[qi].label, qx, y, bw2, qH, qBtns[qi].id, { size: FONT.small, bold: true });
  }
  y += qH + GAP * 2;

  var fieldH = Math.max(uiPx(env, 48), uiMinTouchPx(env) - GAP);
  var applyW = Math.max(uiPx(env, 92), Math.floor(cw * 0.24));
  var fieldW = cw - applyW - GAP;
  var ph = s.logMode === 'pct'
    ? 'Percent (0-100)'
    : (s.logMode === 'set' ? 'Total used (e.g. 2.5m)' : 'Add amount (e.g. 250k)');
  ctx.setFont(FONT.body);
  inputField(ctx, env, s, 'logInput', {
    id: 'log_input',
    focusKey: 'focus',
    managed: true,
    x: PAD, y: y, w: fieldW, h: fieldH,
    placeholder: ph
  });
  ctx.setColor(THEME.ink);
  drawButton(ctx, env, 'Apply', PAD + fieldW + GAP, y, applyW, fieldH, 'log_apply', { filled: true, size: FONT.body });
  y += fieldH + GAP * 2;

  if (ki > 0 || y + FONT.label + GAP * 4 > viewH) return;

  y = drawRule(ctx, env, y) + GAP * 2;

  var resetBtnH = Math.max(uiPx(env, 44), FONT.small + GAP * 2);
  var resetY = viewH - resetBtnH - uiFooterBottomPad(env);
  var histBottom = resetY - GAP * 2;

  if (y + FONT.label + FONT.small < histBottom) {
    var logs = p.logs || [];
    var hist = p.history || [];
    y = sectionLabel(ctx, env, 'Recent Activity', y, { right: logs.length ? logs.length + ' logged' : 'No entries yet' });

    ctx.setFont(FONT.small);
    var lH = FONT.small + GAP;
    var shown = 0;
    for (var ri = 0; ri < logs.length && y + lH <= histBottom; ri++) {
      var lg = logs[ri];
      var sign = lg.delta >= 0 ? '+' : '-';
      var lTxt = sign + formatAmount(Math.abs(lg.delta), p.unit) + '  ->  ' + formatAmount(lg.totalAfter, p.unit);
      var ageTxt = formatAge(lg.ts, nowMs);
      var aw = ctx.measureText(ageTxt).width;
      ctx.fillText(truncateText(ctx, lTxt, cw - aw - GAP * 2), PAD, y);
      ctx.fillText(ageTxt, PAD + cw - aw, y);
      y += lH;
      shown++;
    }
    if (hist.length && y + lH <= histBottom) {
      var lastCycle = hist[0];
      var usedP = Math.round((lastCycle.used / Math.max(1, lastCycle.limit)) * 100);
      var wasteP = Math.max(0, 100 - usedP);
      ctx.setFont(FONT.tiny);
      var hTxt = 'Last cycle: ' + usedP + '% used · ' + wasteP + '% unused (' + formatAmount(lastCycle.wasted, p.unit) + ')';
      ctx.fillText(truncateText(ctx, hTxt, cw), PAD, y + 2);
    } else if (!shown) {
      ctx.setFont(FONT.small);
      ctx.fillText('Tap +5%/+10%/+25% or enter an amount above.', PAD, y);
    }
  }

  var resetLabel = s.confirmReset ? 'Tap again to reset cycle to 0' : 'Reset Cycle';
  drawButton(ctx, env, resetLabel, PAD, resetY, cw, resetBtnH, 'act_reset_cycle', {
    filled: !!s.confirmReset,
    size: FONT.small,
    compact: true
  });
}

function buildDiscoverRows(env, s) {
  var det = getDetection(env, s, false);
  var hiddenSvc = s.hiddenServices || {};
  var rows = [];
  var connectedCount = 0;

  for (var i = 0; i < P.CATALOG.length; i++) {
    var cat = P.CATALOG[i];
    var d = det[cat.id] || {};
    var isHidden = !!hiddenSvc[cat.id];
    var badge = 'ADD';
    var badgeFilled = false;
    var order = 2;

    if (d.connected && !isHidden) {
      badge = 'CONNECTED';
      badgeFilled = true;
      order = 0;
      connectedCount++;
    } else if (d.connected && isHidden) {
      badge = 'HIDDEN';
      order = 1;
    } else if (d.authenticated) {
      badge = 'READY';
      order = 1;
    } else if (cat.kind === 'apikey') {
      badge = 'API KEY';
      order = 2;
    } else if (cat.kind === 'manual') {
      badge = 'MANUAL';
      order = 3;
    }

    rows.push({
      id: cat.id,
      name: cat.name,
      detail: d.detail || cat.autoSync,
      badge: badge,
      badgeFilled: badgeFilled,
      order: order,
      cat: cat,
      det: d
    });
  }

  // Sort: Connected first, then ready/hidden, then CLI/API available, then manual.
  rows.sort(function(a, b) {
    if (a.order !== b.order) return a.order - b.order;
    return 0;
  });

  rows.push({
    id: '_custom',
    name: '+ Custom Provider',
    detail: 'Track any other AI subscription, API budget, or quota',
    badge: 'CUSTOM',
    badgeFilled: false,
    order: 9
  });

  return { rows: rows, connectedCount: connectedCount };
}

function renderDiscover(ctx, env) {
  var s = env.state;
  var W = env.w, H = env.h;
  var cw = W - PAD * 2;

  var top = drawHeader(ctx, env, 'Discover', {
    actions: [{ label: 'Rescan', id: 'act_rescan' }]
  });

  var built = buildDiscoverRows(env, s);
  var rows = built.rows;
  var availCount = P.CATALOG.length - built.connectedCount;
  var statusLine = s.statusMsg || (built.connectedCount + ' connected · ' + availCount + ' more providers available');
  var pg = discoverPagination(env, rows.length, true);
  var g = pg.geom;
  var page = clamp(s.discoverPage || 0, 0, pg.totalPages - 1);

  var y = top;
  ctx.setColor(THEME.ink);
  ctx.setFont(FONT.small);
  ctx.fillText(truncateText(ctx, statusLine, cw), PAD, y);
  y += FONT.small + GAP * 2;

  var startIdx = page * pg.perPage;
  var endIdx = Math.min(rows.length, startIdx + pg.perPage);

  for (var i = startIdx; i < endIdx; i++) {
    var r = rows[i];
    var ry = y + (i - startIdx) * g.rowH;

    if (i > startIdx) {
      ctx.setColor(THEME.ink);
      ctx.fillRect(PAD, ry - Math.floor(GAP / 2), cw, 1);
    }

    var rowTop = ry + GAP;
    var pillW = drawStatusPill(ctx, env, r.badge, PAD + cw, rowTop, r.badgeFilled);

    ctx.setColor(THEME.ink);
    ctx.setFont(FONT.body, 'bold');
    ctx.fillText(truncateText(ctx, r.name, cw - pillW - GAP * 2), PAD, rowTop);

    ctx.setFont(FONT.small);
    var subY = rowTop + FONT.body + GAP;
    ctx.fillText(truncateText(ctx, r.detail, cw), PAD, subY);

    registerHitZone(env, PAD, ry, cw, g.rowH - 2, 'disc:' + r.id);
  }

  if (pg.paged) {
    var py = H - g.pagerH - uiFooterBottomPad(env) + GAP;
    drawPageIndicator(ctx, env, page, pg.totalPages, PAD, py, cw, g.pagerH - GAP);
  }
}

function renderConnect(ctx, env) {
  var s = env.state;
  var cat = P.catalogById(s.connectId);
  if (!cat) { renderDiscover(ctx, env); return; }

  var det = getDetection(env, s, false)[cat.id] || {};
  var isHidden = !!(s.hiddenServices && s.hiddenServices[cat.id]);
  var hasHiddenBuckets = false;
  var hiddenBkt = s.hiddenBuckets || {};
  for (var hi = 0; hi < (s.providers || []).length; hi++) {
    if (s.providers[hi].serviceId === cat.id && hiddenBkt[s.providers[hi].id]) {
      hasHiddenBuckets = true;
      break;
    }
  }

  var W = env.w, H = env.h;
  var cw = W - PAD * 2;
  var ki = keyboardInsetPx(env, H);
  var viewH = H - ki;

  var top = drawHeader(ctx, env, cat.name);
  var y = top;

  if (s.statusMsg) {
    ctx.setColor(THEME.ink);
    ctx.setFont(FONT.small);
    ctx.fillText(truncateText(ctx, s.statusMsg, cw), PAD, y);
    y += FONT.small + GAP * 2;
  }

  // Connection status card
  var badge = (det.connected && !isHidden) ? 'CONNECTED' : (isHidden ? 'HIDDEN' : (det.authenticated ? 'READY' : 'NOT CONNECTED'));
  var pillW = drawStatusPill(ctx, env, badge, PAD + cw, y, det.connected && !isHidden);
  ctx.setColor(THEME.ink);
  ctx.setFont(FONT.body, 'bold');
  ctx.fillText(truncateText(ctx, cat.autoSync, cw - pillW - GAP * 2), PAD, y);
  y += Math.max(FONT.body, uiPx(env, 26)) + GAP;

  ctx.setFont(FONT.small);
  ctx.fillText(truncateText(ctx, det.detail || '', cw), PAD, y);
  y += FONT.small + GAP * 2;

  y = drawRule(ctx, env, y) + GAP * 2;

  // Explanatory hint (hide if keyboard is up on small screens)
  if (ki === 0) {
    ctx.setFont(FONT.body);
    var hintLines = wrapText(ctx, cat.connectHint, cw);
    var hlh = lineH(FONT.body);
    for (var i = 0; i < hintLines.length && i < 4; i++) {
      ctx.fillText(hintLines[i], PAD, y);
      y += hlh;
    }
    y += GAP * 2;
  }

  var btnH = Math.max(uiPx(env, 50), uiMinTouchPx(env));

  // ---- API Key Providers (OpenRouter, DeepSeek) ----
  if (cat.kind === 'apikey') {
    y = sectionLabel(ctx, env, 'API Key', y, { right: 'This session only' });
    var fieldH = Math.max(uiPx(env, 48), uiMinTouchPx(env) - GAP);
    ctx.setFont(FONT.body);
    inputField(ctx, env, {focus:s.focus, apiKeyInput:_keyField.apiKeyInput.replace(/./g, '•')}, 'apiKeyInput', {
      id: 'api_key_input',
      focusKey: 'focus',
      managed: true,
      x: PAD, y: y, w: cw, h: fieldH,
      placeholder: cat.keyPlaceholder || 'Paste API key'
    });
    y += fieldH + GAP * 2;

    var connectLbl = _connectBusy ? 'Verifying & Syncing...' : (det.connected ? 'Update Key & Sync' : 'Connect & Fetch Live Usage');
    drawButton(ctx, env, connectLbl, PAD, y, cw, btnH, 'act_connect_apikey', { filled: true, size: FONT.body });
    y += btnH + GAP * 2;

    if (det.connected && ki === 0 && y + btnH <= viewH) {
      var discLbl = s.confirmDisconnect ? 'Tap again to disconnect ' + cat.shortName : 'Disconnect ' + cat.shortName;
      drawButton(ctx, env, discLbl, PAD, y, cw, btnH, 'act_disconnect_service', {
        filled: !!s.confirmDisconnect, size: FONT.small
      });
    }
    return;
  }

  // ---- CLI Providers (Antigravity, Claude, OpenAI, Gemini CLI) ----
  if (cat.kind === 'cli') {
    if (det.connected) {
      drawButton(ctx, env, isSyncing() ? 'Syncing...' : 'Sync Now', PAD, y, cw, btnH, 'act_connect_sync', {
        filled: true, size: FONT.body
      });
      y += btnH + GAP * 2;

      if (isHidden || hasHiddenBuckets) {
        drawButton(ctx, env, 'Show All in Tokens', PAD, y, cw, btnH, 'act_unhide_service', { size: FONT.body });
        y += btnH + GAP * 2;
      } else {
        drawButton(ctx, env, 'Hide from Tokens', PAD, y, cw, btnH, 'act_hide_service', { size: FONT.small });
        y += btnH + GAP * 2;
      }
      return;
    }

    // Special case: Gemini CLI is signed in locally but has 0 chats yet
    if (cat.id === 'gemini_cli' && det.authenticated) {
      drawButton(ctx, env, 'Enable Local Log Tracking', PAD, y, cw, btnH, 'act_enable_gemini_cli', {
        filled: true, size: FONT.body
      });
      y += btnH + GAP * 2;
    }

    // Show terminal sign-in command
    if (cat.connectCmd) {
      y = sectionLabel(ctx, env, 'Terminal Sign-In Command', y);
      var boxH = Math.max(uiPx(env, 42), FONT.body + GAP * 2);
      ctx.setColor(THEME.ink);
      ctx.setLineWidth(1);
      ctx.strokeRect(PAD, y, cw, boxH);
      ctx.setFont(FONT.body, 'bold');
      ctx.fillText('$ ' + cat.connectCmd, PAD + GAP * 2, midTextY(ctx, y, boxH));
      y += boxH + GAP * 2;
    }

    if (hostHasTerminal(env) && cat.connectCmd) {
      drawButton(ctx, env, 'Sign in in Terminal', PAD, y, cw, btnH, 'act_terminal_signin', {
        filled: !(cat.id === 'gemini_cli' && det.authenticated),
        size: FONT.body
      });
      y += btnH + GAP * 2;
    }

    drawButton(ctx, env, 'Check Connection Again', PAD, y, cw, btnH, 'act_recheck_one', { size: FONT.body });
    y += btnH + GAP * 2;

    if (y + btnH <= viewH - uiFooterBottomPad(env)) {
      drawButton(ctx, env, 'Track Manually Instead', PAD, y, cw, btnH, 'act_manual_preset', { size: FONT.small });
    }
    return;
  }

  // ---- Manual Providers (Perplexity) ----
  drawButton(ctx, env, 'Add ' + cat.shortName + ' Tracker', PAD, y, cw, btnH, 'act_manual_preset', {
    filled: true, size: FONT.body
  });
}

function renderEdit(ctx, env) {
  var s = env.state;
  var d = s.editDraft;
  if (!d) { renderList(ctx, env); return; }

  var W = env.w, H = env.h;
  var cw = W - PAD * 2;
  var ki = keyboardInsetPx(env, H);
  var viewH = H - ki;

  var top = drawHeader(ctx, env, d.isNew ? 'Add Manual Tracker' : 'Edit Tracker', {
    actions: [{ label: 'Save', id: 'act_save', filled: true }]
  });

  var y = top;
  if (s.statusMsg) {
    ctx.setColor(THEME.ink);
    ctx.setFont(FONT.small);
    ctx.fillText(truncateText(ctx, s.statusMsg, cw), PAD, y);
    y += FONT.small + GAP;
  }

  var fieldH = Math.max(uiPx(env, 46), uiMinTouchPx(env) - GAP);

  y = sectionLabel(ctx, env, 'Provider Name', y);
  ctx.setFont(FONT.body);
  inputField(ctx, env, d, 'name', {
    id: 'edit_name',
    focusKey: 'focus',
    managed: true,
    x: PAD, y: y, w: cw, h: fieldH,
    placeholder: 'e.g. Grok, Perplexity, Cursor'
  });
  y += fieldH + GAP * 2;

  if (d.unit !== 'pct') {
    y = sectionLabel(ctx, env, 'Allocation Limit', y, { right: 'Supports K / M / B' });
    ctx.setFont(FONT.body);
    inputField(ctx, env, d, 'limitText', {
      id: 'edit_limit',
      focusKey: 'focus',
      managed: true,
      x: PAD, y: y, w: cw, h: fieldH,
      placeholder: d.unit === 'usd' ? 'e.g. 20' : (d.unit === 'msgs' ? 'e.g. 300' : 'e.g. 5M or 500K')
    });
    y += fieldH + GAP * 2;
  }

  if (ki > 0 && y + uiPx(env, 60) > viewH) return;

  var segH = Math.max(uiPx(env, 42), FONT.small + GAP * 2);
  y = sectionLabel(ctx, env, 'Unit', y);
  var unitLabels = [];
  for (var ui = 0; ui < UNITS.length; ui++) unitLabels.push(UNITS[ui].label);
  drawSegmented(ctx, env, unitLabels, PAD, y, cw, segH, unitIndex(d.unit), 'eunit_', { size: FONT.small });
  y += segH + GAP * 2;

  y = sectionLabel(ctx, env, 'Reset Cycle', y);
  var cycLabels = [];
  for (var ci = 0; ci < CYCLES.length; ci++) cycLabels.push(CYCLES[ci].label);
  drawSegmented(ctx, env, cycLabels, PAD, y, cw, segH, cycleIndex(d.cycle), 'ecyc_', { size: FONT.small });
  y += segH + GAP * 2;

  var stepBtnH = Math.max(uiPx(env, 44), FONT.small + GAP * 2);
  if (y + FONT.label + stepBtnH + GAP * 2 < viewH) {
    y = sectionLabel(ctx, env, 'Next Reset', y);
    var adjW = Math.max(uiPx(env, 64), uiMinTouchPx(env));
    var midW = cw - adjW * 2 - GAP * 2;
    drawKey(ctx, env, '-', PAD, y, adjW, stepBtnH, 'ereset_minus', { size: FONT.body, bold: true });
    ctx.setColor(THEME.ink);
    ctx.setFont(FONT.body, 'bold');
    var resetStr = 'In ' + formatCountdown(d.leftMs);
    var rm = ctx.measureText(resetStr);
    ctx.fillText(resetStr, PAD + adjW + GAP + Math.floor((midW - rm.width) / 2), midTextY(ctx, y, stepBtnH));
    drawKey(ctx, env, '+', PAD + adjW + GAP + midW + GAP, y, adjW, stepBtnH, 'ereset_plus', { size: FONT.body, bold: true });
    y += stepBtnH + GAP * 2;
  }

  if (!d.isNew) {
    var delH = Math.max(uiPx(env, 44), FONT.small + GAP * 2);
    var delY = Math.max(y, viewH - delH - uiFooterBottomPad(env));
    if (delY + delH <= viewH) {
      var delLbl = s.confirmDelete ? 'Tap again to delete ' + d.name : 'Delete Tracker';
      drawButton(ctx, env, delLbl, PAD, delY, cw, delH, 'act_delete', {
        filled: !!s.confirmDelete,
        size: FONT.small,
        compact: true
      });
    }
  }
}

// ---- Input Handlers ----

function handleListInput(env, s, nowMs) {
  if (handleBack(env)) return true;

  var inp = env.input || {};
  var hit = inp.hit;
  var key = inp.key;
  var sw = inp.swipe;

  if (hit === 'act_sync' || key === 's' || key === 'r') {
    syncConnectedProviders(env, s, nowMs, { force: true, userInitiated: true });
    return true;
  }
  if (hit === 'act_discover' || key === '+' || key === 'd' || key === 'n') {
    s.statusMsg = '';
    s.discoverPage = 0;
    getDetection(env, s, true);
    s.view = 'discover';
    return true;
  }

  if (typeof hit === 'string' && hit.indexOf('sort_') === 0) {
    var si = parseInt(hit.slice(5), 10);
    if (si >= 0 && si < SORT_MODES.length) {
      s.sortMode = SORT_MODES[si].id;
      s.page = 0;
      s.statusMsg = '';
      return true;
    }
  }

  if (typeof hit === 'string' && hit.indexOf('open:') === 0) {
    var pid = hit.slice(5);
    if (findProvider(s, pid)) {
      s.selectedId = pid;
      s.view = 'detail';
      s.logInput = '';
      s.focus = null;
      s.confirmReset = false;
      s.confirmHide = false;
      s.statusMsg = '';
      return true;
    }
  }

  var sorted = sortedProviders(s, nowMs);
  var pg = listPagination(env, sorted.length, sorted.length > 0, !!(isSyncing() || s.statusMsg));
  if (pg.totalPages > 1) {
    var cur = clamp(s.page || 0, 0, pg.totalPages - 1);
    var next = cur;
    if (hit === '_page_prev' || key === 'ArrowLeft' || (sw && sw.active && sw.dir === 'right')) {
      next = Math.max(0, cur - 1);
    } else if (hit === '_page_next' || key === 'ArrowRight' || (sw && sw.active && sw.dir === 'left')) {
      next = Math.min(pg.totalPages - 1, cur + 1);
    }
    if (next !== cur) {
      s.page = next;
      return true;
    }
  }

  if (key && key.length === 1 && key >= '1' && key <= '9') {
    var idx = (s.page || 0) * pg.perPage + (parseInt(key, 10) - 1);
    if (sorted[idx]) {
      s.selectedId = sorted[idx].id;
      s.view = 'detail';
      s.logInput = '';
      s.focus = null;
      s.confirmReset = false;
      s.confirmHide = false;
      s.statusMsg = '';
      return true;
    }
  }

  return false;
}

function handleDetailInput(env, s, nowMs) {
  var inp = env.input || {};
  var hit = inp.hit;
  var key = inp.key;
  var isBack = (key === 'Escape' || key === 'Back' || hit === 'back_btn' || hit === '_nav_back');

  if (s.focus && softKeyboardHost(env) && isBack) {
    s.focus = null;
    if (env.hideKeyboard) env.hideKeyboard();
    return claimed(true);
  }

  if (isBack) {
    s.view = 'list';
    s.focus = null;
    s.confirmReset = false;
    s.confirmHide = false;
    s.statusMsg = '';
    if (env.hideKeyboard) env.hideKeyboard();
    return claimed(true);
  }

  var p = findProvider(s, s.selectedId);
  if (!p) { s.view = 'list'; return true; }

  // Auto-synced detail actions
  if (p.auto) {
    if (hit === 'act_sync_one' || key === 'r' || key === 's') {
      s.confirmHide = false;
      syncConnectedProviders(env, s, nowMs, { force: true, userInitiated: true });
      return true;
    }
    if (hit === 'act_open_connect') {
      s.confirmHide = false;
      openConnectView(s, p.serviceId);
      return true;
    }
    if (hit === 'act_hide_bucket') {
      if (!s.confirmHide) {
        s.confirmHide = true;
        return true;
      }
      var cat = P.catalogById(p.serviceId);
      if (cat && cat.kind === 'apikey') {
        delete _apiKeys[p.serviceId];
        replaceServiceAutoItems(s, p.serviceId, []);
        s.statusMsg = 'Disconnected ' + cat.shortName;
      } else {
        s.hiddenBuckets[p.id] = true;
        s.statusMsg = 'Hidden ' + p.name + ' (re-enable in Discover)';
      }
      s.confirmHide = false;
      s.selectedId = null;
      s.view = 'list';
      getDetection(env, s, true);
      return true;
    }
    return false;
  }

  // Manual detail actions
  if (hit === 'act_edit') {
    s.statusMsg = '';
    if (env.hideKeyboard) env.hideKeyboard();
    openEditDraft(s, p, nowMs, null, 'detail');
    return true;
  }

  if (typeof hit === 'string' && hit.indexOf('lmode_') === 0) {
    var mi = parseInt(hit.slice(6), 10);
    if (mi >= 0 && mi < LOG_MODES.length) {
      s.logMode = LOG_MODES[mi].id;
      s.logInput = '';
      s.confirmReset = false;
      return true;
    }
  }

  if (hit === 'q_p5' || hit === 'q_p10' || hit === 'q_p25') {
    var frac = hit === 'q_p5' ? 0.05 : (hit === 'q_p10' ? 0.10 : 0.25);
    var amt = (p.limit || 100) * frac;
    if (p.unit === 'tokens' || p.unit === 'msgs' || p.unit === 'pct') amt = Math.max(1, Math.round(amt));
    else amt = Math.round(amt * 100) / 100;
    applyUsageEntry(p, 'add', amt, nowMs);
    s.confirmReset = false;
    s.statusMsg = '+' + formatAmount(amt, p.unit) + ' logged';
    return true;
  }
  if (hit === 'q_undo') {
    s.confirmReset = false;
    if (undoLastLog(p)) s.statusMsg = 'Undid last entry';
    else s.statusMsg = 'Nothing to undo';
    return true;
  }
  if (hit === 'q_s25' || hit === 'q_s50' || hit === 'q_s75' || hit === 'q_s100') {
    var sp = parseInt(hit.slice(3), 10);
    applyUsageEntry(p, 'pct', sp, nowMs);
    s.confirmReset = false;
    s.statusMsg = 'Set to ' + sp + '%';
    return true;
  }

  if (hit === 'act_reset_cycle') {
    if (!s.confirmReset) { s.confirmReset = true; return true; }
    manualResetCycle(p, nowMs);
    s.confirmReset = false;
    s.statusMsg = 'Cycle reset to 0';
    return true;
  }

  var field = fieldInput(env, s, 'logInput', {
    id: 'log_input',
    focusKey: 'focus',
    keyboard: 'text'
  });

  if (field.submitted || hit === 'log_apply') {
    s.confirmReset = false;
    if (applyUsageEntry(p, s.logMode || 'add', s.logInput, nowMs)) {
      s.logInput = '';
      s.focus = null;
      if (env.hideKeyboard) env.hideKeyboard();
      s.statusMsg = 'Updated ' + p.name;
    } else {
      s.statusMsg = 'Enter a number (e.g. 250k, 1.5m, 45)';
    }
    return true;
  }

  if (field.changed || field.repaint) { s.confirmReset = false; return true; }

  if (!s.focus && key === 'e') { openEditDraft(s, p, nowMs, null, 'detail'); return true; }
  if (!s.focus && key === 'u') {
    if (undoLastLog(p)) { s.statusMsg = 'Undid last entry'; return true; }
  }

  return false;
}

function handleDiscoverInput(env, s, nowMs) {
  var inp = env.input || {};
  var hit = inp.hit;
  var key = inp.key;
  var sw = inp.swipe;
  var isBack = (key === 'Escape' || key === 'Back' || hit === 'back_btn' || hit === '_nav_back');

  if (isBack) {
    s.view = 'list';
    s.statusMsg = '';
    return claimed(true);
  }

  if (hit === 'act_rescan' || key === 'r') {
    syncConnectedProviders(env, s, nowMs, { force: true, userInitiated: false });
    var built0 = buildDiscoverRows(env, s);
    s.statusMsg = 'Rescanned: ' + built0.connectedCount + ' connected';
    return true;
  }

  if (typeof hit === 'string' && hit.indexOf('disc:') === 0) {
    var cid = hit.slice(5);
    if (cid === '_custom') {
      s.statusMsg = '';
      openEditDraft(s, null, nowMs, null, 'discover');
      return true;
    }
    var cat = P.catalogById(cid);
    if (cat) {
      openConnectView(s, cat.id);
      return true;
    }
  }

  var built = buildDiscoverRows(env, s);
  var pg = discoverPagination(env, built.rows.length, true);
  if (pg.totalPages > 1) {
    var cur = clamp(s.discoverPage || 0, 0, pg.totalPages - 1);
    var next = cur;
    if (hit === '_page_prev' || key === 'ArrowLeft' || (sw && sw.active && sw.dir === 'right')) {
      next = Math.max(0, cur - 1);
    } else if (hit === '_page_next' || key === 'ArrowRight' || (sw && sw.active && sw.dir === 'left')) {
      next = Math.min(pg.totalPages - 1, cur + 1);
    }
    if (next !== cur) {
      s.discoverPage = next;
      return true;
    }
  }

  return false;
}

function submitApiKeyConnect(env, s, cat, nowMs) {
  var key = String(_keyField.apiKeyInput || '').trim();
  if (!key) {
    s.statusMsg = 'Enter an API key first';
    return;
  }
  _connectBusy = true;
  s.statusMsg = 'Connecting to ' + cat.shortName + '...';
  var done = function(res) {
    _connectBusy = false;
    if (res && res.ok && res.item) {
      _apiKeys[cat.id] = key;
      delete s.hiddenServices[cat.id];
      delete s.hiddenBuckets[res.item.id];
      replaceServiceAutoItems(s, cat.id, [res.item]);
      s.lastSyncMs = nowTimeMs(env);
      getDetection(env, s, true);
      s.selectedId = res.item.id;
      s.focus = null;
      s.statusMsg = 'Connected ' + cat.shortName;
      s.view = 'detail';
    } else {
      s.statusMsg = (res && res.error) ? res.error : ('Failed to connect ' + cat.shortName);
    }
  };
  if (cat.id === 'openrouter') P.fetchOpenRouterUsage(env, key, nowMs, done);
  else if (cat.id === 'deepseek') P.fetchDeepSeekUsage(env, key, nowMs, done);
  else _connectBusy = false;
}

function handleConnectInput(env, s, nowMs) {
  var cat = P.catalogById(s.connectId);
  if (!cat) { s.view = 'discover'; return true; }

  var inp = env.input || {};
  var hit = inp.hit;
  var key = inp.key;
  var isBack = (key === 'Escape' || key === 'Back' || hit === 'back_btn' || hit === '_nav_back');

  if (s.focus && softKeyboardHost(env) && isBack) {
    s.focus = null;
    if (env.hideKeyboard) env.hideKeyboard();
    return claimed(true);
  }

  if (isBack) {
    s.view = 'discover';
    s.focus = null;
    s.confirmDisconnect = false;
    s.statusMsg = '';
    if (env.hideKeyboard) env.hideKeyboard();
    return claimed(true);
  }

  if (hit === 'act_connect_sync') {
    delete s.hiddenServices[cat.id];
    syncConnectedProviders(env, s, nowMs, { force: true, userInitiated: true });
    s.view = 'list';
    return true;
  }

  if (hit === 'act_unhide_service') {
    delete s.hiddenServices[cat.id];
    var list = s.providers || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i].serviceId === cat.id) delete s.hiddenBuckets[list[i].id];
    }
    syncConnectedProviders(env, s, nowMs, { force: false, userInitiated: false });
    s.statusMsg = 'Showing ' + cat.shortName + ' in Tokens';
    s.view = 'list';
    return true;
  }

  if (hit === 'act_hide_service') {
    s.hiddenServices[cat.id] = true;
    s.statusMsg = 'Hidden ' + cat.shortName;
    s.view = 'discover';
    return true;
  }

  if (hit === 'act_enable_gemini_cli') {
    s.enabledServices.gemini_cli = true;
    delete s.hiddenServices.gemini_cli;
    syncConnectedProviders(env, s, nowMs, { force: true, userInitiated: false });
    s.statusMsg = 'Enabled Gemini CLI log tracking';
    s.view = 'list';
    return true;
  }

  if (hit === 'act_terminal_signin' && cat.connectCmd) {
    if (!P.launchTerminalConnect(env, cat.connectCmd)) {
      s.statusMsg = 'Terminal unavailable on this host';
    }
    return true;
  }

  if (hit === 'act_recheck_one') {
    var d = getDetection(env, s, true)[cat.id] || {};
    if (d.connected) {
      delete s.hiddenServices[cat.id];
      syncConnectedProviders(env, s, nowMs, { force: true, userInitiated: false });
      s.statusMsg = 'Detected ' + cat.shortName + '!';
      s.view = 'list';
    } else {
      s.statusMsg = 'Still not signed in — finish sign-in in Terminal first';
    }
    return true;
  }

  if (hit === 'act_manual_preset') {
    s.statusMsg = '';
    openEditDraft(s, null, nowMs, cat.preset, 'connect');
    return true;
  }

  if (cat.kind === 'apikey') {
    if (hit === 'act_disconnect_service') {
      if (!s.confirmDisconnect) { s.confirmDisconnect = true; return true; }
      delete _apiKeys[cat.id];
      replaceServiceAutoItems(s, cat.id, []);
      _keyField.apiKeyInput = '';
      s.confirmDisconnect = false;
      getDetection(env, s, true);
      s.statusMsg = 'Disconnected ' + cat.shortName;
      s.view = 'discover';
      return true;
    }

    _keyField.focus = s.focus;
    var fk = fieldInput(env, _keyField, 'apiKeyInput', {
      id: 'api_key_input',
      focusKey: 'focus',
      keyboard: 'text'
    });
    s.focus = _keyField.focus;
    if (fk.submitted || hit === 'act_connect_apikey') {
      s.focus = null;
      s.confirmDisconnect = false;
      if (env.hideKeyboard) env.hideKeyboard();
      submitApiKeyConnect(env, s, cat, nowMs);
      return true;
    }
    if (fk.changed || fk.repaint) { s.confirmDisconnect = false; return true; }
  }

  return false;
}

function handleEditInput(env, s, nowMs) {
  var d = s.editDraft;
  if (!d) { s.view = 'list'; return true; }

  var inp = env.input || {};
  var hit = inp.hit;
  var key = inp.key;
  var isBack = (key === 'Escape' || key === 'Back' || hit === 'back_btn' || hit === '_nav_back');

  if (d.focus && softKeyboardHost(env) && isBack) {
    d.focus = null;
    if (env.hideKeyboard) env.hideKeyboard();
    return claimed(true);
  }

  if (isBack) {
    var ret = d.returnView || ((!d.isNew && findProvider(s, d.id)) ? 'detail' : 'list');
    s.editDraft = null;
    s.focus = null;
    s.confirmDelete = false;
    s.statusMsg = '';
    s.view = ret;
    if (env.hideKeyboard) env.hideKeyboard();
    return claimed(true);
  }

  if (hit === 'act_save') {
    if (env.hideKeyboard) env.hideKeyboard();
    saveEditDraft(s, nowMs);
    return true;
  }

  if (typeof hit === 'string' && hit.indexOf('eunit_') === 0) {
    var ui = parseInt(hit.slice(6), 10);
    if (ui >= 0 && ui < UNITS.length) {
      d.unit = UNITS[ui].id;
      if (d.unit === 'pct') d.limitText = '100';
      else if (d.unit === 'usd' && parseAmount(d.limitText) > 10000) d.limitText = '20';
      else if (d.unit === 'msgs' && parseAmount(d.limitText) > 100000) d.limitText = '300';
      else if (d.unit === 'tokens' && parseAmount(d.limitText) < 1000) d.limitText = '5M';
      return true;
    }
  }

  if (typeof hit === 'string' && hit.indexOf('ecyc_') === 0) {
    var ci = parseInt(hit.slice(5), 10);
    if (ci >= 0 && ci < CYCLES.length) {
      d.cycle = CYCLES[ci].id;
      var cb = initialCycleBounds(d.cycle, nowMs);
      d.leftMs = Math.max(HOUR_MS, cb.end - nowMs);
      return true;
    }
  }

  if (hit === 'ereset_minus' || hit === 'ereset_plus') {
    var cdef = cycleDef(d.cycle);
    var delta = (hit === 'ereset_plus' ? 1 : -1) * cdef.stepMs;
    d.leftMs = clamp((d.leftMs || cdef.ms) + delta, HOUR_MS, cdef.ms);
    return true;
  }

  if (hit === 'act_delete' && !d.isNew) {
    if (!s.confirmDelete) { s.confirmDelete = true; return true; }
    var kept = [];
    for (var i = 0; i < s.providers.length; i++) {
      if (s.providers[i].id !== d.id) kept.push(s.providers[i]);
    }
    s.providers = kept;
    s.editDraft = null;
    s.selectedId = null;
    s.confirmDelete = false;
    s.focus = null;
    s.view = 'list';
    s.statusMsg = 'Deleted ' + d.name;
    if (env.hideKeyboard) env.hideKeyboard();
    return true;
  }

  var f1 = fieldInput(env, d, 'name', {
    id: 'edit_name',
    focusKey: 'focus',
    keyboard: 'text'
  });
  if (f1.submitted) {
    if (d.unit !== 'pct') {
      d.focus = 'edit_limit';
    } else {
      d.focus = null;
      if (env.hideKeyboard) env.hideKeyboard();
      saveEditDraft(s, nowMs);
    }
    return true;
  }
  if (f1.changed) { s.confirmDelete = false; return true; }

  if (d.unit !== 'pct') {
    var f2 = fieldInput(env, d, 'limitText', {
      id: 'edit_limit',
      focusKey: 'focus',
      keyboard: 'text'
    });
    if (f2.submitted) {
      d.focus = null;
      if (env.hideKeyboard) env.hideKeyboard();
      saveEditDraft(s, nowMs);
      return true;
    }
    if (f2.changed) { s.confirmDelete = false; return true; }
    if (f2.repaint) return true;
  }

  return !!f1.repaint;
}

module.exports = {
  name: 'app.tokens',
  params: {},

  init(env) {
    var nowMs = nowTimeMs(env);
    var hadExistingState = !!(env.state && typeof env.state === 'object');
    var priorSchema = hadExistingState ? (env.state.schemaVersion || 0) : 2;
    initState(env, {
      schemaVersion: 0,
      view: 'list',
      selectedId: null,
      connectId: null,
      sortMode: 'waste',
      page: 0,
      discoverPage: 0,
      logMode: 'add',
      logInput: '',
      focus: null,
      statusMsg: '',
      editDraft: null,
      confirmDelete: false,
      confirmReset: false,
      confirmHide: false,
      confirmDisconnect: false,
      lastSyncMs: 0,
      hiddenServices: {},
      hiddenBuckets: {},
      enabledServices: {},
      providers: []
    });
    var s = env.state;
    s.schemaVersion = priorSchema;
    migrateStateV2(s);
    // Reset transient UI state on open.
    s.focus = null;
    if (s.editDraft) s.editDraft.focus = null;
    s.confirmDelete = false;
    s.confirmReset = false;
    s.confirmHide = false;
    s.confirmDisconnect = false;
    _agySync.busy = false;
    _agySync.reqId = null;
    _connectBusy = false;

    rolloverProviders(s, nowMs);
    syncConnectedProviders(env, s, nowMs, { force: false, userInitiated: false });
  },

  onInput(events, env) {
    return eachInputEvent(env, events, function(env) {
      var s = env.state;
      var nowMs = nowTimeMs(env);
      if (!s.schemaVersion || s.schemaVersion < 2) {
        migrateStateV2(s);
        syncConnectedProviders(env, s, nowMs, { force: false, userInitiated: false });
      }
      pollAgyRefresh(env, s);
      rolloverProviders(s, nowMs);

      if (s.view === 'detail') return handleDetailInput(env, s, nowMs);
      if (s.view === 'discover') return handleDiscoverInput(env, s, nowMs);
      if (s.view === 'connect') return handleConnectInput(env, s, nowMs);
      if (s.view === 'edit') return handleEditInput(env, s, nowMs);
      return handleListInput(env, s, nowMs);
    });
  },

  render(ctx, env) {
    ctx.clear(THEME.bg);
    ctx.setColor(THEME.ink);
    var s = env.state;
    if (!s.schemaVersion || s.schemaVersion < 2) {
      var nowMs = nowTimeMs(env);
      migrateStateV2(s);
      syncConnectedProviders(env, s, nowMs, { force: false, userInitiated: false });
    }
    pollAgyRefresh(env, s);
    pollGrok(env, s);

    if (s.view === 'detail') renderDetail(ctx, env);
    else if (s.view === 'discover') renderDiscover(ctx, env);
    else if (s.view === 'connect') renderConnect(ctx, env);
    else if (s.view === 'edit') renderEdit(ctx, env);
    else renderList(ctx, env);
  },

  destroy(env) {
    _apiKeys = {};
    _keyField.apiKeyInput = '';
    _grokSync = null;
    _agySync.busy = false;
    _agySync.reqId = null;
    _connectBusy = false;
    if (env && env.hideKeyboard) env.hideKeyboard();
    if (env && env.cancelTimers) env.cancelTimers();
  }
};
