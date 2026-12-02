// dltest -- probe for the DownloadManager bridge (VibeNativeActivity
// downloadStart/downloadQuery/downloadCancel via lib/_android.js).
//
// Start enqueues one Chopin track from the music catalogue into
// VIBE_DATA/music/pd/test/01.mp3, registers a 'download' job (so service.jobs
// polls it too), and shows downloadQuery output on a 1s timer. Cancel removes
// the download, Delete unlinks the file. Navigate with:
//   am start -n com.vibe.os/.VibeNativeActivity --es navigate 'app.dltest@full()'

var android = require('./_android.js');
var jobs = require('./_jobs.js');
// Chopin Favourites track 1 from apps/media/music@full/catalog.js (a relative
// require across entity dirs does not resolve, so the URL is inlined).
var TRACK = { name: 'Nocturne Op. 9 No. 2',
  url: 'https://archive.org/download/musopen-chopin/Nocturne%20Op.%209%20no.%202%20in%20E%20flat%20major.mp3' };

var DEST = VIBE_DATA + '/music/pd/test/01.mp3';
var JOB = 'dl:test';

// Module state, not env.cache: env.cache is namespaced by the widget that is
// active at call time, and inside a JNI callback that is not this widget.
var _dmId = null, _last = null, _log = [];
function logLine(env, t) { _log.push(t); env.log('dltest: ' + t); }

function chopinTrack() { return TRACK; }

function start(env) {
  var t = chopinTrack();
  _last = null;
  android.hasStoragePermission(env, function(ok) {
    logLine(env, 'WRITE_EXTERNAL_STORAGE granted: ' + ok);
    if (!ok) { android.requestStoragePermission(env, function(err) { logLine(env, 'requested: ' + (err || 'ok')); }); return; }
    enqueue(env, t);
  });
}

function enqueue(env, t) {
  logLine(env, 'enqueue ' + t.name);
  android.downloadStart(env, t.url, DEST, 'dltest - ' + t.name, function(id) {
    _dmId = id;
    logLine(env, 'downloadStart -> ' + id);
    if (id >= 0) {
      jobs.set(env, JOB, { kind: 'download', label: 'dltest: ' + t.name, detail: '0/1', progress: 0,
                           state: 'running', wake: true, owner: 'app.dltest@full()',
                           meta: { downloads: [{ dmId: id, dest: DEST, done: false }] } });
    }
  });
}

function poll(env) {
  if (typeof _dmId !== 'number' || _dmId < 0) return;
  android.downloadQuery(env, _dmId, function(st) { _last = st; });
}

module.exports = {
  name: 'app.dltest',
  params: {},

  init(env) {
    env.timer(1000);
  },

  onInput(events, env) {
    return eachInputEvent(env, events, function(env) {
      if (handleBack(env)) return true;
      var hit = env.input.hit;
      if (hit === 'start') { start(env); return true; }
      if (hit === 'cancel') {
        if (typeof _dmId === 'number' && _dmId >= 0) android.downloadCancel(env, _dmId);
        logLine(env, 'cancelled ' + _dmId);
        _dmId = null; _last = null;
        jobs.remove(env, JOB);
        return true;
      }
      if (hit === 'delete') {
        var ok = env.fs.unlink ? env.fs.unlink(DEST) : false;
        logLine(env, 'unlink -> ' + ok);
        return true;
      }
      return false;
    });
  },

  render(ctx, env) {
    poll(env);
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    var y = drawHeader(ctx, env, 'Download test');
    y += GAP;
    var W = env.w;
    var bh = uiTouchSize(env, 48);
    var bw = Math.floor((W - PAD * 2 - GAP * 2) / 3);
    ctx.setFont(FONT.body);
    drawButton(ctx, env, 'Start', PAD, y, bw, bh, 'start', { filled: true });
    drawButton(ctx, env, 'Cancel', PAD + bw + GAP, y, bw, bh, 'cancel');
    drawButton(ctx, env, 'Delete', PAD + (bw + GAP) * 2, y, bw, bh, 'delete');
    y += bh + GAP * 2;

    ctx.setFont(FONT.small);
    var lines = [];
    lines.push('jni: ' + hasJni(env) + '  dest exists: ' + !!(env.fileExists && env.fileExists(DEST)));
    lines.push('dest: ' + DEST);
    lines.push('dmId: ' + (_dmId == null ? '-' : _dmId));
    var st = _last;
    if (st) {
      lines.push('query: ' + st.status + ' ' + st.bytes + '/' + st.total + ' reason=' + st.reason);
    } else {
      lines.push('query: -');
    }
    var job = jobs.get(env, JOB);
    lines.push('job: ' + (job ? job.state + ' ' + job.detail + ' p=' + (job.progress == null ? '-' : job.progress.toFixed(2)) : '-'));
    var stat = env.fs && env.fs.stat ? env.fs.stat(DEST) : null;
    lines.push('file size: ' + (stat ? stat.size : '-'));
    lines.push('');
    var log = _log;
    for (var i = Math.max(0, log.length - 12); i < log.length; i++) lines.push(log[i]);
    for (var k = 0; k < lines.length; k++) {
      ctx.fillText(truncateText(ctx, lines[k], W - PAD * 2), PAD, y);
      y += FONT.small + GAP;
    }
  },

  destroy(env) { env.cancelTimers(); }
};
