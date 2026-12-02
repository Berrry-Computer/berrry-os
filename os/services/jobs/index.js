// jobs -- the one background beat of Berrry OS.
//
// Spec: service.jobs (headless). The native runtime calls tick(env) whenever
// this service's timer fires, outside any render pass, so this runs while any
// app is on screen. It polls every registered job (docs/background-jobs.md),
// advances what needs advancing, and drives the Android keepalive service so
// the process survives the screen turning off while something is running.
//
// Ticks only while jobs exist: jobs.set emits 'jobs_changed', which (re)arms
// the timer; when the table empties the timer is cancelled again.

var jobs = require('./_jobs.js');
var android = require('./_android.js');

var TICK_MS = 1000;
var IDLE_MS = 5000;   // beat while no job exists: cheap, and needs no re-arm path
var AGENT_STALE_MS = 90 * 1000;   // terminal stopped refreshing -> agent gone
var KEEPALIVE_HEARTBEAT_MS = 30 * 1000;   // Java watchdog is 90s
var DOWNLOAD_POLL_MS = 2000;

var _player = null;
function player() {
  if (_player === null) {
    try { _player = require('./_player.js'); } catch (e) { _player = false; }
  }
  return _player || null;
}

// env.timer() binds to the widget the runtime is currently executing, so it
// must be called from init/tick (where that is this service), never from a
// __bus callback (where it is whoever emitted the event). The timer therefore
// never stops: it just slows to IDLE_MS when the table is empty.
function setBeat(env, ms) {
  if (env.cache('_beat') !== ms) {
    env.cache('_beat', ms);
    env.timer(ms);
  }
}

// ---- per-kind polling ------------------------------------------------------

function pollMedia(env, job) {
  var p = player();
  if (!p || !p.poll) return;
  p.poll(env);   // refreshes position, auto-advances, updates the media job
}

function pollDownloads(env, job, now) {
  if (!hasJni(env)) return;
  var last = env.cache('_dlPoll:' + job.id) || 0;
  if (now - last < DOWNLOAD_POLL_MS) return;
  env.cache('_dlPoll:' + job.id, now);
  var items = (job.meta && job.meta.downloads) || [];
  if (!items.length) return;
  var pending = 0, done = 0, failed = 0, bytes = 0, total = 0;
  var results = new Array(items.length);
  for (var i = 0; i < items.length; i++) {
    if (items[i].done) { done++; continue; }
    if (items[i].failed) { failed++; continue; }
    pending++;
    (function(idx) {
      android.downloadQuery(env, items[idx].dmId, function(st) {
        results[idx] = st;
        if (--pending === 0) finish();
      });
    })(i);
  }
  if (pending === 0) { finish(); return; }

  function finish() {
    var cur = jobs.get(env, job.id);
    if (!cur || !cur.meta || !cur.meta.downloads) return;   // cancelled meanwhile
    var list = cur.meta.downloads;
    var nDone = 0, nFailed = 0, running = 0, sumB = 0, sumT = 0;
    for (var i = 0; i < list.length; i++) {
      var st = results[i];
      if (st) {
        if (st.status === 'done') list[i].done = true;
        else if (st.status === 'failed' || st.status === 'gone') list[i].failed = true;
        else { sumB += st.bytes || 0; sumT += st.total || 0; running++; }
      }
      if (list[i].done) nDone++;
      if (list[i].failed) nFailed++;
    }
    var n = list.length;
    var fields = { meta: cur.meta, progress: n ? nDone / n : null, detail: nDone + '/' + n };
    // Count in-flight bytes too, so a single big file still visibly moves.
    if (n && sumT > 0) fields.progress = Math.min(1, (nDone + sumB / sumT) / n);
    if (nDone + nFailed >= n) {
      fields.state = nFailed ? 'failed' : 'done';
      fields.wake = false;
      fields.detail = nFailed ? (nDone + '/' + n + ', ' + nFailed + ' failed') : 'Downloaded';
    }
    jobs.set(env, job.id, fields);
    if (typeof __bus !== 'undefined' && __bus && __bus.emit) {
      try { __bus.emit('download_progress', { id: job.id }); } catch (e) {}
    }
  }
}

// The terminal refreshes agent jobs from its render, which stops when the
// window goes away (screen off, another app on top). Dropping the job then
// stopped the keepalive, the process fell to cached, and ActivityManager
// killed it for the agent's CPU use ("excessive cpu ... caused by child
// process"). So staleness only counts once the agent's PTY is gone too.
function pollAgent(env, job, now) {
  if (now - (job.updatedAt || 0) > AGENT_STALE_MS) {
    var tab = job.meta && job.meta.tab;
    if (tab != null && env.termAlive && env.termAlive(tab)) return;
    env.log('jobs: agent ' + job.id + ' stale, dropping');
    jobs.remove(env, job.id);
  }
}

function pollTimer(env, job, now) {
  var endsAt = job.meta && job.meta.endsAt;
  if (!endsAt) return;
  var left = Math.max(0, Math.ceil((endsAt - now) / 1000));
  if (left > 0) {
    if (jobs.isActive(job)) jobs.set(env, job.id, { detail: formatSec(left), progress: null });
    return;
  }
  if (job.state !== 'done') {
    android.vibratePattern(env, [0, 400, 200, 400, 200, 400]);
    jobs.set(env, job.id, { state: 'done', label: 'Timer finished', detail: '', wake: false });
  }
}

// ---- keepalive ---------------------------------------------------------------

// Android: the JNI foreground service (lib/_android.js). Other hosts expose
// env.keepalive(foreground, wake, status) when they can keep anything running
// (Kindle: powerd's screensaver off; iPad: see capabilities.bg*).
function syncKeepalive(env, now) {
  var host = typeof env.keepalive === 'function';
  if (!host && !android.activityHooks(env)) return;
  var act = jobs.active(env);
  var foreground = false, wake = false;
  for (var i = 0; i < act.length; i++) {
    var j = act[i];
    if (j.kind === 'media' || j.kind === 'download' || j.kind === 'agent') foreground = true;
    if (j.wake) wake = true;
  }
  var key = foreground ? (wake ? 'wake' : 'fg') : 'off';
  var lastKey = env.cache('_kaKey');
  var lastAt = env.cache('_kaAt') || 0;
  var status = jobs.statusLine(env);
  var changed = key !== lastKey || (foreground && status !== env.cache('_kaStatus'));
  if (!changed && (key === 'off' || now - lastAt < KEEPALIVE_HEARTBEAT_MS)) return;

  if (host) {
    if (foreground || (lastKey && lastKey !== 'off')) env.keepalive(foreground, wake, status || 'Berrry OS');
  } else if (foreground) {
    android.keepaliveSync(env, wake, status || 'Berrry OS');
  } else if (lastKey && lastKey !== 'off') {
    android.keepaliveStop(env);
  }
  env.cache('_kaKey', key);
  env.cache('_kaAt', now);
  env.cache('_kaStatus', status);
}

// ---- service -------------------------------------------------------------------

module.exports = {
  name: 'service.jobs',

  init: function(env) {
    if (!env.cacheShared) return;
    env.cache('_beat', null);
    setBeat(env, jobs.list(env).length ? TICK_MS : IDLE_MS);
  },

  // Returns true when the jobs table changed, so the runtime repaints the
  // screen (home strip, app.jobs, a NOW PLAYING row) only on real progress.
  tick: function(env) {
    var all = jobs.list(env);
    var now = Date.now();
    var rev0 = jobs.rev(env);
    if (!all.length) {
      syncKeepalive(env, now);
      setBeat(env, IDLE_MS);
      return false;
    }
    setBeat(env, TICK_MS);
    for (var i = 0; i < all.length; i++) {
      var j = all[i];
      try {
        if (j.kind === 'media') pollMedia(env, j);
        else if (j.kind === 'download') pollDownloads(env, j, now);
        else if (j.kind === 'agent') pollAgent(env, j, now);
        else if (j.kind === 'timer') pollTimer(env, j, now);
      } catch (e) {
        env.log('jobs: ' + j.kind + ' ' + j.id + ' poll error: ' + e);
      }
    }
    syncKeepalive(env, now);
    return jobs.rev(env) !== rev0;
  },

  // Navigable for debugging: the real UI is app.jobs@full.
  render: function(ctx, env) {
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    var y = drawHeader(ctx, env, 'Jobs service');
    ctx.setFont(FONT.body);
    var all = jobs.list(env);
    y += GAP;
    ctx.fillText(all.length ? all.length + ' job(s), beat=' + env.cache('_beat') + 'ms' : 'idle', PAD, y);
    y += FONT.body + GAP;
    ctx.setFont(FONT.small);
    for (var i = 0; i < all.length; i++) {
      var j = all[i];
      ctx.fillText(truncateText(ctx, jobs.icon(j.kind) + ' ' + j.id + ' ' + j.state + ' ' + (j.detail || ''), env.w - PAD * 2), PAD, y);
      y += FONT.small + GAP;
    }
  },

  onInput: function(events, env) {
    return eachInputEvent(env, events, function(env) { return handleBack(env); });
  },

  destroy: function(env) { env.cancelTimers(); }
};
