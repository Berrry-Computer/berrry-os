// SMS ContentProvider
// Usage: var sms = require('./sms');
//        sms.threads(env).then(function(threads) { ... })

var content = require('./_content.js');

var INBOX_COLUMNS = ['address', 'body', 'date', 'read', 'thread_id', 'type'];

// threads(env, opts) → Promise<[{address, threadId, lastDate, lastBody, unread, count}]>
// opts.limit — max messages to scan (default 200)
function threads(env, opts) {
  opts = opts || {};
  var limit = opts.limit || 200;

  return content.query(env, 'content://sms', INBOX_COLUMNS,
    null, null, 'date DESC')
    .then(function(rows) {
      var map = {};
      var count = 0;
      for (var i = 0; i < rows.length && count < limit; i++) {
        var r = rows[i];
        var address = r[0] || 'Unknown';
        var body = r[1] || '';
        var date = parseInt(r[2]) || 0;
        var read = r[3] === '1';
        var threadId = parseInt(r[4]) || 0;
        var type = parseInt(r[5]) || 1;
        var key = threadId || address;

        if (!map[key]) {
          map[key] = {
            address: address, threadId: threadId,
            lastDate: date, lastBody: body, unread: 0, count: 0
          };
        }
        var t = map[key];
        t.count++;
        if (!read && type === 1) t.unread++;
        if (date > t.lastDate) {
          t.lastDate = date;
          t.lastBody = body;
        }
        count++;
      }

      var result = [];
      var keys = Object.keys(map);
      for (var j = 0; j < keys.length; j++) result.push(map[keys[j]]);
      result.sort(function(a, b) { return b.lastDate - a.lastDate; });
      return result;
    });
}

// messages(env, threadId, opts) → Promise<[{address, body, date, read, type}]>
// type: 1=inbox, 2=sent
function messages(env, threadId, opts) {
  opts = opts || {};
  var limit = opts.limit || 100;

  return content.query(env, 'content://sms',
    INBOX_COLUMNS, 'thread_id = ?', [String(threadId)], 'date ASC')
    .then(function(rows) {
      var msgs = [];
      for (var i = 0; i < rows.length && msgs.length < limit; i++) {
        var r = rows[i];
        msgs.push({
          address: r[0] || 'Unknown',
          body: r[1] || '',
          date: parseInt(r[2]) || 0,
          read: r[3] === '1',
          threadId: parseInt(r[4]) || 0,
          type: parseInt(r[5]) || 1
        });
      }
      return msgs;
    });
}

// send(env, to, body) → Promise
function send(env, to, body) {
  return new Promise(function(resolve, reject) {
    env.jni.findClass('android/telephony/SmsManager', function(err, cls) {
      if (err) { reject(err); return; }
      env.jni.callStatic('android/telephony/SmsManager', 'getDefault',
        '()Landroid/telephony/SmsManager;', [], function(err, mgr) {
          env.jni.release(cls);
          if (err || !mgr) { reject(err || 'no SmsManager'); return; }
          env.jni.call(mgr, 'sendTextMessage',
            '(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Landroid/app/PendingIntent;Landroid/app/PendingIntent;)V',
            [to, null, body, null, null], function(err) {
              env.jni.release(mgr);
              if (err) reject(err);
              else resolve();
            });
        });
    });
  });
}

// observe(env, onChange) -> handle (number, -1 if unsupported)
//   Fires onChange whenever the SMS store changes (incoming/sent/deleted), so
//   the inbox and open threads update live with no polling. Pass the handle to
//   unobserve() on widget destroy. Returns -1 on builds without native
//   ContentObserver support — callers should poll as a fallback.
function observe(env, onChange) {
  return content.observe(env, 'content://sms', onChange);
}

function unobserve(env, handle) {
  content.unobserve(env, handle);
}

// markRead(env, threadId) → Promise<rowsAffected>
//   Clears the unread flag on every inbox row in the thread, so the inbox dot
//   and the system unread badge both drop. The observer fires on the update, so
//   the inbox list refreshes on its own.
function markRead(env, threadId) {
  return content.update(env, 'content://sms', { read: 1 },
    'thread_id = ? AND read = 0', [String(threadId)]);
}

module.exports = {
  threads: threads,
  messages: messages,
  send: send,
  markRead: markRead,
  observe: observe,
  unobserve: unobserve
};
