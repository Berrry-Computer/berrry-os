// _content.js — ContentResolver query helper with Promise API
// Usage: var content = require('./_content.js');
//        content.query(env, uri, columns, selection, args, sort).then(fn)

function getResolver(env) {
  var activity = env.jni.getActivity();
  return new Promise(function(resolve, reject) {
    env.jni.call(activity, 'getContentResolver',
      '()Landroid/content/ContentResolver;', [],
      function(err, cr) {
        if (err || !cr) reject(err || 'no resolver');
        else resolve(cr);
      });
  });
}

function parseUri(env, uri) {
  if (typeof uri === 'string') {
    return new Promise(function(resolve, reject) {
      env.jni.callStatic('android/net/Uri', 'parse',
        '(Ljava/lang/String;)Landroid/net/Uri;', [uri],
        function(err, handle) {
          if (err || !handle) reject(err || 'bad uri');
          else resolve(handle);
        });
    });
  }
  return new Promise(function(resolve, reject) {
    env.jni.getStaticField(uri.cls, uri.field, 'Landroid/net/Uri;',
      function(err, handle) {
        if (err || !handle) reject(err || 'bad uri');
        else resolve(handle);
      });
  });
}

function makeProjection(env, columns) {
  if (!columns) return Promise.resolve(null);
  return new Promise(function(resolve, reject) {
    env.jni.newArray('java/lang/String', columns, function(err, arr) {
      if (err) reject(err);
      else resolve(arr);
    });
  });
}

function makeSelectionArgs(env, args) {
  if (!args) return Promise.resolve(null);
  return new Promise(function(resolve, reject) {
    env.jni.newArray('java/lang/String', args, function(err, arr) {
      if (err) reject(err);
      else resolve(arr);
    });
  });
}

function readCursor(env, cursor, columnCount) {
  var rows = [];
  return new Promise(function(resolve, reject) {
    function next() {
      env.jni.call(cursor, 'moveToNext', '()Z', [], function(err, hasNext) {
        if (err || !hasNext) {
          env.jni.call(cursor, 'close', '()V', [], function() {});
          env.jni.release(cursor);
          resolve(rows);
          return;
        }
        readRow(env, cursor, columnCount).then(function(row) {
          rows.push(row);
          if (rows.length >= 1000) {
            env.jni.call(cursor, 'close', '()V', [], function() {});
            env.jni.release(cursor);
            resolve(rows);
            return;
          }
          next();
        });
      });
    }
    next();
  });
}

function readRow(env, cursor, count) {
  var vals = new Array(count);
  var done = 0;
  return new Promise(function(resolve) {
    for (var i = 0; i < count; i++) {
      (function(col) {
        env.jni.call(cursor, 'getString', '(I)Ljava/lang/String;', [col],
          function(err, val) {
            vals[col] = err ? null : val;
            done++;
            if (done === count) resolve(vals);
          });
      })(i);
    }
  });
}

// query(env, uri, columns, selection, selectionArgs, sortOrder) → Promise<rows>
// uri: string ("content://...") or {cls, field} for static URI field
// columns: array of column names
// Returns array of arrays (each row is array of string values matching columns order)
function query(env, uri, columns, selection, selectionArgs, sortOrder) {
  var crHandle, uriHandle, projHandle, argsHandle;

  return getResolver(env).then(function(cr) {
    crHandle = cr;
    return parseUri(env, uri);
  }).then(function(u) {
    uriHandle = u;
    return makeProjection(env, columns);
  }).then(function(proj) {
    projHandle = proj;
    return makeSelectionArgs(env, selectionArgs);
  }).then(function(args) {
    argsHandle = args;
    return new Promise(function(resolve, reject) {
      env.jni.call(crHandle, 'query',
        '(Landroid/net/Uri;[Ljava/lang/String;Ljava/lang/String;[Ljava/lang/String;Ljava/lang/String;)Landroid/database/Cursor;',
        [uriHandle, projHandle || null, selection || null, argsHandle || null, sortOrder || null],
        function(err, cursor) {
          if (projHandle) env.jni.release(projHandle);
          if (argsHandle) env.jni.release(argsHandle);
          env.jni.release(uriHandle);
          env.jni.release(crHandle);
          if (err || !cursor) reject(err || 'query failed');
          else resolve(cursor);
        });
    });
  }).then(function(cursor) {
    return readCursor(env, cursor, columns ? columns.length : 0);
  });
}

// queryAsObjects(env, uri, columns, selection, selectionArgs, sortOrder) → Promise<[{col: val}]>
function queryAsObjects(env, uri, columns, selection, selectionArgs, sortOrder) {
  return query(env, uri, columns, selection, selectionArgs, sortOrder)
    .then(function(rows) {
      return rows.map(function(vals) {
        var obj = {};
        for (var i = 0; i < columns.length; i++) {
          obj[columns[i]] = vals[i];
        }
        return obj;
      });
    });
}

module.exports = {
  query: query,
  queryAsObjects: queryAsObjects,
  getResolver: getResolver,
  parseUri: parseUri
};
