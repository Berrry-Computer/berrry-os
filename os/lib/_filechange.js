// _filechange.js -- change events for files in vibe/data (docs/office.md,
// "Change events"; deck ui/sheetdb). Writers announce, caches listen:
//
//   changed(path, by)       after writing a file: emits __bus 'file_changed'
//                           { path, by, ts }. `by` names the writer
//                           ('sheetdb', 'office', 'app.sheet', ...)
//   watch(path, fn)         fn(event) when that path changes (any writer in
//                           this JS context); returns an unwatch function
//   stale(path) / clear(path)  a cache's "reload me" flag, set by any event
//
// Events reach every listener in this context synchronously. A write made
// through the vibe-data bridge already wakes the screen (the host requests a
// render with the query), so the change shows on the next frame. A file
// changed behind the app's back (an agent's own file tools, a sync) has no
// event until the fs layer watches files; until then apps keep their
// mtime check in render as the fallback.

var STALE = {};

function norm(p) { return String(p || '').replace(/^\/sdcard\/berry-os\/vibe\/data\//, '').replace(/^\.\//, ''); }

function changed(path, by) {
  var p = norm(path);
  STALE[p] = (STALE[p] || 0) + 1;
  if (typeof __bus !== 'undefined' && __bus && __bus.emit) {
    try { __bus.emit('file_changed', { path: p, by: by || null, ts: Date.now() }); } catch (e) {}
  }
}

function watch(path, fn) {
  var p = norm(path);
  var h = function (ev) { if (ev && norm(ev.path) === p) fn(ev); };
  if (typeof __bus !== 'undefined' && __bus && __bus.on) __bus.on('file_changed', h);
  return function () { if (typeof __bus !== 'undefined' && __bus.off) __bus.off('file_changed', h); };
}

function stale(path) { return STALE[norm(path)] || 0; }

module.exports = { changed: changed, watch: watch, stale: stale, norm: norm };
