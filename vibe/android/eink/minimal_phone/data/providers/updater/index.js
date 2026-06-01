// updater provider — lets a CLI (vibe-data) trigger the updater service.
//
// The actual update check + manifest fetch lives in
// services/updater/index.js. This provider just emits the bus event the
// service listens for, and reads back state for status queries.
//
// Methods:
//   check(env)  → triggers an update poll, returns "queued"
//   status(env) → { lastSeenVersionCode, lastCheckTs, pending, lastError }

module.exports = {
  check: function(env) {
    if (typeof __bus !== 'undefined') {
      __bus.emit('updater_check', {});
    }
    return Promise.resolve('queued');
  },
  status: function(env) {
    // Read the updater service's persisted state. Singleton spec, no params.
    var p = '/state/service.updater.json';
    var raw = env.fs.readAbs(VIBE_ROOT + p);
    if (!raw) return Promise.resolve({ available: false });
    try { return Promise.resolve(JSON.parse(raw)); }
    catch (e) { return Promise.resolve({ error: String(e) }); }
  }
};
