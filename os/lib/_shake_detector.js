// Direction-aware shake recognition. Inputs are m/s² and monotonic ms.
// Four alternating impulses: a single bump or slower walking cannot qualify.
module.exports = function() {
  var gravity = null, previousTime = 0, impulse = null;
  var impulseTime = 0, count = 0, lastFire = -Infinity;
  return function(x, y, z, now) {
    var v = [x / 9.81, y / 9.81, z / 9.81];
    var dt = now - previousTime;
    previousTime = now;
    if (!gravity || dt <= 0 || dt > 500) {
      gravity = v;
      impulse = null;
      count = 0;
      return false;
    }
    var alpha = 1 - Math.exp(-dt / 400);
    var a = [], magnitude = 0;
    for (var i = 0; i < 3; i++) {
      gravity[i] += alpha * (v[i] - gravity[i]);
      a[i] = v[i] - gravity[i];
      magnitude += a[i] * a[i];
    }
    if (now - lastFire < 3000) return false;
    if (impulse && now - impulseTime > 280) { impulse = null; count = 0; }
    if (magnitude < 1.0) return false;
    magnitude = Math.sqrt(magnitude);
    for (var j = 0; j < 3; j++) a[j] /= magnitude;
    if (!impulse) { impulse = a; impulseTime = now; count = 1; return false; }
    var dot = a[0] * impulse[0] + a[1] * impulse[1] + a[2] * impulse[2];
    if (dot > -0.5 || now - impulseTime < 60) return false;
    impulse = a;
    impulseTime = now;
    if (++count < 4) return false;
    lastFire = now;
    impulse = null;
    count = 0;
    return true;
  };
};
