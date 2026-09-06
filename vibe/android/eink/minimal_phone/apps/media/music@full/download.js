// download.js -- offline copies of the public-domain catalogue for app.music.
//
// Tracks are fetched through the system DownloadManager (lib/_android.js
// downloadStart) into VIBE_DATA/music/pd/<album.id>/NN <name>.mp3 and tracked
// as one 'download' job per album (id 'dl:<album.id>') in lib/_jobs.js;
// service.jobs polls the job and marks entries done/failed
// (docs/background-jobs.md). This module only enqueues, cancels, and answers
// "is this track local?" -- the music app never touches DownloadManager.
//
//   var download = require('./download.js');
//   download.localPathFor(album, i)          -> '/sdcard/.../01 Aria.mp3'
//   download.albumStatus(env, album)         -> { downloaded, total, job }
//   download.startAlbumDownload(env, album, cb(job|null))
//   download.cancelAlbumDownload(env, album)
//   download.resolvePath(env, album, i)      -> local path if present, else url

var android = require('./_android.js');
var jobs = require('./_jobs.js');

var OWNER = 'app.music@full()';

function jobId(album) { return 'dl:' + album.id; }

function _pad2(n) { return (n < 10 ? '0' : '') + n; }

// Strip what a filename cannot hold; collapse runs of whitespace.
function safeName(name) {
  return String(name || '')
    .replace(/[\/\\:]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^\s+|\s+$/g, '');
}

function localPathFor(album, trackIndex) {
  var track = album.tracks[trackIndex];
  return VIBE_DATA + '/music/pd/' + album.id + '/' +
         _pad2(trackIndex + 1) + ' ' + safeName(track.name) + '.mp3';
}

// Dest paths the DownloadManager is still writing to. A partial file exists on
// disk from the first byte, so "exists" alone would call it downloaded (and
// resolvePath would hand MediaPlayer a truncated mp3).
function inFlight(env, album) {
  var job = jobs.get(env, jobId(album));
  var set = {};
  if (!job || !jobs.isActive(job) || !job.meta || !job.meta.downloads) return set;
  var list = job.meta.downloads;
  for (var i = 0; i < list.length; i++) {
    if (!list[i].done && !list[i].failed) set[list[i].dest] = true;
  }
  return set;
}

function isLocal(env, album, trackIndex, busy) {
  if (!env.fileExists) return false;
  var p = localPathFor(album, trackIndex);
  if (busy && busy[p]) return false;
  return !!env.fileExists(p);
}

function albumStatus(env, album) {
  var busy = inFlight(env, album);
  var n = 0;
  for (var i = 0; i < album.tracks.length; i++) if (isLocal(env, album, i, busy)) n++;
  return { downloaded: n, total: album.tracks.length, job: jobs.get(env, jobId(album)) };
}

// Enqueue every track that is not already local, one after another through
// the JNI callbacks, then publish the job. cb(job) once everything is
// enqueued; cb(existing job) when a download is already running;
// cb(null, reason) when nothing was started: reason is 'local' (every track
// is already on disk), 'nojni' (not Android), or 'permission' (the OS
// WRITE_EXTERNAL_STORAGE dialog was just raised -- DownloadManager refuses to
// write under /sdcard/berry-os without it; the user taps Download again once
// it is granted).
function startAlbumDownload(env, album, cb) {
  var id = jobId(album);
  var existing = jobs.get(env, id);
  if (existing && jobs.isActive(existing)) { if (cb) cb(existing); return; }
  if (typeof hasJni === 'function' ? !hasJni(env) : !env.jni) { if (cb) cb(null, 'nojni'); return; }

  var todo = [];
  for (var i = 0; i < album.tracks.length; i++) {
    if (!isLocal(env, album, i)) todo.push(i);
  }
  if (!todo.length) { if (cb) cb(null, 'local'); return; }

  android.hasStoragePermission(env, function(ok) {
    if (!ok) {
      android.requestStoragePermission(env, function() {});
      if (cb) cb(null, 'permission');
      return;
    }
    if (jobs.get(env, id)) { if (cb) cb(jobs.get(env, id)); return; }   // double tap
    enqueueAll(env, album, id, todo, cb);
  });
}

function enqueueAll(env, album, id, todo, cb) {
  var label = album.composer + ': ' + album.title;
  var downloads = [];

  // Publish before the first enqueue so the UI shows "Cancel 0/N" at once and
  // a cancel during enqueueing still finds the job (cancel removes it; the
  // enqueue chain checks for that and stops).
  jobs.set(env, id, {
    kind: 'download', label: label, detail: '0/' + todo.length, progress: 0,
    state: 'running', wake: true, owner: OWNER,
    meta: { downloads: downloads, albumId: album.id }
  });

  function next(k) {
    if (!jobs.get(env, id)) {           // cancelled while enqueueing
      for (var j = 0; j < downloads.length; j++) {
        if (downloads[j].dmId >= 0 && !downloads[j].done) android.downloadCancel(env, downloads[j].dmId);
      }
      return;
    }
    if (k >= todo.length) {
      var job = jobs.set(env, id, { meta: { downloads: downloads, albumId: album.id } });
      if (cb) cb(job);
      return;
    }
    var ti = todo[k];
    var dest = localPathFor(album, ti);
    var title = album.title + ' - ' + album.tracks[ti].name;
    android.downloadStart(env, album.tracks[ti].url, dest, title, function(dmId) {
      var entry = { dmId: dmId, dest: dest, done: false };
      if (dmId < 0) {
        entry.failed = true;              // enqueue refused: counted as failed
        if (env.log) env.log('music: download enqueue failed ' + dest);
      }
      downloads.push(entry);
      // Refresh meta as we go so service.jobs can already poll what is queued.
      jobs.set(env, id, { meta: { downloads: downloads, albumId: album.id },
                          detail: '0/' + todo.length });
      next(k + 1);
    });
  }
  next(0);
}

// Cancel what is still in flight (DownloadManager deletes the partial files)
// and drop the job. Finished files are left alone -- downloadCancel on a done
// entry would delete the downloaded mp3.
function cancelAlbumDownload(env, album) {
  var id = jobId(album);
  var job = jobs.get(env, id);
  if (job && job.meta && job.meta.downloads) {
    var list = job.meta.downloads;
    for (var i = 0; i < list.length; i++) {
      if (!list[i].done && list[i].dmId >= 0) android.downloadCancel(env, list[i].dmId);
    }
  }
  jobs.remove(env, id);
}

// Forget a finished (done/failed) job without touching any file.
function clearFinished(env, album) {
  var job = jobs.get(env, jobId(album));
  if (job && !jobs.isActive(job)) jobs.remove(env, jobId(album));
}

// The path the music app should hand MediaPlayer: the local file when it is
// fully downloaded, otherwise the archive.org URL.
function resolvePath(env, album, trackIndex) {
  if (isLocal(env, album, trackIndex, inFlight(env, album))) return localPathFor(album, trackIndex);
  return album.tracks[trackIndex].url;
}

module.exports = {
  jobId: jobId,
  safeName: safeName,
  localPathFor: localPathFor,
  isLocal: function(env, album, trackIndex) { return isLocal(env, album, trackIndex, inFlight(env, album)); },
  albumStatus: albumStatus,
  startAlbumDownload: startAlbumDownload,
  cancelAlbumDownload: cancelAlbumDownload,
  clearFinished: clearFinished,
  resolvePath: resolvePath
};
