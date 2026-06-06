// _content.js — ContentResolver query helper with Promise API
//
// Backed by the native env.jni.content.query bridge (one worker dispatch
// per call; cursor iteration happens in C). The old JS-side callback
// pyramid is gone.
//
// Usage:
//   var content = require('./_content.js');
//   content.query(env, uri, columns, selection, args, sort)
//     .then(rows => ...);
//
// uri:        'content://sms' OR
//             { cls: 'android/provider/ContactsContract$...', field: 'CONTENT_URI' }
// columns:    array of column names (required, non-empty)
// selection:  SQL WHERE clause string, or null
// args:       array of strings for ? bind params, or null
// sort:       ORDER BY clause string, or null
// resolves to: array of row arrays — each row is the same length as
//              columns, each cell is a string or null.

function query(env, uri, columns, selection, selArgs, sortOrder) {
  return new Promise(function(resolve, reject) {
    if (!env.jni || !env.jni.content || !env.jni.content.query) {
      reject('env.jni.content.query unavailable (native bridge old?)');
      return;
    }
    env.jni.content.query(uri, columns,
      selection || null, selArgs || null, sortOrder || null,
      function(err, rows) {
        if (err) reject(err);
        else resolve(rows || []);
      });
  });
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
  queryAsObjects: queryAsObjects
};
