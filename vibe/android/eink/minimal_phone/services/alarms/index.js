// alarms — re-arm clock alarms with Android's AlarmManager at startup.
//
// Spec: service.alarms (headless; auto-loaded at jsc init, runs init() once).
//
// AlarmManager.setAlarmClock registrations are cleared on reboot. Berrry OS is
// the device launcher, so it starts at boot; this service reads the clock's
// persisted alarm list and re-arms every enabled alarm. setAlarmClock keys on
// (requestCode = alarm id), so re-arming is idempotent — it just replaces.
//
// Source of truth is the clock widget's own state file; this service only
// reads it. Scheduling itself lives in lib/_android.js (shared with the clock).

var android = require('./_android.js');

var CLOCK_STATE = VIBE_ROOT + '/state/app.clock@full().json';

module.exports = {
  name: 'service.alarms',

  init(env) {
    var raw = env.fs.readAbs(CLOCK_STATE);
    if (!raw) { env.log('alarms: no clock state, nothing to re-arm'); return; }

    var s;
    try { s = JSON.parse(raw); } catch (e) { env.log('alarms: bad clock state: ' + e); return; }
    if (!s || !s.alarms || !s.alarms.length) return;

    var n = 0;
    for (var i = 0; i < s.alarms.length; i++) {
      var a = s.alarms[i];
      if (a && a.enabled && a.id != null) {
        var days = a.repeat === 'weekdays' ? [1, 2, 3, 4, 5] : [];
        android.scheduleAlarm(env, a.id, a.hour, a.minute, days);
        n++;
      }
    }
    env.log('alarms: re-armed ' + n + ' alarm(s) at startup');
  }
};
