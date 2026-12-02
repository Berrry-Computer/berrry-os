// updater — poll a release manifest, prompt the user to install newer APKs.
//
// Spec: service.updater (headless; nav-renderable for manual checks).
//
// Flow:
//   1. Read manifestUrl from data/services/updater.json (no hardcoded URL).
//   2. On init + on render-tick + on data/providers/updater check event:
//      env.http(manifestUrl, parse, compare versionCode).
//   3. If manifest.versionCode > state.lastSeenVersionCode, write
//      VIBE_ROOT + '/update-pending.json' with { versionCode, versionName,
//      url, sha256 }. A native hook in hosts/android/jni/host_android.c (TODO, not
//      built yet: today the updater only detects) reads this file, uses
//      Android's DownloadManager to fetch the APK to /sdcard/Download/,
//      verifies SHA-256, then fires Intent ACTION_VIEW with mime
//      application/vnd.android.package-archive + FLAG_GRANT_READ_URI_PERMISSION.
//      User taps "Update" once per release on stock Android.
//      Until that hook exists, Settings > Software update shows the pending
//      build and opens its APK URL in the browser for a manual install.
//
// Why a marker file and not a direct fetch in JS: env.http body is exposed
// as a string (engine/ http hook, Android side in hosts/android/jni/host_android.c) —
// fine for the manifest JSON, would corrupt a binary APK. DownloadManager
// also handles progress, retry, and wifi-only policy. See docs/releases.md.

// env.fs paths: relative resolves under VIBE_DATA, absolute is used as-is.
// scripts/release.sh ships this as vibe/data/services/updater.json.
var CONFIG_PATH = 'services/updater.json';
var MARKER_PATH = VIBE_ROOT + '/update-pending.json';

function loadConfig(env) {
  var raw = env.fs.read(CONFIG_PATH);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { env.log('updater: bad config: ' + e); return null; }
}

function check(env) {
  var cfg = loadConfig(env);
  if (!cfg || !cfg.manifestUrl) {
    env.state.lastError = 'no manifestUrl configured (write ' + VIBE_DATA + '/' + CONFIG_PATH + ')';
    return;
  }
  env.log('updater: fetching ' + cfg.manifestUrl);
  env.state.lastError = null;
  env.state.lastCheckTs = Date.now();
  env.http(cfg.manifestUrl, function(r) {
    if (r.error || r.status < 200 || r.status >= 300) {
      env.state.lastError = 'fetch failed: status ' + r.status + ' ' + (r.error || '');
      env.log('updater: ' + env.state.lastError);
      return;
    }
    var m = r.json;
    if (!m || typeof m.versionCode !== 'number') {
      env.state.lastError = 'manifest missing versionCode';
      return;
    }
    // Compare against the build actually installed when the host reports one
    // (release APKs carry the commit count; dev builds report 1 or nothing).
    var ver = env.system && env.system.version;
    var installed = ver && ver.code > 1 ? ver.code : 0;
    var seen = installed || env.state.lastSeenVersionCode || 0;
    if (installed) env.state.lastSeenVersionCode = installed;
    if (seen === 0) {
      // First run on this device: trust manifest as current, don't pop install.
      env.state.lastSeenVersionCode = m.versionCode;
      env.state.lastManifest = m;
      env.log('updater: baseline versionCode=' + m.versionCode);
      return;
    }
    env.state.lastManifest = m;
    if (m.versionCode > seen) {
      env.state.pending = m;
      env.fs.write(MARKER_PATH, JSON.stringify(m));
      env.log('updater: pending update ' + seen + ' -> ' + m.versionCode);
    } else {
      env.state.pending = null;
      env.log('updater: up to date (versionCode=' + seen + ')');
    }
  });
}

function acknowledgeInstalled(env) {
  // Called when the user has tapped through the install confirm. The JNI
  // hook that fires the install intent should also remove MARKER_PATH and
  // optionally emit 'updater_installed' on __bus once the new APK launches.
  var m = env.state.pending;
  if (!m) return;
  env.state.lastSeenVersionCode = m.versionCode;
  env.state.pending = null;
}

module.exports = {
  init: function(env) {
    initState(env, {
      lastSeenVersionCode: 0,
      lastCheckTs: 0,
      lastManifest: null,
      pending: null,
      lastError: null
    });
    if (typeof __bus !== 'undefined') {
      __bus.on('updater_check', function() { check(env); });
      __bus.on('updater_installed', function() { acknowledgeInstalled(env); });
    }
    check(env);
  },

  // When navigated to (debug or via a "Check for updates" button somewhere),
  // show status and let the user trigger a check or accept a pending update.
  render: function(ctx, env) {
    ctx.clear('#ffffff');
    var y = drawHeader(ctx, env, 'Updater');

    ctx.setColor('#000000');
    ctx.setFont(FONT.body);
    y += GAP;
    ctx.fillText('seen versionCode: ' + (env.state.lastSeenVersionCode || '-'), PAD, y); y += FONT.body + GAP;
    var lastTs = env.state.lastCheckTs ? new Date(env.state.lastCheckTs).toISOString() : 'never';
    ctx.fillText('last check: ' + lastTs, PAD, y); y += FONT.body + GAP;

    if (env.state.lastError) {
      ctx.setColor('#000000');
      ctx.fillText('error: ' + env.state.lastError, PAD, y); y += FONT.body + GAP;
    }

    if (env.state.pending) {
      var p = env.state.pending;
      y += GAP;
      ctx.setFont(FONT.title);
      ctx.fillText('Update available', PAD, y); y += FONT.title + GAP;
      ctx.setFont(FONT.body);
      ctx.fillText('versionCode ' + p.versionCode + (p.versionName ? ' (' + p.versionName + ')' : ''), PAD, y);
      y += FONT.body + GAP;
      drawButton(ctx, env, 'Install now', PAD, y, 220, 56, 'install_btn', { filled: true });
      y += 56 + GAP;
    } else {
      y += GAP;
      ctx.setFont(FONT.body);
      ctx.fillText('No update pending.', PAD, y); y += FONT.body + GAP;
    }

    drawButton(ctx, env, 'Check now', PAD, y, 220, 56, 'check_btn');
  },

  // Back is left to the runtime (an unclaimed Back pops the nav stack).
  onInput: function(events, env) {
    var repaint = false;
    for (var i = 0; i < events.length; i++) {
      var hit = events[i].hit;
      if (hit === 'install_btn' && env.state.pending) {
        // Re-write marker so the native hook picks it up if it had cleared.
        env.fs.write(MARKER_PATH, JSON.stringify(env.state.pending));
        repaint = true;
      } else if (hit === 'check_btn') {
        check(env);
        repaint = true;
      }
    }
    return repaint;
  }
};
