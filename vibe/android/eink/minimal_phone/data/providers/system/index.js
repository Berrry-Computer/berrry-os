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
  return Promise.resolve({
    time: time,
    iso: new Date(time).toISOString(),
    battery: sys.battery == null ? null : Number(sys.battery),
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
