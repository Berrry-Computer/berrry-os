// notif -- keeps the notification snapshot current (lib/_notif.js).
//
// Spec: service.notif (headless). Hands the Java listener one Runnable proxy;
// each posted/removed notification runs it, and the callback re-reads the
// snapshot into cacheShared('notif') (the pump that delivered it repaints).
// A slow tick backs that up: it catches a grant flipped in Settings and asks
// the system to rebind a granted listener that lost its bind (process death).
// docs/notification-access.md.

var N = require('./_notif.js');

var TICK_MS = 30000;
var REBIND_EVERY_MS = 5 * 60000;
var _lastRebind = 0;

module.exports = {
  name: 'service.notif',

  init(env) {
    if (!N.available(env)) { N.refresh(env); return; }
    N.attach(env);
    N.refresh(env, true);
    env.timer(TICK_MS);
  },

  tick(env) {
    var changed = N.refresh(env, true);
    var s = N.status(env);
    var now = Date.now();
    if (s.granted && !s.connected && now - _lastRebind > REBIND_EVERY_MS) {
      _lastRebind = now;
      env.log('notif: granted but not bound, asking for a rebind');
      N.rebind(env);
    }
    return changed;
  },

  destroy(env) {
    N.detach(env);
  }
};
