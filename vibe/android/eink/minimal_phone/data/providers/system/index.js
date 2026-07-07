// system provider — basic device info from env.system + a few JNI peeks.
//
// Methods:
//   info(env)       → {time, battery, screen, scale}
//   time(env)       → epoch ms
//   battery(env)    → 0-100 or null

function info(env) {
  var sys = env.system || {};
  var time = sys.time
    ? (typeof sys.time === 'object' && sys.time.getTime
        ? sys.time.getTime() : Number(sys.time))
    : Date.now();
  // JNI BatteryManager read; null until it lands (env.system.battery is a bogus
  // constant 100 when the sysfs node is SELinux-blocked, so don't fall back to it).
  var bat = (typeof batteryLevel === 'function') ? batteryLevel(env) : null;
  return Promise.resolve({
    time: time,
    iso: new Date(time).toISOString(),
    battery: bat,
    screen: env.screen || null,
    scale: env.scale || 1
  });
}

module.exports = {
  info: info,
  time: function(env) {
    return info(env).then(function(d) { return d.time; });
  },
  battery: function(env) {
    return info(env).then(function(d) { return d.battery; });
  }
};
