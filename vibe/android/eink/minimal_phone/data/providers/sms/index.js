// SMS ContentProvider
// Usage: var sms = require('./sms');
//        sms.threads(env).then(function(threads) { ... })

//
// Availability (widget-facing):
//   sms.available(env)          -> bool  the Android SMS store (content://sms
//                                        via env.jni) can be read
//   sms.composeAvailable(env)   -> bool  no store, but a system composer (iOS
//                                        env.messages): write here, send there
//   sms.compose(env, to, body)  -> bool  open the system composer
//   sms.composeResult(env)      -> 'sent' | 'failed' | other | null

var content = require('./_content.js');

function available(env) {
  return hasJni(env, 'sms') && hostSupports(env, 'contentProvider');
}

function composeAvailable(env) {
  if (available(env) || !env.messages) return false;
  // Ask live when the host can: iMessage may be switched on after launch.
  if (typeof env.messages.canCompose === 'function') return !!env.messages.canCompose();
  return !!(env.capabilities || {}).messageHandoff;
}

// A host with a system composer at all (iOS env.messages), whether or not it
// can send right now. The app shows its compose screen there, not "Needs
// Android"; composeAvailable says whether the Send button works.
function composeHost(env) {
  return !available(env) && !!env.messages;
}

function compose(env, to, body) {
  return composeAvailable(env) ? !!env.messages.compose(to, body) : false;
}

function composeResult(env) {
  return composeAvailable(env) ? env.messages.result() : null;
}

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

// transmit(env, to, body) → Promise — push the SMS out over the radio.
function transmit(env, to, body) {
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

// send(env, to, body) → Promise (resolves once the radio accepts it).
//   When Vibe is the default SMS app the system no longer records our outgoing
//   messages, so we persist the sent row ourselves. When NOT default the OEM
//   stack writes it — inserting then would duplicate — so the insert is gated
//   on isDefault. Best-effort: a failed insert never rejects the send.
//   Also accepts (env, {to, body}) so the CLI/claude bridge — which dispatches
//   every provider method as method(env, args) — can call it.
function send(env, to, body) {
  if (to && typeof to === 'object') { body = to.body; to = to.to; }
  if (to == null || body == null) return Promise.reject('send needs to + body');
  to = String(to); body = String(body);  // a shortcode like 48757 arrives as a number
  return transmit(env, to, body).then(function() {
    isDefault(env).then(function(def) {
      if (!def) return;
      content.insert(env, 'content://sms/sent', {
        address: to, body: body, date: Date.now(),
        type: 2, read: 1
      })['catch'](function() {});
    })['catch'](function() {});
  });
}

// deleteThread(env, threadId) → Promise<rowsAffected>
//   Removes every message row in a conversation. Requires Vibe to be the
//   default SMS app (only the default app may write content://sms); otherwise
//   the delete silently affects 0 rows. Accepts a bare threadId or {threadId}
//   so the CLI/claude bridge (method(env, args)) can call it either way.
function deleteThread(env, threadId) {
  if (threadId && typeof threadId === 'object') threadId = threadId.threadId;
  if (threadId == null) return Promise.reject('deleteThread needs threadId');
  return content.delete(env, 'content://sms', 'thread_id = ?',
    [String(threadId)]);
}

// Android's BlockedNumberProvider. Only the default SMS or dialer app may
// read/write it (we gate blocking on isDefault at the call sites). e164_number
// is derived by the provider from original_number, so inserts only set the
// raw number; shortcodes that don't normalize still block on exact match.
var BLOCKED_URI = 'content://com.android.blockednumber/blocked';
var BLOCKED_COLUMNS = ['_id', 'original_number', 'e164_number'];

// block(env, number) → Promise<blockedUri|null>
//   Stops future SMS/calls from `number`. Accepts a bare number or {number}.
function block(env, number) {
  if (number && typeof number === 'object') number = number.number;
  if (number == null || number === '') return Promise.reject('block needs a number');
  return content.insert(env, BLOCKED_URI, { original_number: String(number) });
}

// unblock(env, number) → Promise<rowsAffected>
//   Matches either the stored raw number or its e164 form so it undoes a block
//   regardless of which shape was passed in originally.
function unblock(env, number) {
  if (number && typeof number === 'object') number = number.number;
  if (number == null || number === '') return Promise.reject('unblock needs a number');
  return content.delete(env, BLOCKED_URI,
    'original_number = ? OR e164_number = ?', [String(number), String(number)]);
}

// listBlocked(env) → Promise<[{id, number, e164}]>
function listBlocked(env) {
  return content.query(env, BLOCKED_URI, BLOCKED_COLUMNS, null, null, '_id DESC')
    .then(function(rows) {
      return rows.map(function(r) {
        return { id: parseInt(r[0], 10), number: r[1] || '', e164: r[2] || '' };
      });
    });
}

// isDefault(env) → Promise<bool> — is Vibe the default SMS app? Only then can
// we write content://sms (sent rows, mark-read) and receive SMS_DELIVER.
function isDefault(env) {
  return new Promise(function(resolve) {
    var a = env.jni && env.jni.getActivity ? env.jni.getActivity() : -1;
    if (a == null || a < 0) { resolve(false); return; }
    env.jni.call(a, 'isDefaultSms', '()Z', [], function(err, v) {
      resolve(!err && !!v);
    });
  });
}

// requestDefault(env) — launch the system "default SMS app" chooser.
function requestDefault(env) {
  var a = env.jni && env.jni.getActivity ? env.jni.getActivity() : -1;
  if (a == null || a < 0) return;
  env.jni.call(a, 'requestDefaultSms', '()V', [], function() {});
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
  available: available,
  composeAvailable: composeAvailable,
  composeHost: composeHost,
  compose: compose,
  composeResult: composeResult,
  threads: threads,
  messages: messages,
  send: send,
  markRead: markRead,
  deleteThread: deleteThread,
  block: block,
  unblock: unblock,
  listBlocked: listBlocked,
  isDefault: isDefault,
  requestDefault: requestDefault,
  observe: observe,
  unobserve: unobserve
};
