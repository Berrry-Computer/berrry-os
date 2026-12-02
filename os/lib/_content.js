// _content.js — ContentResolver helpers with Promise API
//
// Backed by env.jni.content.{query,insert,update,delete}, which run the
// whole ContentResolver dance on one worker thread per call. The old
// JS-side callback pyramid is gone.
//
// Usage:
//   var content = require('./_content.js');
//
//   content.query(env, uri, columns, sel, args, sort)
//                                           -> Promise<rows>
//   content.insert(env, uri, values)        -> Promise<insertedUriString>
//   content.update(env, uri, values, sel, args) -> Promise<rowsAffected>
//   content.delete(env, uri, sel, args)         -> Promise<rowsAffected>
//
// uri:     'content://...' string OR
//          { cls: 'android/provider/...', field: 'CONTENT_URI' }
// values:  plain object — strings, numbers, booleans go in as strings;
//          null/undefined become putNull on the column.
// sel:     SQL WHERE clause string or null
// args:    string[] for ? bind params, or null
// sort:    ORDER BY clause string or null (query only)
// rows:    array of row arrays (one cell per column, string|null)

function bridge(env) {
  return env.jni && env.jni.content;
}

function unavailable(reject) {
  reject('env.jni.content unavailable (native bridge too old?)');
}

function query(env, uri, columns, selection, selArgs, sortOrder) {
  return new Promise(function(resolve, reject) {
    var c = bridge(env);
    if (!c || !c.query) { unavailable(reject); return; }
    c.query(uri, columns, selection || null, selArgs || null,
            sortOrder || null, function(err, rows) {
      if (err) reject(err);
      else resolve(rows || []);
    });
  });
}

function insert(env, uri, values) {
  return new Promise(function(resolve, reject) {
    var c = bridge(env);
    if (!c || !c.insert) { unavailable(reject); return; }
    c.insert(uri, values || {}, function(err, insertedUri) {
      if (err) reject(err);
      else resolve(insertedUri || null);
    });
  });
}

function update(env, uri, values, selection, selArgs) {
  return new Promise(function(resolve, reject) {
    var c = bridge(env);
    if (!c || !c.update) { unavailable(reject); return; }
    c.update(uri, values || {}, selection || null, selArgs || null,
             function(err, n) {
      if (err) reject(err);
      else resolve(n | 0);
    });
  });
}

function del(env, uri, selection, selArgs) {
  return new Promise(function(resolve, reject) {
    var c = bridge(env);
    if (!c || !c['delete']) { unavailable(reject); return; }
    c['delete'](uri, selection || null, selArgs || null,
                function(err, n) {
      if (err) reject(err);
      else resolve(n | 0);
    });
  });
}

// observe(env, uri, onChange) -> handle (number) or -1
//   Live ContentObserver. onChange(uriString|null) fires whenever the provider
//   notifies a change under `uri`; the native pump sets needs_render, so the UI
//   refreshes with no polling. Returns -1 if the native bridge lacks observe
//   support (older .so / DEX without JsContentObserver) — callers should fall
//   back to polling on -1. Pass the handle to unobserve() on widget destroy,
//   else the observer leaks.
function observe(env, uri, onChange) {
  var c = bridge(env);
  if (!c || !c.observe) return -1;
  return c.observe(uri, function (method, args) {
    if (method === 'onChange') onChange(args && args[1]);
  });
}

// unobserve(env, handle) — unregister an observer returned by observe().
function unobserve(env, handle) {
  var c = bridge(env);
  if (!c || !c.unobserve || handle == null || handle < 0) return;
  c.unobserve(handle);
}

function queryAsObjects(env, uri, columns, selection, selArgs, sortOrder) {
  return query(env, uri, columns, selection, selArgs, sortOrder)
    .then(function(rows) {
      return rows.map(function(vals) {
        var obj = {};
        for (var i = 0; i < columns.length; i++) obj[columns[i]] = vals[i];
        return obj;
      });
    });
}

module.exports = {
  query: query,
  queryAsObjects: queryAsObjects,
  insert: insert,
  update: update,
  delete: del,
  observe: observe,
  unobserve: unobserve
};
