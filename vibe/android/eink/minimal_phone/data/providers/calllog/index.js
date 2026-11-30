// Call Log ContentProvider
// Usage: var calllog = require('./calllog');
//        calllog.list(env).then(function(calls) { ... })

var content = require('./_content.js');

var COLUMNS = ['number', 'name', 'type', 'date', 'duration'];   // CallLog.Calls.CACHED_NAME is "name"

// Types: 1=incoming, 2=outgoing, 3=missed
var TYPE_INCOMING = 1;
var TYPE_OUTGOING = 2;
var TYPE_MISSED = 3;

// list(env, opts) → Promise<[{number, name, type, date, duration}]>
// opts.limit — max entries (default 100)
function list(env, opts) {
  opts = opts || {};
  var limit = opts.limit || 100;

  return content.query(env, 'content://call_log/calls', COLUMNS,
    null, null, 'date DESC')
    .then(function(rows) {
      var calls = [];
      for (var i = 0; i < rows.length && calls.length < limit; i++) {
        var r = rows[i];
        calls.push({
          number: r[0] || 'Unknown',
          name: r[1] || '',
          type: parseInt(r[2]) || 0,
          date: parseInt(r[3]) || 0,
          duration: parseInt(r[4]) || 0
        });
      }
      return calls;
    });
}

module.exports = {
  list: list,
  TYPE_INCOMING: TYPE_INCOMING,
  TYPE_OUTGOING: TYPE_OUTGOING,
  TYPE_MISSED: TYPE_MISSED
};
